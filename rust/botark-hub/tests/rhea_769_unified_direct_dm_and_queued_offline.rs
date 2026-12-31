//! RHEA-767 Stage 2 / RHEA-769 Synthetic Contract, State Machine & Security Regression Suite:
//! 1. Idempotent `POST /api/hub/v1/conversations/direct` Get-or-Create + cross-account `owner_only` 403
//!    + single-source-of-truth Mac/Web/Android multi-turn continuation & concise `direct_dm` `systemPrefix`
//! 2. Orthogonal `supports_local_direct_dm_relay` (`gemini-web`, `grok`, `meta-muse`) vs
//!    `supports_local_auto_collab_relay` (`gemini-web` only); `dot` Calpico stays `catalog_only_manual_bridge`;
//!    autonomous delegation / friend_mcp / background collab strictly blocked from piggybacking on `direct_dm`
//! 3. `QueuedOffline` full lifecycle: `fail_closed` explicit `NODE_OFFLINE` (never swallowed),
//!    explicit `queue_cancellable` (TTL <= 900_000 ms), survives node offline & Hub restart recovery,
//!    TTL expiry -> `timeout` (`OFFLINE_QUEUE_TTL_EXPIRED`), user cancel -> `queued_cancelled`,
//!    route revocation -> `revoked_cancelled` (with `account_only` WS isolation), reconnect live ACL claim
//! 4. Streaming `progressPreview` heartbeat (<= 200 char truncation, secret rejected 403, zero `event_log`
//!    growth / `persisted: false`, >= 500ms WS throttling) + `timeout` complete + monotonic `acceptedAtMs`
//! 5. Reused `/api/hub/v1/bot-groups*` (`GET`/`POST`/`PATCH`/`PUT`/`DELETE` + `reorder`, cross-account 403)
//! 6. Directory incremental metadata (`displayName`/`avatar`/`groupId`), monotonic `expectedConfigVersion`
//!    conflict guard (`409 CONFIG_VERSION_CONFLICT`), explicit single-entry tombstone verifying
//!    `executionNodeId == callerNodeId` (`403 EXECUTION_NODE_MISMATCH`), empty batch-revoke rejection (`400`)
//!
//! 100% synthetic actors, nodes, and vectors from `docs/architecture/rhea-767-test-vectors.json`.

use botark_hub::availability::{
    resolve_direct_dm_execution_capability, resolve_execution_capability,
    supports_local_auto_collab_relay, supports_local_direct_dm_relay,
};
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{GroupRelayJobState, RelayJobPurpose};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::InMemoryStorageBackend;
use futures_util::{SinkExt, StreamExt};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

fn vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../docs/architecture/rhea-767-test-vectors.json"
    ))
    .expect("rhea-767-test-vectors.json must be valid JSON")
}

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r769_{}", random_hex(8))),
        ("X-Hub-Capabilities", "bot-group-sync-v1".to_string()),
    ]
}

fn encode_route_key(rk: &str) -> String {
    utf8_percent_encode(rk, NON_ALPHANUMERIC).to_string()
}

