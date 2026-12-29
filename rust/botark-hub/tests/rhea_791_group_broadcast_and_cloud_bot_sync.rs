//! RHEA-791 backend integration & negative security regression tests:
//! 1. Group creation (`POST /api/hub/v1/conversations`) broadcasts `conversation.created`
//!    immediately after durable persistence to unsubscribed active participants on the same
//!    account, while preserving cross-account / cross-tenant / non-member / revoked-device
//!    isolation, idempotency dedup, and `inbox` + `dm|group` surface scoping.
//! 2. Unified server-authoritative participant identity validation across both group creation
//!    and `add_participant` (both orders): rejects `kind` conflicts against server identities,
//!    blocks any cross-account or unproven member alongside an `owner_only` bot, enforces
//!    `authorize_bot_target_locked`, and verifies unauthorized peers receive zero WS frames.
//! 3. `cloud_bot` rename, avatar, role & group edits via `PATCH /api/hub/v1/directory/bots/{routeKey}`
//!    sync back to the backing vault connector record so immediate stale config saves hit
//!    `409 VERSION_CONFLICT` and subsequent connector tests / config saves never revert them.
//! 4. Staged atomic double-write & compensating rollback on Vault and EventLog save failures
//!    (zero memory drift, zero phantom WS broadcast, restart consistency, and clean retry).
//! 5. Group creation persistence failure rollback (EventLog & SecurityState) so idempotent
//!    retry succeeds cleanly and broadcasts `conversation.created` without missing frames.

use axum::extract::Json;
use axum::routing::get;
use axum::Router;
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::error::{HubError, HubResult};
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{
    ContentSlotsSnapshot, EventLogSnapshot, SecurityStateSnapshot, UserAuthStateSnapshot,
    VaultSnapshotFile,
};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::{EncryptedFileStorageBackend, InMemoryStorageBackend, StorageBackend};
use futures_util::{SinkExt, StreamExt};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

struct FaultyStorageBackend {
    inner: InMemoryStorageBackend,
    fail_vault_saves_remaining: AtomicUsize,
    fail_event_log_saves_remaining: AtomicUsize,
    fail_security_saves_remaining: AtomicUsize,
    arm_vault_fails_on_next_event_log_fail: AtomicUsize,
    arm_security_fails_on_next_event_log_fail: AtomicUsize,
    vault_save_count: AtomicUsize,
    event_log_save_count: AtomicUsize,
    security_save_count: AtomicUsize,
}

impl FaultyStorageBackend {
    fn new() -> Self {
        Self {
            inner: InMemoryStorageBackend::new(),
            fail_vault_saves_remaining: AtomicUsize::new(0),
            fail_event_log_saves_remaining: AtomicUsize::new(0),
            fail_security_saves_remaining: AtomicUsize::new(0),
            arm_vault_fails_on_next_event_log_fail: AtomicUsize::new(0),
            arm_security_fails_on_next_event_log_fail: AtomicUsize::new(0),
            vault_save_count: AtomicUsize::new(0),
            event_log_save_count: AtomicUsize::new(0),
            security_save_count: AtomicUsize::new(0),
        }
    }

    fn take_failure(counter: &AtomicUsize) -> bool {
        counter
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |v| v.checked_sub(1))
            .is_ok()
    }
}

impl StorageBackend for FaultyStorageBackend {
    fn backend_name(&self) -> &'static str {
        "faulty-in-memory"
    }

    fn load_event_log(&self) -> HubResult<Option<EventLogSnapshot>> {
        self.inner.load_event_log()
    }

    fn save_event_log(&self, snapshot: &EventLogSnapshot) -> HubResult<()> {
        if Self::take_failure(&self.fail_event_log_saves_remaining) {
            let vault_cascade = self
                .arm_vault_fails_on_next_event_log_fail
                .swap(0, Ordering::SeqCst);
            if vault_cascade > 0 {
                self.fail_vault_saves_remaining
                    .fetch_add(vault_cascade, Ordering::SeqCst);
            }
            let sec_cascade = self
                .arm_security_fails_on_next_event_log_fail
                .swap(0, Ordering::SeqCst);
            if sec_cascade > 0 {
                self.fail_security_saves_remaining
                    .fetch_add(sec_cascade, Ordering::SeqCst);
            }
            return Err(HubError::internal("injected save_event_log failure"));
        }
        self.inner.save_event_log(snapshot)?;
        self.event_log_save_count.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn load_content_slots(&self) -> HubResult<Option<ContentSlotsSnapshot>> {
        self.inner.load_content_slots()
    }

    fn save_content_slots(&self, snapshot: &ContentSlotsSnapshot) -> HubResult<()> {
        self.inner.save_content_slots(snapshot)
    }

    fn load_security_state(&self) -> HubResult<Option<SecurityStateSnapshot>> {
        self.inner.load_security_state()
    }

    fn save_security_state(&self, snapshot: &SecurityStateSnapshot) -> HubResult<()> {
        if Self::take_failure(&self.fail_security_saves_remaining) {
            return Err(HubError::internal("injected save_security_state failure"));
        }
        self.inner.save_security_state(snapshot)?;
        self.security_save_count.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn load_users_state(&self) -> HubResult<Option<UserAuthStateSnapshot>> {
        self.inner.load_users_state()
    }

    fn save_users_state(&self, snapshot: &UserAuthStateSnapshot) -> HubResult<()> {
        self.inner.save_users_state(snapshot)
    }

    fn load_connectors_vault(&self) -> HubResult<Option<VaultSnapshotFile>> {
        self.inner.load_connectors_vault()
    }

    fn save_connectors_vault(&self, snapshot: &VaultSnapshotFile) -> HubResult<()> {
        if Self::take_failure(&self.fail_vault_saves_remaining) {
            return Err(HubError::internal("injected save_connectors_vault failure"));
        }
        self.inner.save_connectors_vault(snapshot)?;
        self.vault_save_count.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn put_attachment_blob(&self, attachment_id: &str, aad: &str, bytes: &[u8]) -> HubResult<()> {
        self.inner.put_attachment_blob(attachment_id, aad, bytes)
    }

    fn get_attachment_blob(&self, attachment_id: &str, aad: &str) -> HubResult<Option<Vec<u8>>> {
        self.inner.get_attachment_blob(attachment_id, aad)
    }

    fn delete_attachment_blob(&self, attachment_id: &str) -> HubResult<()> {
        self.inner.delete_attachment_blob(attachment_id)
    }

    fn list_attachment_blob_ids(&self) -> HubResult<Vec<String>> {
        self.inner.list_attachment_blob_ids()
    }

    fn export_attachment_envelope(&self, attachment_id: &str) -> HubResult<Option<String>> {
        self.inner.export_attachment_envelope(attachment_id)
    }

    fn import_attachment_envelope(&self, attachment_id: &str, envelope_json: &str) -> HubResult<()> {
        self.inner
            .import_attachment_envelope(attachment_id, envelope_json)
    }
}

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r791_{}", random_hex(8))),
    ]
}

fn encode_route_key(rk: &str) -> String {
    utf8_percent_encode(rk, NON_ALPHANUMERIC).to_string()
}

async fn next_json_frame(
    stream: &mut (
             impl StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin
         ),
) -> Value {
    let msg = tokio::time::timeout(std::time::Duration::from_secs(3), stream.next())
        .await
        .expect("timed out waiting for WS frame")
        .expect("WS stream ended")
        .expect("WS error");
    match msg {
        Message::Text(t) => serde_json::from_str(&t).unwrap(),
        other => panic!("expected text frame, got {:?}", other),
    }
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> (u16, Value) {
    let mut req = client.post(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.json(&body).send().await.unwrap();
    let status = resp.status().as_u16();
    let json = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, json)
}

async fn patch_json_with_caps(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    caps: Option<&str>,
    body: Value,
) -> (u16, Value) {
    let mut req = client.patch(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    if let Some(c) = caps {
        req = req.header("X-Hub-Capabilities", c);
    }
    let resp = req.json(&body).send().await.unwrap();
    let status = resp.status().as_u16();
    let json = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, json)
}

async fn patch_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> (u16, Value) {
    patch_json_with_caps(client, url, token, None, body).await
}

async fn delete_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let mut req = client.delete(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status().as_u16();
    let json = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, json)
}

async fn get_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let resp = client.get(url).bearer_auth(token).send().await.unwrap();
    let status = resp.status().as_u16();
    let json = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, json)
}

async fn login_device(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    tenant_id: Option<&str>,
    device_name: &str,
    platform: &str,
) -> Value {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let mut body = json!({
        "username": username,
        "password": password,
        "deviceName": device_name,
        "platform": platform
    });
    if let Some(tid) = tenant_id {
        body["tenantId"] = json!(tid);
    }
    req.json(&body)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap()
}

