//! RHEA-745 Stage 1 / RHEA-750 Synthetic Regression & Security Suite:
//! - Unified 4-tuple Bot directory registration, deduplication, same-name disambiguation,
//!   and four-entry source consistency (`/directory/bots`, `/directory/bots/availability`,
//!   `/workspace/contacts`, `/friends/discover`)
//! - Owner-only local Bot zero-leakage & minimal metadata / secret / cookie upload rejection
//! - Atomic revocation (`DELETE /directory/bots/{route_key}`, `POST .../revoke`, `PATCH enabled=false`,
//!   `isolated_account` switch, `exposedBotKeys` removal) with node pruning, lease cancellation,
//!   WS broadcasts, and private DM preservation
//! - Hybrid cloud + local group chat heterogeneous dispatch & `@mention` pull-only Local Relay
//!   (`jobKind = "group_chat_relay"`, `isolatedSessionMode = "fresh_session"`, `includesFullHistory = false`)
//!   with real message write-back, session collision rejection, anti-forgery, node offline / heartbeat
//!   timeout fail-closed degradation, and Dot/Calpico closed-platform `TARGET_NO_ISOLATED_SESSION` gate.
//!
//! 100% synthetic actors, nodes, conversations, and vectors from
//! `docs/architecture/rhea-745-test-vectors.json` (zero real user data, zero real secrets).

use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::BotConversationCursor;
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::InMemoryStorageBackend;
use futures_util::{SinkExt, StreamExt};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

fn vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../docs/architecture/rhea-745-test-vectors.json"
    ))
    .expect("rhea-745-test-vectors.json must be valid JSON")
}

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r750_{}", random_hex(8))),
    ]
}

fn encode_route_key(rk: &str) -> String {
    utf8_percent_encode(rk, NON_ALPHANUMERIC).to_string()
}

async fn start_synth_hub(hub_id: &str) -> (String, String, Arc<HubEngine>, tokio::task::JoinHandle<()>) {
    let storage = Arc::new(InMemoryStorageBackend::new());
    let cfg = HubConfig {
        hub_id: hub_id.to_string(),
        bootstrap_token: format!("synth-bootstrap-{}", random_hex(12)),
        master_key_base64url: generate_master_key_base64url(),
        build_commit: "rhea750-synth".to_string(),
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, storage).unwrap();
    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{}", addr);
    let ws_base = format!("ws://{}", addr);
    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (base, ws_base, hub, handle)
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
    let json_body = resp.json::<Value>().await.unwrap_or(json!({}));
    (status, json_body)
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
    let json_body = resp.json::<Value>().await.unwrap_or(json!({}));
    (status, json_body)
}

async fn delete_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let mut req = client.delete(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status().as_u16();
    let json_body = resp.json::<Value>().await.unwrap_or(json!({}));
    (status, json_body)
}

async fn get_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let resp = client.get(url).bearer_auth(token).send().await.unwrap();
    let status = resp.status().as_u16();
    let json_body = resp.json::<Value>().await.unwrap_or(json!({}));
    (status, json_body)
}

async fn login_device_with_tenant(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    device_name: &str,
    tenant_id: Option<&str>,
) -> (String, String) {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let mut payload = json!({
        "username": username,
        "password": password,
        "deviceName": device_name,
        "platform": "mac"
    });
    if let Some(tid) = tenant_id {
        payload["tenantId"] = json!(tid);
    }
    let resp = req.json(&payload).send().await.unwrap();
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap();
    assert_eq!(status, 200, "login failed for {}: {}", username, body);
    (
        body["accessToken"].as_str().unwrap().to_string(),
        body["device"]["deviceId"].as_str().unwrap().to_string(),
    )
}

async fn login_device(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    device_name: &str,
) -> (String, String) {
    login_device_with_tenant(client, base, username, password, device_name, None).await
}

async fn connect_ws(
    client: &reqwest::Client,
    base: &str,
    ws_base: &str,
    token: &str,
    subscribe_conv_id: Option<&str>,
) -> tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
> {
    let (st, t_body) = post_json(
        client,
        &format!("{}/api/hub/v1/ws/tickets", base),
        token,
        json!({}),
    )
    .await;
    assert_eq!(st, 201, "ws ticket failed: {}", t_body);
    let ticket = t_body["ticket"].as_str().unwrap();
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
    let ready_msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let ready: Value = match ready_msg {
        Message::Text(t) => serde_json::from_str(&t).unwrap(),
        other => panic!("expected ws.ready text frame, got {:?}", other),
    };
    assert_eq!(ready["type"], "ws.ready");

    if let Some(cid) = subscribe_conv_id {
        ws.send(Message::Text(
            json!({ "type": "subscribe", "conversationId": cid })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        loop {
            let m = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if let Message::Text(t) = m {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "subscribed" {
                    break;
                }
            }
        }
    }
    ws
}

async fn drain_ws_frames(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    wait_ms: u64,
) -> Vec<Value> {
    let mut frames = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(wait_ms);
    while tokio::time::Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(rem, ws.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(&t) {
                    frames.push(v);
                }
            }
            _ => break,
        }
    }
    frames
}

#[test]
fn test_vectors_schema_and_privacy_attestation() {
    let v = vectors();
    assert_eq!(v["schemaVersion"], "rhea-745-test-vectors/v1");
    assert_eq!(v["contractId"], "rhea-745-local-bot-directory-relay/v1");
    assert_eq!(v["architectureMode"], "rust_first");
    assert_eq!(v["privacyAttestation"]["syntheticOnly"], true);
    assert_eq!(v["privacyAttestation"]["containsRealUserData"], false);
    assert_eq!(v["privacyAttestation"]["containsRealSecrets"], false);
    assert_eq!(v["privacyAttestation"]["containsUserScreenshots"], false);
    assert_eq!(v["privacyAttestation"]["containsRealPrivateHistory"], false);
    assert!(v["positiveVectors"].as_array().unwrap().len() >= 8);
    assert!(v["negativeVectors"].as_array().unwrap().len() >= 12);
}

async fn setup_real_shared_workspace(
    client: &reqwest::Client,
    api: &str,
    tok_owner: &str,
    owner_alias: &str,
    tok_peer: &str,
    peer_alias: &str,
) -> String {
    let (st, ws_resp) = post_json(
        client,
        &format!("{}/workspaces", api),
        tok_owner,
        json!({
            "name": "RHEA-750 Synth Shared Workspace",
            "activate": true,
            "accountAlias": owner_alias
        }),
    )
    .await;
    assert_eq!(st, 201, "create workspace failed: {ws_resp}");
    let ws_id = ws_resp["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    let (st, inv_resp) = post_json(
        client,
        &format!("{}/workspaces/{}/invites", api, ws_id),
        tok_owner,
        json!({ "singleUseCode": true }),
    )
    .await;
    assert_eq!(st, 201, "create invite failed: {inv_resp}");
    let inv_id = inv_resp["invite"]["inviteId"].as_str().unwrap();
    let inv_code = inv_resp["inviteCode"].as_str().unwrap();

    let (st, acc_resp) = post_json(
        client,
        &format!("{}/workspaces/invites/{}/accept", api, inv_id),
        tok_peer,
        json!({
            "inviteCode": inv_code,
            "activate": true,
            "accountAlias": peer_alias
        }),
    )
    .await;
    assert_eq!(st, 200, "accept invite failed: {acc_resp}");
    ws_id
}