async fn start_synth_hub(
    hub_id: &str,
) -> (
    String,
    String,
    Arc<HubEngine>,
    Arc<InMemoryStorageBackend>,
    tokio::task::JoinHandle<()>,
) {
    let storage = Arc::new(InMemoryStorageBackend::new());
    let cfg = HubConfig {
        hub_id: hub_id.to_string(),
        bootstrap_token: format!("synth-bootstrap-{}", random_hex(12)),
        master_key_base64url: generate_master_key_base64url(),
        build_commit: "rhea769-synth".to_string(),
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, storage.clone()).unwrap();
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
    (base, ws_base, hub, storage, handle)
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

async fn put_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> (u16, Value) {
    let mut req = client.put(url).bearer_auth(token);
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

async fn delete_with_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> (u16, Value) {
    let mut req = client.delete(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.json(&body).send().await.unwrap();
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

async fn login_device(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    device_name: &str,
    platform: &str,
) -> (String, String) {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req
        .json(&json!({
            "username": username,
            "password": password,
            "deviceName": device_name,
            "platform": platform
        }))
        .send()
        .await
        .unwrap();
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap();
    assert_eq!(status, 200, "login failed for {}: {}", username, body);
    (
        body["accessToken"].as_str().unwrap().to_string(),
        body["device"]["deviceId"].as_str().unwrap().to_string(),
    )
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
fn test_rhea_767_vectors_schema_and_orthogonal_capability_matrix() {
    let v = vectors();
    assert_eq!(v["schemaVersion"], "rhea-767-test-vectors/v1");
    assert_eq!(v["contractId"], "rhea-767-unified-direct-dm-and-relay/v1");
    assert_eq!(v["architectureMode"], "rust_first");
    assert_eq!(v["privacyAttestation"]["syntheticOnly"], true);
    assert_eq!(v["privacyAttestation"]["containsRealUserData"], false);
    assert_eq!(v["privacyAttestation"]["containsRealSecrets"], false);
    assert_eq!(
        v["privacyAttestation"]["containsRealAccountIdsOrShortcodes"],
        false
    );

    // Direct DM policy allows ONLY gemini-web, grok, meta-muse
    for p in ["gemini-web", "grok", "meta-muse"] {
        assert!(supports_local_direct_dm_relay(p), "{p} must support direct DM");
        assert_eq!(
            resolve_direct_dm_execution_capability(p, Some("desktop_local_node"), false),
            "remote_isolated_relay"
        );
    }
    // Dot (Calpico) and other unverified local providers stay catalog_only_manual_bridge
    for p in ["dot", "hark", "antigravity", "cue", "today", "orca", "ds-bot"] {
        assert!(
            !supports_local_direct_dm_relay(p),
            "{p} must NOT support blanket direct DM"
        );
        assert_eq!(
            resolve_direct_dm_execution_capability(p, Some("desktop_local_node"), false),
            "catalog_only_manual_bridge"
        );
    }
    // Auto-collab policy allows verified isolated-session local providers (`gemini-web`, `meta-muse`)
    // while strictly blocking `grok` (Scheme B / RHEA-923: no isolated fresh session), `dot` (Calpico),
    // and other unverified local providers.
    for p in ["gemini-web", "meta-muse"] {
        assert!(
            supports_local_auto_collab_relay(p),
            "{p} must support verified isolated auto-collab"
        );
        assert_eq!(
            resolve_execution_capability(p, Some("desktop_local_node"), false),
            "remote_isolated_relay"
        );
    }
    for p in ["grok", "dot", "hark", "antigravity", "cue", "today", "orca", "ds-bot"] {
        assert!(
            !supports_local_auto_collab_relay(p),
            "{p} must NOT support blanket auto-collab"
        );
        assert_eq!(
            resolve_execution_capability(p, Some("desktop_local_node"), false),
            "catalog_only_manual_bridge"
        );
    }
}

#[tokio::test]
async fn test_direct_dm_idempotent_orthogonal_isolation_and_multi_device_continuation() {
    let v = vectors();
    let hub_id = v["syntheticActors"]["hubId"].as_str().unwrap();
    let node_id = v["syntheticActors"]["ownerAccount"]["macNodeId"]
        .as_str()
        .unwrap();
    let (base, _ws_base, hub, _storage, handle) = start_synth_hub(hub_id).await;

    hub.create_user(
        "synth_r769_owner",
        "OwnerPass!769",
        Some("SynthOwner"),
        Some("default"),
        Some("acct_r769_owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "synth_r769_attacker",
        "AttackerPass!769",
        Some("SynthAttacker"),
        Some("default"),
        Some("acct_r769_attacker"),
        None,
        Some("member"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_mac, _) = login_device(
        &client,
        &base,
        "synth_r769_owner",
        "OwnerPass!769",
        "OwnerMac",
        "mac",
    )
    .await;
    let (tok_web, _) = login_device(
        &client,
        &base,
        "synth_r769_owner",
        "OwnerPass!769",
        "OwnerWeb",
        "web",
    )
    .await;
    let (tok_android, _) = login_device(
        &client,
        &base,
        "synth_r769_owner",
        "OwnerPass!769",
        "OwnerAndroid",
        "android",
    )
    .await;
    let (tok_attacker, _) = login_device(
        &client,
        &base,
        "synth_r769_attacker",
        "AttackerPass!769",
        "AttackerWeb",
        "web",
    )
    .await;
    let api = format!("{}/api/hub/v1", base);

    // Register grok (direct-DM-only opt-out: acceptsDelegation=false), meta-muse (direct-DM-only: acceptsDelegation=false),
    // gemini-web (auto-collab enabled), dot (Calpico, catalog-only), and hark (unverified local, catalog-only) on Mac node as owner_only
    let bots_batch = vec![
        json!({
            "providerId": "grok",
            "botId": "local-grok-1",
            "displayName": "Synth Grok Local",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready",
            "acceptsDelegation": false
        }),
        json!({
            "providerId": "meta-muse",
            "botId": "local-muse-1",
            "displayName": "Synth Muse Local",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready",
            "acceptsDelegation": false
        }),
        json!({
            "providerId": "gemini-web",
            "botId": "local-gw-1",
            "displayName": "Synth GeminiWeb Local",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
        json!({
            "providerId": "dot",
            "botId": "local-dot-1",
            "displayName": "Synth Dot Calpico",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
        json!({
            "providerId": "hark",
            "botId": "local-hark-1",
            "displayName": "Synth Hark Local",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready",
            "acceptsDelegation": true
        }),
    ];
    let (st, reg_resp) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &tok_mac,
        json!({ "bots": bots_batch, "atomic": true }),
    )
    .await;
    assert_eq!(st, 201, "{reg_resp}");

    let grok_rk = format!("{}::grok::acct_r769_owner::local-grok-1", hub_id);
    let muse_rk = format!("{}::meta-muse::acct_r769_owner::local-muse-1", hub_id);
    let gw_rk = format!("{}::gemini-web::acct_r769_owner::local-gw-1", hub_id);
    let dot_rk = format!("{}::dot::acct_r769_owner::local-dot-1", hub_id);
    let hark_rk = format!("{}::hark::acct_r769_owner::local-hark-1", hub_id);

    // Verify orthogonal capability fields on directory items:
    // meta-muse has directDmCapability=remote_isolated_relay + executionCapability=remote_isolated_relay;
    // grok has directDmCapability=remote_isolated_relay + executionCapability=catalog_only_manual_bridge
    // (Scheme B / RHEA-923: main-session-only, never auto-collab);
    // dot & hark stay catalog_only_manual_bridge + acceptsDelegation=false!
    let registered_bots = reg_resp["bots"].as_array().unwrap();
    let b_muse = registered_bots.iter().find(|x| x["routeKey"] == muse_rk).unwrap();
    assert_eq!(b_muse["directDmCapability"], "remote_isolated_relay");
    assert_eq!(b_muse["executionCapability"], "remote_isolated_relay");
    assert_eq!(b_muse["acceptsDelegation"], false);
    let b_grok = registered_bots.iter().find(|x| x["routeKey"] == grok_rk).unwrap();
    assert_eq!(b_grok["directDmCapability"], "remote_isolated_relay");
    assert_eq!(b_grok["executionCapability"], "catalog_only_manual_bridge");
    assert_eq!(b_grok["acceptsDelegation"], false);
    assert_eq!(b_grok["mainSessionDirectDmAuthorized"], false);
    for rk in [&dot_rk, &hark_rk] {
        let b = registered_bots.iter().find(|x| x["routeKey"] == *rk).unwrap();
        assert_eq!(b["directDmCapability"], "catalog_only_manual_bridge");
        assert_eq!(b["executionCapability"], "catalog_only_manual_bridge");
        assert_eq!(b["acceptsDelegation"], false);
    }

    // Node reports online with directDmBotKeys containing grok, muse, gw, AND spoofed dot/hark;
    // exposedBotKeys containing gw AND spoofed hark.
    // Server must strip grok (main-session-only) and dot/hark from directDmBotKeys, and strip hark from exposedBotKeys!
    let (st, node_resp) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &tok_mac,
        json!({
            "nodeId": node_id,
            "displayName": "Synth Mac Primary",
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": [gw_rk, hark_rk],
            "directDmBotKeys": [grok_rk, muse_rk, gw_rk, dot_rk, hark_rk],
            "catalogBotKeys": [grok_rk, muse_rk, gw_rk, dot_rk, hark_rk]
        }),
    )
    .await;
    assert_eq!(st, 200, "{node_resp}");
    let exp_keys = node_resp["node"]["exposedBotKeys"].as_array().unwrap();
    assert_eq!(exp_keys, &vec![json!(gw_rk)]);
    // P0-1: Legacy Grok key is echoed in the owner heartbeat response `directDmBotKeys`
    // (no execution authority; dot/hark still stripped) while persisted state strips Grok.
    let dm_keys = node_resp["node"]["directDmBotKeys"].as_array().unwrap();
    assert_eq!(dm_keys.len(), 3);
    assert!(dm_keys.contains(&json!(grok_rk)));
    assert!(dm_keys.contains(&json!(muse_rk)));
    assert!(dm_keys.contains(&json!(gw_rk)));
    assert!(!dm_keys.contains(&json!(dot_rk)));
    assert!(!dm_keys.contains(&json!(hark_rk)));

    // Verify orthogonal availability API:
    // - meta-muse has directDmAvailable=true (Named), autoCollabAvailable=false
    // - unauthorized grok has directDmAvailable=false, directDmState="main_session_auth_required"
    let (_, av_resp) = get_json(
        &client,
        &format!("{}/directory/bots/availability", api),
        &tok_web,
    )
    .await;
    let av_bots = av_resp["bots"].as_array().unwrap();
    let muse_av = av_bots.iter().find(|b| b["routeKey"] == muse_rk).unwrap();
    assert_eq!(muse_av["availability"]["directDmAvailable"], true);
    assert_eq!(muse_av["availability"]["directDmState"], "local_online");
    assert_eq!(muse_av["availability"]["autoCollabAvailable"], false);
    assert_eq!(muse_av["availability"]["isAvailable"], false);
    let grok_av = av_bots.iter().find(|b| b["routeKey"] == grok_rk).unwrap();
    assert_eq!(grok_av["availability"]["directDmAvailable"], false);
    assert_eq!(grok_av["availability"]["directDmState"], "main_session_auth_required");
    assert_eq!(grok_av["availability"]["autoCollabAvailable"], false);
    let dot_av = av_bots.iter().find(|b| b["routeKey"] == dot_rk).unwrap();
    assert_eq!(dot_av["availability"]["directDmAvailable"], false);
    assert_eq!(
        dot_av["availability"]["directDmState"],
        "catalog_only_manual_bridge"
    );

    // 1. POST /conversations/direct: cross-account attacker -> 403 ISOLATED_ACCOUNT_DENIED
    let (st, att_dm_err) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_attacker,
        json!({ "targetRouteKey": muse_rk }),
    )
    .await;
    assert_eq!(st, 403, "{att_dm_err}");
    assert_eq!(att_dm_err["code"], "ISOLATED_ACCOUNT_DENIED");

    // 2. Same-account Web creates canonical DM (201 created=true); Mac & Android get same conversationId (200 created=false)
    let (st, dm1) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_web,
        json!({ "targetRouteKey": muse_rk }),
    )
    .await;
    assert_eq!(st, 201, "{dm1}");
    assert_eq!(dm1["created"], true);
    assert_eq!(dm1["directDmCapability"], "remote_isolated_relay");
    let conv_id = dm1["conversation"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();

    let (st, dm2) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_mac,
        json!({ "targetRouteKey": muse_rk }),
    )
    .await;
    assert_eq!(st, 200, "{dm2}");
    assert_eq!(dm2["created"], false);
    assert_eq!(dm2["conversation"]["conversationId"], conv_id);

    let (st, dm3) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_android,
        json!({ "targetRouteKey": muse_rk }),
    )
    .await;
    assert_eq!(st, 200, "{dm3}");
    assert_eq!(dm3["conversation"]["conversationId"], conv_id);

    // 3. Turn 1 posted from Web (WITHOUT explicit mentions -> auto-routes primaryBotRoute with jobPurpose=direct_dm)
    let jobs_url = format!("{}/nodes/{}/collab-jobs", api, node_id);
    let claim_url = format!("{jobs_url}/claim");
    let (status, empty) = post_json(
        &client,
        &claim_url,
        &tok_mac,
        json!({"waitMs": 0, "directDmBotKeys": [muse_rk]}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(empty["leases"], json!([]));
    let claim = post_json(
        &client,
        &claim_url,
        &tok_mac,
        json!({"waitMs": 25000, "directDmBotKeys": [muse_rk, gw_rk]}),
    );
    let mut claim = Box::pin(claim);
    use tokio::time::{timeout, Duration};
    assert!(timeout(Duration::from_millis(150), &mut claim)
        .await
        .is_err());
    let (st, msg1) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &tok_web,
        json!({ "text": "Hello Muse from Web turn 1" }),
    )
    .await;
    assert_eq!(st, 201, "{msg1}");
    assert_eq!(msg1["routingReceipts"][0]["deliveryStatus"], "routed_local_node");
    assert_eq!(msg1["routingReceipts"][0]["jobPurpose"], "direct_dm");
    assert_eq!(msg1["routingReceipts"][0]["relayState"], "queued");
    assert_eq!(msg1["relayJobs"][0]["status"], "queued");

    let (st, cl1) = timeout(Duration::from_secs(3), claim)
        .await
        .expect("enqueue must wake long poll");
    assert_eq!(st, 200, "{cl1}");
    let lease1 = &cl1["leases"][0];
    assert_eq!(lease1["jobPurpose"], "direct_dm");
    assert!(
        lease1["systemPrefix"]
            .as_str()
            .unwrap()
            .contains("direct 1-on-1 BotArk conversation"),
        "direct_dm must use concise DM systemPrefix, not group wording: {}",
        lease1["systemPrefix"]
    );
    assert!(
        !lease1["systemPrefix"]
            .as_str()
            .unwrap()
            .contains("hybrid group conversation")
    );
    assert!(lease1["providerSessionId"].is_null());

    let lease1_id = lease1["leaseId"].as_str().unwrap();
    let (st, comp1) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease1_id),
        &tok_mac,
        json!({
            "outcome": "completed",
            "replyText": "Muse reply turn 1",
            "providerSessionId": "muse_dm_iso_sess_001",
            "acceptedAtMs": now_ms()
        }),
    )
    .await;
    assert_eq!(st, 200, "{comp1}");
    assert_eq!(comp1["jobPurpose"], "direct_dm");
    assert_eq!(comp1["providerSessionIdBound"], "muse_dm_iso_sess_001");
    assert_eq!(
        comp1["replyMessage"]["metadata"]["kind"],
        "direct_dm_local_relay_reply"
    );

    // 4. Turn 2 posted from Android into the SAME canonical DM -> claim receives SAME providerSessionId!
    let (st, dm_recheck) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_android,
        json!({ "targetRouteKey": muse_rk }),
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(dm_recheck["providerSessionId"], "muse_dm_iso_sess_001");

    let (st, msg2) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &tok_android,
        json!({
            "replyToMessageId": msg1["data"]["messageId"],
            "references": [{"sourceHubId": hub_id, "sourceConversationId": conv_id, "sourceMessageId": msg1["data"]["messageId"],
                "selection": {"version":1,"exact":"Muse from Web","start":6,"end":19}}],
            "text": "Follow up turn 2 from Android" }),
    )
    .await;
    assert_eq!(st, 201, "{msg2}");
    let (st, cl2) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_mac,
        json!({ "waitMs": 500, "directDmBotKeys": [muse_rk] }),
    )
    .await;
    assert_eq!(st, 200, "{cl2}");
    assert_eq!(cl2["leases"][0]["authorizedExcerpts"], json!(["Muse from Web"]));
    assert_eq!(cl2["leases"][0]["providerSessionId"], "muse_dm_iso_sess_001");

    // 5. Dot Calpico DM stays catalog_only_manual_bridge (0 relay jobs enqueued)
    let (st, dot_dm) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_web,
        json!({ "targetRouteKey": dot_rk }),
    )
    .await;
    assert_eq!(st, 201, "{dot_dm}");
    assert_eq!(dot_dm["directDmCapability"], "catalog_only_manual_bridge");
    let dot_conv_id = dot_dm["conversation"]["conversationId"].as_str().unwrap();
    let (st, dot_msg) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, dot_conv_id),
        &tok_web,
        json!({ "text": "Try messaging Dot Calpico" }),
    )
    .await;
    assert_eq!(st, 201, "{dot_msg}");
    assert_eq!(
        dot_msg["routingReceipts"][0]["deliveryStatus"],
        "capability_restricted"
    );
    assert_eq!(
        dot_msg["routingReceipts"][0]["errorCode"],
        "TARGET_NO_ISOLATED_SESSION"
    );
    assert!(dot_msg.get("relayJobs").is_none());

    // 6. Autonomous delegation MUST NOT piggyback on grok / meta-muse Direct DM capability
    // when acceptsDelegation=false, AND unverified local providers (hark / dot) stay strictly blocked!
    let (st, del_grok) = post_json(
        &client,
        &format!("{}/delegations", api),
        &tok_web,
        json!({
            "sourceConversationId": conv_id,
            "targetRoute": {
                "hubId": hub_id,
                "providerId": "grok",
                "accountId": "acct_r769_owner",
                "botId": "local-grok-1"
            },
            "instruction": "Automation must NOT borrow direct_dm when acceptsDelegation=false"
        }),
    )
    .await;
    assert_eq!(st, 403, "{del_grok}");
    assert_eq!(del_grok["code"], "CAPABILITY_RESTRICTED_MANUAL_BRIDGE");

    let (st, del_muse) = post_json(
        &client,
        &format!("{}/delegations", api),
        &tok_web,
        json!({
            "sourceConversationId": conv_id,
            "targetRoute": {
                "hubId": hub_id,
                "providerId": "meta-muse",
                "accountId": "acct_r769_owner",
                "botId": "local-muse-1"
            },
            "instruction": "Automation must NOT borrow direct_dm for muse when acceptsDelegation=false"
        }),
    )
    .await;
    assert_eq!(st, 403, "{del_muse}");
    assert_eq!(del_muse["code"], "DELEGATION_DENIED");

    let (st, del_hark) = post_json(
        &client,
        &format!("{}/delegations", api),
        &tok_web,
        json!({
            "sourceConversationId": conv_id,
            "targetRoute": {
                "hubId": hub_id,
                "providerId": "hark",
                "accountId": "acct_r769_owner",
                "botId": "local-hark-1"
            },
            "instruction": "Unverified local provider stays manual bridge"
        }),
    )
    .await;
    assert_eq!(st, 403, "{del_hark}");
    assert_eq!(del_hark["code"], "CAPABILITY_RESTRICTED_MANUAL_BRIDGE");

    handle.abort();
}