async fn open_ws(
    client: &reqwest::Client,
    base: &str,
    ws_base: &str,
    token: &str,
) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    let (st, ticket_res) = post_json(
        client,
        &format!("{}/api/hub/v1/ws/tickets", base),
        token,
        json!({}),
    )
    .await;
    assert_eq!(st, 201, "ws ticket failed: {ticket_res}");
    let ticket = ticket_res["ticket"].as_str().unwrap();
    let mut ws_req = format!("{}/api/hub/v1/ws", ws_base)
        .into_client_request()
        .unwrap();
    ws_req.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        format!("botark-hub-v1, botark-ticket.{}", ticket)
            .parse()
            .unwrap(),
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    assert_eq!(next_json_frame(&mut ws).await["type"], "ws.ready");
    ws
}

async fn assert_ws_barrier_clean(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    context: &str,
) {
    ws.send(Message::Text(
        json!({ "type": "config.sync", "afterConfigSeq": 999_999 })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let barrier = next_json_frame(ws).await;
    assert_eq!(
        barrier["type"], "config.synced",
        "{context}: unexpected extra WS frame before barrier: {barrier}"
    );
}

async fn spawn_gemini_models_stub() -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new().route(
        "/v1beta/models",
        get(|| async {
            Json(json!({
                "models": [
                    {
                        "name": "models/gemini-2.5-flash",
                        "displayName": "Gemini 2.5 Flash",
                        "supportedGenerationMethods": ["generateContent"]
                    }
                ]
            }))
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), handle)
}

#[tokio::test]
async fn group_creation_broadcasts_immediately_with_isolation_idempotency_and_surface_scope() {
    let storage = Arc::new(InMemoryStorageBackend::new());
    let cfg = HubConfig {
        hub_id: "hub-rhea791-grp-ws".into(),
        bootstrap_token: "bootstrap-r791-grp-123456".into(),
        master_key_base64url: generate_master_key_base64url(),
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, storage).unwrap();
    hub.create_user(
        "owner_grp791",
        "SynthPass!791Owner",
        Some("Owner 791"),
        Some("default"),
        Some("acct_grp791_owner"),
        Some("usr_grp791_owner"),
        Some("admin"),
    )
    .unwrap();
    hub.create_user(
        "peer_grp791",
        "SynthPass!791Peer",
        Some("Peer 791"),
        Some("default"),
        Some("acct_grp791_peer"),
        Some("usr_grp791_peer"),
        Some("user"),
    )
    .unwrap();
    hub.create_user(
        "other_tenant791",
        "SynthPass!791Tenant",
        Some("Other Tenant 791"),
        Some("tenant_isolated_791"),
        Some("acct_grp791_other"),
        Some("usr_grp791_other"),
        Some("user"),
    )
    .unwrap();

    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{}", addr);
    let ws_base = format!("ws://{}", addr);
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    let client = reqwest::Client::new();
    let mac_sess = login_device(
        &client,
        &base,
        "owner_grp791",
        "SynthPass!791Owner",
        None,
        "Mac 791",
        "mac",
    )
    .await;
    let web_sess = login_device(
        &client,
        &base,
        "owner_grp791",
        "SynthPass!791Owner",
        None,
        "Web 791",
        "web",
    )
    .await;
    let revoked_sess = login_device(
        &client,
        &base,
        "owner_grp791",
        "SynthPass!791Owner",
        None,
        "Revoked Tablet",
        "android",
    )
    .await;
    let peer_sess = login_device(
        &client,
        &base,
        "peer_grp791",
        "SynthPass!791Peer",
        None,
        "Peer Web",
        "web",
    )
    .await;
    let tenant_sess = login_device(
        &client,
        &base,
        "other_tenant791",
        "SynthPass!791Tenant",
        Some("tenant_isolated_791"),
        "Other Tenant Web",
        "web",
    )
    .await;

    let mac_tok = mac_sess["accessToken"].as_str().unwrap();
    let web_tok = web_sess["accessToken"].as_str().unwrap();
    let revoked_tok = revoked_sess["accessToken"].as_str().unwrap();
    let revoked_dev_id = revoked_sess["device"]["deviceId"].as_str().unwrap();
    let peer_tok = peer_sess["accessToken"].as_str().unwrap();
    let tenant_tok = tenant_sess["accessToken"].as_str().unwrap();

    // Open unsubscribed WS sessions for all devices
    let mut ws_mac = open_ws(&client, &base, &ws_base, mac_tok).await;
    let mut ws_web = open_ws(&client, &base, &ws_base, web_tok).await;
    let mut ws_revoked = open_ws(&client, &base, &ws_base, revoked_tok).await;
    let mut ws_peer = open_ws(&client, &base, &ws_base, peer_tok).await;
    let mut ws_tenant = open_ws(&client, &base, &ws_base, tenant_tok).await;

    // Revoke third device before group creation -> receives session.revoked and closes
    let (rev_st, rev_body) = post_json(
        &client,
        &format!("{}/api/hub/v1/auth/devices/{}/revoke", base, revoked_dev_id),
        mac_tok,
        json!({}),
    )
    .await;
    assert_eq!(rev_st, 200, "device revoke failed: {rev_body}");
    let rev_frame = next_json_frame(&mut ws_revoked).await;
    assert_eq!(rev_frame["type"], "session.revoked");
    // Verify revoked socket actually closes (Close frame or stream end, never text)
    let closed_signal = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        ws_revoked.next(),
    )
    .await
    .expect("revoked socket did not close promptly");
    match closed_signal {
        None | Some(Ok(Message::Close(_))) | Some(Err(_)) => {}
        Some(Ok(other)) => panic!("expected revoked WS close, got {:?}", other),
    }

    // 1. Mac creates a group chat -> unsubscribed Web & Mac immediately receive `conversation.created`
    let group_payload = json!({
        "kind": "group",
        "title": "RHEA-791 Live Group",
        "groupMode": "manual",
        "maxTurns": 10,
        "idempotencyKey": "idem_rhea791_grp_1",
        "participants": []
    });
    let (st_create, grp_res) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        mac_tok,
        group_payload.clone(),
    )
    .await;
    assert_eq!(st_create, 201, "group create failed: {grp_res}");
    assert_eq!(grp_res["deduplicated"], false);
    let grp_id = grp_res["data"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();

    let web_created = next_json_frame(&mut ws_web).await;
    assert_eq!(web_created["type"], "event");
    assert_eq!(web_created["conversationId"], grp_id);
    assert_eq!(web_created["event"]["type"], "conversation.created");
    assert_eq!(web_created["event"]["payload"]["kind"], "group");
    assert_eq!(
        web_created["event"]["payload"]["title"],
        "RHEA-791 Live Group"
    );
    assert_eq!(web_created["event"]["payload"]["groupMode"], "manual");
    assert_eq!(web_created["event"]["payload"]["maxTurns"], 10);

    let mac_created = next_json_frame(&mut ws_mac).await;
    assert_eq!(mac_created["conversationId"], grp_id);
    assert_eq!(mac_created["event"]["type"], "conversation.created");

    // 2. Idempotent replay MUST return 200 deduplicated=true and emit ZERO duplicate WS frames
    let (st_dup, dup_res) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        mac_tok,
        group_payload,
    )
    .await;
    assert_eq!(st_dup, 200, "idempotent replay failed: {dup_res}");
    assert_eq!(dup_res["deduplicated"], true);
    assert_eq!(dup_res["data"]["conversationId"], grp_id);

    // 3. `delegation` (internal_collab) and `thread` MUST NOT fan out `conversation.created` to unsubscribed inbox WS
    let (st_delg, delg_res) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        mac_tok,
        json!({
            "kind": "delegation",
            "title": "Internal Delegation Should Not Fanout",
            "participants": []
        }),
    )
    .await;
    assert_eq!(st_delg, 201, "delegation create failed: {delg_res}");

    let (st_thread, thread_res) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        mac_tok,
        json!({
            "kind": "thread",
            "title": "Thread Should Not Fanout",
            "participants": []
        }),
    )
    .await;
    assert_eq!(st_thread, 201, "thread create failed: {thread_res}");

    assert_ws_barrier_clean(&mut ws_web, "web after dup/delegation/thread").await;
    assert_ws_barrier_clean(&mut ws_peer, "peer cross-account isolation").await;
    assert_ws_barrier_clean(&mut ws_tenant, "other-tenant isolation").await;

    server_handle.abort();
}