#[tokio::test]
async fn test_directory_registration_dedup_disambiguation_owner_only_isolation_and_secret_rejection() {
    let v = vectors();
    let hub_id = v["syntheticActors"]["hubId"].as_str().unwrap();
    let ws_other = v["syntheticActors"]["workspaceOther"].as_str().unwrap();

    let (base, _ws_base, hub, handle) = start_synth_hub(hub_id).await;
    hub.create_user(
        "synth_owner",
        "OwnerPass!1234",
        Some("OwnerLab"),
        Some("default"),
        Some("acct_synth_owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "synth_peer",
        "PeerPass!1234",
        Some("PeerLab"),
        Some("default"),
        Some("acct_synth_peer"),
        None,
        Some("member"),
    )
    .unwrap();
    hub.create_user(
        "synth_iso",
        "IsoPass!12345",
        Some("IsolatedLab"),
        Some("default"),
        Some("acct_synth_iso"),
        None,
        Some("member"),
    )
    .unwrap();
    hub.create_user(
        "synth_other_tenant",
        "TenantPass!12",
        Some("OtherTenantLab"),
        Some("tenant-other-synth"),
        Some("acct_synth_other_tenant"),
        None,
        Some("owner"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_owner, _) = login_device(&client, &base, "synth_owner", "OwnerPass!1234", "OwnerMac").await;
    let (tok_peer, _) = login_device(&client, &base, "synth_peer", "PeerPass!1234", "PeerMac").await;
    let (tok_iso, _) = login_device(&client, &base, "synth_iso", "IsoPass!12345", "IsoMac").await;
    let (tok_tenant2, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_other_tenant",
        "TenantPass!12",
        "Tenant2Mac",
        Some("tenant-other-synth"),
    )
    .await;
    let api = format!("{}/api/hub/v1", base);

    // Create a real shared workspace for owner + invite/accept peer; keep iso in isolated_account
    let ws_shared_owned =
        setup_real_shared_workspace(&client, &api, &tok_owner, "OwnerLab", &tok_peer, "PeerLab")
            .await;
    let ws_shared = ws_shared_owned.as_str();

    // neg_02: isolated_account cannot register a bot with visibilityScope="shared_workspace"
    let (st, body) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &tok_iso,
        json!({
            "providerId": "meta-muse",
            "botId": "iso-shared-attempt",
            "displayName": "IsoSharedAttempt",
            "locality": "desktop_local_node",
            "executionNodeId": "node-mac-iso-1",
            "visibilityScope": "shared_workspace",
            "workspaceId": ws_shared
        }),
    )
    .await;
    assert_eq!(st, 403, "{body}");
    assert_eq!(body["code"], "ISOLATED_ACCOUNT_DENIED");

    // neg_12: spoofing mismatched workspaceId fails closed with WORKSPACE_MISMATCH
    let (st, body) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &tok_owner,
        json!({
            "providerId": "meta-muse",
            "botId": "spoof-ws-bot",
            "displayName": "SpoofWs",
            "locality": "desktop_local_node",
            "executionNodeId": "node-mac-owner-1",
            "visibilityScope": "shared_workspace",
            "workspaceId": ws_other
        }),
    )
    .await;
    assert_eq!(st, 403, "{body}");
    assert_eq!(body["code"], "WORKSPACE_MISMATCH");

    // pos_03: Register 3 same-named bots ("Architect") across cloud vs local & owner vs peer
    let rk_cloud_owner = format!("{}::gemini::acct_synth_owner::arch-cloud-1", hub_id);
    let rk_local_owner = format!("{}::gemini-web::acct_synth_owner::arch-local-1", hub_id);
    let rk_local_peer = format!("{}::gemini-web::acct_synth_peer::arch-local-peer", hub_id);
    let rk_private_owner = format!("{}::gemini-web::acct_synth_owner::private-local-only", hub_id);

    for (tok, payload) in [
        (
            &tok_owner,
            json!({
                "providerId": "gemini",
                "botId": "arch-cloud-1",
                "displayName": "Architect",
                "locality": "cloud_bot",
                "visibilityScope": "shared_workspace",
                "workspaceId": ws_shared,
                "capabilities": ["reasoning", "coding"]
            }),
        ),
        (
            &tok_owner,
            json!({
                "providerId": "gemini-web",
                "botId": "arch-local-1",
                "displayName": "Architect",
                "locality": "desktop_local_node",
                "executionNodeId": "node-mac-owner-1",
                "visibilityScope": "shared_workspace",
                "workspaceId": ws_shared,
                "connectorState": "ready",
                "capabilities": ["design", "reasoning"]
            }),
        ),
        (
            &tok_owner,
            json!({
                "providerId": "gemini-web",
                "botId": "private-local-only",
                "displayName": "OwnerSecretLocalBot",
                "locality": "desktop_local_node",
                "executionNodeId": "node-mac-owner-1",
                "visibilityScope": "owner_only",
                "connectorState": "ready",
                "capabilities": ["private_notes"]
            }),
        ),
        (
            &tok_peer,
            json!({
                "providerId": "gemini-web",
                "botId": "arch-local-peer",
                "displayName": "Architect",
                "locality": "desktop_local_node",
                "executionNodeId": "node-mac-peer-1",
                "visibilityScope": "shared_workspace",
                "workspaceId": ws_shared,
                "connectorState": "ready",
                "capabilities": ["analysis"]
            }),
        ),
    ] {
        let (st, b) = post_json(&client, &format!("{}/directory/bots", api), tok, payload).await;
        assert_eq!(st, 201, "{b}");
        assert!(b["configSeq"].as_u64().unwrap_or(0) > 0);
    }

    // Re-registering identical 4-tuple deduplicates cleanly
    let (st, _) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &tok_owner,
        json!({
            "providerId": "gemini-web",
            "botId": "arch-local-1",
            "displayName": "Architect",
            "locality": "desktop_local_node",
            "executionNodeId": "node-mac-owner-1",
            "visibilityScope": "shared_workspace",
            "workspaceId": ws_shared,
            "connectorState": "ready"
        }),
    )
    .await;
    assert_eq!(st, 201);

    // Bring owner & peer nodes online (owner node exposes BOTH shared + owner_only keys)
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_owner,
            json!({
                "nodeId": "node-mac-owner-1",
                "displayName": "Synth Mac Studio A",
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": [rk_local_owner, rk_private_owner]
            }),
        )
        .await
        .0,
        200
    );
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_peer,
            json!({
                "nodeId": "node-mac-peer-1",
                "displayName": "Synth MacBook Peer",
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": [rk_local_peer]
            }),
        )
        .await
        .0,
        200
    );

    // neg_12: Peer cannot bind a bot to owner's executionNodeId or revoke owner's bot
    let (st, _) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &tok_peer,
        json!({
            "providerId": "meta-muse",
            "botId": "hijack-node",
            "displayName": "HijackNode",
            "locality": "desktop_local_node",
            "executionNodeId": "node-mac-owner-1"
        }),
    )
    .await;
    assert_eq!(st, 403);
    let (st, _) = delete_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk_local_owner)),
        &tok_peer,
    )
    .await;
    assert_eq!(st, 403);
    // Cross-tenant anti-enumeration returns 404
    let (st, _) = delete_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk_local_owner)),
        &tok_tenant2,
    )
    .await;
    assert_eq!(st, 404);

    // pos_03 + pos_04 + pos_06: Verify disambiguation, dedup & 4-entry source consistency
    let (_, owner_dir) = get_json(&client, &format!("{}/directory/bots", api), &tok_owner).await;
    let owner_bots = owner_dir["bots"].as_array().unwrap();
    let owner_arch: Vec<&Value> = owner_bots
        .iter()
        .filter(|b| b["displayName"] == "Architect")
        .collect();
    assert_eq!(owner_arch.len(), 3, "expected 3 deduplicated Architect bots");
    let labels: HashSet<&str> = owner_arch
        .iter()
        .map(|b| b["disambiguationLabel"].as_str().unwrap())
        .collect();
    assert_eq!(labels.len(), 3, "all 3 same-named bots must have distinct disambiguation labels");
    assert!(owner_bots.iter().any(|b| b["routeKey"] == rk_private_owner));

    // ?scope=shared excludes owner_only even for owner
    let (_, owner_shared_dir) =
        get_json(&client, &format!("{}/directory/bots?scope=shared", api), &tok_owner).await;
    assert!(
        !owner_shared_dir["bots"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["routeKey"] == rk_private_owner),
        "scope=shared must exclude owner_only local bot"
    );

    // Peer NEVER sees owner's owner_only local bot in ANY of the 4 endpoints OR /nodes/status!
    let (_, peer_dir) = get_json(&client, &format!("{}/directory/bots", api), &tok_peer).await;
    let peer_bots = peer_dir["bots"].as_array().unwrap();
    assert!(!peer_bots.iter().any(|b| b["routeKey"] == rk_private_owner));
    let peer_seen_local = peer_bots
        .iter()
        .find(|b| b["routeKey"] == rk_local_owner)
        .expect("peer must see owner's shared_workspace local bot");
    assert_eq!(peer_seen_local["nodeDisplayName"], "Synth Mac Studio A");
    assert_eq!(peer_seen_local["effectiveLocality"], "desktop_local_node");
    assert_eq!(peer_seen_local["onlineStatus"], "online");

    let (_, peer_av) =
        get_json(&client, &format!("{}/directory/bots/availability", api), &tok_peer).await;
    let av_bots = peer_av["bots"].as_array().unwrap();
    assert!(!av_bots.iter().any(|b| b["routeKey"] == rk_private_owner));
    let av_local = av_bots
        .iter()
        .find(|b| b["routeKey"] == rk_local_owner)
        .unwrap();
    assert_eq!(av_local["availability"]["state"], "local_online");
    assert_eq!(av_local["availability"]["nodeDisplayName"], "Synth Mac Studio A");
    assert_eq!(
        av_local["availability"]["closedPlatformCollabCapability"]["uiBadgeMode"],
        "auto_background_collab"
    );

    let (_, peer_contacts) =
        get_json(&client, &format!("{}/workspace/contacts", api), &tok_peer).await;
    let grants = peer_contacts["grants"].as_array().unwrap();
    assert!(!grants.iter().any(|g| {
        g["target"]["botId"] == "private-local-only" || g["source"]["botId"] == "private-local-only"
    }));
    assert!(grants.iter().any(|g| g["target"]["botId"] == "arch-local-1"));

    let (_, peer_discover) = get_json(
        &client,
        &format!(
            "{}/friends/discover?callerProviderId=gemini-web&callerBotId=arch-local-peer",
            api
        ),
        &tok_peer,
    )
    .await;
    let friends = peer_discover["friends"].as_array().unwrap();
    assert!(!friends.iter().any(|f| f["routeKey"] == rk_private_owner));
    let disc_local = friends
        .iter()
        .find(|f| f["routeKey"] == rk_local_owner)
        .unwrap();
    assert_eq!(disc_local["nodeDisplayName"], "Synth Mac Studio A");
    assert_eq!(disc_local["effectiveLocality"], "desktop_local_node");
    assert_eq!(disc_local["availability"]["state"], "local_online");

    let (_, peer_nodes) = get_json(&client, &format!("{}/nodes/status", api), &tok_peer).await;
    let owner_node_for_peer = peer_nodes["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["nodeId"] == "node-mac-owner-1")
        .unwrap();
    let peer_exposed = owner_node_for_peer["exposedBotKeys"].as_array().unwrap();
    assert!(peer_exposed.iter().any(|k| k == &rk_local_owner));
    assert!(
        !peer_exposed.iter().any(|k| k == &rk_private_owner),
        "owner_only routeKey must never leak through peer /nodes/status"
    );

    // neg_01: Peer dispatching owner's owner_only local bot fails closed with 403 ISOLATED_ACCOUNT_DENIED
    let (st, conv) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_peer,
        json!({
            "kind": "group",
            "title": "Synth Peer Group",
            "participants": []
        }),
    )
    .await;
    assert_eq!(st, 201);
    let conv_id = conv["data"]["conversationId"].as_str().unwrap();
    let (st, err_body) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, conv_id),
        &tok_peer,
        json!({
            "targetRoutes": [{
                "hubId": hub_id,
                "providerId": "gemini-web",
                "accountId": "acct_synth_owner",
                "botId": "private-local-only"
            }],
            "prompt": "Attempt unauthorized local bot dispatch"
        }),
    )
    .await;
    assert_eq!(st, 403, "{err_body}");
    assert_eq!(err_body["code"], "ISOLATED_ACCOUNT_DENIED");

    // neg_08: Every forbidden cookie / secret / private-history / unauthorized-directory vector is rejected
    let neg_08 = v["negativeVectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|nv| nv["id"] == "neg_08_secret_cookie_and_private_history_upload_rejected")
        .unwrap();
    for case in neg_08["syntheticCases"].as_array().unwrap() {
        let ep = case["endpoint"].as_str().unwrap();
        let url = if ep.contains("/nodes/status") {
            format!("{}/nodes/status", api)
        } else {
            format!("{}/directory/bots", api)
        };
        let (st, b) = post_json(&client, &url, &tok_owner, case["forbiddenPayload"].clone()).await;
        assert_eq!(
            st as u64,
            case["expectedStatus"].as_u64().unwrap(),
            "case {}: {}",
            case["name"],
            b
        );
        assert_eq!(
            b["code"], case["expectedCode"],
            "case {}: {}",
            case["name"],
            b
        );
    }

    // Also verify PATCH visibilityScope="owner_only" and PATCH enabled=false atomic revocation
    let (st, patched_owner_only) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk_local_owner)),
        &tok_owner,
        json!({ "visibilityScope": "owner_only" }),
    )
    .await;
    assert_eq!(st, 200, "{patched_owner_only}");
    let (_, peer_dir_narrowed) = get_json(&client, &format!("{}/directory/bots", api), &tok_peer).await;
    assert!(
        !peer_dir_narrowed["bots"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["routeKey"] == rk_local_owner),
        "PATCH visibilityScope=owner_only must immediately hide bot from peer"
    );
    let (st, patched_disabled) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk_local_owner)),
        &tok_owner,
        json!({ "enabled": false }),
    )
    .await;
    assert_eq!(st, 200, "{patched_disabled}");
    assert_eq!(patched_disabled["bot"]["enabled"], false);
    let (_, owner_nodes_after_patch) =
        get_json(&client, &format!("{}/nodes/status", api), &tok_owner).await;
    assert!(
        !owner_nodes_after_patch["nodes"][0]["exposedBotKeys"]
            .as_array()
            .unwrap()
            .iter()
            .any(|k| k == &rk_local_owner),
        "PATCH enabled=false must atomically prune exposedBotKeys on execution node"
    );

    // Also verify isolated account sees zero shared workspace bots
    let (_, iso_dir) = get_json(&client, &format!("{}/directory/bots", api), &tok_iso).await;
    assert!(!iso_dir["bots"]
        .as_array()
        .unwrap()
        .iter()
        .any(|b| b["routeKey"] == rk_cloud_owner || b["routeKey"] == rk_local_owner));

    handle.abort();
}