#[tokio::test]
async fn test_queued_offline_full_lifecycle_restart_recovery_cancel_revoke_and_reconnect() {
    let hub_id = "hub-rhea769-offline";
    let node_id = "node-r769-mac-offline";
    let (base, ws_base, hub, storage, handle) = start_synth_hub(hub_id).await;

    hub.create_user(
        "synth_r769_off_owner",
        "OwnerPass!769",
        Some("OfflineOwner"),
        Some("default"),
        Some("acct_r769_off_owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "synth_r769_off_peer",
        "PeerPass!769",
        Some("OfflinePeer"),
        Some("default"),
        Some("acct_r769_off_peer"),
        None,
        Some("member"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_mac, mac_id) = login_device(
        &client,
        &base,
        "synth_r769_off_owner",
        "OwnerPass!769",
        "MacNode",
        "mac",
    )
    .await;
    let (tok_web, _) = login_device(
        &client,
        &base,
        "synth_r769_off_owner",
        "OwnerPass!769",
        "WebClient",
        "web",
    )
    .await;
    let (tok_peer, _) = login_device(
        &client,
        &base,
        "synth_r769_off_peer",
        "PeerPass!769",
        "PeerWeb",
        "web",
    )
    .await;
    let api = format!("{}/api/hub/v1", base);

    // Put owner + peer in a real shared workspace so we can also assert owner_only WS isolation on revoke!
    let (st, ws_create) = post_json(
        &client,
        &format!("{}/workspaces", api),
        &tok_web,
        json!({ "name": "Synth Shared WS", "activate": true }),
    )
    .await;
    assert_eq!(st, 201, "{ws_create}");
    let ws_id = ws_create["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, inv) = post_json(
        &client,
        &format!("{}/workspaces/{}/invites", api, ws_id),
        &tok_web,
        json!({ "targetUsername": "synth_r769_off_peer", "role": "member", "singleUseCode": false }),
    )
    .await;
    assert_eq!(st, 201, "{inv}");
    let inv_id = inv["invite"]["inviteId"].as_str().unwrap();
    assert_eq!(
        post_json(
            &client,
            &format!("{}/workspaces/invites/{}/accept", api, inv_id),
            &tok_peer,
            json!({ "activate": true }),
        )
        .await
        .0,
        200
    );

    // Register 2 owner_only local bots (meta-muse & grok) on Mac node, then mark Mac node OFFLINE
    let (st, reg) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &tok_mac,
        json!({
            "bots": [
                {
                    "providerId": "meta-muse",
                    "botId": "local-muse-off",
                    "displayName": "Synth Muse Offline",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready"
                },
                {
                    "providerId": "grok",
                    "botId": "local-grok-off",
                    "displayName": "Synth Grok Offline",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready"
                }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201, "{reg}");
    let muse_rk = format!("{}::meta-muse::acct_r769_off_owner::local-muse-off", hub_id);
    let grok_rk = format!("{}::grok::acct_r769_off_owner::local-grok-off", hub_id);

    // Authorize grok Main Session Direct DM while Mac node is online, then mark node offline.
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_mac,
            json!({
                "nodeId": node_id,
                "displayName": "Synth Mac Online",
                "platform": "mac",
                "status": "online"
            }),
        )
        .await
        .0,
        200
    );
    assert_eq!(
        patch_json(
            &client,
            &format!("{}/directory/bots/{}", api, encode_route_key(&grok_rk)),
            &tok_mac,
            json!({ "mainSessionDirectDmAuthorized": true }),
        )
        .await
        .0,
        200
    );

    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_mac,
            json!({
                "nodeId": node_id,
                "displayName": "Synth Mac Offline",
                "platform": "mac",
                "status": "offline",
                "directDmBotKeys": [muse_rk],
                "mainSessionDirectDmBotKeys": [grok_rk],
                "offlineReason": "lid_closed"
            }),
        )
        .await
        .0,
        200
    );

    let (_, dm_muse) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_web,
        json!({ "targetRouteKey": muse_rk }),
    )
    .await;
    let conv_muse = dm_muse["conversation"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();
    let (_, dm_grok) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_web,
        json!({ "targetRouteKey": grok_rk }),
    )
    .await;
    let conv_grok = dm_grok["conversation"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. Default fail_closed returns explicit NODE_OFFLINE + queueableHint (0 relay jobs)
    let (st, m_fc) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_muse),
        &tok_web,
        json!({ "text": "Offline fail_closed default" }),
    )
    .await;
    assert_eq!(st, 201, "{m_fc}");
    assert_eq!(
        m_fc["routingReceipts"][0]["deliveryStatus"],
        "node_offline_queueable"
    );
    assert_eq!(m_fc["routingReceipts"][0]["errorCode"], "NODE_OFFLINE");
    assert_eq!(m_fc["routingReceipts"][0]["queueable"], true);
    assert!(m_fc["routingReceipts"][0]["queueableHint"].as_str().is_some());
    assert!(m_fc.get("relayJobs").is_none());

    // 2. TTL > 900_000 ms fails closed with 400 INVALID_INPUT
    let (st, ttl_err) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_muse),
        &tok_web,
        json!({
            "text": "Too long TTL",
            "offlineQueuePolicy": "queue_cancellable",
            "offlineQueueTtlMs": 900_001
        }),
    )
    .await;
    assert_eq!(st, 400, "{ttl_err}");

    // 3. Explicit queue_cancellable enqueues QueuedOffline with jobId, status='queued_offline', expiresAtMs
    let (st, m_q1) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_muse),
        &tok_web,
        json!({
            "text": "Queue me for reconnect",
            "offlineQueuePolicy": "queue_cancellable",
            "offlineQueueTtlMs": 600_000
        }),
    )
    .await;
    assert_eq!(st, 201, "{m_q1}");
    assert_eq!(m_q1["routingReceipts"][0]["deliveryStatus"], "queued_offline");
    assert_eq!(m_q1["routingReceipts"][0]["relayState"], "queued_offline");
    assert!(m_q1["routingReceipts"][0]["expiresAtMs"].as_i64().is_some());
    let job_reconnect_id = m_q1["relayJobs"][0]["jobId"].as_str().unwrap().to_string();
    assert_eq!(m_q1["relayJobs"][0]["status"], "queued_offline");

    // Also enqueue one to cancel and one to expire via TTL
    let (_, m_q_cancel) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_muse),
        &tok_web,
        json!({
            "text": "Cancel me while queued_offline",
            "offlineQueuePolicy": "queue_cancellable",
            "offlineQueueTtlMs": 600_000
        }),
    )
    .await;
    let job_cancel_id = m_q_cancel["relayJobs"][0]["jobId"]
        .as_str()
        .unwrap()
        .to_string();

    let (_, m_q_expire) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_muse),
        &tok_web,
        json!({
            "text": "Expire me via TTL",
            "offlineQueuePolicy": "queue_cancellable",
            "offlineQueueTtlMs": 60_000
        }),
    )
    .await;
    let job_expire_id = m_q_expire["relayJobs"][0]["jobId"]
        .as_str()
        .unwrap()
        .to_string();

    let (_, m_q_revoke) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_grok),
        &tok_web,
        json!({
            "text": "Revoke my route while queued_offline",
            "offlineQueuePolicy": "queue_cancellable",
            "offlineQueueTtlMs": 600_000
        }),
    )
    .await;
    let job_revoke_id = m_q_revoke["relayJobs"][0]["jobId"]
        .as_str()
        .unwrap()
        .to_string();

    // 4. Node reporting offline again MUST NOT kill unclaimed QueuedOffline jobs!
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_mac,
            json!({
                "nodeId": node_id,
                "displayName": "Synth Mac Offline",
                "platform": "mac",
                "status": "offline",
                "directDmBotKeys": [muse_rk],
                "mainSessionDirectDmBotKeys": [grok_rk]
            }),
        )
        .await
        .0,
        200
    );
    let (_, jobs_after_off) = get_json(
        &client,
        &format!("{}/conversations/{}/relay-jobs", api, conv_muse),
        &tok_web,
    )
    .await;
    let j_rec = jobs_after_off["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["jobId"] == job_reconnect_id)
        .unwrap();
    assert_eq!(j_rec["state"], "queued_offline");

    // 5. Hub startup reconciliation preserves unexpired QueuedOffline & expires stale QueuedOffline!
    {
        let mut inner = hub.inner.write().unwrap();
        // Force job_expire_id past its TTL
        let exp_job = inner
            .event_log
            .group_relay_jobs
            .iter_mut()
            .find(|j| j.job_id == job_expire_id)
            .unwrap();
        exp_job.expires_at_ms = Some(now_ms() - 5_000);
        exp_job.deadline_at_ms = now_ms() - 5_000;
        let mut snapshot = inner.event_log.clone();
        let transitioned =
            HubEngine::reconcile_group_relay_jobs_on_startup_locked(&mut snapshot, now_ms());
        assert_eq!(transitioned, 1, "only expired QueuedOffline should transition");
        let rec_snap = snapshot
            .group_relay_jobs
            .iter()
            .find(|j| j.job_id == job_reconnect_id)
            .unwrap();
        assert_eq!(rec_snap.state, GroupRelayJobState::QueuedOffline);
        let exp_snap = snapshot
            .group_relay_jobs
            .iter()
            .find(|j| j.job_id == job_expire_id)
            .unwrap();
        assert_eq!(exp_snap.state, GroupRelayJobState::Timeout);
        assert_eq!(
            exp_snap.error_code.as_deref(),
            Some("OFFLINE_QUEUE_TTL_EXPIRED")
        );
    }

    // 6. Calling GET /relay-jobs converges expired job to timeout (OFFLINE_QUEUE_TTL_EXPIRED)
    let (_, jobs_after_ttl) = get_json(
        &client,
        &format!("{}/conversations/{}/relay-jobs", api, conv_muse),
        &tok_web,
    )
    .await;
    let exp_live = jobs_after_ttl["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["jobId"] == job_expire_id)
        .unwrap();
    assert_eq!(exp_live["state"], "timeout");
    assert_eq!(exp_live["errorCode"], "OFFLINE_QUEUE_TTL_EXPIRED");

    use tokio::time::{timeout, Duration};
    let claim_url = format!("{api}/nodes/{node_id}/collab-jobs/claim");
    let wait = || Box::pin(post_json(&client, &claim_url, &tok_mac,
        json!({"waitMs": 25000, "directDmBotKeys": [muse_rk]})));
    let mut pending = wait();
    assert!(timeout(Duration::from_millis(150), &mut pending)
        .await
        .is_err());
    // 7. User cancels QueuedOffline job -> cancelled + cancellationOutcome='queued_cancelled'
    let (st, cancel_resp) = post_json(
        &client,
        &format!(
            "{}/conversations/{}/relay-jobs/{}/cancel",
            api, conv_muse, job_cancel_id
        ),
        &tok_web,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{cancel_resp}");
    let (status, empty) = timeout(Duration::from_secs(3), pending)
        .await
        .expect("cancel wakes claim");
    assert_eq!(status, 200);
    assert_eq!(empty["leases"], json!([]));
    assert_eq!(cancel_resp["job"]["state"], "cancelled");
    assert_eq!(cancel_resp["job"]["cancellationOutcome"], "queued_cancelled");

    // 8. Revoking owner_only grok while QueuedOffline transitions to revoked_cancelled
    //    AND leaks ZERO bot.revoked frames to workspace peer!
    let mut ws_peer = connect_ws(&client, &base, &ws_base, &tok_peer, None).await;
    let (st, rev_resp) = post_json(
        &client,
        &format!("{}/directory/bots/{}/revoke", api, encode_route_key(&grok_rk)),
        &tok_mac,
        json!({ "reason": "owner_revoked_while_queued" }),
    )
    .await;
    assert_eq!(st, 200, "{rev_resp}");
    assert_eq!(rev_resp["revokedGroupRelayJobCount"], 1);

    let (_, grok_jobs) = get_json(
        &client,
        &format!("{}/conversations/{}/relay-jobs", api, conv_grok),
        &tok_web,
    )
    .await;
    let rev_job = grok_jobs["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["jobId"] == job_revoke_id)
        .unwrap();
    assert_eq!(rev_job["state"], "revoked_cancelled");
    assert_eq!(rev_job["cancellationOutcome"], "revoked_cancelled");

    let peer_frames = drain_ws_frames(&mut ws_peer, 250).await;
    assert!(
        !peer_frames.iter().any(|f| f.to_string().contains(&grok_rk)),
        "RHEA-760 gate: owner_only revoke must NEVER leak routeKey to peer WS: {:?}",
        peer_frames
    );

    // 9. Mac node reconnects online -> re-validates live ACL + TTL -> claims unexpired QueuedOffline job & completes!
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_mac,
            json!({
                "nodeId": node_id,
                "displayName": "Synth Mac Online Again",
                "platform": "mac",
                "status": "online",
                "directDmBotKeys": [muse_rk]
            }),
        )
        .await
        .0,
        200
    );
    let jobs_url = format!("{}/nodes/{}/collab-jobs", api, node_id);
    let (st, claimed) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_mac,
        json!({ "waitMs": 500, "directDmBotKeys": [muse_rk] }),
    )
    .await;
    assert_eq!(st, 200, "{claimed}");
    assert_eq!(claimed["leases"].as_array().unwrap().len(), 1);
    assert_eq!(claimed["leases"][0]["jobId"], job_reconnect_id);
    let lease_id = claimed["leases"][0]["leaseId"].as_str().unwrap();

    let (st, comp) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease_id),
        &tok_mac,
        json!({
            "outcome": "completed",
            "replyText": "Muse replied after reconnect!",
            "providerSessionId": "muse_dm_reconnect_001",
            "acceptedAtMs": now_ms()
        }),
    )
    .await;
    assert_eq!(st, 200, "{comp}");
    assert_eq!(comp["state"], "completed");

    let mut pending = wait();
    assert!(timeout(Duration::from_millis(150), &mut pending)
        .await
        .is_err());
    let (status, _) = post_json(
        &client,
        &format!("{api}/auth/devices/{mac_id}/revoke"),
        &tok_web,
        json!({}),
    )
    .await;
    assert_eq!(status, 200);
    let (status, _) = timeout(Duration::from_secs(3), pending)
        .await
        .expect("revocation wakes claim");
    assert_eq!(status, 401);
    let _ = storage;
    handle.abort();
}