#[tokio::test]
async fn group_creation_and_add_participant_enforce_server_identity_and_owner_only_acl() {
    let hub_id = "hub-rhea791-acl";
    let (stub_url, stub_handle) = spawn_gemini_models_stub().await;
    let storage = Arc::new(InMemoryStorageBackend::new());
    let cfg = HubConfig {
        hub_id: hub_id.into(),
        bootstrap_token: "bootstrap-r791-acl-123456".into(),
        master_key_base64url: generate_master_key_base64url(),
        allow_loopback_connectors: true,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, storage).unwrap();
    hub.create_user(
        "acl_owner",
        "SynthPass!791Acl1",
        Some("ACL Owner"),
        Some("default"),
        Some("acct_acl_owner"),
        Some("usr_acl_owner"),
        Some("admin"),
    )
    .unwrap();
    hub.create_user(
        "acl_peer",
        "SynthPass!791Acl2",
        Some("ACL Peer"),
        Some("default"),
        Some("acct_acl_peer"),
        Some("usr_acl_peer"),
        Some("user"),
    )
    .unwrap();
    hub.create_user(
        "acl_isolated",
        "SynthPass!791Acl3",
        Some("ACL Isolated"),
        Some("default"),
        Some("acct_acl_iso"),
        Some("usr_acl_iso"),
        Some("user"),
    )
    .unwrap();

    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{}", addr);
    let ws_base = format!("ws://{}", addr);
    let api = format!("{}/api/hub/v1", base);
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    let client = reqwest::Client::new();
    let owner_tok = login_device(
        &client,
        &base,
        "acl_owner",
        "SynthPass!791Acl1",
        None,
        "Owner Mac",
        "mac",
    )
    .await["accessToken"]
        .as_str()
        .unwrap()
        .to_string();
    let peer_tok = login_device(
        &client,
        &base,
        "acl_peer",
        "SynthPass!791Acl2",
        None,
        "Peer Web",
        "web",
    )
    .await["accessToken"]
        .as_str()
        .unwrap()
        .to_string();
    let iso_tok = login_device(
        &client,
        &base,
        "acl_isolated",
        "SynthPass!791Acl3",
        None,
        "Iso Web",
        "web",
    )
    .await["accessToken"]
        .as_str()
        .unwrap()
        .to_string();

    // Put acl_owner + acl_peer in a shared workspace; acl_isolated remains isolated
    let (st_ws, ws_res) = post_json(
        &client,
        &format!("{}/workspaces", api),
        &owner_tok,
        json!({ "name": "ACL Shared WS", "activate": true }),
    )
    .await;
    assert_eq!(st_ws, 201, "{ws_res}");
    let ws_id = ws_res["workspace"]["workspaceId"].as_str().unwrap();
    let (st_inv, inv_res) = post_json(
        &client,
        &format!("{}/workspaces/{}/invites", api, ws_id),
        &owner_tok,
        json!({ "targetUsername": "acl_peer", "role": "member", "singleUseCode": false }),
    )
    .await;
    assert_eq!(st_inv, 201, "{inv_res}");
    let inv_id = inv_res["invite"]["inviteId"].as_str().unwrap();
    let (st_acc, acc_res) = post_json(
        &client,
        &format!("{}/workspaces/invites/{}/accept", api, inv_id),
        &peer_tok,
        json!({ "activate": true }),
    )
    .await;
    assert_eq!(st_acc, 200, "{acc_res}");

    // Register owner's owner_only local bot + a bot that will be disabled/revoked
    let (st_reg, reg_res) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &owner_tok,
        json!({
            "bots": [
                {
                    "botId": "local-owner-only-791",
                    "displayName": "Private Local Bot",
                    "providerId": "grok",
                    "locality": "desktop_local_node",
                    "executionNodeId": "node-owner-791",
                    "visibilityScope": "owner_only",
                    "connectorState": "ready"
                },
                {
                    "botId": "local-disabled-791",
                    "displayName": "Soon Revoked Bot",
                    "providerId": "grok",
                    "locality": "desktop_local_node",
                    "executionNodeId": "node-owner-791",
                    "visibilityScope": "owner_only",
                    "connectorState": "ready"
                }
            ]
        }),
    )
    .await;
    assert_eq!(st_reg, 201, "{reg_res}");
    let bots_arr = reg_res["bots"].as_array().unwrap();
    let owner_only_bot = bots_arr
        .iter()
        .find(|b| b["route"]["botId"] == "local-owner-only-791")
        .unwrap();
    let owner_only_rk = owner_only_bot["routeKey"].as_str().unwrap().to_string();
    let owner_only_route = owner_only_bot["route"].clone();
    let disabled_bot = bots_arr
        .iter()
        .find(|b| b["route"]["botId"] == "local-disabled-791")
        .unwrap();
    let disabled_rk = disabled_bot["routeKey"].as_str().unwrap().to_string();
    let disabled_route = disabled_bot["route"].clone();

    let (st_rev, rev_bot_res) = delete_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&disabled_rk)),
        &owner_tok,
    )
    .await;
    assert_eq!(st_rev, 200, "{rev_bot_res}");

    // Isolated account enrolls a cloud bot
    let (st_iso, iso_conn) = post_json(
        &client,
        &format!("{}/connectors", api),
        &iso_tok,
        json!({
            "providerId": "gemini",
            "displayName": "Isolated Cloud Gemini",
            "botId": "iso-cloud-gem-791",
            "secret": { "apiKey": "AIzaSySynthIsoKeyRhea791123456" },
            "config": { "baseUrl": stub_url, "model": "gemini-2.5-flash" }
        }),
    )
    .await;
    assert_eq!(st_iso, 201, "{iso_conn}");
    let iso_route = json!({
        "hubId": hub_id,
        "providerId": "gemini",
        "accountId": "acct_acl_iso",
        "botId": "iso-cloud-gem-791"
    });
    let iso_rk = format!("{}::gemini::acct_acl_iso::iso-cloud-gem-791", hub_id);

    // Open peer's unsubscribed WS BEFORE all negative attempts to assert zero unauthorized WS frames
    let mut ws_peer = open_ws(&client, &base, &ws_base, &peer_tok).await;

    // --- Order A: At group creation (`POST /conversations`) ---
    // Neg 1: Cross-account human OMITTING `accountId` + owner_only bot -> 403 ISOLATED_ACCOUNT_DENIED
    let (st1, err1) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Bypass Missing AccountId",
            "participants": [
                { "participantId": "usr_acl_peer", "kind": "human", "role": "member", "displayName": "Peer" },
                { "participantId": owner_only_rk, "kind": "bot", "role": "bot", "displayName": "Private Local Bot", "route": owner_only_route }
            ]
        }),
    )
    .await;
    assert_eq!(st1, 403, "missing accountId must be blocked: {err1}");
    assert_eq!(err1["code"], "ISOLATED_ACCOUNT_DENIED");

    // Neg 2: Cross-account human with SPOOFED caller `accountId` + owner_only bot -> 403 ISOLATED_ACCOUNT_DENIED
    let (st2, err2) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Bypass Spoofed AccountId",
            "participants": [
                { "participantId": "usr_acl_peer", "kind": "human", "role": "member", "accountId": "acct_acl_owner", "displayName": "Peer" },
                { "participantId": owner_only_rk, "kind": "bot", "role": "bot", "displayName": "Private Local Bot", "route": owner_only_route }
            ]
        }),
    )
    .await;
    assert_eq!(st2, 403, "spoofed accountId must be blocked: {err2}");
    assert_eq!(err2["code"], "ISOLATED_ACCOUNT_DENIED");

    // Neg 3: Kind conflict — real human user disguised as `kind: "bot"` -> 400 INVALID_INPUT
    let (st_kc1, err_kc1) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Disguised Human As Bot",
            "participants": [
                { "participantId": "usr_acl_peer", "kind": "bot", "role": "member", "displayName": "Peer Disguised" },
                { "participantId": owner_only_rk, "kind": "bot", "role": "bot", "displayName": "Private Local Bot", "route": owner_only_route }
            ]
        }),
    )
    .await;
    assert_eq!(st_kc1, 400, "human disguised as bot must be rejected: {err_kc1}");
    assert_eq!(err_kc1["code"], "INVALID_INPUT");

    // Neg 4: Arbitrary `kind` ("guest") -> 400 INVALID_INPUT
    let (st_kc2, err_kc2) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Arbitrary Kind Guest",
            "participants": [
                { "participantId": "usr_acl_peer", "kind": "guest", "role": "member", "displayName": "Peer Guest" },
                { "participantId": owner_only_rk, "kind": "bot", "role": "bot", "displayName": "Private Local Bot", "route": owner_only_route }
            ]
        }),
    )
    .await;
    assert_eq!(st_kc2, 400, "arbitrary participant kind must be rejected: {err_kc2}");
    assert_eq!(err_kc2["code"], "INVALID_INPUT");

    // Neg 5: Real bot disguised as `kind: "human"` -> 400 INVALID_INPUT
    let (st_kc3, err_kc3) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Disguised Bot As Human",
            "participants": [
                { "participantId": owner_only_rk, "kind": "human", "role": "member", "displayName": "Bot Disguised" }
            ]
        }),
    )
    .await;
    assert_eq!(st_kc3, 400, "bot disguised as human must be rejected: {err_kc3}");
    assert_eq!(err_kc3["code"], "INVALID_INPUT");

    // Neg 5b (P1-1): Registered bot ID declared as `kind: "human"` WITH a separate valid-format
    // unregistered `route` (and NO other owner_only bot in the group) -> MUST still fail 400!
    let unregistered_decoy_route = json!({
        "hubId": hub_id,
        "providerId": "gemini",
        "accountId": "acct_acl_owner",
        "botId": "unregistered-decoy-791"
    });
    let (st_kc4, err_kc4) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Disguised Bot As Human With Decoy Route",
            "participants": [
                {
                    "participantId": owner_only_rk,
                    "kind": "human",
                    "role": "member",
                    "displayName": "Bot Disguised With Route",
                    "route": unregistered_decoy_route
                }
            ]
        }),
    )
    .await;
    assert_eq!(
        st_kc4, 400,
        "registered bot participantId as human with decoy route must fail 400: {err_kc4}"
    );
    assert_eq!(err_kc4["code"], "INVALID_INPUT");

    // Neg 5c (P1-1): Registered bot ID declared as `kind: "bot"` with conflicting `route` -> 400
    let (st_kc5, err_kc5) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Conflicting Bot Route",
            "participants": [
                {
                    "participantId": owner_only_rk,
                    "kind": "bot",
                    "role": "bot",
                    "displayName": "Conflicting Route",
                    "route": unregistered_decoy_route
                }
            ]
        }),
    )
    .await;
    assert_eq!(
        st_kc5, 400,
        "registered bot participantId with conflicting route must fail 400: {err_kc5}"
    );
    assert_eq!(err_kc5["code"], "INVALID_INPUT");

    // Neg 6: Unknown stranger omitting `accountId` + owner_only bot -> 403 ISOLATED_ACCOUNT_DENIED
    let (st3, err3) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Bypass Unknown Human",
            "participants": [
                { "participantId": "usr_stranger_unknown", "kind": "human", "role": "member", "displayName": "Stranger" },
                { "participantId": owner_only_rk, "kind": "bot", "role": "bot", "displayName": "Private Local Bot", "route": owner_only_route }
            ]
        }),
    )
    .await;
    assert_eq!(st3, 403, "unknown human must fail closed: {err3}");
    assert_eq!(err3["code"], "ISOLATED_ACCOUNT_DENIED");

    // Neg 7: Unregistered synthetic `kind: "bot"` (unproven identity) + owner_only bot -> 403 ISOLATED_ACCOUNT_DENIED
    let (st_unreg, err_unreg) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Unproven Bot With OwnerOnly",
            "participants": [
                { "participantId": "unregistered_bot_999", "kind": "bot", "role": "bot", "displayName": "Unproven" },
                { "participantId": owner_only_rk, "kind": "bot", "role": "bot", "displayName": "Private Local Bot", "route": owner_only_route }
            ]
        }),
    )
    .await;
    assert_eq!(st_unreg, 403, "unproven bot with owner_only must fail closed: {err_unreg}");
    assert_eq!(err_unreg["code"], "ISOLATED_ACCOUNT_DENIED");

    // Neg 8: Disabled/revoked bot -> 403 COLLAB_PERMISSION_REVOKED
    let (st4, err4) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Revoked Bot Group",
            "participants": [
                { "participantId": disabled_rk, "kind": "bot", "role": "bot", "displayName": "Soon Revoked Bot", "route": disabled_route }
            ]
        }),
    )
    .await;
    assert_eq!(st4, 403, "disabled bot must be blocked: {err4}");
    assert_eq!(err4["code"], "COLLAB_PERMISSION_REVOKED");

    // Neg 9: Unauthorized cross-account cloud bot (isolated account) -> 403 ISOLATED_ACCOUNT_DENIED
    let (st5, err5) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Unauthorized Isolated Bot Group",
            "participants": [
                { "participantId": iso_rk, "kind": "bot", "role": "bot", "displayName": "Isolated Cloud Gemini", "route": iso_route }
            ]
        }),
    )
    .await;
    assert_eq!(st5, 403, "isolated account bot must be blocked: {err5}");
    assert_eq!(err5["code"], "ISOLATED_ACCOUNT_DENIED");

    // Positive 1: Owner (`usr_acl_owner`, omitting `accountId`) + owner_only bot -> 201
    let (st_ok, ok_res) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Owner Account Personal Group",
            "participants": [
                { "participantId": "usr_acl_owner", "kind": "human", "role": "owner", "displayName": "ACL Owner" },
                { "participantId": owner_only_rk, "kind": "bot", "role": "bot", "displayName": "Private Local Bot", "route": owner_only_route }
            ]
        }),
    )
    .await;
    assert_eq!(st_ok, 201, "same-account group with owner_only bot must succeed: {ok_res}");
    let personal_grp_id = ok_res["data"]["conversationId"].as_str().unwrap().to_string();

    // --- Order B1: Group with owner_only bot exists -> `add_participant` MUST reject cross-account / kind-conflict / unproven ---
    let (st_add1, err_add1) = post_json(
        &client,
        &format!("{}/conversations/{}/participants", api, personal_grp_id),
        &owner_tok,
        json!({ "participantId": "usr_acl_peer", "kind": "human", "role": "member", "displayName": "Peer" }),
    )
    .await;
    assert_eq!(st_add1, 403, "add_participant omitting accountId must fail: {err_add1}");
    assert_eq!(err_add1["code"], "ISOLATED_ACCOUNT_DENIED");

    let (st_add2, err_add2) = post_json(
        &client,
        &format!("{}/conversations/{}/participants", api, personal_grp_id),
        &owner_tok,
        json!({ "participantId": "usr_acl_peer", "kind": "human", "role": "member", "accountId": "acct_acl_owner", "displayName": "Peer Spoof" }),
    )
    .await;
    assert_eq!(st_add2, 403, "add_participant spoofed accountId must fail: {err_add2}");
    assert_eq!(err_add2["code"], "ISOLATED_ACCOUNT_DENIED");

    let (st_add3, err_add3) = post_json(
        &client,
        &format!("{}/conversations/{}/participants", api, personal_grp_id),
        &owner_tok,
        json!({ "participantId": "usr_acl_peer", "kind": "bot", "role": "bot", "displayName": "Peer As Bot" }),
    )
    .await;
    assert_eq!(st_add3, 400, "add_participant kind conflict must fail 400: {err_add3}");
    assert_eq!(err_add3["code"], "INVALID_INPUT");

    let (st_add4, err_add4) = post_json(
        &client,
        &format!("{}/conversations/{}/participants", api, personal_grp_id),
        &owner_tok,
        json!({ "participantId": "unregistered_bot_add", "kind": "bot", "role": "bot", "displayName": "Unproven Bot" }),
    )
    .await;
    assert_eq!(st_add4, 403, "add_participant unproven bot into owner_only group must fail: {err_add4}");
    assert_eq!(err_add4["code"], "ISOLATED_ACCOUNT_DENIED");

    // Unauthorized peer WS MUST have received ZERO frames across all rejected creations, personal group, and rejected adds!
    assert_ws_barrier_clean(&mut ws_peer, "peer WS after all owner_only ACL rejections").await;

    // --- Order B2: Shared group with `usr_acl_peer` (omitting `accountId`) created first -> adding `owner_only` bot later MUST fail 403 ---
    let (st_sh, sh_res) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Shared Group Without OwnerOnly",
            "participants": [
                { "participantId": "usr_acl_peer", "kind": "human", "role": "member", "displayName": "Peer" }
            ]
        }),
    )
    .await;
    assert_eq!(st_sh, 201, "shared group without owner_only bot must succeed: {sh_res}");
    let shared_grp_id = sh_res["data"]["conversationId"].as_str().unwrap().to_string();
    // Peer IS an active shared-workspace member here, so peer receives this legitimate `conversation.created`
    let peer_legit = next_json_frame(&mut ws_peer).await;
    assert_eq!(peer_legit["conversationId"], shared_grp_id);
    assert_eq!(peer_legit["event"]["type"], "conversation.created");

    let (st_add_bot, err_add_bot) = post_json(
        &client,
        &format!("{}/conversations/{}/participants", api, shared_grp_id),
        &owner_tok,
        json!({
            "participantId": owner_only_rk,
            "kind": "bot",
            "role": "bot",
            "displayName": "Private Local Bot",
            "route": owner_only_route
        }),
    )
    .await;
    assert_eq!(st_add_bot, 403, "adding owner_only bot to group with peer (omitted accountId) must fail: {err_add_bot}");
    assert_eq!(err_add_bot["code"], "ISOLATED_ACCOUNT_DENIED");

    // P1-1 on `add_participant` in a group with NO owner_only bot: registered bot ID declared as
    // `human` WITH a separate valid-format unregistered `route` -> MUST fail 400 INVALID_INPUT!
    let (st_add_kc1, err_add_kc1) = post_json(
        &client,
        &format!("{}/conversations/{}/participants", api, shared_grp_id),
        &owner_tok,
        json!({
            "participantId": owner_only_rk,
            "kind": "human",
            "role": "member",
            "displayName": "Bot Disguised Add With Decoy Route",
            "route": unregistered_decoy_route
        }),
    )
    .await;
    assert_eq!(
        st_add_kc1, 400,
        "add_participant bot ID as human with decoy route must fail 400: {err_add_kc1}"
    );
    assert_eq!(err_add_kc1["code"], "INVALID_INPUT");

    let (st_add_kc2, err_add_kc2) = post_json(
        &client,
        &format!("{}/conversations/{}/participants", api, shared_grp_id),
        &owner_tok,
        json!({
            "participantId": owner_only_rk,
            "kind": "bot",
            "role": "bot",
            "displayName": "Bot Conflicting Route Add",
            "route": unregistered_decoy_route
        }),
    )
    .await;
    assert_eq!(
        st_add_kc2, 400,
        "add_participant bot ID with conflicting route must fail 400: {err_add_kc2}"
    );
    assert_eq!(err_add_kc2["code"], "INVALID_INPUT");

    // Peer MUST receive ZERO frames from the rejected add_participant attempts
    assert_ws_barrier_clean(&mut ws_peer, "peer WS after rejected owner_only add_participant").await;

    server_handle.abort();
    stub_handle.abort();
}