#[tokio::test]
async fn test_atomic_revocation_prunes_node_aborts_leases_broadcasts_ws_and_preserves_dm() {
    let v = vectors();
    let hub_id = v["syntheticActors"]["hubId"].as_str().unwrap();

    let (base, ws_base, hub, handle) = start_synth_hub(hub_id).await;
    hub.create_user(
        "synth_owner",
        "OwnerPass!1234",
        Some("OwnerLab"),
        Some("default"),
        Some("acct_synth_owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "synth_peer",
        "PeerPass!1234",
        Some("PeerLab"),
        Some("default"),
        Some("acct_synth_peer"),
        None,
        Some("member"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_owner, _) = login_device(&client, &base, "synth_owner", "OwnerPass!1234", "OwnerNode").await;
    let (tok_peer, _) = login_device(&client, &base, "synth_peer", "PeerPass!1234", "PeerClient").await;
    let api = format!("{}/api/hub/v1", base);

    let ws_shared_owned =
        setup_real_shared_workspace(&client, &api, &tok_owner, "OwnerLab", &tok_peer, "PeerLab")
            .await;
    let ws_shared = ws_shared_owned.as_str();

    let local_route = json!({
        "hubId": hub_id,
        "providerId": "gemini-web",
        "accountId": "acct_synth_owner",
        "botId": "local-muse-rev"
    });
    let rk = format!("{}::gemini-web::acct_synth_owner::local-muse-rev", hub_id);
    assert_eq!(
        post_json(
            &client,
            &format!("{}/directory/bots", api),
            &tok_owner,
            json!({
                "providerId": "gemini-web",
                "botId": "local-muse-rev",
                "displayName": "Local Muse Rev",
                "locality": "desktop_local_node",
                "executionNodeId": "node-mac-owner-1",
                "visibilityScope": "shared_workspace",
                "workspaceId": ws_shared,
                "connectorState": "ready"
            }),
        )
        .await
        .0,
        201
    );
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_owner,
            json!({
                "nodeId": "node-mac-owner-1",
                "displayName": "Synth Mac Studio A",
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": [rk]
            }),
        )
        .await
        .0,
        200
    );

    // Owner private DM that MUST be preserved intact after revocation & isolation switch
    let (_, dm) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_owner,
        json!({
            "kind": "dm",
            "title": "Owner Private DM",
            "participants": [{
                "participantId": rk,
                "kind": "bot",
                "role": "bot",
                "displayName": "Local Muse Rev",
                "route": local_route
            }]
        }),
    )
    .await;
    let dm_id = dm["data"]["conversationId"].as_str().unwrap().to_string();
    assert_eq!(
        post_json(
            &client,
            &format!("{}/conversations/{}/messages", api, dm_id),
            &tok_owner,
            json!({ "text": "SYNTH_OWNER_PRIVATE_DM_KEEP" }),
        )
        .await
        .0,
        201
    );

    // Hybrid group created by peer with owner's local bot
    let (_, grp) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_peer,
        json!({
            "kind": "group",
            "title": "Hybrid Revoke Test Group",
            "participants": [{
                "participantId": rk,
                "kind": "bot",
                "role": "bot",
                "displayName": "Local Muse Rev",
                "route": local_route
            }]
        }),
    )
    .await;
    let grp_id = grp["data"]["conversationId"].as_str().unwrap().to_string();

    let mut ws_peer = connect_ws(&client, &base, &ws_base, &tok_peer, Some(&grp_id)).await;

    // Peer dispatches -> owner's node claims lease
    let (st, disp) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, grp_id),
        &tok_peer,
        json!({
            "targetRoutes": [local_route],
            "prompt": "Synthetic mid-flight revoke test"
        }),
    )
    .await;
    assert_eq!(st, 200, "{disp}");
    let jobs_url = format!("{}/nodes/node-mac-owner-1/collab-jobs", api);
    let (st, claimed) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_owner,
        json!({ "waitMs": 500, "exposedBotKeys": [rk] }),
    )
    .await;
    assert_eq!(st, 200, "{claimed}");
    let lease_id = claimed["leases"][0]["leaseId"].as_str().unwrap().to_string();

    // pos_05 + neg_03: Atomic DELETE /directory/bots/{routeKey} while lease is active
    let (st, rev_resp) = delete_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk)),
        &tok_owner,
    )
    .await;
    assert_eq!(st, 200, "{rev_resp}");
    assert_eq!(rev_resp["revoked"], true);
    assert_eq!(rev_resp["alreadyRevoked"], false);
    assert_eq!(rev_resp["dmHistoryPreserved"], true);
    assert_eq!(rev_resp["credentialsIsolated"], true);
    assert!(rev_resp["prunedNodeIds"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n == "node-mac-owner-1"));
    assert_eq!(rev_resp["revokedGroupRelayJobCount"], 1);

    // Idempotent second revoke via POST .../revoke returns alreadyRevoked=true
    let (st, rev2) = post_json(
        &client,
        &format!("{}/directory/bots/{}/revoke", api, encode_route_key(&rk)),
        &tok_owner,
        json!({ "reason": "idempotent_recheck" }),
    )
    .await;
    assert_eq!(st, 200, "{rev2}");
    assert_eq!(rev2["alreadyRevoked"], true);

    // Bot immediately absent from ALL 4 views & node exposedBotKeys
    let (_, dir_after) = get_json(&client, &format!("{}/directory/bots", api), &tok_peer).await;
    assert!(!dir_after["bots"].as_array().unwrap().iter().any(|b| b["routeKey"] == rk));
    let (_, av_after) =
        get_json(&client, &format!("{}/directory/bots/availability", api), &tok_peer).await;
    assert!(!av_after["bots"].as_array().unwrap().iter().any(|b| b["routeKey"] == rk));
    let (_, nodes_after) = get_json(&client, &format!("{}/nodes/status", api), &tok_owner).await;
    let node_keys = nodes_after["nodes"][0]["exposedBotKeys"].as_array().unwrap();
    assert!(!node_keys.iter().any(|k| k == &rk));

    // Active lease heartbeat reports revoked_cancelled + COLLAB_PERMISSION_REVOKED; complete returns 403
    let (st, hb) = post_json(
        &client,
        &format!("{}/{}/heartbeat", jobs_url, lease_id),
        &tok_owner,
        json!({ "phase": "accepted_by_platform" }),
    )
    .await;
    assert_eq!(st, 200, "{hb}");
    assert_eq!(hb["runState"], "revoked_cancelled");
    assert_eq!(hb["revoked"], true);
    assert_eq!(hb["cancelRequested"], true);
    assert_eq!(hb["cancelReason"], "COLLAB_PERMISSION_REVOKED");

    let (st, comp_err) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease_id),
        &tok_owner,
        json!({
            "outcome": "completed",
            "replyText": "Late reply after revoke",
            "providerSessionId": "isolated_late_1"
        }),
    )
    .await;
    assert_eq!(st, 403, "{comp_err}");
    assert_eq!(comp_err["code"], "COLLAB_PERMISSION_REVOKED");

    // Peer WS client received real-time bot.revoked & group_relay.job_updated (revoked_cancelled)
    let frames = drain_ws_frames(&mut ws_peer, 400).await;
    assert!(
        frames.iter().any(|f| f["event"]["type"] == "bot.revoked" && f["event"]["payload"]["routeKey"] == rk),
        "peer WS must receive bot.revoked: {:?}",
        frames
    );
    assert!(
        frames.iter().any(|f| f["event"]["type"] == "group_relay.job_updated" && f["event"]["payload"]["state"] == "revoked_cancelled"),
        "peer WS must receive group_relay.job_updated(revoked_cancelled): {:?}",
        frames
    );

    // neg_05: Re-register & re-expose, claim a new lease, then shrink exposedBotKeys -> revoked!
    assert_eq!(
        post_json(
            &client,
            &format!("{}/directory/bots", api),
            &tok_owner,
            json!({
                "providerId": "gemini-web",
                "botId": "local-muse-rev",
                "displayName": "Local Muse Rev",
                "locality": "desktop_local_node",
                "executionNodeId": "node-mac-owner-1",
                "visibilityScope": "shared_workspace",
                "workspaceId": ws_shared,
                "connectorState": "ready"
            }),
        )
        .await
        .0,
        201
    );
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_owner,
            json!({
                "nodeId": "node-mac-owner-1",
                "displayName": "Synth Mac Studio A",
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": [rk]
            }),
        )
        .await
        .0,
        200
    );
    assert_eq!(
        post_json(
            &client,
            &format!("{}/conversations/{}/dispatch", api, grp_id),
            &tok_peer,
            json!({ "targetRoutes": [local_route], "prompt": "Test exposedBotKeys drop" }),
        )
        .await
        .0,
        200
    );
    let (_, cl2) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_owner,
        json!({ "waitMs": 500, "exposedBotKeys": [rk] }),
    )
    .await;
    let lease2 = cl2["leases"][0]["leaseId"].as_str().unwrap().to_string();
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_owner,
            json!({
                "nodeId": "node-mac-owner-1",
                "displayName": "Synth Mac Studio A",
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": []
            }),
        )
        .await
        .0,
        200
    );
    let (st, err2) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease2),
        &tok_owner,
        json!({
            "outcome": "completed",
            "replyText": "Should fail after drop",
            "providerSessionId": "isolated_late_2"
        }),
    )
    .await;
    assert_eq!(st, 403, "{err2}");
    assert_eq!(err2["code"], "COLLAB_PERMISSION_REVOKED");

    // neg_04: Re-expose, start cross-account lease, then switch owner to isolated_account -> revoked!
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_owner,
            json!({
                "nodeId": "node-mac-owner-1",
                "displayName": "Synth Mac Studio A",
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": [rk]
            }),
        )
        .await
        .0,
        200
    );
    assert_eq!(
        post_json(
            &client,
            &format!("{}/conversations/{}/dispatch", api, grp_id),
            &tok_peer,
            json!({ "targetRoutes": [local_route], "prompt": "Test isolated_account switch" }),
        )
        .await
        .0,
        200
    );
    let (_, cl3) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_owner,
        json!({ "waitMs": 500, "exposedBotKeys": [rk] }),
    )
    .await;
    let lease3 = cl3["leases"][0]["leaseId"].as_str().unwrap().to_string();
    let (st, iso_resp) = post_json(
        &client,
        &format!("{}/workspace/membership", api),
        &tok_owner,
        json!({ "workspaceMode": "isolated_account" }),
    )
    .await;
    assert_eq!(st, 200, "{iso_resp}");
    assert_eq!(iso_resp["impact"]["dmHistoryMigrated"], false);
    assert_eq!(iso_resp["impact"]["credentialsIsolated"], true);

    let (st, err3) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease3),
        &tok_owner,
        json!({
            "outcome": "completed",
            "replyText": "Should fail after account isolation",
            "providerSessionId": "isolated_late_3"
        }),
    )
    .await;
    assert_eq!(st, 403, "{err3}");
    assert_eq!(err3["code"], "COLLAB_PERMISSION_REVOKED");

    // Owner's private DM history remained 100% preserved throughout
    let (_, dm_msgs) = get_json(
        &client,
        &format!("{}/conversations/{}/messages", api, dm_id),
        &tok_owner,
    )
    .await;
    assert!(dm_msgs["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["text"] == "SYNTH_OWNER_PRIVATE_DM_KEEP"));

    handle.abort();
}

#[tokio::test]
async fn test_hybrid_group_local_relay_end_to_end_writeback_mentions_cancel_and_fail_closed() {
    let v = vectors();
    let hub_id = v["syntheticActors"]["hubId"].as_str().unwrap();

    let (base, ws_base, hub, handle) = start_synth_hub(hub_id).await;
    hub.create_user(
        "synth_owner",
        "OwnerPass!1234",
        Some("OwnerLab"),
        Some("default"),
        Some("acct_synth_owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "synth_peer",
        "PeerPass!1234",
        Some("PeerLab"),
        Some("default"),
        Some("acct_synth_peer"),
        None,
        Some("member"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_owner_node, dev_owner_node) =
        login_device(&client, &base, "synth_owner", "OwnerPass!1234", "OwnerNode").await;
    let (tok_owner_other, _) =
        login_device(&client, &base, "synth_owner", "OwnerPass!1234", "OwnerOtherDevice").await;
    let (tok_peer, _) = login_device(&client, &base, "synth_peer", "PeerPass!1234", "PeerClient").await;
    let api = format!("{}/api/hub/v1", base);

    let ws_shared_owned = setup_real_shared_workspace(
        &client,
        &api,
        &tok_owner_node,
        "OwnerLab",
        &tok_peer,
        "PeerLab",
    )
    .await;
    let ws_shared = ws_shared_owned.as_str();

    let cloud_gemini_route = json!({
        "hubId": hub_id,
        "providerId": "gemini",
        "accountId": "acct_synth_owner",
        "botId": "cloud-gemini-a"
    });
    let cloud_qwen_route = json!({
        "hubId": hub_id,
        "providerId": "qwen",
        "accountId": "acct_synth_peer",
        "botId": "cloud-qwen-b"
    });
    let local_muse_route = json!({
        "hubId": hub_id,
        "providerId": "gemini-web",
        "accountId": "acct_synth_owner",
        "botId": "local-muse-1"
    });
    let local_dot_route = json!({
        "hubId": hub_id,
        "providerId": "dot",
        "accountId": "acct_synth_owner",
        "botId": "local-dot-1"
    });
    let rk_muse = format!("{}::gemini-web::acct_synth_owner::local-muse-1", hub_id);
    let rk_dot = format!("{}::dot::acct_synth_owner::local-dot-1", hub_id);

    for (tok, body) in [
        (
            &tok_owner_node,
            json!({
                "providerId": "gemini",
                "botId": "cloud-gemini-a",
                "displayName": "Cloud Gemini A",
                "locality": "cloud_bot",
                "visibilityScope": "shared_workspace",
                "workspaceId": ws_shared
            }),
        ),
        (
            &tok_peer,
            json!({
                "providerId": "qwen",
                "botId": "cloud-qwen-b",
                "displayName": "Cloud Qwen B",
                "locality": "cloud_bot",
                "visibilityScope": "shared_workspace",
                "workspaceId": ws_shared
            }),
        ),
        (
            &tok_owner_node,
            json!({
                "providerId": "gemini-web",
                "botId": "local-muse-1",
                "displayName": "Local Muse",
                "locality": "desktop_local_node",
                "executionNodeId": "node-mac-owner-1",
                "visibilityScope": "shared_workspace",
                "workspaceId": ws_shared,
                "connectorState": "ready"
            }),
        ),
        (
            &tok_owner_node,
            json!({
                "providerId": "dot",
                "botId": "local-dot-1",
                "displayName": "Local Dot Calpico",
                "locality": "desktop_local_node",
                "executionNodeId": "node-mac-owner-1",
                "visibilityScope": "shared_workspace",
                "workspaceId": ws_shared
            }),
        ),
    ] {
        assert_eq!(
            post_json(&client, &format!("{}/directory/bots", api), tok, body)
                .await
                .0,
            201
        );
    }

    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_owner_node,
            json!({
                "nodeId": "node-mac-owner-1",
                "displayName": "Synth Mac Studio A",
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": [rk_muse, rk_dot]
            }),
        )
        .await
        .0,
        200
    );

    // Seed a synthetic private DM cursor for local-muse-1 so we can prove session collision fails closed
    {
        let mut inner = hub.inner.write().unwrap();
        inner.event_log.bot_cursors.insert(
            format!("default::conv_private_dm_synth::{}", rk_muse),
            BotConversationCursor {
                conversation_id: "conv_private_dm_synth".to_string(),
                bot_id: rk_muse.clone(),
                last_processed_seq: 3,
                last_processed_message_id: Some("msg_dm_3".to_string()),
                thread_cursors: None,
                provider_session_id: Some("dm_private_sess_999".to_string()),
                session_kind: None,
                provider_session_scope: Some("dm".to_string()),
                provider_session_generation: 1,
                session_mode: "stateful".to_string(),
                brief_version_seen: None,
                last_compiled_at_ms: Some(now_ms()),
                delivered_versions: None,
                delivered_memory_ids: None,
            },
        );
    }

    // Create hybrid group with Cloud A + Cloud B + Local Muse + Local Dot
    let (st, grp) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_peer,
        json!({
            "kind": "group",
            "title": "Hybrid Cloud + Local Boardroom",
            "participants": [
                { "participantId": format!("{}::gemini::acct_synth_owner::cloud-gemini-a", hub_id), "kind": "bot", "role": "bot", "displayName": "Cloud Gemini A", "route": cloud_gemini_route },
                { "participantId": format!("{}::qwen::acct_synth_peer::cloud-qwen-b", hub_id), "kind": "bot", "role": "bot", "displayName": "Cloud Qwen B", "route": cloud_qwen_route },
                { "participantId": rk_muse, "kind": "bot", "role": "bot", "displayName": "Local Muse", "route": local_muse_route },
                { "participantId": rk_dot, "kind": "bot", "role": "bot", "displayName": "Local Dot Calpico", "route": local_dot_route }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201, "{grp}");
    let grp_id = grp["data"]["conversationId"].as_str().unwrap().to_string();

    let mut ws_peer = connect_ws(&client, &base, &ws_base, &tok_peer, Some(&grp_id)).await;

    // pos_01 + neg_07: Hybrid dispatch targeting Cloud A + Cloud B + Local Muse + Local Dot
    let (st, disp) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, grp_id),
        &tok_peer,
        json!({
            "targetRoutes": [cloud_gemini_route, cloud_qwen_route, local_muse_route, local_dot_route],
            "prompt": "Synthesize architecture options for hybrid relay."
        }),
    )
    .await;
    assert_eq!(st, 200, "{disp}");
    assert_eq!(disp["anyCapabilityRestricted"], true);
    let receipts = disp["receipts"].as_array().unwrap();
    assert_eq!(receipts[0]["deliveryStatus"], "routed_cloud");
    assert_eq!(receipts[1]["deliveryStatus"], "routed_cloud");
    assert_eq!(receipts[2]["deliveryStatus"], "routed_local_node");
    assert_eq!(receipts[2]["relayState"], "queued");
    assert!(receipts[2]["relayJobId"].as_str().is_some());
    assert_eq!(receipts[3]["deliveryStatus"], "capability_restricted");
    assert_eq!(receipts[3]["errorCode"], "TARGET_NO_ISOLATED_SESSION");
    assert!(receipts[3]["relayJobId"].is_null());
    assert_eq!(disp["relayJobs"].as_array().unwrap().len(), 1);

    // neg_07 strict: Dispatching ONLY to Dot with failOnAllOffline=true returns 403 TARGET_NO_ISOLATED_SESSION
    let (st, dot_err) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, grp_id),
        &tok_peer,
        json!({
            "targetRoutes": [local_dot_route],
            "prompt": "Should not pollute Dot main thread",
            "failOnAllOffline": true
        }),
    )
    .await;
    assert_eq!(st, 403, "{dot_err}");
    assert_eq!(dot_err["code"], "TARGET_NO_ISOLATED_SESSION");

    let jobs_url = format!("{}/nodes/node-mac-owner-1/collab-jobs", api);

    // neg_09: Wrong device of owner cannot claim
    let (st, err) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_owner_other,
        json!({ "waitMs": 200, "exposedBotKeys": [rk_muse] }),
    )
    .await;
    assert_eq!(st, 403, "{err}");
    assert_eq!(err["code"], "NODE_LEASE_MISMATCH");

    // Authorized node claims lease
    let (st, claimed) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_owner_node,
        json!({ "waitMs": 500, "exposedBotKeys": [rk_muse] }),
    )
    .await;
    assert_eq!(st, 200, "{claimed}");
    let lease = &claimed["leases"][0];
    assert_eq!(lease["jobKind"], "group_chat_relay");
    assert_eq!(lease["isolatedSessionMode"], "fresh_session");
    assert_eq!(lease["includesFullHistory"], false);
    assert_eq!(lease["nodeId"], "node-mac-owner-1");
    assert_eq!(lease["deviceId"], dev_owner_node);
    for req_field in v["canonicalRules"]["mandatoryLeaseFields"].as_array().unwrap() {
        assert!(
            lease.get(req_field.as_str().unwrap()).is_some(),
            "missing mandatory lease field {}",
            req_field
        );
    }
    for bad_field in v["canonicalRules"]["forbiddenLeaseKeys"].as_array().unwrap() {
        assert!(
            lease.get(bad_field.as_str().unwrap()).is_none(),
            "forbidden lease field present {}",
            bad_field
        );
    }
    let lease_id = lease["leaseId"].as_str().unwrap().to_string();

    // neg_09: Wrong device cannot heartbeat or complete
    assert_eq!(
        post_json(
            &client,
            &format!("{}/{}/heartbeat", jobs_url, lease_id),
            &tok_owner_other,
            json!({ "phase": "accepted_by_platform" }),
        )
        .await
        .0,
        403
    );

    // Authorized heartbeat transitions to running
    let (st, hb) = post_json(
        &client,
        &format!("{}/{}/heartbeat", jobs_url, lease_id),
        &tok_owner_node,
        json!({ "phase": "accepted_by_platform", "acceptedAtMs": now_ms() }),
    )
    .await;
    assert_eq!(st, 200, "{hb}");
    assert_eq!(hb["runState"], "running");

    // neg_10: Secret in replyText rejected with 403 SECRET_REJECTED
    let (st, sec_err) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease_id),
        &tok_owner_node,
        json!({
            "outcome": "completed",
            "replyText": "Leaking sk-proj-SYNTHETICTESTKEY1234567890ABCDEF",
            "providerSessionId": "grp_isolated_sess_001"
        }),
    )
    .await;
    assert_eq!(st, 403, "{sec_err}");
    assert_eq!(sec_err["code"], "SECRET_REJECTED");

    // neg_10: Colliding providerSessionId with private DM cursor rejected with 403 NODE_LEASE_MISMATCH
    let (st, col_err) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease_id),
        &tok_owner_node,
        json!({
            "outcome": "completed",
            "replyText": "Attempting DM thread reuse",
            "providerSessionId": "dm_private_sess_999"
        }),
    )
    .await;
    assert_eq!(st, 403, "{col_err}");
    assert_eq!(col_err["code"], "NODE_LEASE_MISMATCH");

    // neg_11: External client cannot forge group_local_relay_reply metadata
    let (st, forge_err) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, grp_id),
        &tok_peer,
        json!({
            "text": "Forged bot reply",
            "metadata": { "kind": "group_local_relay_reply" }
        }),
    )
    .await;
    assert_eq!(st, 403, "{forge_err}");

    // pos_01: Authorized completion writes real group message & broadcasts WS events
    let (st, comp) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease_id),
        &tok_owner_node,
        json!({
            "outcome": "completed",
            "replyText": "Local Muse architecture recommendation from isolated fresh session.",
            "providerSessionId": "grp_isolated_sess_001"
        }),
    )
    .await;
    assert_eq!(st, 200, "{comp}");
    assert_eq!(comp["state"], "completed");
    assert_eq!(comp["executionNodeId"], "node-mac-owner-1");
    assert_eq!(comp["nodeDisplayName"], "Synth Mac Studio A");
    assert_eq!(comp["providerSessionIdBound"], "grp_isolated_sess_001");
    let reply_msg_id = comp["replyMessageId"].as_str().unwrap().to_string();

    let (_, msgs_resp) = get_json(
        &client,
        &format!("{}/conversations/{}/messages", api, grp_id),
        &tok_peer,
    )
    .await;
    let written = msgs_resp["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["messageId"] == reply_msg_id)
        .expect("real bot reply message must be persisted in group conversation");
    assert_eq!(written["authorKind"], "bot");
    assert_eq!(written["authorRoute"]["botId"], "local-muse-1");
    assert_eq!(written["metadata"]["kind"], "group_local_relay_reply");
    assert_eq!(written["metadata"]["executionLocality"], "desktop_local_node");
    assert_eq!(written["metadata"]["executionNodeId"], "node-mac-owner-1");
    assert_eq!(written["metadata"]["isolatedSessionMode"], "fresh_session");
    assert_eq!(written["metadata"]["includesFullHistory"], false);

    let frames = drain_ws_frames(&mut ws_peer, 400).await;
    assert!(frames.iter().any(|f| f["event"]["type"] == "message.created" && f["event"]["payload"]["messageId"] == reply_msg_id));
    assert!(frames.iter().any(|f| f["event"]["type"] == "group_relay.job_updated" && f["event"]["payload"]["state"] == "completed"));

    // pos_02 + pos_08: Group message with @mentions auto-enqueues Local Relay job anchored to sourceMessageId
    let (st, m_resp) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, grp_id),
        &tok_peer,
        json!({
            "replyToMessageId": reply_msg_id,
            "references": [{"sourceHubId": hub_id, "sourceConversationId": grp_id, "sourceMessageId": reply_msg_id,
                "selection": {"version":1,"exact":"architecture recommendation","start":11,"end":38}}],
            "text": "@LocalMuse follow-up turn 2",
            "mentions": [cloud_qwen_route, local_muse_route]
        }),
    )
    .await;
    assert_eq!(st, 201, "{m_resp}");
    let src_msg_id = m_resp["data"]["messageId"].as_str().unwrap().to_string();
    let m_receipts = m_resp["routingReceipts"].as_array().unwrap();
    assert_eq!(m_receipts[1]["deliveryStatus"], "routed_local_node");
    assert_eq!(m_receipts[1]["relayState"], "queued");
    assert!(m_receipts[1]["relayJobId"].as_str().is_some());

    let (_, cl_turn2) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_owner_node,
        json!({ "waitMs": 500, "exposedBotKeys": [rk_muse] }),
    )
    .await;
    assert_eq!(cl_turn2["leases"][0]["authorizedExcerpts"], json!(["architecture recommendation"]));
    assert_eq!(cl_turn2["leases"][0]["sourceMessageId"], src_msg_id);
    let lease_turn2 = cl_turn2["leases"][0]["leaseId"].as_str().unwrap();
    let (st, comp2) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease_turn2),
        &tok_owner_node,
        json!({
            "outcome": "completed",
            "replyText": "Follow-up turn 2 inside same group isolated session.",
            "providerSessionId": "grp_isolated_sess_001"
        }),
    )
    .await;
    assert_eq!(st, 200, "{comp2}");

    // pos_07: Caller cancels an active group relay job
    let (st, disp_cancel) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, grp_id),
        &tok_peer,
        json!({ "targetRoutes": [local_muse_route], "prompt": "Will be cancelled" }),
    )
    .await;
    assert_eq!(st, 200, "{disp_cancel}");
    let cancel_job_id = disp_cancel["relayJobs"][0]["jobId"].as_str().unwrap();
    let (_, cl_cancel) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_owner_node,
        json!({ "waitMs": 500, "exposedBotKeys": [rk_muse] }),
    )
    .await;
    let lease_cancel = cl_cancel["leases"][0]["leaseId"].as_str().unwrap();
    let (st, cancel_res) = post_json(
        &client,
        &format!("{}/conversations/{}/relay-jobs/{}/cancel", api, grp_id, cancel_job_id),
        &tok_peer,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{cancel_res}");
    assert_eq!(cancel_res["job"]["state"], "cancelled");

    let (st, hb_cancel) = post_json(
        &client,
        &format!("{}/{}/heartbeat", jobs_url, lease_cancel),
        &tok_owner_node,
        json!({ "phase": "streaming" }),
    )
    .await;
    assert_eq!(st, 200, "{hb_cancel}");
    assert_eq!(hb_cancel["cancelRequested"], true);
    assert_eq!(hb_cancel["revoked"], false);
    let (st, late_err) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease_cancel),
        &tok_owner_node,
        json!({
            "outcome": "completed",
            "replyText": "Late completion after user cancel",
            "providerSessionId": "grp_isolated_sess_001"
        }),
    )
    .await;
    assert_eq!(st, 409, "{late_err}");
    assert_eq!(late_err["code"], "RUN_ALREADY_TERMINAL");

    // neg_06a: Node offline -> fail-closed EXECUTION_NODE_OFFLINE, never pretends cloud execution
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_owner_node,
            json!({
                "nodeId": "node-mac-owner-1",
                "displayName": "Synth Mac Studio A",
                "platform": "mac",
                "status": "offline",
                "exposedBotKeys": [rk_muse],
                "offlineReason": "desktop_app_closed"
            }),
        )
        .await
        .0,
        200
    );
    let (_, av_off) =
        get_json(&client, &format!("{}/directory/bots/availability", api), &tok_peer).await;
    let muse_av_off = av_off["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == rk_muse)
        .unwrap();
    assert_eq!(muse_av_off["bot"]["onlineStatus"], "offline");
    assert_eq!(muse_av_off["availability"]["state"], "waiting_local_node");
    assert_eq!(muse_av_off["availability"]["isAvailable"], false);

    let (st, off_err) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, grp_id),
        &tok_peer,
        json!({
            "targetRoutes": [local_muse_route],
            "prompt": "Should fail closed while offline",
            "failOnAllOffline": true
        }),
    )
    .await;
    assert_eq!(st, 503, "{off_err}");
    assert_eq!(off_err["code"], "EXECUTION_NODE_OFFLINE");

    // neg_06b: Heartbeat timeout (> 90s) -> fail-closed NODE_HEARTBEAT_TIMEOUT
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_owner_node,
            json!({
                "nodeId": "node-mac-owner-1",
                "displayName": "Synth Mac Studio A",
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": [rk_muse]
            }),
        )
        .await
        .0,
        200
    );
    {
        let mut inner = hub.inner.write().unwrap();
        let node = inner
            .event_log
            .execution_nodes
            .iter_mut()
            .find(|n| n.node_id == "node-mac-owner-1")
            .unwrap();
        node.last_heartbeat_at_ms -= 120_000;
    }
    let (_, av_stale) =
        get_json(&client, &format!("{}/directory/bots/availability", api), &tok_peer).await;
    let muse_av_stale = av_stale["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == rk_muse)
        .unwrap();
    assert_eq!(muse_av_stale["bot"]["onlineStatus"], "offline");
    assert_eq!(muse_av_stale["availability"]["heartbeatFresh"], false);
    assert_eq!(muse_av_stale["availability"]["errorCode"], "NODE_HEARTBEAT_TIMEOUT");

    let (st, stale_err) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, grp_id),
        &tok_peer,
        json!({
            "targetRoutes": [local_muse_route],
            "prompt": "Should fail closed on heartbeat timeout",
            "failOnAllOffline": true
        }),
    )
    .await;
    assert_eq!(st, 503, "{stale_err}");
    assert_eq!(stale_err["code"], "NODE_HEARTBEAT_TIMEOUT");

    // Verify GET /conversations/{id}/relay-jobs lists completed + cancelled jobs accurately
    let (st, jobs_list) = get_json(
        &client,
        &format!("{}/conversations/{}/relay-jobs", api, grp_id),
        &tok_peer,
    )
    .await;
    assert_eq!(st, 200, "{jobs_list}");
    assert_eq!(jobs_list["jobs"].as_array().unwrap().len(), 3);

    handle.abort();
}