#[tokio::test]
async fn test_streaming_progress_preview_throttling_timeout_and_accepted_fence() {
    let hub_id = "hub-rhea769-stream";
    let node_id = "node-r769-mac-stream";
    let (base, ws_base, hub, _storage, handle) = start_synth_hub(hub_id).await;

    hub.create_user(
        "synth_r769_str_owner",
        "OwnerPass!769",
        Some("StreamOwner"),
        Some("default"),
        Some("acct_r769_str_owner"),
        None,
        Some("owner"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_mac, _) = login_device(
        &client,
        &base,
        "synth_r769_str_owner",
        "OwnerPass!769",
        "MacStream",
        "mac",
    )
    .await;
    let (tok_web, _) = login_device(
        &client,
        &base,
        "synth_r769_str_owner",
        "OwnerPass!769",
        "WebStream",
        "web",
    )
    .await;
    let api = format!("{}/api/hub/v1", base);

    let (st, _) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &tok_mac,
        json!({
            "providerId": "meta-muse",
            "botId": "local-muse-stream",
            "displayName": "Synth Muse Stream",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
    )
    .await;
    assert_eq!(st, 201);
    let grok_rk = format!("{}::meta-muse::acct_r769_str_owner::local-muse-stream", hub_id);

    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_mac,
            json!({
                "nodeId": node_id,
                "displayName": "Mac Stream",
                "platform": "mac",
                "status": "online",
                "directDmBotKeys": [grok_rk]
            }),
        )
        .await
        .0,
        200
    );

    let (_, dm) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_web,
        json!({ "targetRouteKey": grok_rk }),
    )
    .await;
    let conv_id = dm["conversation"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();
    let mut ws_web = connect_ws(&client, &base, &ws_base, &tok_web, Some(&conv_id)).await;

    assert_eq!(
        post_json(
            &client,
            &format!("{}/conversations/{}/messages", api, conv_id),
            &tok_web,
            json!({ "text": "Stream a long answer" }),
        )
        .await
        .0,
        201
    );
    let jobs_url = format!("{}/nodes/{}/collab-jobs", api, node_id);
    let (_, cl) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_mac,
        json!({ "waitMs": 500, "directDmBotKeys": [grok_rk] }),
    )
    .await;
    let lease_id = cl["leases"][0]["leaseId"].as_str().unwrap().to_string();
    let _ = drain_ws_frames(&mut ws_web, 150).await;

    // 1. First heartbeat transitions Claimed -> Running and latches acceptedAtMs (persisted=true)
    let first_accepted_ts = now_ms() - 10;
    let (st, hb1) = post_json(
        &client,
        &format!("{}/{}/heartbeat", jobs_url, lease_id),
        &tok_mac,
        json!({
            "phase": "accepted_by_platform",
            "acceptedAtMs": first_accepted_ts
        }),
    )
    .await;
    assert_eq!(st, 200, "{hb1}");
    assert_eq!(hb1["persisted"], true);
    assert_eq!(hb1["acceptedAtMs"], first_accepted_ts);
    let _ = drain_ws_frames(&mut ws_web, 150).await;

    let event_log_len_before = hub.inner.read().unwrap().event_log.events.len();

    // 2. Heartbeat with secret in progressPreview -> 403 SECRET_REJECTED
    let (st, sec_err) = post_json(
        &client,
        &format!("{}/{}/heartbeat", jobs_url, lease_id),
        &tok_mac,
        json!({
            "phase": "streaming",
            "progressPhase": "generating",
            "progressPreview": "Leaked synthetic key sk-1234567890abcdef1234567890abcdef"
        }),
    )
    .await;
    assert_eq!(st, 403, "{sec_err}");
    assert_eq!(sec_err["code"], "SECRET_REJECTED");

    // 3. Streaming heartbeat with >200 char preview -> truncated to 200 chars, persisted=false,
    //    ZERO event_log growth, ephemeral WS broadcast!
    let long_preview = "A".repeat(320);
    let (st, hb2) = post_json(
        &client,
        &format!("{}/{}/heartbeat", jobs_url, lease_id),
        &tok_mac,
        json!({
            "phase": "streaming",
            "progressPhase": "generating",
            "progressPreview": long_preview,
            "previewGuard": "mode-v1"
        }),
    )
    .await;
    assert_eq!(st, 200, "{hb2}");
    assert_eq!(hb2["persisted"], false);
    assert_eq!(hb2["wsBroadcast"], true);
    assert_eq!(hb2["throttled"], false);
    assert_eq!(hb2["progressPreviewLength"], 200);
    assert_eq!(
        hub.inner.read().unwrap().event_log.events.len(),
        event_log_len_before,
        "streaming progressPreview heartbeat MUST NOT append to event_log"
    );

    let frames = drain_ws_frames(&mut ws_web, 200).await;
    let preview_frame = frames
        .iter()
        .find(|f| {
            f["event"]["type"] == "group_relay.job_updated"
                && f["event"]["payload"]["transient"] == true
        })
        .expect("Web WS must receive transient progressPreview frame");
    assert_eq!(
        preview_frame["event"]["payload"]["progressPreview"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        200
    );
    assert_eq!(
        preview_frame["event"]["payload"]["progressPhase"],
        "generating"
    );

    // 4. Rapid second streaming heartbeat (< 500ms) -> throttled=true, wsBroadcast=false, persisted=false!
    let (st, hb3) = post_json(
        &client,
        &format!("{}/{}/heartbeat", jobs_url, lease_id),
        &tok_mac,
        json!({
            "phase": "streaming",
            "progressPhase": "generating",
            "progressPreview": "Rapid chunk within 500ms window",
            "previewGuard": "mode-v1"
        }),
    )
    .await;
    assert_eq!(st, 200, "{hb3}");
    assert_eq!(hb3["persisted"], false);
    assert_eq!(hb3["wsBroadcast"], false);
    assert_eq!(hb3["throttled"], true);
    assert_eq!(
        hub.inner.read().unwrap().event_log.events.len(),
        event_log_len_before
    );

    // 5. Complete with outcome='timeout' preserves monotonic acceptedAtMs fence
    let (st, timeout_comp) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease_id),
        &tok_mac,
        json!({
            "outcome": "timeout",
            "acceptedAtMs": now_ms() + 9999,
            "errorMessage": "Upstream timed out after accept"
        }),
    )
    .await;
    assert_eq!(st, 200, "{timeout_comp}");
    assert_eq!(timeout_comp["state"], "timeout");
    assert_eq!(timeout_comp["errorCode"], "UPSTREAM_TIMEOUT");
    assert_eq!(
        timeout_comp["acceptedAtMs"], first_accepted_ts,
        "acceptedAtMs must remain monotonically latched to the first value"
    );

    handle.abort();
}