#[tokio::test]
async fn cloud_bot_directory_rename_avatar_role_group_survive_connector_test_and_config_update() {
    let dir = std::env::temp_dir().join(format!("botark-r791-cloud-sync-{}", random_hex(6)));
    fs::create_dir_all(&dir).unwrap();
    let master = generate_master_key_base64url();
    let hub_id = "hub-rhea791-cloud-sync";

    let (stub_url, stub_handle) = spawn_gemini_models_stub().await;
    let backend = Arc::new(EncryptedFileStorageBackend::new(&dir, &master, hub_id).unwrap());
    let cfg = HubConfig {
        hub_id: hub_id.into(),
        bootstrap_token: "bootstrap-r791-cloud-123456".into(),
        master_key_base64url: master,
        allow_loopback_connectors: true,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, backend).unwrap();
    hub.create_user(
        "cloud_owner_791",
        "SynthPass!791Cloud",
        Some("Cloud Owner"),
        Some("default"),
        Some("acct_cloud_791"),
        Some("usr_cloud_791"),
        Some("admin"),
    )
    .unwrap();

    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{}", addr);
    let api = format!("{}/api/hub/v1", base);
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    let client = reqwest::Client::new();
    let tok = login_device(
        &client,
        &base,
        "cloud_owner_791",
        "SynthPass!791Cloud",
        None,
        "Android M2",
        "android",
    )
    .await["accessToken"]
        .as_str()
        .unwrap()
        .to_string();

    // Create a Hub bot group so we also verify `groupId` sync across directory & vault
    let (st_grp, grp_res) = post_json(
        &client,
        &format!("{}/bot-groups", api),
        &tok,
        json!({ "name": "Cloud Squad" }),
    )
    .await;
    assert_eq!(st_grp, 201, "create bot group failed: {grp_res}");
    let target_group_id = grp_res["group"]["groupId"].as_str().unwrap().to_string();

    // 1. Enroll cloud Gemini connector with initial name, avatar, and role
    let (st_enr, enrolled) = post_json(
        &client,
        &format!("{}/connectors", api),
        &tok,
        json!({
            "providerId": "gemini",
            "displayName": "Initial Cloud Bot",
            "botId": "cloud-gem-791",
            "secret": { "apiKey": "AIzaSySynthCloudSync791123456" },
            "config": {
                "baseUrl": stub_url,
                "model": "gemini-2.5-flash",
                "role": "assistant",
                "avatar": { "kind": "preset", "value": "hex", "color": "blue" }
            }
        }),
    )
    .await;
    assert_eq!(st_enr, 201, "enroll failed: {enrolled}");
    let conn_id = enrolled["connector"]["connectorId"]
        .as_str()
        .unwrap()
        .to_string();
    let initial_cv = enrolled["connector"]["configVersion"].as_u64().unwrap();
    let route_key = format!("{}::gemini::acct_cloud_791::cloud-gem-791", hub_id);

    // 2. Rename + change avatar + role + group via `PATCH /directory/bots/{routeKey}`
    let (st_patch, patch_res) = patch_json_with_caps(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&route_key)),
        &tok,
        Some("bot-group-sync-v1"),
        json!({
            "displayName": "Directory Renamed Cloud",
            "avatar": { "kind": "preset", "value": "star", "color": "mint" },
            "role": "reviewer",
            "groupId": target_group_id,
            "userEdit": true,
            "expectedConfigVersion": initial_cv
        }),
    )
    .await;
    assert_eq!(st_patch, 200, "directory patch failed: {patch_res}");
    let renamed_cv = patch_res["bot"]["configVersion"].as_u64().unwrap();
    assert!(renamed_cv > initial_cv);

    // Immediately verify BOTH `/directory/bots` and `/connectors` reflect all 4 unified fields & configVersion
    let (st_conns1, conns1) = get_json(&client, &format!("{}/connectors", api), &tok).await;
    assert_eq!(st_conns1, 200);
    let c1 = conns1["connectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["connectorId"] == conn_id)
        .unwrap();
    assert_eq!(c1["alias"], "Directory Renamed Cloud");
    assert_eq!(c1["config"]["avatar"]["value"], "star");
    assert_eq!(c1["config"]["avatar"]["color"], "mint");
    assert_eq!(c1["config"]["role"], "reviewer");
    assert_eq!(c1["config"]["groupId"], target_group_id);
    assert_eq!(c1["configVersion"].as_u64().unwrap(), renamed_cv);

    // 3. IMMEDIATELY AFTER directory rename (BEFORE any connector test), stale config save MUST hit 409 VERSION_CONFLICT
    let (st_stale, stale_err) = patch_json(
        &client,
        &format!("{}/connectors/{}/config", api, conn_id),
        &tok,
        json!({
            "expectedConfigVersion": initial_cv,
            "config": { "model": "gemini-2.5-pro" }
        }),
    )
    .await;
    assert_eq!(
        st_stale, 409,
        "stale connector config save right after directory rename must conflict: {stale_err}"
    );
    assert_eq!(stale_err["code"], "VERSION_CONFLICT");

    // 4. Run live connectivity test (`POST /connectors/{id}/test`) -> MUST NOT revert any synced metadata
    let (st_test, test_res) = post_json(
        &client,
        &format!("{}/connectors/{}/test", api, conn_id),
        &tok,
        json!({}),
    )
    .await;
    assert_eq!(st_test, 200, "connector test failed: {test_res}");
    assert_eq!(test_res["ok"], true);
    assert_eq!(test_res["modelCount"], 1);

    let (_, bots_after_test) = get_json(&client, &format!("{}/directory/bots", api), &tok).await;
    let b_after_test = bots_after_test["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == route_key)
        .unwrap();
    assert_eq!(b_after_test["displayName"], "Directory Renamed Cloud");
    assert_eq!(b_after_test["avatar"]["value"], "star");
    assert_eq!(b_after_test["avatar"]["color"], "mint");
    assert_eq!(b_after_test["role"], "reviewer");
    assert_eq!(b_after_test["groupId"], target_group_id);

    let (_, conns_after_test) = get_json(&client, &format!("{}/connectors", api), &tok).await;
    let c_after_test = conns_after_test["connectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["connectorId"] == conn_id)
        .unwrap();
    assert_eq!(c_after_test["alias"], "Directory Renamed Cloud");
    assert_eq!(c_after_test["config"]["avatar"]["value"], "star");
    assert_eq!(c_after_test["config"]["avatar"]["color"], "mint");
    assert_eq!(c_after_test["config"]["role"], "reviewer");
    assert_eq!(c_after_test["config"]["groupId"], target_group_id);
    let after_test_cv = c_after_test["configVersion"].as_u64().unwrap();

    // 5. Up-to-date connector config save (model only) preserves name, avatar, role, and groupId
    let (st_cfg, cfg_res) = patch_json(
        &client,
        &format!("{}/connectors/{}/config", api, conn_id),
        &tok,
        json!({
            "expectedConfigVersion": after_test_cv,
            "config": { "model": "gemini-2.5-pro" }
        }),
    )
    .await;
    assert_eq!(st_cfg, 200, "fresh config save failed: {cfg_res}");

    let (_, bots_after_cfg) = get_json(&client, &format!("{}/directory/bots", api), &tok).await;
    let b_after_cfg = bots_after_cfg["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == route_key)
        .unwrap();
    assert_eq!(b_after_cfg["displayName"], "Directory Renamed Cloud");
    assert_eq!(b_after_cfg["avatar"]["value"], "star");
    assert_eq!(b_after_cfg["avatar"]["color"], "mint");
    assert_eq!(b_after_cfg["role"], "reviewer");
    assert_eq!(b_after_cfg["groupId"], target_group_id);

    let (_, conns_after_cfg) = get_json(&client, &format!("{}/connectors", api), &tok).await;
    let c_after_cfg = conns_after_cfg["connectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["connectorId"] == conn_id)
        .unwrap();
    assert_eq!(c_after_cfg["alias"], "Directory Renamed Cloud");
    assert_eq!(c_after_cfg["config"]["model"], "gemini-2.5-pro");
    assert_eq!(c_after_cfg["config"]["avatar"]["value"], "star");
    assert_eq!(c_after_cfg["config"]["avatar"]["color"], "mint");
    assert_eq!(c_after_cfg["config"]["role"], "reviewer");
    assert_eq!(c_after_cfg["config"]["groupId"], target_group_id);

    server_handle.abort();
    stub_handle.abort();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn directory_vault_double_write_failure_rolls_back_atomically_across_ws_restart_and_retry() {
    let (stub_url, stub_handle) = spawn_gemini_models_stub().await;
    let master = generate_master_key_base64url();
    let hub_id = "hub-rhea791-atomic-dw";
    let backing_store = Arc::new(FaultyStorageBackend::new());
    let base_cfg = HubConfig {
        hub_id: hub_id.into(),
        bootstrap_token: "bootstrap-r791-dw-123456".into(),
        master_key_base64url: master,
        allow_loopback_connectors: true,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(base_cfg.clone(), Arc::clone(&backing_store) as Arc<dyn StorageBackend>).unwrap();
    hub.create_user(
        "dw_owner_791",
        "SynthPass!791Dw",
        Some("DW Owner"),
        Some("default"),
        Some("acct_dw_791"),
        Some("usr_dw_791"),
        Some("admin"),
    )
    .unwrap();

    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{}", addr);
    let ws_base = format!("ws://{}", addr);
    let api = format!("{}/api/hub/v1", base);
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    let client = reqwest::Client::new();
    let tok = login_device(
        &client,
        &base,
        "dw_owner_791",
        "SynthPass!791Dw",
        None,
        "DW Web",
        "web",
    )
    .await["accessToken"]
        .as_str()
        .unwrap()
        .to_string();

    // Enroll cloud bot
    let (st_enr, enrolled) = post_json(
        &client,
        &format!("{}/connectors", api),
        &tok,
        json!({
            "providerId": "gemini",
            "displayName": "Stable Original",
            "botId": "cloud-dw-791",
            "secret": { "apiKey": "AIzaSySynthAtomicDw791123456" },
            "config": {
                "baseUrl": stub_url,
                "model": "gemini-2.5-flash",
                "avatar": { "kind": "preset", "value": "hex", "color": "blue" }
            }
        }),
    )
    .await;
    assert_eq!(st_enr, 201, "enroll failed: {enrolled}");
    let conn_id = enrolled["connector"]["connectorId"]
        .as_str()
        .unwrap()
        .to_string();
    let initial_cv = enrolled["connector"]["configVersion"].as_u64().unwrap();
    let route_key = format!("{}::gemini::acct_dw_791::cloud-dw-791", hub_id);

    // Create two bot groups before opening WS so Case B2 can attempt an immediate group reorder
    // right after consecutive vault+event_log failure.
    let (st_g1, g1_res) = post_json(
        &client,
        &format!("{}/bot-groups", api),
        &tok,
        json!({ "name": "DW Alpha Group", "sortOrder": 1 }),
    )
    .await;
    assert_eq!(st_g1, 201, "create group 1 failed: {g1_res}");
    let g1_id = g1_res["group"]["groupId"].as_str().unwrap().to_string();
    let (st_g2, g2_res) = post_json(
        &client,
        &format!("{}/bot-groups", api),
        &tok,
        json!({ "name": "DW Beta Group", "sortOrder": 2 }),
    )
    .await;
    assert_eq!(st_g2, 201, "create group 2 failed: {g2_res}");
    let g2_id = g2_res["group"]["groupId"].as_str().unwrap().to_string();

    let mut ws_web = open_ws(&client, &base, &ws_base, &tok).await;

    let patch_body = json!({
        "displayName": "Should Rollback",
        "avatar": { "kind": "preset", "value": "star", "color": "mint" },
        "role": "auditor",
        "userEdit": true,
        "expectedConfigVersion": initial_cv
    });

    // Case A: First write (`save_connectors_vault`) fails -> 500, zero memory mutation, zero WS broadcast, restart clean
    backing_store
        .fail_vault_saves_remaining
        .store(1, Ordering::SeqCst);
    let (st_fail1, _) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&route_key)),
        &tok,
        patch_body.clone(),
    )
    .await;
    assert_eq!(st_fail1, 500, "vault write failure must return 500");
    assert_ws_barrier_clean(&mut ws_web, "WS must stay silent on vault persist failure").await;

    let (_, bots_a) = get_json(&client, &format!("{}/directory/bots", api), &tok).await;
    let b_a = bots_a["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == route_key)
        .unwrap();
    assert_eq!(b_a["displayName"], "Stable Original");
    assert_eq!(b_a["avatar"]["value"], "hex");
    assert_eq!(b_a["configVersion"].as_u64().unwrap(), initial_cv);

    let (_, conns_a) = get_json(&client, &format!("{}/connectors", api), &tok).await;
    let c_a = conns_a["connectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["connectorId"] == conn_id)
        .unwrap();
    assert_eq!(c_a["alias"], "Stable Original");
    assert_eq!(c_a["configVersion"].as_u64().unwrap(), initial_cv);

    // Case B: First write (`save_connectors_vault`) succeeds, SECOND write (`save_event_log`) fails ->
    // 500, memory rolled back, compensating vault rollback on storage, zero WS broadcast, restart consistent!
    // Fill the retention ring so a staged PATCH actually evicts a prefix.
    let original = {
        let mut inner = hub.inner.write().unwrap();
        let log = &mut inner.event_log;
        let original = log.clone();
        let mut event = log.config_events.last().unwrap().clone();
        while log.config_events.len() < 2048 {
            log.config_seq += 1;
            event.config_seq = log.config_seq;
            event.event_id = format!("retention-{}", log.config_seq);
            log.config_events.push(event.clone());
        }
        original
    };
    let full = serde_json::to_value(&hub.inner.read().unwrap().event_log).unwrap();
    let vault_saves_before_b = backing_store.vault_save_count.load(Ordering::SeqCst);
    backing_store
        .fail_event_log_saves_remaining
        .store(1, Ordering::SeqCst);
    let (st_fail2, _) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&route_key)),
        &tok,
        patch_body.clone(),
    )
    .await;
    assert_eq!(st_fail2, 500, "event_log write failure must return 500");
    {
        let mut inner = hub.inner.write().unwrap();
        assert_eq!(serde_json::to_value(&inner.event_log).unwrap(), full);
        inner.event_log = original;
    }
    assert_eq!(
        backing_store.vault_save_count.load(Ordering::SeqCst),
        vault_saves_before_b + 2,
        "expected 1 forward vault save + 1 compensating rollback vault save"
    );
    assert_ws_barrier_clean(
        &mut ws_web,
        "WS must stay silent on event_log persist failure",
    )
    .await;

    let (_, bots_b) = get_json(&client, &format!("{}/directory/bots", api), &tok).await;
    let b_b = bots_b["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == route_key)
        .unwrap();
    assert_eq!(b_b["displayName"], "Stable Original");
    assert_eq!(b_b["configVersion"].as_u64().unwrap(), initial_cv);

    let (_, conns_b) = get_json(&client, &format!("{}/connectors", api), &tok).await;
    let c_b = conns_b["connectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["connectorId"] == conn_id)
        .unwrap();
    assert_eq!(c_b["alias"], "Stable Original");
    assert_eq!(c_b["configVersion"].as_u64().unwrap(), initial_cv);

    // Restart simulation after Case B: reloaded Hub from backing_store MUST show pre-change state on BOTH vault & directory
    {
        let restarted = HubEngine::new(base_cfg.clone(), Arc::clone(&backing_store) as Arc<dyn StorageBackend>).unwrap();
        let inner = restarted.inner.read().unwrap();
        let rec = inner.vault.records.get(&conn_id).unwrap();
        assert_eq!(rec.alias, "Stable Original");
        assert_eq!(rec.config.avatar.as_ref().unwrap().value, "hex");
        assert_eq!(rec.config_version, initial_cv);
        let dir_bot = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.route_key == route_key)
            .unwrap();
        assert_eq!(dir_bot.display_name, "Stable Original");
        assert_eq!(dir_bot.config_version, initial_cv);
    }

    // Case B2 (P1-2 consecutive failure): Vault write succeeds -> EventLog fails -> compensating
    // Vault rollback ALSO fails -> Hub MUST fail-closed on ordinary config writes (bot-group reorder),
    // reads, and startup until storage recovers, and startup reconciliation MUST compare against
    // per-Bot `dir_bot.config_version` (immune to global `event_log.config_seq` advances)!
    let seq_before_b2 = hub.inner.read().unwrap().event_log.config_seq;
    backing_store
        .fail_event_log_saves_remaining
        .store(1, Ordering::SeqCst);
    backing_store
        .arm_vault_fails_on_next_event_log_fail
        .store(5, Ordering::SeqCst);
    let (st_fail_consec, _) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&route_key)),
        &tok,
        patch_body.clone(),
    )
    .await;
    assert_eq!(
        st_fail_consec, 500,
        "consecutive event_log + compensating vault failure must return 500"
    );
    assert!(
        hub.inner
            .read()
            .unwrap()
            .pending_compensation
            .vault_rollback_pending,
        "failed compensating vault rollback must set vault_rollback_pending"
    );

    // Immediately attempt an unrelated config write (`PATCH /bot-groups` reorder) while pending ->
    // MUST fail closed (500) and MUST NOT advance global `config_seq`!
    let (st_fc_reorder, _) = patch_json(
        &client,
        &format!("{}/bot-groups", api),
        &tok,
        json!({
            "orders": [
                { "groupId": g1_id, "sortOrder": 2 },
                { "groupId": g2_id, "sortOrder": 1 }
            ]
        }),
    )
    .await;
    assert_eq!(
        st_fc_reorder, 500,
        "bot-group reorder must fail closed while vault compensation is pending"
    );
    assert_eq!(
        hub.inner.read().unwrap().event_log.config_seq,
        seq_before_b2,
        "blocked bot-group reorder must not advance global event_log.config_seq"
    );
    assert_ws_barrier_clean(
        &mut ws_web,
        "WS must stay silent on consecutive vault failure and blocked group reorder",
    )
    .await;

    // While storage is still failing (3 vault failures left): reads MUST fail closed (500)
    let (st_fc_conn, _) = get_json(&client, &format!("{}/connectors", api), &tok).await;
    assert_eq!(
        st_fc_conn, 500,
        "GET /connectors must fail closed while vault compensation is pending"
    );
    let (st_fc_dir, _) = get_json(&client, &format!("{}/directory/bots", api), &tok).await;
    assert_eq!(
        st_fc_dir, 500,
        "GET /directory/bots must fail closed while vault compensation is pending"
    );
    // Restart while storage is still failing (1 vault failure left) MUST fail closed instead of serving split-brain
    assert!(
        HubEngine::new(
            base_cfg.clone(),
            Arc::clone(&backing_store) as Arc<dyn StorageBackend>
        )
        .is_err(),
        "restart must fail closed if split-brain vault reconciliation write fails"
    );

    // Defense-in-depth proof: even if global `event_log.config_seq` on disk is higher than the
    // uncommitted vault `config_version`, startup reconciliation compares per-Bot `dir_bot.config_version`
    // and STILL restores Vault back to pre-change Directory metadata & version!
    {
        let mut disk_ev = backing_store.load_event_log().unwrap().unwrap();
        disk_ev.config_seq += 10;
        backing_store.save_event_log(&disk_ev).unwrap();
    }

    // Storage has now recovered (0 failures remaining): restart reconciles disk Vault back to pre-change Directory
    {
        let restarted = HubEngine::new(
            base_cfg.clone(),
            Arc::clone(&backing_store) as Arc<dyn StorageBackend>,
        )
        .expect("restart must succeed and reconcile split-brain vault once storage recovers");
        let inner = restarted.inner.read().unwrap();
        let rec = inner.vault.records.get(&conn_id).unwrap();
        assert_eq!(rec.alias, "Stable Original");
        assert_eq!(rec.config.avatar.as_ref().unwrap().value, "hex");
        assert_eq!(rec.config_version, initial_cv);
        let dir_bot = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.route_key == route_key)
            .unwrap();
        assert_eq!(dir_bot.display_name, "Stable Original");
        assert_eq!(dir_bot.config_version, initial_cv);
    }

    // Live hub self-heals pending flag on next read and serves consistent pre-change state
    let (st_rec_conn, conns_rec) = get_json(&client, &format!("{}/connectors", api), &tok).await;
    assert_eq!(st_rec_conn, 200, "live hub must self-heal after storage recovers: {conns_rec}");
    let c_rec = conns_rec["connectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["connectorId"] == conn_id)
        .unwrap();
    assert_eq!(c_rec["alias"], "Stable Original");
    assert_eq!(c_rec["configVersion"].as_u64().unwrap(), initial_cv);

    // Case C: Retry same request after storage recovers -> 200, broadcasts `bot.updated`, restart consistent!
    let (st_retry, retry_res) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&route_key)),
        &tok,
        patch_body,
    )
    .await;
    assert_eq!(st_retry, 200, "retry after recovery must succeed: {retry_res}");
    let final_cv = retry_res["bot"]["configVersion"].as_u64().unwrap();
    assert!(final_cv > initial_cv);

    let ws_updated = next_json_frame(&mut ws_web).await;
    assert_eq!(ws_updated["event"]["type"], "bot.updated");
    assert_eq!(ws_updated["event"]["payload"]["displayName"], "Should Rollback");
    assert_eq!(ws_updated["event"]["payload"]["avatar"]["value"], "star");

    // Restart simulation after Case C: BOTH vault and directory match the committed edit
    {
        let restarted = HubEngine::new(base_cfg, Arc::clone(&backing_store) as Arc<dyn StorageBackend>).unwrap();
        let inner = restarted.inner.read().unwrap();
        let rec = inner.vault.records.get(&conn_id).unwrap();
        assert_eq!(rec.alias, "Should Rollback");
        assert_eq!(rec.config.avatar.as_ref().unwrap().value, "star");
        assert_eq!(rec.config.role.as_deref(), Some("auditor"));
        assert_eq!(rec.config_version, final_cv);
        let dir_bot = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.route_key == route_key)
            .unwrap();
        assert_eq!(dir_bot.display_name, "Should Rollback");
        assert_eq!(dir_bot.config_version, final_cv);
    }

    server_handle.abort();
    stub_handle.abort();
}

