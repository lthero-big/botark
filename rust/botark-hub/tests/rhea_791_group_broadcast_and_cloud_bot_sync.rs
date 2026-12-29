//! RHEA-791 backend integration & negative security regression tests:
//! 1. Group creation (`POST /api/hub/v1/conversations`) broadcasts `conversation.created`
//!    immediately after durable persistence to unsubscribed active participants on the same
//!    account, while preserving cross-account / cross-tenant / non-member / revoked-device
//!    isolation, idempotency dedup, and `inbox` + `dm|group` surface scoping.
//! 2. Group creation enforces fail-closed human participant account resolution (omitted or
//!    spoofed `accountId`) and the same `authorize_bot_target_locked` + `owner_only` gate
//!    as `add_participant`.
//! 3. `cloud_bot` rename and avatar edits via `PATCH /api/hub/v1/directory/bots/{routeKey}`
//!    sync back to the backing vault connector record so subsequent connector connectivity
//!    tests and config saves never revert them, and stale config saves hit `409 VERSION_CONFLICT`.

use axum::extract::Json;
use axum::routing::get;
use axum::Router;
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::{EncryptedFileStorageBackend, InMemoryStorageBackend};
use futures_util::{SinkExt, StreamExt};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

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

async fn patch_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> (u16, Value) {
    let mut req = client.patch(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.json(&body).send().await.unwrap();
    let status = resp.status().as_u16();
    let json = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, json)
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
    assert_eq!(st, 200, "ws ticket failed: {ticket_res}");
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

    // Barrier on Web WS: next frame MUST be `config.synced` (no dup group, no delegation, no thread!)
    ws_web
        .send(Message::Text(
            json!({ "type": "config.sync", "afterConfigSeq": 999_999 })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let web_barrier = next_json_frame(&mut ws_web).await;
    assert_eq!(
        web_barrier["type"], "config.synced",
        "unexpected extra WS frame on web: {web_barrier}"
    );

    // 4. Cross-account (non-member) & cross-tenant isolation: ZERO frames received
    ws_peer
        .send(Message::Text(
            json!({ "type": "config.sync", "afterConfigSeq": 999_999 })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    assert_eq!(next_json_frame(&mut ws_peer).await["type"], "config.synced");

    ws_tenant
        .send(Message::Text(
            json!({ "type": "config.sync", "afterConfigSeq": 999_999 })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    assert_eq!(
        next_json_frame(&mut ws_tenant).await["type"],
        "config.synced"
    );

    // Revoked device socket must be closed / never deliver `conversation.created`
    let revoked_next = tokio::time::timeout(
        std::time::Duration::from_millis(300),
        ws_revoked.next(),
    )
    .await;
    if let Ok(Some(Ok(Message::Text(txt)))) = revoked_next {
        panic!("revoked device must never receive conversation.created: {txt}");
    }

    server_handle.abort();
}

#[tokio::test]
async fn group_creation_enforces_fail_closed_human_and_bot_participant_acl() {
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

    // Disable/revoke second bot
    let (st_rev, rev_bot_res) = delete_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&disabled_rk)),
        &owner_tok,
    )
    .await;
    assert_eq!(st_rev, 200, "{rev_bot_res}");

    // Isolated account enrolls a cloud bot (visibilityScope = None, belongs to acct_acl_iso)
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

    // Neg 1: Cross-account human OMITTING `accountId` + owner_only bot -> MUST fail closed 403 ISOLATED_ACCOUNT_DENIED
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

    // Neg 2: Cross-account human with SPOOFED caller `accountId` + owner_only bot -> MUST fail closed 403 ISOLATED_ACCOUNT_DENIED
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

    // Neg 3: Unknown external human omitting `accountId` + owner_only bot -> MUST fail closed 403 ISOLATED_ACCOUNT_DENIED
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

    // Neg 4: Disabled/revoked bot -> MUST fail closed 403 COLLAB_PERMISSION_REVOKED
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

    // Neg 5: Unauthorized cross-account cloud bot (isolated account) -> MUST fail closed 403 ISOLATED_ACCOUNT_DENIED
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

    // Positive: Owner's own personal group (caller human omitting accountId + own owner_only bot) -> 201
    let (st_ok, ok_res) = post_json(
        &client,
        &format!("{}/conversations", api),
        &owner_tok,
        json!({
            "kind": "group",
            "title": "Owner Personal Group With OwnerOnly Bot",
            "participants": [
                { "participantId": "usr_acl_owner", "kind": "human", "role": "owner", "displayName": "ACL Owner" },
                { "participantId": owner_only_rk, "kind": "bot", "role": "bot", "displayName": "Private Local Bot", "route": owner_only_route }
            ]
        }),
    )
    .await;
    assert_eq!(st_ok, 201, "owner personal group must succeed: {ok_res}");

    server_handle.abort();
    stub_handle.abort();
}

#[tokio::test]
async fn cloud_bot_directory_rename_and_avatar_survive_connector_test_and_config_update() {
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

    // 1. Enroll cloud Gemini connector with initial name + preset avatar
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

    // 2. Rename & change avatar via `PATCH /directory/bots/{routeKey}` (same path Android M2 uses)
    let (st_patch, patch_res) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&route_key)),
        &tok,
        json!({
            "displayName": "Directory Renamed Cloud",
            "avatar": { "kind": "preset", "value": "star", "color": "mint" },
            "userEdit": true,
            "expectedConfigVersion": initial_cv
        }),
    )
    .await;
    assert_eq!(st_patch, 200, "directory patch failed: {patch_res}");
    let renamed_cv = patch_res["bot"]["configVersion"].as_u64().unwrap();
    assert!(renamed_cv > initial_cv);

    // Immediately verify BOTH `/directory/bots` and `/connectors` reflect the unified name, avatar & configVersion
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
    assert_eq!(c1["configVersion"].as_u64().unwrap(), renamed_cv);

    // 3. Run live connectivity test (`POST /connectors/{id}/test`) -> MUST NOT revert directory name or avatar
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
    let after_test_cv = c_after_test["configVersion"].as_u64().unwrap();

    // 4. Stale connector config save using pre-rename `initial_cv` MUST fail with 409 VERSION_CONFLICT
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
    assert_eq!(st_stale, 409, "stale config save must conflict: {stale_err}");
    assert_eq!(stale_err["code"], "VERSION_CONFLICT");

    // 5. Up-to-date connector config save (model only, no alias/avatar) preserves directory rename & avatar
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

    server_handle.abort();
    stub_handle.abort();
    let _ = fs::remove_dir_all(&dir);
}