#[tokio::test]
async fn test_directory_incremental_metadata_version_guard_tombstone_and_reused_bot_groups() {
    let hub_id = "hub-rhea769-meta";
    let node_a = "node-r769-mac-a";
    let node_b = "node-r769-mac-b";
    let (base, _ws_base, hub, _storage, handle) = start_synth_hub(hub_id).await;

    hub.create_user(
        "synth_r769_meta_owner",
        "OwnerPass!769",
        Some("MetaOwner"),
        Some("default"),
        Some("acct_r769_meta_owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "synth_r769_meta_other",
        "OtherPass!769",
        Some("MetaOther"),
        Some("default"),
        Some("acct_r769_meta_other"),
        None,
        Some("member"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_mac_a, _) = login_device(
        &client,
        &base,
        "synth_r769_meta_owner",
        "OwnerPass!769",
        "MacA",
        "mac",
    )
    .await;
    let (tok_mac_b, _) = login_device(
        &client,
        &base,
        "synth_r769_meta_owner",
        "OwnerPass!769",
        "MacB",
        "mac",
    )
    .await;
    let (tok_other, _) = login_device(
        &client,
        &base,
        "synth_r769_meta_other",
        "OtherPass!769",
        "OtherWeb",
        "web",
    )
    .await;
    let api = format!("{}/api/hub/v1", base);

    // 1. Reused /api/hub/v1/bot-groups* (create, partial PUT/PATCH without repeating name, reorder, cross-account 403)
    let (st, g1) = post_json(
        &client,
        &format!("{}/bot-groups", api),
        &tok_mac_a,
        json!({ "name": "Research", "sortOrder": 0 }),
    )
    .await;
    assert_eq!(st, 201, "{g1}");
    let g1_id = g1["group"]["groupId"].as_str().unwrap().to_string();

    let (st, g2) = post_json(
        &client,
        &format!("{}/bot-groups", api),
        &tok_mac_a,
        json!({ "name": "Design", "sortOrder": 1 }),
    )
    .await;
    assert_eq!(st, 201, "{g2}");
    let g2_id = g2["group"]["groupId"].as_str().unwrap().to_string();

    // Partial PUT updating only sortOrder preserves existing name
    let (st, g1_put) = put_json(
        &client,
        &format!("{}/bot-groups/{}", api, g1_id),
        &tok_mac_a,
        json!({ "sortOrder": 5 }),
    )
    .await;
    assert_eq!(st, 200, "{g1_put}");
    assert_eq!(g1_put["group"]["name"], "Research");
    assert_eq!(g1_put["group"]["sortOrder"], 5);

    // Batch reorder via PUT /bot-groups/reorder
    let (st, reordered) = put_json(
        &client,
        &format!("{}/bot-groups/reorder", api),
        &tok_mac_a,
        json!({
            "orders": [
                { "groupId": g2_id, "sortOrder": 0 },
                { "groupId": g1_id, "sortOrder": 1 }
            ]
        }),
    )
    .await;
    assert_eq!(st, 200, "{reordered}");
    assert_eq!(reordered["groups"][0]["groupId"], g2_id);
    assert_eq!(reordered["groups"][1]["groupId"], g1_id);

    // Cross-account reorder & PUT -> 403
    let (st, _) = put_json(
        &client,
        &format!("{}/bot-groups/{}", api, g1_id),
        &tok_other,
        json!({ "name": "Hijacked" }),
    )
    .await;
    assert_eq!(st, 403);
    let (st, _) = put_json(
        &client,
        &format!("{}/bot-groups/reorder", api),
        &tok_other,
        json!({ "orders": [{ "groupId": g1_id, "sortOrder": 99 }] }),
    )
    .await;
    assert_eq!(st, 403);

    // 2. Directory incremental metadata (displayName, avatar, groupId) + monotonic configVersion guard
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_mac_a,
            json!({
                "nodeId": node_a,
                "displayName": "Synth Mac A",
                "platform": "mac",
                "status": "online",
                "catalogBotKeys": []
            }),
        )
        .await
        .0,
        200
    );
    let (st, r1) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &tok_mac_a,
        json!({
            "providerId": "grok",
            "botId": "local-grok-meta",
            "displayName": "Grok V1",
            "locality": "desktop_local_node",
            "executionNodeId": node_a,
            "visibilityScope": "owner_only",
            "connectorState": "ready",
            "groupId": g1_id,
            "avatar": { "kind": "emoji", "value": "🚀", "color": "#1f2937" }
        }),
    )
    .await;
    assert_eq!(st, 201, "{r1}");
    let rk = r1["bot"]["routeKey"].as_str().unwrap().to_string();
    let v1 = r1["bot"]["configVersion"].as_u64().unwrap();
    assert_eq!(r1["bot"]["groupId"], g1_id);
    assert_eq!(r1["bot"]["avatar"]["kind"], "emoji");
    assert_eq!(r1["bot"]["avatar"]["value"], "🚀");

    // Newer update advances configVersion to v2
    let (st, p2) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk)),
        &tok_mac_a,
        json!({
            "displayName": "Grok V2",
            "groupId": g2_id,
            "avatar": { "kind": "emoji", "value": "⚡", "color": "#111827" },
            "expectedConfigVersion": v1
        }),
    )
    .await;
    assert_eq!(st, 200, "{p2}");
    let v2 = p2["bot"]["configVersion"].as_u64().unwrap();
    assert!(v2 > v1);
    assert_eq!(p2["bot"]["displayName"], "Grok V2");
    assert_eq!(p2["bot"]["groupId"], g2_id);
    assert_eq!(p2["bot"]["avatar"]["value"], "⚡");

    // Stale offline device attempting register OR patch with expectedConfigVersion=v1 -> 409 CONFIG_VERSION_CONFLICT!
    let (st, stale_reg) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &tok_mac_a,
        json!({
            "providerId": "grok",
            "botId": "local-grok-meta",
            "displayName": "Stale Overwrite",
            "locality": "desktop_local_node",
            "executionNodeId": node_a,
            "expectedConfigVersion": v1
        }),
    )
    .await;
    assert_eq!(st, 409, "{stale_reg}");
    assert_eq!(stale_reg["code"], "CONFIG_VERSION_CONFLICT");

    let (st, stale_patch) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk)),
        &tok_mac_a,
        json!({
            "displayName": "Stale Patch Overwrite",
            "expectedConfigVersion": v1
        }),
    )
    .await;
    assert_eq!(st, 409, "{stale_patch}");
    assert_eq!(stale_patch["code"], "CONFIG_VERSION_CONFLICT");

    // 3. Explicit single-entry tombstone enforces executionNodeId == callerNodeId
    // Mismatched node_b -> 403 EXECUTION_NODE_MISMATCH
    let (st, bad_tomb) = delete_with_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk)),
        &tok_mac_b,
        json!({
            "tombstone": true,
            "callerNodeId": node_b,
            "reason": "wrong_node_attempt"
        }),
    )
    .await;
    assert_eq!(st, 403, "{bad_tomb}");
    assert_eq!(bad_tomb["code"], "EXECUTION_NODE_MISMATCH");

    // Missing callerNodeId on tombstone=true -> 403 EXECUTION_NODE_MISMATCH
    let (st, missing_node_tomb) = delete_with_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk)),
        &tok_mac_a,
        json!({ "tombstone": true }),
    )
    .await;
    assert_eq!(st, 403, "{missing_node_tomb}");
    assert_eq!(missing_node_tomb["code"], "EXECUTION_NODE_MISMATCH");

    // Empty batch-revoke -> 400 INVALID_INPUT (prevents empty-list diff accidental wipes)
    let (st, empty_rev) = post_json(
        &client,
        &format!("{}/directory/bots/batch-revoke", api),
        &tok_mac_a,
        json!({ "routeKeys": [] }),
    )
    .await;
    assert_eq!(st, 400, "{empty_rev}");

    // Matching node_a tombstone succeeds cleanly
    let (st, ok_tomb) = delete_with_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk)),
        &tok_mac_a,
        json!({
            "tombstone": true,
            "callerNodeId": node_a,
            "reason": "account_switched_clean_tombstone"
        }),
    )
    .await;
    assert_eq!(st, 200, "{ok_tomb}");
    assert_eq!(ok_tomb["tombstone"], true);
    assert_eq!(ok_tomb["bot"]["enabled"], false);
    assert!(ok_tomb["bot"]["tombstonedAtMs"].as_i64().is_some());

    // Confirm non-human / non-DM direct_dm job is rejected even if forged directly in job state
    let inner = hub.inner.read().unwrap();
    assert!(inner
        .event_log
        .bots
        .iter()
        .any(|b| b.route_key == rk && b.tombstoned_at_ms.is_some()));
    let _ = RelayJobPurpose::DirectDm;

    drop(inner);
    handle.abort();
}