#[tokio::test]
async fn group_creation_persist_failure_rolls_back_and_idempotent_retry_broadcasts() {
    let master = generate_master_key_base64url();
    let hub_id = "hub-rhea791-grp-retry";
    let backing_store = Arc::new(FaultyStorageBackend::new());
    let base_cfg = HubConfig {
        hub_id: hub_id.into(),
        bootstrap_token: "bootstrap-r791-retry-123456".into(),
        master_key_base64url: master,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(base_cfg.clone(), Arc::clone(&backing_store) as Arc<dyn StorageBackend>).unwrap();
    hub.create_user(
        "retry_owner_791",
        "SynthPass!791Retry",
        Some("Retry Owner"),
        Some("default"),
        Some("acct_retry_791"),
        Some("usr_retry_791"),
        Some("admin"),
    )
    .unwrap();

    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{}", addr);
    let ws_base = format!("ws://{}", addr);
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    let client = reqwest::Client::new();
    let tok_mac = login_device(
        &client,
        &base,
        "retry_owner_791",
        "SynthPass!791Retry",
        None,
        "Retry Mac",
        "mac",
    )
    .await["accessToken"]
        .as_str()
        .unwrap()
        .to_string();
    let tok_web = login_device(
        &client,
        &base,
        "retry_owner_791",
        "SynthPass!791Retry",
        None,
        "Retry Web",
        "web",
    )
    .await["accessToken"]
        .as_str()
        .unwrap()
        .to_string();

    let mut ws_web = open_ws(&client, &base, &ws_base, &tok_web).await;

    let payload = json!({
        "kind": "group",
        "title": "Retry Resilient Group",
        "idempotencyKey": "idem_retry_persist_791",
        "participants": []
    });

    // 1. Single failure: `save_security_state` succeeds, `save_event_log` fails -> compensating
    // `save_security_state` rollback succeeds, 500, zero WS frame, zero uncommitted conversation
    let sec_saves_before_step1 = backing_store.security_save_count.load(Ordering::SeqCst);
    backing_store
        .fail_event_log_saves_remaining
        .store(1, Ordering::SeqCst);
    let (st1, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_mac,
        payload.clone(),
    )
    .await;
    assert_eq!(st1, 500);
    // Read-only auth + integrated replay + forward idempotency + compensating rollback = +3
    assert_eq!(
        backing_store.security_save_count.load(Ordering::SeqCst),
        sec_saves_before_step1 + 3,
        "expected replay + forward idempotency + compensating rollback security_state saves"
    );
    assert_ws_barrier_clean(&mut ws_web, "no WS on create event_log failure").await;

    // 2. Consecutive failure (P1-2): `save_security_state` succeeds -> `save_event_log` fails ->
    // compensating `save_security_state` ALSO fails -> fail-closed on reads & startup until storage recovers!
    backing_store
        .fail_event_log_saves_remaining
        .store(1, Ordering::SeqCst);
    backing_store
        .arm_security_fails_on_next_event_log_fail
        .store(4, Ordering::SeqCst);
    let (st2, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_mac,
        payload.clone(),
    )
    .await;
    assert_eq!(st2, 500);
    assert!(
        hub.inner
            .read()
            .unwrap()
            .pending_compensation
            .security_state_rollback_pending,
        "failed compensating rollback must leave detectable pending_compensation flag"
    );
    assert_ws_barrier_clean(&mut ws_web, "no WS on consecutive security_state compensation failure")
        .await;

    // While storage is still failing (3 security_state failures left):
    // direct barrier, HTTP reads, and restart MUST all fail closed!
    assert!(
        hub.ensure_storage_consistent().is_err(),
        "ensure_storage_consistent must fail closed while compensating security_state write fails"
    );
    let (st_fc_prev, _) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/previews", base),
        &tok_web,
    )
    .await;
    assert_eq!(
        st_fc_prev, 500,
        "GET /conversations/previews must fail closed while security_state compensation is pending"
    );
    // Restart while storage is still failing (1 failure left) MUST fail closed instead of keeping dangling idempotency
    assert!(
        HubEngine::new(
            base_cfg.clone(),
            Arc::clone(&backing_store) as Arc<dyn StorageBackend>
        )
        .is_err(),
        "restart must fail closed if dangling createConversation idempotency pruning fails to persist"
    );

    // Storage has now recovered (0 failures left): restart prunes dangling idempotency & has ZERO phantom group!
    {
        let restarted = HubEngine::new(
            base_cfg.clone(),
            Arc::clone(&backing_store) as Arc<dyn StorageBackend>,
        )
        .expect("restart must succeed and prune dangling idempotency once storage recovers");
        let inner = restarted.inner.read().unwrap();
        assert!(
            inner
                .event_log
                .conversations
                .iter()
                .all(|c| c.title != "Retry Resilient Group"),
            "failed group creation must not survive on storage"
        );
        assert!(
            inner
                .security_state
                .idempotency
                .iter()
                .all(|e| !e.key.ends_with("idem_retry_persist_791")),
            "dangling createConversation idempotency entry must be pruned on restart"
        );
    }

    // 3. Retry with the SAME `idempotencyKey` -> self-heals pending flag, MUST NOT hit stale ledger;
    // returns 201 deduplicated=false & broadcasts `conversation.created`!
    let (st3, ok_res) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_mac,
        payload,
    )
    .await;
    assert_eq!(st3, 201, "retry after persist rollback must create fresh: {ok_res}");
    assert_eq!(ok_res["deduplicated"], false);
    let grp_id = ok_res["data"]["conversationId"].as_str().unwrap();

    let ws_created = next_json_frame(&mut ws_web).await;
    assert_eq!(ws_created["conversationId"], grp_id);
    assert_eq!(ws_created["event"]["type"], "conversation.created");
    assert_eq!(ws_created["event"]["payload"]["title"], "Retry Resilient Group");

    // Final restart check: committed group AND idempotency entry both survive cleanly
    {
        let restarted = HubEngine::new(
            base_cfg,
            Arc::clone(&backing_store) as Arc<dyn StorageBackend>,
        )
        .unwrap();
        let inner = restarted.inner.read().unwrap();
        assert!(inner
            .event_log
            .conversations
            .iter()
            .any(|c| c.conversation_id == grp_id && c.title == "Retry Resilient Group"));
    }

    server_handle.abort();
}

#[tokio::test]
async fn direct_dm_creation_and_canonical_upgrade_persist_failure_rollback_and_retry() {
    let master = generate_master_key_base64url();
    let hub_id = "hub-rhea791-dm-retry";
    let backing_store = Arc::new(FaultyStorageBackend::new());
    let base_cfg = HubConfig {
        hub_id: hub_id.into(),
        bootstrap_token: "bootstrap-r791-dm-123456".into(),
        master_key_base64url: master,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(
        base_cfg.clone(),
        Arc::clone(&backing_store) as Arc<dyn StorageBackend>,
    )
    .unwrap();
    hub.create_user(
        "dm_owner_791",
        "SynthPass!791Dm",
        Some("DM Owner"),
        Some("default"),
        Some("acct_dm_791"),
        Some("usr_dm_791"),
        Some("admin"),
    )
    .unwrap();

    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{}", addr);
    let ws_base = format!("ws://{}", addr);
    let api = format!("{}/api/hub/v1", base);
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    let client = reqwest::Client::new();
    let tok_mac = login_device(
        &client,
        &base,
        "dm_owner_791",
        "SynthPass!791Dm",
        None,
        "DM Mac",
        "mac",
    )
    .await["accessToken"]
        .as_str()
        .unwrap()
        .to_string();
    let tok_web = login_device(
        &client,
        &base,
        "dm_owner_791",
        "SynthPass!791Dm",
        None,
        "DM Web",
        "web",
    )
    .await["accessToken"]
        .as_str()
        .unwrap()
        .to_string();

    // Register two owner_only local bots: one for new canonical DM creation, one for existing DM upgrade
    let (st_reg, reg_res) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &tok_mac,
        json!({
            "bots": [
                {
                    "botId": "dm-create-bot-791",
                    "displayName": "DM Create Bot",
                    "providerId": "grok",
                    "locality": "desktop_local_node",
                    "executionNodeId": "node-dm-791",
                    "visibilityScope": "owner_only",
                    "connectorState": "ready"
                },
                {
                    "botId": "dm-upgrade-bot-791",
                    "displayName": "DM Upgrade Bot",
                    "providerId": "grok",
                    "locality": "desktop_local_node",
                    "executionNodeId": "node-dm-791",
                    "visibilityScope": "owner_only",
                    "connectorState": "ready"
                }
            ]
        }),
    )
    .await;
    assert_eq!(st_reg, 201, "{reg_res}");
    let bots = reg_res["bots"].as_array().unwrap();
    let create_rk = bots
        .iter()
        .find(|b| b["route"]["botId"] == "dm-create-bot-791")
        .unwrap()["routeKey"]
        .as_str()
        .unwrap()
        .to_string();
    let upgrade_bot = bots
        .iter()
        .find(|b| b["route"]["botId"] == "dm-upgrade-bot-791")
        .unwrap();
    let upgrade_rk = upgrade_bot["routeKey"].as_str().unwrap().to_string();
    let upgrade_route = upgrade_bot["route"].clone();

    let mut ws_web = open_ws(&client, &base, &ws_base, &tok_web).await;

    // --- Subcase A: New canonical DM persist failure -> rollback, zero WS frame, retry creates & broadcasts ---
    backing_store
        .fail_event_log_saves_remaining
        .store(1, Ordering::SeqCst);
    let (st_dm_fail, _) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_mac,
        json!({ "targetRouteKey": create_rk }),
    )
    .await;
    assert_eq!(st_dm_fail, 500);
    assert_ws_barrier_clean(&mut ws_web, "no WS on failed new canonical DM persist").await;

    let (st_dm_ok, dm_ok) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_mac,
        json!({ "targetRouteKey": create_rk }),
    )
    .await;
    assert_eq!(st_dm_ok, 201, "retry new canonical DM must succeed: {dm_ok}");
    assert_eq!(dm_ok["created"], true);
    let created_dm_id = dm_ok["conversation"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();
    let ws_dm = next_json_frame(&mut ws_web).await;
    assert_eq!(ws_dm["conversationId"], created_dm_id);
    assert_eq!(ws_dm["event"]["type"], "conversation.created");

    // --- Subcase B: Existing non-canonical DM upgrade persist failure -> restores `direct_dm_canonical = false`,
    // so retry actually persists `direct_dm_canonical = true` to storage (verified across restart)! ---
    let (st_leg, leg_res) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_mac,
        json!({
            "kind": "dm",
            "title": "Legacy DM To Upgrade",
            "participants": [
                {
                    "participantId": upgrade_rk,
                    "kind": "bot",
                    "role": "bot",
                    "displayName": "DM Upgrade Bot",
                    "route": upgrade_route
                }
            ]
        }),
    )
    .await;
    assert_eq!(st_leg, 201, "legacy DM create failed: {leg_res}");
    let legacy_dm_id = leg_res["data"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(leg_res["data"]["directDmCanonical"], false);
    let ws_leg = next_json_frame(&mut ws_web).await;
    assert_eq!(ws_leg["conversationId"], legacy_dm_id);
    assert_eq!(ws_leg["event"]["type"], "conversation.created");

    // Inject persist failure during canonical upgrade
    backing_store
        .fail_event_log_saves_remaining
        .store(1, Ordering::SeqCst);
    let (st_upg_fail, _) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_mac,
        json!({ "targetRouteKey": upgrade_rk }),
    )
    .await;
    assert_eq!(st_upg_fail, 500, "canonical upgrade persist failure must return 500");

    // Verify in-memory `direct_dm_canonical` was rolled back to `false` (NOT left dirty!)
    {
        let inner = hub.inner.read().unwrap();
        let conv = inner
            .event_log
            .conversations
            .iter()
            .find(|c| c.conversation_id == legacy_dm_id)
            .unwrap();
        assert!(
            !conv.direct_dm_canonical,
            "failed canonical upgrade must restore direct_dm_canonical=false in memory"
        );
    }

    // Retry after storage recovers -> MUST actually persist (`event_log_save_count` +1) and survive restart!
    let ev_saves_before_retry = backing_store.event_log_save_count.load(Ordering::SeqCst);
    let (st_upg_ok, upg_ok) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_mac,
        json!({ "targetRouteKey": upgrade_rk }),
    )
    .await;
    assert_eq!(st_upg_ok, 200, "canonical upgrade retry must succeed: {upg_ok}");
    assert_eq!(upg_ok["created"], false);
    assert_eq!(upg_ok["conversation"]["conversationId"], legacy_dm_id);
    assert_eq!(upg_ok["conversation"]["directDmCanonical"], true);
    assert_eq!(
        backing_store.event_log_save_count.load(Ordering::SeqCst),
        ev_saves_before_retry + 1,
        "retry after rolled-back canonical upgrade must actually persist to event_log"
    );

    // Restart check: upgraded `direct_dm_canonical = true` is durably persisted on storage
    {
        let restarted = HubEngine::new(
            base_cfg,
            Arc::clone(&backing_store) as Arc<dyn StorageBackend>,
        )
        .unwrap();
        let inner = restarted.inner.read().unwrap();
        let conv = inner
            .event_log
            .conversations
            .iter()
            .find(|c| c.conversation_id == legacy_dm_id)
            .unwrap();
        assert!(
            conv.direct_dm_canonical,
            "restarted hub must observe persisted direct_dm_canonical=true"
        );
    }

    server_handle.abort();
}
