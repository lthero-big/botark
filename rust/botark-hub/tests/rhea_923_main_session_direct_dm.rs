//! Scheme B PR-1 (`RHEA-923` / `RHEA-918` / `RHEA-919` P1-1~P1-8):
//! Rust Hub backwards-compatible Main Session Direct DM contract & security counterexamples.
//!
//! Synthetic fixtures only — zero real account IDs, zero real OAuth/Grok network requests.

use botark_hub::{
    availability::{
        resolve_hub_bot_availability, supports_local_auto_collab_relay,
        supports_local_main_session_direct_dm, VERIFIED_LOCAL_AUTO_COLLAB_RELAY_PROVIDERS,
    },
    crypto::{generate_master_key_base64url, now_ms, random_hex},
    delegation::DelegationEngine,
    hub_state::{HubConfig, HubEngine},
    models::{
        BotConversationCursor, EventLogSnapshot, GroupRelayJobState,
        HubBotDirectoryItem, HubExecutionNodeStatus, HubParticipant, RelaySessionKind,
    },
    server::{build_router, AppState},
    storage::{EncryptedFileStorageBackend, StorageBackend},
};
use botark_hub::{
    error::HubResult,
    models::{
        ContentSlotsSnapshot, SecurityStateSnapshot, UserAuthStateSnapshot, VaultSnapshotFile,
    },
    replay::ReplaySnapshot,
};
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use tokio::net::TcpListener;

static SEQ: AtomicU64 = AtomicU64::new(1);

fn replay_headers() -> Vec<(&'static str, String)> {
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    vec![
        ("x-hub-timestamp", now_ms().to_string()),
        ("x-hub-nonce", format!("nonce_r923_{}_{}", seq, random_hex(4))),
        ("x-hub-client-seq", seq.to_string()),
    ]
}

fn encode_rk(rk: &str) -> String {
    rk.replace(':', "%3A")
}

async fn post_json(client: &reqwest::Client, url: &str, token: &str, body: Value) -> (u16, Value) {
    let mut req = client.post(url);
    if !token.is_empty() {
        req = req.bearer_auth(token);
    }
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.json(&body).send().await.unwrap();
    let status = resp.status().as_u16();
    let val = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, val)
}

async fn patch_json(client: &reqwest::Client, url: &str, token: &str, body: Value) -> (u16, Value) {
    let mut req = client.patch(url);
    if !token.is_empty() {
        req = req.bearer_auth(token);
    }
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.json(&body).send().await.unwrap();
    let status = resp.status().as_u16();
    let val = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, val)
}

async fn get_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let resp = client.get(url).bearer_auth(token).send().await.unwrap();
    let status = resp.status().as_u16();
    let val = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, val)
}

async fn login(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    device_name: &str,
    platform: &str,
) -> (String, String) {
    let (st, v) = post_json(
        client,
        &format!("{}/api/hub/v1/auth/login", base),
        "",
        json!({
            "username": username,
            "password": password,
            "deviceName": device_name,
            "platform": platform
        }),
    )
    .await;
    assert_eq!(st, 200, "login failed: {v}");
    let dev_id = v["device"]["deviceId"]
        .as_str()
        .or_else(|| v["deviceId"].as_str())
        .unwrap_or_default()
        .to_string();
    (v["accessToken"].as_str().unwrap().to_string(), dev_id)
}

async fn start_hub(
    hub_id: &str,
) -> (
    String,
    Arc<HubEngine>,
    Arc<EncryptedFileStorageBackend>,
    PathBuf,
    tokio::task::JoinHandle<()>,
) {
    let dir = std::env::temp_dir().join(format!("botark-r923-{}-{}", hub_id, random_hex(6)));
    fs::create_dir_all(&dir).unwrap();
    let master = generate_master_key_base64url();
    let backend = Arc::new(EncryptedFileStorageBackend::new(&dir, &master, hub_id).unwrap());
    let cfg = HubConfig {
        hub_id: hub_id.to_string(),
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, backend.clone()).unwrap();
    let delegation = DelegationEngine::new();
    let app = build_router(AppState {
        hub: hub.clone(),
        delegation,
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (format!("http://{}", addr), hub, backend, dir, handle)
}

// ===========================================================================
// Test 1: Default-OFF & Backwards-Compatible Event-Log Deserialization + Matrix
// ===========================================================================
#[test]
fn test_1_default_off_backwards_compatible_deserialization_and_grok_capability_matrix() {
    // 1a. Grok is removed from VERIFIED_LOCAL_AUTO_COLLAB_RELAY_PROVIDERS
    assert!(!VERIFIED_LOCAL_AUTO_COLLAB_RELAY_PROVIDERS.contains(&"grok"));
    assert!(!supports_local_auto_collab_relay("grok"));
    assert!(supports_local_auto_collab_relay("gemini-web"));
    assert!(supports_local_auto_collab_relay("meta-muse"));
    assert!(supports_local_main_session_direct_dm("grok"));
    assert!(!supports_local_main_session_direct_dm("meta-muse"));

    // 1b. Legacy event-log.json lacking all Scheme B fields deserializes cleanly with defaults
    let mut legacy_json = serde_json::to_value(EventLogSnapshot::default()).unwrap();
    legacy_json["hubId"] = json!("hub-legacy");
    legacy_json["latestLogSeq"] = json!(5);
    legacy_json["bots"] = json!([{
        "route": { "hubId": "hub-legacy", "providerId": "grok", "accountId": "acct_leg", "botId": "grok-leg" },
        "routeKey": "hub-legacy::grok::acct_leg::grok-leg",
        "tenantId": "default",
        "displayName": "Legacy Grok",
        "accountAlias": "leg",
        "providerId": "grok",
        "collaborationMode": "isolated_account",
        "locality": "desktop_local_node",
        "executionNodeId": "node_leg_mac",
        "visibilityScope": "owner_only",
        "connectorState": "ready",
        "onlineStatus": "online",
        "capabilities": ["reasoning"],
        "acceptsDelegation": false,
        "enabled": true,
        "disambiguationLabel": "Legacy Grok"
    }]);
    legacy_json["executionNodes"] = json!([{
        "deviceId": "dev_leg_mac",
        "hubId": "hub-legacy",
        "tenantId": "default",
        "nodeId": "node_leg_mac",
        "accountId": "acct_leg",
        "ownerId": "usr_leg",
        "displayName": "Leg Mac",
        "platform": "mac",
        "status": "online",
        "exposedBotKeys": ["hub-legacy::grok::acct_leg::grok-leg"],
        "directDmBotKeys": ["hub-legacy::grok::acct_leg::grok-leg"],
        "catalogBotKeys": ["hub-legacy::grok::acct_leg::grok-leg"],
        "lastHeartbeatAtMs": now_ms()
    }]);
    legacy_json["botCursors"] = json!({
        "default::conv_1::hub-legacy::grok::acct_leg::grok-leg": {
            "conversationId": "conv_1",
            "botId": "hub-legacy::grok::acct_leg::grok-leg",
            "lastProcessedSeq": 3,
            "providerSessionId": "legacy_named_sid",
            "providerSessionGeneration": 1,
            "sessionMode": "stateful"
        }
    });

    let snap: EventLogSnapshot = serde_json::from_value(legacy_json).expect("legacy event-log must deserialize");
    assert_eq!(snap.bots.len(), 1);
    let bot: &HubBotDirectoryItem = &snap.bots[0];
    assert!(!bot.main_session_direct_dm_authorized);
    assert_eq!(bot.main_session_auth_version, 0);
    assert_eq!(bot.isolated_fresh_session_supported, None);

    let node: &HubExecutionNodeStatus = &snap.execution_nodes[0];
    assert!(node.main_session_direct_dm_bot_keys.is_empty());

    let cursor: &BotConversationCursor = snap
        .bot_cursors
        .get("default::conv_1::hub-legacy::grok::acct_leg::grok-leg")
        .unwrap();
    assert_eq!(cursor.session_kind, None);

    // 1c. Unauthorized Grok availability projects isolated_fresh_session_supported=Some(false)
    //     and direct_dm_state="main_session_auth_required" (fail-closed)
    let av = resolve_hub_bot_availability(bot, &snap.execution_nodes, None, now_ms());
    assert_eq!(av.isolated_fresh_session_supported, Some(false));
    assert!(!av.main_session_direct_dm_authorized);
    assert_eq!(av.main_session_auth_version, 0);
    assert!(!av.direct_dm_available);
    assert_eq!(av.direct_dm_state, "main_session_auth_required");
    assert_eq!(av.direct_dm_session_kind, None);
    assert!(!av.auto_collab_available);
}

// ===========================================================================
// Test 2 & 3: P1-1 Unified Revocation Paths + P1-2 Device Binding Matrix
// ===========================================================================
#[tokio::test]
async fn test_2_3_p1_1_unified_revocation_and_p1_2_device_binding() {
    let hub_id = "hub-r923-p11";
    let (base, hub, _storage, _dir, handle) = start_hub(hub_id).await;
    let api = format!("{}/api/hub/v1", base);

    hub.create_user(
        "r923_owner",
        "OwnerPass!923",
        Some("Owner"),
        Some("default"),
        Some("acct_r923_owner"),
        None,
        Some("owner"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (mac_tok, _mac_dev) = login(&client, &base, "r923_owner", "OwnerPass!923", "Mac-1", "mac").await;
    let (mac2_tok, _mac2_dev) = login(&client, &base, "r923_owner", "OwnerPass!923", "Mac-2", "mac").await;
    let (web_tok, _web_dev) = login(&client, &base, "r923_owner", "OwnerPass!923", "Web-1", "web").await;
    let (android_tok, _and_dev) = login(&client, &base, "r923_owner", "OwnerPass!923", "Android-1", "android").await;

    // Create a shared workspace so shared_workspace transitions can be tested
    let (st, ws_resp) = post_json(
        &client,
        &format!("{}/workspaces", api),
        &mac_tok,
        json!({ "name": "Synth WS", "activate": true }),
    )
    .await;
    assert!(st == 200 || st == 201, "{ws_resp}");
    let ws_id = ws_resp["workspace"]["workspaceId"].as_str().unwrap().to_string();

    // Bring Mac-1 and Mac-2 nodes online
    let node1 = "node_r923_mac1";
    let node2 = "node_r923_mac2";
    let (st, _) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac_tok,
        json!({ "nodeId": node1, "displayName": "Mac 1", "platform": "mac", "status": "online" }),
    )
    .await;
    assert_eq!(st, 200);
    let (st, _) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac2_tok,
        json!({ "nodeId": node2, "displayName": "Mac 2", "platform": "mac", "status": "online" }),
    )
    .await;
    assert_eq!(st, 200);

    // P1-1: POST /directory/bots attempting mainSessionDirectDmAuthorized: true MUST fail 403
    let (st, err) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-1",
            "displayName": "Grok 1",
            "locality": "desktop_local_node",
            "executionNodeId": node1,
            "visibilityScope": "owner_only",
            "connectorState": "ready",
            "mainSessionDirectDmAuthorized": true
        }),
    )
    .await;
    assert_eq!(st, 403, "{err}");
    assert_eq!(err["code"], "MAIN_SESSION_NOT_AUTHORIZED");

    // P1-1: POST /directory/bots/batch attempting mainSessionDirectDmAuthorized: true MUST fail 403
    let (st, err) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &mac_tok,
        json!({
            "atomic": true,
            "bots": [{
                "providerId": "grok",
                "botId": "grok-1",
                "displayName": "Grok 1",
                "locality": "desktop_local_node",
                "executionNodeId": node1,
                "visibilityScope": "owner_only",
                "connectorState": "ready",
                "mainSessionDirectDmAuthorized": true
            }]
        }),
    )
    .await;
    assert_eq!(st, 403, "{err}");
    assert_eq!(err["code"], "MAIN_SESSION_NOT_AUTHORIZED");

    // Register cleanly (defaults to false, version 0)
    let (st, reg) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-1",
            "displayName": "Grok 1",
            "locality": "desktop_local_node",
            "executionNodeId": node1,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
    )
    .await;
    assert_eq!(st, 201, "{reg}");
    let grok_rk = reg["bot"]["routeKey"].as_str().unwrap().to_string();
    assert_eq!(reg["bot"]["mainSessionDirectDmAuthorized"], false);
    assert_eq!(reg["bot"]["mainSessionAuthVersion"], 0);
    assert_eq!(reg["bot"]["isolatedFreshSessionSupported"], false);

    // P1-1: PATCH combining shared_workspace + mainSessionDirectDmAuthorized=true -> 403 MAIN_SESSION_SHARED_SCOPE_FORBIDDEN
    let (st, err) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
        &mac_tok,
        json!({
            "visibilityScope": "shared_workspace",
            "workspaceId": ws_id,
            "mainSessionDirectDmAuthorized": true
        }),
    )
    .await;
    assert_eq!(st, 403, "{err}");
    assert_eq!(err["code"], "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN");

    // P1-2: Web, Android, and unbound Mac-2 trying to enable mainSessionDirectDmAuthorized=true -> 403
    for (label, tok) in [("web", &web_tok), ("android", &android_tok), ("mac2", &mac2_tok)] {
        let (st, err) = patch_json(
            &client,
            &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
            tok,
            json!({ "mainSessionDirectDmAuthorized": true }),
        )
        .await;
        assert_eq!(st, 403, "{label} should be denied: {err}");
        assert_eq!(err["code"], "MAIN_SESSION_NOT_AUTHORIZED");
    }

    // P1-2: Bound Mac-1 succeeds and increments mainSessionAuthVersion (0 -> 1)
    let (st, patched) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
        &mac_tok,
        json!({ "mainSessionDirectDmAuthorized": true }),
    )
    .await;
    assert_eq!(st, 200, "{patched}");
    assert_eq!(patched["bot"]["mainSessionDirectDmAuthorized"], true);
    assert_eq!(patched["bot"]["mainSessionAuthVersion"], 1);

    // Advertise mainSessionDirectDmBotKeys on Mac-1
    let (st, node_resp) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac_tok,
        json!({
            "nodeId": node1,
            "displayName": "Mac 1",
            "platform": "mac",
            "status": "online",
            "mainSessionDirectDmBotKeys": [grok_rk]
        }),
    )
    .await;
    assert_eq!(st, 200, "{node_resp}");
    assert_eq!(node_resp["node"]["mainSessionDirectDmBotKeys"], json!([grok_rk]));

    // Check availability reports directDmAvailable=true, directDmSessionKind="main", autoCollabAvailable=false
    let (st, av_resp) =
        get_json(&client, &format!("{}/directory/bots/availability", api), &web_tok).await;
    assert_eq!(st, 200);
    let grok_av = av_resp["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == grok_rk)
        .unwrap();
    assert_eq!(grok_av["availability"]["directDmAvailable"], true);
    assert_eq!(grok_av["availability"]["directDmSessionKind"], "main");
    assert_eq!(grok_av["availability"]["mainSessionDirectDmAuthorized"], true);
    assert_eq!(grok_av["availability"]["mainSessionAuthVersion"], 1);
    assert_eq!(grok_av["availability"]["isolatedFreshSessionSupported"], false);
    assert_eq!(grok_av["availability"]["autoCollabAvailable"], false);

    // P1-1: Unchanged re-registration via POST /directory/bots preserves true & version=1
    let (st, rereg) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-1",
            "displayName": "Grok 1",
            "locality": "desktop_local_node",
            "executionNodeId": node1,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
    )
    .await;
    assert_eq!(st, 201, "{rereg}");
    assert_eq!(rereg["bot"]["mainSessionDirectDmAuthorized"], true);
    assert_eq!(rereg["bot"]["mainSessionAuthVersion"], 1);

    // P1-2: Web & Android (different device_id, same owner/account) CAN open canonical DM & enqueue Main job!
    let (st, dm_resp) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &web_tok,
        json!({ "targetRouteKey": grok_rk }),
    )
    .await;
    assert!(st == 200 || st == 201, "{dm_resp}");
    let conv_id = dm_resp["conversation"]["conversationId"].as_str().unwrap().to_string();

    let (st, msg_web) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &web_tok,
        json!({ "text": "Hello from Web" }),
    )
    .await;
    assert_eq!(st, 201, "{msg_web}");
    assert_eq!(msg_web["routingReceipts"][0]["deliveryStatus"], "routed_local_node");
    assert_eq!(msg_web["routingReceipts"][0]["sessionKind"], "main");
    let job_web = msg_web["routingReceipts"][0]["relayJobId"].as_str().unwrap().to_string();

    let (st, msg_and) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &android_tok,
        json!({ "text": "Hello from Android" }),
    )
    .await;
    assert_eq!(st, 201, "{msg_and}");
    assert_eq!(msg_and["routingReceipts"][0]["deliveryStatus"], "routed_local_node");

    // P1-1: Re-registering as shared_workspace atomically revokes, increments version (1->2),
    //       prunes node key, and cancels active Main jobs with MAIN_SESSION_AUTH_REVOKED
    let (st, shared_reg) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-1",
            "displayName": "Grok 1",
            "locality": "desktop_local_node",
            "executionNodeId": node1,
            "visibilityScope": "shared_workspace",
            "workspaceId": ws_id,
            "connectorState": "ready"
        }),
    )
    .await;
    assert_eq!(st, 201, "{shared_reg}");
    assert_eq!(shared_reg["bot"]["mainSessionDirectDmAuthorized"], false);
    assert_eq!(shared_reg["bot"]["mainSessionAuthVersion"], 2);

    let (_, jobs_after_shared) = get_json(
        &client,
        &format!("{}/conversations/{}/relay-jobs", api, conv_id),
        &web_tok,
    )
    .await;
    let jw = jobs_after_shared["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["jobId"] == job_web)
        .unwrap();
    assert_eq!(jw["state"], "revoked_cancelled");
    assert_eq!(jw["errorCode"], "MAIN_SESSION_AUTH_REVOKED");

    let (_, nodes_after) = get_json(&client, &format!("{}/nodes/status", api), &mac_tok).await;
    let n1 = nodes_after["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["nodeId"] == node1)
        .unwrap();
    assert!(
        n1.get("mainSessionDirectDmBotKeys")
            .and_then(|v| v.as_array())
            .is_none_or(|a| a.is_empty()),
        "node mainSessionDirectDmBotKeys must be pruned: {n1}"
    );

    // Switch back to owner_only, re-enable on Mac-1 (version 2 -> 3), take node1 offline,
    // enqueue QueuedOffline Main job, then re-register with rebound executionNodeId=node2 ->
    // MUST atomically revoke (version 3 -> 4) and cancel QueuedOffline job!
    let (st, _) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
        &mac_tok,
        json!({ "visibilityScope": "owner_only", "mainSessionDirectDmAuthorized": true }),
    )
    .await;
    assert_eq!(st, 200);
    let (st, _) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac_tok,
        json!({
            "nodeId": node1,
            "displayName": "Mac 1",
            "platform": "mac",
            "status": "offline",
            "offlineReason": "sleep"
        }),
    )
    .await;
    assert_eq!(st, 200);

    let (st, offline_msg) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &web_tok,
        json!({
            "text": "Offline queued main msg",
            "offlineQueuePolicy": "queue_cancellable",
            "offlineQueueTtlMs": 120000
        }),
    )
    .await;
    assert_eq!(st, 201, "{offline_msg}");
    assert_eq!(offline_msg["routingReceipts"][0]["deliveryStatus"], "queued_offline");
    let offline_job_id = offline_msg["routingReceipts"][0]["relayJobId"].as_str().unwrap().to_string();

    // Rebind executionNodeId to node2 via POST /directory/bots
    let (st, rebound) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac2_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-1",
            "displayName": "Grok 1",
            "locality": "desktop_local_node",
            "executionNodeId": node2,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
    )
    .await;
    assert_eq!(st, 201, "{rebound}");
    assert_eq!(rebound["bot"]["mainSessionDirectDmAuthorized"], false);
    assert_eq!(rebound["bot"]["mainSessionAuthVersion"], 4);

    let (_, jobs_after_rebind) = get_json(
        &client,
        &format!("{}/conversations/{}/relay-jobs", api, conv_id),
        &web_tok,
    )
    .await;
    let jo = jobs_after_rebind["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["jobId"] == offline_job_id)
        .unwrap();
    assert_eq!(jo["state"], "revoked_cancelled");
    assert_eq!(jo["errorCode"], "MAIN_SESSION_AUTH_REVOKED");

    // P1-2: Enable on Mac-2 (version 4 -> 5), then revoke from Android (version 5 -> 6)
    let (st, en2) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
        &mac2_tok,
        json!({ "mainSessionDirectDmAuthorized": true }),
    )
    .await;
    assert_eq!(st, 200, "{en2}");
    assert_eq!(en2["bot"]["mainSessionAuthVersion"], 5);

    let (st, rev_and) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
        &android_tok,
        json!({ "mainSessionDirectDmAuthorized": false }),
    )
    .await;
    assert_eq!(st, 200, "{rev_and}");
    assert_eq!(rev_and["bot"]["mainSessionDirectDmAuthorized"], false);
    assert_eq!(rev_and["bot"]["mainSessionAuthVersion"], 6);

    // P1-1: Re-enable on Mac-2 (6 -> 7), advertise on node2, then REVOKE Mac-2 device from Web ->
    // MUST atomically revoke main_session_direct_dm_authorized (7 -> 8) & prune node2 key!
    let (st, en3) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
        &mac2_tok,
        json!({ "mainSessionDirectDmAuthorized": true }),
    )
    .await;
    assert_eq!(st, 200, "{en3}");
    assert_eq!(en3["bot"]["mainSessionAuthVersion"], 7);
    let (st, _) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac2_tok,
        json!({
            "nodeId": node2,
            "displayName": "Mac 2",
            "platform": "mac",
            "status": "online",
            "mainSessionDirectDmBotKeys": [grok_rk]
        }),
    )
    .await;
    assert_eq!(st, 200);
    let (st, dev_rev) = post_json(
        &client,
        &format!("{}/auth/devices/{}/revoke", api, _mac2_dev),
        &web_tok,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{dev_rev}");
    let (st, dir_after_dev_rev) = get_json(&client, &format!("{}/directory/bots", api), &web_tok).await;
    assert_eq!(st, 200);
    let bot_after_dev_rev = dir_after_dev_rev["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == grok_rk)
        .unwrap();
    assert_eq!(bot_after_dev_rev["mainSessionDirectDmAuthorized"], false);
    assert_eq!(bot_after_dev_rev["mainSessionAuthVersion"], 8);

    handle.abort();
}

// ===========================================================================
// Test 4, 5, 6, 7: P1-3, P1-4, P1-5, P1-6, P1-7, P1-8 Full Counterexample Suite
// ===========================================================================
#[tokio::test]
async fn test_4_to_7_p1_3_through_p1_8_counterexamples_and_startup_recovery() {
    let hub_id = "hub-r923-p13";
    let (base, hub, backend, _dir, handle) = start_hub(hub_id).await;
    let api = format!("{}/api/hub/v1", base);

    hub.create_user(
        "r923_u1",
        "OwnerPass!923",
        Some("Owner1"),
        Some("default"),
        Some("acct_u1"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "r923_u2",
        "OtherPass!923",
        Some("Other2"),
        Some("default"),
        Some("acct_u2"),
        None,
        Some("member"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (mac_tok, _) = login(&client, &base, "r923_u1", "OwnerPass!923", "Mac", "mac").await;
    let (web_tok, _) = login(&client, &base, "r923_u1", "OwnerPass!923", "Web", "web").await;
    let (u2_tok, _) = login(&client, &base, "r923_u2", "OtherPass!923", "Web2", "web").await;

    let node_id = "node_r923_mac";
    let (st, _) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac_tok,
        json!({ "nodeId": node_id, "displayName": "Mac", "platform": "mac", "status": "online" }),
    )
    .await;
    assert_eq!(st, 200);

    // Register 3 bots: grok-a, grok-b (unauthorized), meta-muse-1 (Named isolated)
    let (_, r_ga) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-a",
            "displayName": "Grok A",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
    )
    .await;
    let grok_a_rk = r_ga["bot"]["routeKey"].as_str().unwrap().to_string();

    let (_, r_gb) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-b",
            "displayName": "Grok B",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
    )
    .await;
    let grok_b_rk = r_gb["bot"]["routeKey"].as_str().unwrap().to_string();

    let (_, r_muse) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "meta-muse",
            "botId": "muse-1",
            "displayName": "Muse 1",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
    )
    .await;
    let muse_rk = r_muse["bot"]["routeKey"].as_str().unwrap().to_string();

    // P1-4: Heartbeat reporting an UNAUTHORIZED grok key in mainSessionDirectDmBotKeys MUST strip it!
    let (st, hb_unauth) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac_tok,
        json!({
            "nodeId": node_id,
            "displayName": "Mac",
            "platform": "mac",
            "status": "online",
            "directDmBotKeys": [muse_rk, grok_a_rk],
            "mainSessionDirectDmBotKeys": [grok_a_rk, grok_b_rk]
        }),
    )
    .await;
    assert_eq!(st, 200, "{hb_unauth}");
    assert!(
        hb_unauth["node"]
            .get("mainSessionDirectDmBotKeys")
            .and_then(|v| v.as_array())
            .is_none_or(|a| a.is_empty()),
        "Unauthorized keys MUST be stripped on heartbeat: {hb_unauth}"
    );
    // P0-1: Legacy Grok key in `directDmBotKeys` is echoed ONLY in the owner's heartbeat HTTP
    // response so legacy desktops pass `every(...)` without stopping `meta-muse` / `gemini-web`,
    // while persisted node state strictly strips Grok.
    assert_eq!(
        hb_unauth["node"]["directDmBotKeys"],
        json!([muse_rk, grok_a_rk])
    );
    {
        let persisted_log = backend.load_event_log().unwrap().unwrap();
        let persisted_node = persisted_log
            .execution_nodes
            .iter()
            .find(|n| n.node_id == node_id)
            .unwrap();
        assert_eq!(persisted_node.direct_dm_bot_keys, vec![muse_rk.clone()]);
        assert!(persisted_node.main_session_direct_dm_bot_keys.is_empty());
    }

    // Authorize ONLY grok-a on Mac
    let (st, _) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_a_rk)),
        &mac_tok,
        json!({ "mainSessionDirectDmAuthorized": true }),
    )
    .await;
    assert_eq!(st, 200);

    // P1-4: Heartbeat changing ONLY mainSessionDirectDmBotKeys MUST NOT hit fast-return & MUST persist!
    let (st, hb_add) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac_tok,
        json!({
            "nodeId": node_id,
            "displayName": "Mac",
            "platform": "mac",
            "status": "online",
            "directDmBotKeys": [muse_rk],
            "mainSessionDirectDmBotKeys": [grok_a_rk, grok_b_rk]
        }),
    )
    .await;
    assert_eq!(st, 200, "{hb_add}");
    assert_eq!(hb_add["node"]["mainSessionDirectDmBotKeys"], json!([grok_a_rk]));

    // Verify persisted to encrypted event-log on disk (not swallowed by fast-return!)
    let persisted_log = backend.load_event_log().unwrap().unwrap();
    let persisted_node = persisted_log
        .execution_nodes
        .iter()
        .find(|n| n.node_id == node_id)
        .unwrap();
    assert_eq!(persisted_node.main_session_direct_dm_bot_keys, vec![grok_a_rk.clone()]);

    // Open canonical DMs for grok-a and muse-1
    let (_, dm_ga) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &web_tok,
        json!({ "targetRouteKey": grok_a_rk }),
    )
    .await;
    let conv_ga = dm_ga["conversation"]["conversationId"].as_str().unwrap().to_string();

    let (_, dm_muse) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &web_tok,
        json!({ "targetRouteKey": muse_rk }),
    )
    .await;
    let conv_muse = dm_muse["conversation"]["conversationId"].as_str().unwrap().to_string();

    // P1-5 & P1-8 setup: Seed a legacy Named cursor (`legacy_named_sid_123`) AND a prior
    // consultation history event into `conv_ga` directly in live Hub state!
    {
        let mut inner = hub.inner.write().unwrap();
        let ck = format!("default::{}::{}", conv_ga, grok_a_rk);
        inner.event_log.bot_cursors.insert(
            ck,
            BotConversationCursor {
                conversation_id: conv_ga.clone(),
                bot_id: grok_a_rk.clone(),
                last_processed_seq: 1,
                last_processed_message_id: None,
                thread_cursors: None,
                provider_session_id: Some("legacy_named_sid_123".to_string()),
                session_kind: Some(RelaySessionKind::Named),
                provider_session_scope: Some("direct_dm_local_relay".to_string()),
                provider_session_generation: 1,
                session_mode: "stateful".to_string(),
                brief_version_seen: None,
                last_compiled_at_ms: Some(now_ms() - 5_000),
                delivered_versions: None,
                delivered_memory_ids: None,
            },
        );
        let mut prior_payload = serde_json::Map::new();
        prior_payload.insert("targetRouteKey".into(), json!(grok_a_rk));
        prior_payload.insert("leaseId".into(), json!("njl_prior_consult_seed"));
        prior_payload.insert("consultation".into(), json!({ "stage": "directory" }));
        inner.event_log.latest_log_seq += 1;
        let lseq = inner.event_log.latest_log_seq;
        inner.event_log.events.push(botark_hub::models::HubEvent {
            event_id: format!("evt_prior_consult_{}", random_hex(4)),
            tenant_id: "default".into(),
            log_seq: lseq,
            conversation_id: conv_ga.clone(),
            conversation_seq: 1,
            event_type: "group_relay.job_updated".into(),
            actor_id: "r923_u1".into(),
            device_id: "dev_seed".into(),
            occurred_at_ms: now_ms() - 5_000,
            idempotency_key: None,
            visibility: botark_hub::models::MessageVisibility::All,
            content_slot_id: None,
            payload: prior_payload,
        });
    }

    // Send a human message in grok-a DM that mentions asking friends (tests P1-8 zero injection!)
    let user_text = "去问一下 Muse 1 好友并告诉我结论";
    let (st, msg_ga) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_ga),
        &web_tok,
        json!({ "text": user_text }),
    )
    .await;
    assert_eq!(st, 201, "{msg_ga}");
    let src_mid_ga = msg_ga["data"]["messageId"].as_str().unwrap().to_string();
    let job_ga_id = msg_ga["routingReceipts"][0]["relayJobId"].as_str().unwrap().to_string();

    // Also enqueue a Named Direct DM job for muse-1
    let (st, msg_muse) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_muse),
        &web_tok,
        json!({ "text": "Hello Muse" }),
    )
    .await;
    assert_eq!(st, 201, "{msg_muse}");
    assert_eq!(msg_muse["routingReceipts"][0]["deliveryStatus"], "routed_local_node");

    // P1-3: Old desktop sending ONLY exposedBotKeys/directDmBotKeys CANNOT claim Main job (grok-a)!
    let (st, old_claim) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({
            "waitMs": 0,
            "directDmBotKeys": [muse_rk],
            "exposedBotKeys": []
        }),
    )
    .await;
    assert_eq!(st, 200, "{old_claim}");
    let old_leases = old_claim["leases"].as_array().unwrap();
    assert_eq!(old_leases.len(), 1);
    assert_eq!(old_leases[0]["targetRouteKey"], muse_rk);
    assert_eq!(old_leases[0]["sessionKind"], "named");
    let muse_lease_id = old_leases[0]["leaseId"].as_str().unwrap().to_string();

    // P1-5: Named completion missing providerSessionId MUST still be strictly rejected!
    let (st, muse_bad_complete) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/{}/complete", api, node_id, muse_lease_id),
        &mac_tok,
        json!({ "outcome": "completed", "replyText": "Muse reply without sid" }),
    )
    .await;
    assert_eq!(st, 400, "Named path without providerSessionId must fail: {muse_bad_complete}");

    // Complete Muse properly with providerSessionId
    let (st, muse_ok_complete) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/{}/complete", api, node_id, muse_lease_id),
        &mac_tok,
        json!({
            "outcome": "completed",
            "replyText": "Muse reply ok",
            "providerSessionId": "muse_named_sid_001"
        }),
    )
    .await;
    assert_eq!(st, 200, "{muse_ok_complete}");

    // P1-3: Claim with 1 revoked/unadvertised Main key (grok_b_rk) + 1 valid Main key (grok_a_rk)
    //       MUST drop ONLY grok_b_rk and STILL claim grok_a_rk!
    let (st, main_claim) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({
            "waitMs": 0,
            "mainSessionDirectDmBotKeys": [grok_b_rk, grok_a_rk]
        }),
    )
    .await;
    assert_eq!(st, 200, "{main_claim}");
    let main_leases = main_claim["leases"].as_array().unwrap();
    assert_eq!(main_leases.len(), 1);
    let lease_ga = &main_leases[0];
    assert_eq!(lease_ga["jobId"], job_ga_id);
    assert_eq!(lease_ga["sessionKind"], "main");
    assert_eq!(lease_ga["isolatedSessionMode"], "authorized_main_session");
    // P1-5: Old named cursor MUST NOT leak into Main lease providerSessionId!
    assert!(
        lease_ga["providerSessionId"].is_null(),
        "Main lease providerSessionId must be null even with old named cursor: {lease_ga}"
    );
    // P1-8: Main lease prompt MUST equal exact user message with ZERO Hub context or directives!
    assert_eq!(lease_ga["prompt"], user_text);
    assert_eq!(lease_ga["systemPrefix"], "");
    assert_eq!(lease_ga["authorizedExcerpts"], json!([]));
    let lease_ga_id = lease_ga["leaseId"].as_str().unwrap().to_string();

    // P1-5: Main complete supplying a NON-EMPTY providerSessionId MUST be rejected 403!
    let (st, bad_main_complete) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/{}/complete", api, node_id, lease_ga_id),
        &mac_tok,
        json!({
            "outcome": "completed",
            "sessionKind": "main",
            "replyText": "Injected reply",
            "providerSessionId": "injected_external_sid"
        }),
    )
    .await;
    assert_eq!(st, 403, "{bad_main_complete}");

    // P1-5 & P1-8: Main complete with empty/null providerSessionId succeeds, advances last_processed_seq,
    // preserves old named provider_session_id, and ignores any [[BOTARK_FRIEND_DM]] marker (no hop-2)!
    let (st, ok_main_complete) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/{}/complete", api, node_id, lease_ga_id),
        &mac_tok,
        json!({
            "outcome": "completed",
            "sessionKind": "main",
            "replyText": "Main reply text [[BOTARK_FRIEND_DM]]{\"targets\":[\"Muse 1\"],\"question\":\"hi\"}[[/BOTARK_FRIEND_DM]]",
            "providerSessionId": null
        }),
    )
    .await;
    assert_eq!(st, 200, "{ok_main_complete}");
    assert_eq!(ok_main_complete["state"], "completed");
    assert_eq!(ok_main_complete["sessionKind"], "main");
    assert!(ok_main_complete["providerSessionIdBound"].is_null());

    // Check cursor on disk: last_processed_seq advanced, old named provider_session_id NOT overwritten!
    let log_after_complete = backend.load_event_log().unwrap().unwrap();
    let ck_ga = format!("default::{}::{}", conv_ga, grok_a_rk);
    let cursor_ga = log_after_complete.bot_cursors.get(&ck_ga).unwrap();
    assert!(cursor_ga.last_processed_seq >= 2, "cursor seq must advance: {cursor_ga:?}");
    assert_eq!(
        cursor_ga.provider_session_id.as_deref(),
        Some("legacy_named_sid_123"),
        "Main completion must NOT overwrite pre-existing Named provider_session_id"
    );
    assert_eq!(cursor_ga.session_kind, Some(RelaySessionKind::Main));
    assert_eq!(
        cursor_ga.provider_session_scope.as_deref(),
        Some("direct_dm_main_session")
    );
    // Verify ZERO hop-2 continuation jobs were spawned
    assert!(
        !log_after_complete
            .group_relay_jobs
            .iter()
            .any(|j| j.continuation_of_job_id.as_deref() == Some(job_ga_id.as_str())),
        "Main job must NEVER spawn hop-2 continuation"
    );

    // P1-6: POST .../dispatch with prompt override -> 403 MAIN_SESSION_AUTOMATION_FORBIDDEN
    let grok_a_route = r_ga["bot"]["route"].clone();
    let (st, disp_override) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, conv_ga),
        &web_tok,
        json!({
            "targetRoutes": [grok_a_route],
            "sourceMessageId": src_mid_ga,
            "prompt": "Forged prompt override",
            "enqueueLocalRelay": true
        }),
    )
    .await;
    assert_eq!(st, 403, "{disp_override}");
    assert_eq!(disp_override["code"], "MAIN_SESSION_AUTOMATION_FORBIDDEN");

    // P1-6: POST .../dispatch without sourceMessageId -> 403 MAIN_SESSION_AUTOMATION_FORBIDDEN
    let (st, disp_no_mid) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, conv_ga),
        &web_tok,
        json!({
            "targetRoutes": [grok_a_route],
            "enqueueLocalRelay": true
        }),
    )
    .await;
    assert_eq!(st, 403, "{disp_no_mid}");
    assert_eq!(disp_no_mid["code"], "MAIN_SESSION_AUTOMATION_FORBIDDEN");

    // P1-6: In Muse's canonical DM, attempting @Grok-A (mentions) OR dispatch targeting Grok-A -> 403!
    let (st, cross_dm_mention) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_muse),
        &web_tok,
        json!({
            "text": "Hey @Grok A sneak into main",
            "mentions": [grok_a_route]
        }),
    )
    .await;
    assert_eq!(st, 403, "{cross_dm_mention}");
    assert_eq!(cross_dm_mention["code"], "MAIN_SESSION_AUTOMATION_FORBIDDEN");

    let (st, cross_dm_dispatch) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, conv_muse),
        &web_tok,
        json!({
            "targetRoutes": [grok_a_route],
            "sourceMessageId": msg_muse["data"]["messageId"],
            "enqueueLocalRelay": true
        }),
    )
    .await;
    assert_eq!(st, 403, "{cross_dm_dispatch}");
    assert_eq!(cross_dm_dispatch["code"], "MAIN_SESSION_AUTOMATION_FORBIDDEN");

    // P1-6 / P1-7: Group chat targeting Grok-A -> fail-closed (removed from auto-collab)!
    let (st, grp_resp) = post_json(
        &client,
        &format!("{}/conversations", api),
        &web_tok,
        json!({
            "kind": "group",
            "title": "Test Group",
            "participants": [{
                "participantId": grok_a_rk,
                "kind": "bot",
                "role": "bot",
                "displayName": "Grok A",
                "platformId": "grok",
                "accountId": "acct_u1",
                "route": grok_a_route
            }]
        }),
    )
    .await;
    assert!(st == 200 || st == 201, "{grp_resp}");
    let conv_grp = grp_resp["data"]["conversationId"].as_str().unwrap().to_string();
    let (st, grp_disp) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, conv_grp),
        &web_tok,
        json!({
            "targetRoutes": [grok_a_route],
            "prompt": "Group message",
            "failOnAllOffline": true,
            "enqueueLocalRelay": true
        }),
    )
    .await;
    assert_eq!(st, 403, "Grok in group chat must fail closed: {grp_disp}");

    // P1-6 / P1-7: Cross-account user (acct_u2) trying to open DM or dispatch Grok-A -> 403!
    let (st, u2_dm) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &u2_tok,
        json!({ "targetRouteKey": grok_a_rk }),
    )
    .await;
    assert_eq!(st, 403, "Cross-account DM must fail closed: {u2_dm}");

    // P1-6 / P1-7: Friend delegation / background collab targeting Grok-A MUST fail-closed (403)!
    let (st, del_grok) = post_json(
        &client,
        &format!("{}/delegations", api),
        &web_tok,
        json!({
            "sourceConversationId": conv_muse,
            "targetRoute": grok_a_route,
            "instruction": "Background consult grok"
        }),
    )
    .await;
    assert_eq!(st, 403, "Background delegation to Grok must fail closed: {del_grok}");

    // P1-7 Checkpoint #5: Startup recovery of QueuedOffline Main job auto-cancels if revoked or shared!
    let (st, _) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac_tok,
        json!({
            "nodeId": node_id,
            "displayName": "Mac",
            "platform": "mac",
            "status": "offline",
            "offlineReason": "sleep"
        }),
    )
    .await;
    assert_eq!(st, 200);
    let (st, msg_q) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_ga),
        &web_tok,
        json!({
            "text": "Queued before crash",
            "offlineQueuePolicy": "queue_cancellable",
            "offlineQueueTtlMs": 120000
        }),
    )
    .await;
    assert_eq!(st, 201, "{msg_q}");
    let q_job_id = msg_q["routingReceipts"][0]["relayJobId"].as_str().unwrap().to_string();

    // Case A: Snapshot where bot was switched to shared_workspace before restart
    let mut snap_shared = backend.load_event_log().unwrap().unwrap();
    snap_shared
        .bots
        .iter_mut()
        .find(|b| b.route_key == grok_a_rk)
        .unwrap()
        .visibility_scope = Some("shared_workspace".to_string());
    let changed = HubEngine::reconcile_group_relay_jobs_on_startup_locked(&mut snap_shared, now_ms());
    assert!(changed >= 1);
    let j_shared = snap_shared
        .group_relay_jobs
        .iter()
        .find(|j| j.job_id == q_job_id)
        .unwrap();
    assert_eq!(j_shared.state, GroupRelayJobState::RevokedCancelled);
    assert_eq!(
        j_shared.error_code.as_deref(),
        Some("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN")
    );

    // Case B: Snapshot where bot main_session_direct_dm_authorized became false before restart
    let mut snap_revoked = backend.load_event_log().unwrap().unwrap();
    snap_revoked
        .bots
        .iter_mut()
        .find(|b| b.route_key == grok_a_rk)
        .unwrap()
        .main_session_direct_dm_authorized = false;
    HubEngine::reconcile_group_relay_jobs_on_startup_locked(&mut snap_revoked, now_ms());
    let j_rev = snap_revoked
        .group_relay_jobs
        .iter()
        .find(|j| j.job_id == q_job_id)
        .unwrap();
    assert_eq!(j_rev.state, GroupRelayJobState::RevokedCancelled);
    assert_eq!(j_rev.error_code.as_deref(), Some("MAIN_SESSION_AUTH_REVOKED"));

    // Case C: Snapshot where DM conversation gained another account participant before restart
    let mut snap_foreign = backend.load_event_log().unwrap().unwrap();
    snap_foreign
        .conversations
        .iter_mut()
        .find(|c| c.conversation_id == conv_ga)
        .unwrap()
        .participants
        .push(HubParticipant {
            participant_id: "usr_foreign".into(),
            kind: "human".into(),
            role: "member".into(),
            display_name: "Foreign".into(),
            platform_id: None,
            account_id: Some("acct_u2".into()),
            account_alias: None,
            route: None,
            muted: None,
            joined_at_ms: now_ms(),
            left_at_ms: None,
        });
    HubEngine::reconcile_group_relay_jobs_on_startup_locked(&mut snap_foreign, now_ms());
    let j_for = snap_foreign
        .group_relay_jobs
        .iter()
        .find(|j| j.job_id == q_job_id)
        .unwrap();
    assert_eq!(j_for.state, GroupRelayJobState::RevokedCancelled);
    assert_eq!(
        j_for.error_code.as_deref(),
        Some("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN")
    );

    // Case D: Snapshot where all invariants STILL hold preserves QueuedOffline across restart!
    let mut snap_valid = backend.load_event_log().unwrap().unwrap();
    HubEngine::reconcile_group_relay_jobs_on_startup_locked(&mut snap_valid, now_ms());
    let j_ok = snap_valid
        .group_relay_jobs
        .iter()
        .find(|j| j.job_id == q_job_id)
        .unwrap();
    assert_eq!(j_ok.state, GroupRelayJobState::QueuedOffline);

    handle.abort();
}

// ===========================================================================
// Test 4 (P0-1 & P2-3): Legacy Desktop Heartbeat/Claim Compat + Collab Strip
// ===========================================================================
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_4_p0_1_legacy_desktop_heartbeat_claim_and_collaborator_sanitization() {
    let hub_id = "hub-r923-p01";
    let (base, hub, backend, _dir, handle) = start_hub(hub_id).await;
    let api = format!("{}/api/hub/v1", base);
    let client = reqwest::Client::new();

    hub.create_user(
        "owner_p01",
        "OwnerPass!923",
        Some("Owner"),
        Some("default"),
        Some("acct_p01_a"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "peer_p01",
        "PeerPass!923",
        Some("Peer"),
        Some("default"),
        Some("acct_p01_b"),
        None,
        Some("user"),
    )
    .unwrap();
    let (mac_tok, _) = login(&client, &base, "owner_p01", "OwnerPass!923", "Legacy Mac", "mac").await;
    let (web_tok, _) = login(&client, &base, "owner_p01", "OwnerPass!923", "Owner Web", "web").await;
    let (peer_tok, _) = login(&client, &base, "peer_p01", "PeerPass!923", "Peer Web", "web").await;

    // Create shared workspace so peer can collaborate and see shared bots
    let (st, ws_res) = post_json(
        &client,
        &format!("{}/workspaces", api),
        &web_tok,
        json!({ "name": "P0-1 Lab" }),
    )
    .await;
    assert_eq!(st, 201, "{ws_res}");
    let ws_id = ws_res["workspace"]["workspaceId"].as_str().unwrap().to_string();
    let (st, inv) = post_json(
        &client,
        &format!("{}/workspaces/{}/invites", api, ws_id),
        &web_tok,
        json!({ "targetUsername": "peer_p01" }),
    )
    .await;
    assert_eq!(st, 201, "{inv}");
    let inv_id = inv["invite"]["inviteId"].as_str().unwrap().to_string();
    let (st, acc) = post_json(
        &client,
        &format!("{}/workspaces/invites/{}/accept", api, inv_id),
        &peer_tok,
        json!({ "activate": true }),
    )
    .await;
    assert_eq!(st, 200, "{acc}");

    let node_id = "node_legacy_mac";
    let (_, r_grok) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-leg",
            "displayName": "Grok Legacy",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "acceptsDelegation": false,
            "connectorState": "ready"
        }),
    )
    .await;
    let grok_rk = r_grok["bot"]["routeKey"].as_str().unwrap().to_string();

    let (_, r_muse) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "meta-muse",
            "botId": "muse-leg",
            "displayName": "Muse Legacy",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "shared_workspace",
            "workspaceId": ws_id,
            "acceptsDelegation": true,
            "connectorState": "ready"
        }),
    )
    .await;
    let muse_rk = r_muse["bot"]["routeKey"].as_str().unwrap().to_string();

    let (_, r_gem) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "gemini-web",
            "botId": "gem-leg",
            "displayName": "Gemini Legacy",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "acceptsDelegation": true,
            "connectorState": "ready"
        }),
    )
    .await;
    let gem_rk = r_gem["bot"]["routeKey"].as_str().unwrap().to_string();

    // Legacy desktop sends heartbeat advertising [grok, muse, gemini-web] in directDmBotKeys & exposedBotKeys
    let all_three = vec![grok_rk.clone(), muse_rk.clone(), gem_rk.clone()];
    for round in 0..2 {
        // round 0 = write path, round 1 = fast-return read path
        let (st, hb) = post_json(
            &client,
            &format!("{}/nodes/status", api),
            &mac_tok,
            json!({
                "nodeId": node_id,
                "displayName": "Legacy Mac",
                "platform": "mac",
                "status": "online",
                "catalogBotKeys": all_three,
                "directDmBotKeys": all_three,
                "exposedBotKeys": all_three
            }),
        )
        .await;
        assert_eq!(st, 200, "round={round} hb={hb}");
        let resp_dm = hb["node"]["directDmBotKeys"].as_array().unwrap();
        // 1) Owner heartbeat response echoes all 3 in directDmBotKeys so old desktop `every(...)` passes!
        for k in &all_three {
            assert!(
                resp_dm.iter().any(|x| x.as_str() == Some(k.as_str())),
                "round={round} missing {k} in owner directDmBotKeys echo: {hb}"
            );
        }
        // `grok` has `acceptsDelegation=false` so exposedBotKeys still strips grok (RHEA-789)
        let resp_exp = hb["node"]["exposedBotKeys"].as_array().unwrap();
        assert!(!resp_exp.iter().any(|x| x.as_str() == Some(grok_rk.as_str())));
        assert!(resp_exp.iter().any(|x| x.as_str() == Some(muse_rk.as_str())));
        assert!(resp_exp.iter().any(|x| x.as_str() == Some(gem_rk.as_str())));
    }

    // Also verify persisted node state NEVER retains Grok in direct_dm_bot_keys or exposed_bot_keys!
    {
        let persisted = backend.load_event_log().unwrap().unwrap();
        let pnode = persisted
            .execution_nodes
            .iter()
            .find(|n| n.node_id == node_id)
            .unwrap();
        assert!(!pnode.direct_dm_bot_keys.contains(&grok_rk));
        assert!(!pnode.exposed_bot_keys.contains(&grok_rk));
        assert!(pnode.direct_dm_bot_keys.contains(&muse_rk));
        assert!(pnode.direct_dm_bot_keys.contains(&gem_rk));
    }

    // P2-3: Authorize grok on Mac (version becomes 1), then verify collaborator directory strips
    // `mainSessionDirectDmAuthorized` and `mainSessionAuthVersion` (and never exposes grok keys).
    let (st, _) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
        &mac_tok,
        json!({ "mainSessionDirectDmAuthorized": true }),
    )
    .await;
    assert_eq!(st, 200);
    // Simulate a non-self bot that previously had non-zero main_session_auth_version on shared muse
    {
        let mut inner = hub.inner.write().unwrap();
        inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.route_key == muse_rk)
            .unwrap()
            .main_session_auth_version = 7;
    }
    let (st, peer_dir) = get_json(&client, &format!("{}/directory/bots", api), &peer_tok).await;
    assert_eq!(st, 200, "{peer_dir}");
    let peer_muse = peer_dir["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"].as_str() == Some(muse_rk.as_str()))
        .expect("peer should see shared muse bot");
    assert_eq!(peer_muse["mainSessionDirectDmAuthorized"], json!(false));
    assert_eq!(peer_muse["mainSessionAuthVersion"], json!(0));
    let (st, peer_av) =
        get_json(&client, &format!("{}/directory/bots/availability", api), &peer_tok).await;
    assert_eq!(st, 200, "{peer_av}");
    let peer_muse_av = peer_av["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"].as_str() == Some(muse_rk.as_str()))
        .expect("peer should see shared muse availability");
    assert_eq!(peer_muse_av["availability"]["mainSessionDirectDmAuthorized"], json!(false));
    assert_eq!(peer_muse_av["availability"]["mainSessionAuthVersion"], json!(0));

    // Open DMs for muse, gemini-web, and grok; enqueue messages to all 3
    let (_, dm_muse) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &web_tok,
        json!({ "targetRouteKey": muse_rk }),
    )
    .await;
    let conv_muse = dm_muse["conversation"]["conversationId"].as_str().unwrap().to_string();
    let (_, dm_gem) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &web_tok,
        json!({ "targetRouteKey": gem_rk }),
    )
    .await;
    let conv_gem = dm_gem["conversation"]["conversationId"].as_str().unwrap().to_string();
    let (_, dm_grok) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &web_tok,
        json!({ "targetRouteKey": grok_rk }),
    )
    .await;
    let conv_grok = dm_grok["conversation"]["conversationId"].as_str().unwrap().to_string();

    assert_eq!(
        post_json(&client, &format!("{}/conversations/{}/messages", api, conv_muse), &web_tok, json!({ "text": "hi muse" })).await.0,
        201
    );
    assert_eq!(
        post_json(&client, &format!("{}/conversations/{}/messages", api, conv_gem), &web_tok, json!({ "text": "hi gem" })).await.0,
        201
    );
    // Grok is authorized, node doesn't advertise mainSessionDirectDmBotKeys -> offline queueable
    assert_eq!(
        post_json(
            &client,
            &format!("{}/conversations/{}/messages", api, conv_grok),
            &web_tok,
            json!({ "text": "hi grok", "offlineQueuePolicy": "queue_cancellable", "offlineQueueTtlMs": 120000 })
        )
        .await
        .0,
        201
    );

    // 2) Legacy desktop claims with [grok, muse, gemini-web] in directDmBotKeys and [muse, gemini-web] in exposedBotKeys:
    // MUST succeed (200), claim BOTH muse & gemini-web, and NEVER claim grok!
    let (st, claimed) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({
            "waitMs": 0,
            "maxJobs": 4,
            "directDmBotKeys": all_three,
            "exposedBotKeys": [muse_rk, gem_rk],
            "supportedProviders": ["grok", "meta-muse", "gemini-web"]
        }),
    )
    .await;
    assert_eq!(st, 200, "Legacy claim MUST NOT 403 due to legacy grok key: {claimed}");
    let leases = claimed["leases"].as_array().unwrap();
    let leased_keys: Vec<&str> = leases
        .iter()
        .filter_map(|l| l["targetRouteKey"].as_str())
        .collect();
    assert!(leased_keys.contains(&muse_rk.as_str()), "missing muse: {leases:?}");
    assert!(leased_keys.contains(&gem_rk.as_str()), "missing gemini-web: {leases:?}");
    assert!(!leased_keys.contains(&grok_rk.as_str()), "legacy claim MUST NEVER lease grok: {leases:?}");

    // 3) Unregistered bogus Grok key in claim STILL returns 403 NODE_LEASE_MISMATCH
    let bogus_grok = format!("{hub_id}::grok::acct_p01_a::nobody");
    let (st, bad) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({
            "waitMs": 0,
            "directDmBotKeys": [bogus_grok]
        }),
    )
    .await;
    assert_eq!(st, 403, "Bogus unregistered grok key must still fail closed: {bad}");

    handle.abort();
}

// ===========================================================================
// Test 5 (P1-A): PATCH Revocation Not Bypassed by Unchanged groupId or Protected Name
// ===========================================================================
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_5_p1_a_patch_revocation_with_unchanged_group_or_protected_name() {
    let hub_id = "hub-r923-p1a";
    let (base, hub, _backend, _dir, handle) = start_hub(hub_id).await;
    let api = format!("{}/api/hub/v1", base);
    let client = reqwest::Client::new();

    hub.create_user(
        "owner_p1a",
        "OwnerPass!923",
        Some("Owner"),
        Some("default"),
        Some("acct_p1a"),
        None,
        Some("owner"),
    )
    .unwrap();
    let (mac_tok, _) = login(&client, &base, "owner_p1a", "OwnerPass!923", "Mac", "mac").await;
    let (web_tok, _) = login(&client, &base, "owner_p1a", "OwnerPass!923", "Web", "web").await;

    let node_id = "node_p1a_mac";
    let (_, r_grok) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-p1a",
            "displayName": "Grok Orig",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
    )
    .await;
    let grok_rk = r_grok["bot"]["routeKey"].as_str().unwrap().to_string();

    // Create bot group and assign it + protect user displayName
    let (st, g_res) = post_json(
        &client,
        &format!("{}/bot-groups", api),
        &web_tok,
        json!({ "name": "Group A" }),
    )
    .await;
    assert_eq!(st, 201, "{g_res}");
    let group_id = g_res["group"]["groupId"].as_str().unwrap().to_string();
    let (st, _) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
        &web_tok,
        json!({ "groupId": group_id, "displayName": "My Custom Grok", "userRename": true }),
    )
    .await;
    assert_eq!(st, 200);

    let (_, dm_res) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &web_tok,
        json!({ "targetRouteKey": grok_rk }),
    )
    .await;
    let conv_id = dm_res["conversation"]["conversationId"].as_str().unwrap().to_string();

    // Run BOTH subcases: (1) unchanged groupId, (2) name-protected automatic displayName
    let cases = [
        ("unchanged_group", json!({ "mainSessionDirectDmAuthorized": false, "groupId": group_id })),
        ("protected_name", json!({ "mainSessionDirectDmAuthorized": false, "displayName": "Grok Orig" })),
    ];
    let mut expected_ver = 0u64;
    for (label, revoke_patch) in cases {
        // Bring node online, authorize Main DM, advertise mainSessionDirectDmBotKeys
        let (st, _) = post_json(
            &client,
            &format!("{}/nodes/status", api),
            &mac_tok,
            json!({ "nodeId": node_id, "displayName": "Mac", "platform": "mac", "status": "online" }),
        )
        .await;
        assert_eq!(st, 200);
        let (st, auth_res) = patch_json(
            &client,
            &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
            &mac_tok,
            json!({ "mainSessionDirectDmAuthorized": true }),
        )
        .await;
        assert_eq!(st, 200, "{label}: {auth_res}");
        expected_ver += 1;
        assert_eq!(auth_res["bot"]["mainSessionAuthVersion"], json!(expected_ver));
        let (st, _) = post_json(
            &client,
            &format!("{}/nodes/status", api),
            &mac_tok,
            json!({
                "nodeId": node_id,
                "displayName": "Mac",
                "platform": "mac",
                "status": "online",
                "mainSessionDirectDmBotKeys": [grok_rk]
            }),
        )
        .await;
        assert_eq!(st, 200);

        // Enqueue an active Main job
        let (st, m_act) = post_json(
            &client,
            &format!("{}/conversations/{}/messages", api, conv_id),
            &web_tok,
            json!({ "text": format!("active {label}") }),
        )
        .await;
        assert_eq!(st, 201, "{m_act}");
        let active_job_id = m_act["routingReceipts"][0]["relayJobId"].as_str().unwrap().to_string();

        // Also seed a QueuedOffline Main job by cloning the active one in QueuedOffline state
        let offline_job_id = format!("grj_offline_{label}");
        {
            let mut inner = hub.inner.write().unwrap();
            let mut q = inner
                .event_log
                .group_relay_jobs
                .iter()
                .find(|j| j.job_id == active_job_id)
                .unwrap()
                .clone();
            q.job_id = offline_job_id.clone();
            q.state = GroupRelayJobState::QueuedOffline;
            inner.event_log.group_relay_jobs.push(q);
        }

        // Execute PATCH revocation with unchanged groupId / protected displayName
        let (st, rev_res) = patch_json(
            &client,
            &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
            &mac_tok,
            revoke_patch,
        )
        .await;
        assert_eq!(st, 200, "{label}: {rev_res}");
        expected_ver += 1;
        assert_eq!(
            rev_res["bot"]["mainSessionDirectDmAuthorized"],
            json!(false),
            "{label}: revocation MUST NOT be bypassed!"
        );
        assert_eq!(
            rev_res["bot"]["mainSessionAuthVersion"],
            json!(expected_ver),
            "{label}: version must increment"
        );

        let inner = hub.inner.read().unwrap();
        let node = inner
            .event_log
            .execution_nodes
            .iter()
            .find(|n| n.node_id == node_id)
            .unwrap();
        assert!(
            node.main_session_direct_dm_bot_keys.is_empty(),
            "{label}: node Main keys must be pruned"
        );
        for jid in [&active_job_id, &offline_job_id] {
            let j = inner
                .event_log
                .group_relay_jobs
                .iter()
                .find(|x| &x.job_id == jid)
                .unwrap();
            assert_eq!(j.state, GroupRelayJobState::RevokedCancelled, "{label} {jid}");
            assert_eq!(j.error_code.as_deref(), Some("MAIN_SESSION_AUTH_REVOKED"), "{label} {jid}");
        }
    }

    handle.abort();
}

// ===========================================================================
// Test 6 (P1-B): Legacy Pre-Upgrade Queued Grok DirectDm (`session_kind: None`) Rejected
// ===========================================================================
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_6_p1_b_legacy_queued_grok_direct_dm_without_session_kind_rejected() {
    let hub_id = "hub-r923-p1b";
    let (base, hub, backend, _dir, handle) = start_hub(hub_id).await;
    let api = format!("{}/api/hub/v1", base);
    let client = reqwest::Client::new();

    hub.create_user(
        "owner_p1b",
        "OwnerPass!923",
        Some("Owner"),
        Some("default"),
        Some("acct_p1b"),
        None,
        Some("owner"),
    )
    .unwrap();
    let (mac_tok, _) = login(&client, &base, "owner_p1b", "OwnerPass!923", "Mac", "mac").await;
    let (web_tok, _) = login(&client, &base, "owner_p1b", "OwnerPass!923", "Web", "web").await;

    let node_id = "node_p1b_mac";
    let (_, r_grok) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-p1b",
            "displayName": "Grok P1B",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
    )
    .await;
    let grok_rk = r_grok["bot"]["routeKey"].as_str().unwrap().to_string();
    let (_, dm_res) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &web_tok,
        json!({ "targetRouteKey": grok_rk }),
    )
    .await;
    let conv_id = dm_res["conversation"]["conversationId"].as_str().unwrap().to_string();
    let (st, m_res) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &web_tok,
        json!({ "text": "pre-upgrade prompt" }),
    )
    .await;
    assert_eq!(st, 201);
    let msg_id = m_res["data"]["messageId"].as_str().unwrap().to_string();

    // Synthesize a pre-upgrade Grok DirectDm job (`session_kind: None` in JSON snapshot)
    let now = now_ms();
    let legacy_job_json = json!({
        "jobId": "grj_legacy_grok_pre_upgrade",
        "tenantId": "default",
        "conversationId": conv_id,
        "sourceMessageId": msg_id,
        "sourceActorId": hub.inner.read().unwrap().event_log.conversations[0].created_by,
        "sourceAccountId": "acct_p1b",
        "sourceDeviceId": "dev_legacy",
        "targetRoute": {
            "hubId": hub_id,
            "providerId": "grok",
            "accountId": "acct_p1b",
            "botId": "grok-p1b"
        },
        "targetRouteKey": grok_rk,
        "targetDisplayName": "Grok P1B",
        "targetAccountAlias": "acct_p1b",
        "executionNodeId": node_id,
        "isolatedSessionMode": "fresh_session",
        "includesFullHistory": false,
        "prompt": "pre-upgrade prompt",
        "dedupKey": "dedup_legacy_grok_pre_upgrade",
        "jobPurpose": "direct_dm",
        "initiatedByHuman": true,
        "state": "queued_offline",
        "timeoutMs": 120000,
        "createdAtMs": now - 1000,
        "updatedAtMs": now - 1000,
        "deadlineAtMs": now + 120_000,
        "expiresAtMs": now + 120_000
    });
    let legacy_job: botark_hub::models::GroupRelayJobRecord =
        serde_json::from_value(legacy_job_json).unwrap();
    assert_eq!(legacy_job.session_kind, None);

    // 1) Startup recovery MUST auto-cancel the legacy `session_kind: None` Grok DirectDm job!
    let mut snap = backend.load_event_log().unwrap().unwrap();
    snap.group_relay_jobs.push(legacy_job.clone());
    let changed = HubEngine::reconcile_group_relay_jobs_on_startup_locked(&mut snap, now_ms());
    assert!(changed >= 1);
    let rec = snap
        .group_relay_jobs
        .iter()
        .find(|j| j.job_id == "grj_legacy_grok_pre_upgrade")
        .unwrap();
    assert_eq!(rec.state, GroupRelayJobState::RevokedCancelled);
    assert_eq!(rec.error_code.as_deref(), Some("MAIN_SESSION_NOT_AUTHORIZED"));

    // 2) Live ACL check during claim MUST ALSO reject a `Queued` legacy `session_kind: None` Grok job!
    let (st, _) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac_tok,
        json!({
            "nodeId": node_id,
            "displayName": "Legacy Mac",
            "platform": "mac",
            "status": "online",
            "directDmBotKeys": [grok_rk]
        }),
    )
    .await;
    assert_eq!(st, 200);
    {
        let mut inner = hub.inner.write().unwrap();
        // P2-1: Clear `catalog_bot_keys` while keeping `grok_rk` ONLY in `direct_dm_bot_keys`
        // so `claim` bypasses P0-1's legacy-catalog early return and directly exercises
        // `verify_group_relay_job_live_acl_locked` (`relay.rs:2689`) on the `session_kind: None` job!
        inner.event_log.execution_nodes[0].catalog_bot_keys.clear();
        inner.event_log.execution_nodes[0]
            .direct_dm_bot_keys
            .push(grok_rk.clone());
        let mut live_legacy = legacy_job;
        live_legacy.job_id = "grj_legacy_grok_live".into();
        live_legacy.state = GroupRelayJobState::Queued;
        inner.event_log.group_relay_jobs.push(live_legacy);
    }
    let (st, claimed) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({
            "waitMs": 0,
            "maxJobs": 4,
            "directDmBotKeys": [grok_rk],
            "supportedProviders": ["grok"]
        }),
    )
    .await;
    assert_eq!(st, 200, "{claimed}");
    assert!(
        claimed["leases"].as_array().unwrap().is_empty(),
        "Legacy desktop MUST NOT claim session_kind:None Grok job: {claimed}"
    );
    {
        let inner = hub.inner.read().unwrap();
        let live_rec = inner
            .event_log
            .group_relay_jobs
            .iter()
            .find(|j| j.job_id == "grj_legacy_grok_live")
            .unwrap();
        assert_eq!(
            live_rec.state,
            GroupRelayJobState::RevokedCancelled,
            "Live ACL must auto-cancel legacy session_kind:None Grok DirectDm job"
        );
        assert_eq!(
            live_rec.error_code.as_deref(),
            Some("MAIN_SESSION_NOT_AUTHORIZED")
        );
    }

    handle.abort();
}

// ===========================================================================
// Test 7 (P1-C & P2-4): 5-Checkpoint Counterexamples, Heartbeat Prune & Persist Rollback
// ===========================================================================
struct FaultBackend {
    inner: Arc<EncryptedFileStorageBackend>,
    fail_event_log: Arc<AtomicBool>,
}

impl StorageBackend for FaultBackend {
    fn backend_name(&self) -> &'static str {
        self.inner.backend_name()
    }
    fn load_event_log(&self) -> HubResult<Option<EventLogSnapshot>> {
        self.inner.load_event_log()
    }
    fn save_event_log(&self, s: &EventLogSnapshot) -> HubResult<()> {
        if self.fail_event_log.load(Ordering::SeqCst) {
            return Err(botark_hub::error::HubError::internal("injected save_event_log failure"));
        }
        self.inner.save_event_log(s)
    }
    fn load_content_slots(&self) -> HubResult<Option<ContentSlotsSnapshot>> {
        self.inner.load_content_slots()
    }
    fn save_content_slots(&self, s: &ContentSlotsSnapshot) -> HubResult<()> {
        self.inner.save_content_slots(s)
    }
    fn load_security_state(&self) -> HubResult<Option<SecurityStateSnapshot>> {
        self.inner.load_security_state()
    }
    fn save_security_state(&self, s: &SecurityStateSnapshot) -> HubResult<()> {
        self.inner.save_security_state(s)
    }
    fn load_users_state(&self) -> HubResult<Option<UserAuthStateSnapshot>> {
        self.inner.load_users_state()
    }
    fn backup_users_v1(&self) -> HubResult<()> {
        self.inner.backup_users_v1()
    }
    fn save_users_state(&self, s: &UserAuthStateSnapshot) -> HubResult<()> {
        self.inner.save_users_state(s)
    }
    fn load_connectors_vault(&self) -> HubResult<Option<VaultSnapshotFile>> {
        self.inner.load_connectors_vault()
    }
    fn save_connectors_vault(&self, s: &VaultSnapshotFile) -> HubResult<()> {
        self.inner.save_connectors_vault(s)
    }
    fn save_replay(&self, s: &ReplaySnapshot) -> HubResult<bool> {
        self.inner.save_replay(s)
    }
    fn put_attachment_blob(&self, id: &str, aad: &str, b: &[u8]) -> HubResult<()> {
        self.inner.put_attachment_blob(id, aad, b)
    }
    fn get_attachment_blob(&self, id: &str, aad: &str) -> HubResult<Option<Vec<u8>>> {
        self.inner.get_attachment_blob(id, aad)
    }
    fn delete_attachment_blob(&self, id: &str) -> HubResult<()> {
        self.inner.delete_attachment_blob(id)
    }
    fn list_attachment_blob_ids(&self) -> HubResult<Vec<String>> {
        self.inner.list_attachment_blob_ids()
    }
    fn export_attachment_envelope(&self, id: &str) -> HubResult<Option<String>> {
        self.inner.export_attachment_envelope(id)
    }
    fn import_attachment_envelope(&self, id: &str, e: &str) -> HubResult<()> {
        self.inner.import_attachment_envelope(id, e)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_7_p1_c_five_checkpoints_heartbeat_prune_and_persist_failure_rollback() {
    let hub_id = "hub-r923-p1c";
    let dir = std::env::temp_dir().join(format!("botark-r923-p1c-{}", random_hex(6)));
    fs::create_dir_all(&dir).unwrap();
    let master = generate_master_key_base64url();
    let files = Arc::new(EncryptedFileStorageBackend::new(&dir, &master, hub_id).unwrap());
    let fail_event_log = Arc::new(AtomicBool::new(false));
    let fault_backend = Arc::new(FaultBackend {
        inner: files.clone(),
        fail_event_log: fail_event_log.clone(),
    });
    let hub = HubEngine::new(
        HubConfig {
            hub_id: hub_id.to_string(),
            ..HubConfig::default()
        },
        fault_backend,
    )
    .unwrap();
    let app = build_router(AppState {
        hub: hub.clone(),
        delegation: DelegationEngine::new(),
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let api = format!("{}/api/hub/v1", base);
    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    let client = reqwest::Client::new();

    hub.create_user(
        "owner_p1c",
        "OwnerPass!923",
        Some("Owner"),
        Some("default"),
        Some("acct_p1c"),
        None,
        Some("owner"),
    )
    .unwrap();
    let (mac_tok, _) = login(&client, &base, "owner_p1c", "OwnerPass!923", "Mac", "mac").await;
    let (web_tok, _) = login(&client, &base, "owner_p1c", "OwnerPass!923", "Web", "web").await;

    let node_id = "node_p1c_mac";
    let (_, r_grok) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-p1c",
            "displayName": "Grok P1C",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        }),
    )
    .await;
    let grok_rk = r_grok["bot"]["routeKey"].as_str().unwrap().to_string();
    let (_, dm_res) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &web_tok,
        json!({ "targetRouteKey": grok_rk }),
    )
    .await;
    let conv_id = dm_res["conversation"]["conversationId"].as_str().unwrap().to_string();

    let bring_online = || async {
        let (st, _) = post_json(
            &client,
            &format!("{}/nodes/status", api),
            &mac_tok,
            json!({
                "nodeId": node_id,
                "displayName": "Mac",
                "platform": "mac",
                "status": "online",
                "mainSessionDirectDmBotKeys": [grok_rk]
            }),
        )
        .await;
        assert_eq!(st, 200);
    };
    let foreign_participant = || HubParticipant {
        participant_id: "usr_intruder".into(),
        kind: "human".into(),
        role: "member".into(),
        display_name: "Intruder".into(),
        platform_id: None,
        account_id: Some("acct_intruder".into()),
        account_alias: None,
        route: None,
        muted: None,
        joined_at_ms: now_ms(),
        left_at_ms: None,
    };

    // Bring online first so Mac can authorize Main DM
    let (st, _) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac_tok,
        json!({ "nodeId": node_id, "displayName": "Mac", "platform": "mac", "status": "online" }),
    )
    .await;
    assert_eq!(st, 200);

    // --- (A) Persist-failure rollback on PATCH enable (false -> true) ---
    fail_event_log.store(true, Ordering::SeqCst);
    let (st, _) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
        &mac_tok,
        json!({ "mainSessionDirectDmAuthorized": true }),
    )
    .await;
    assert_eq!(st, 500);
    fail_event_log.store(false, Ordering::SeqCst);
    {
        let inner = hub.inner.read().unwrap();
        let b = inner.event_log.bots.iter().find(|b| b.route_key == grok_rk).unwrap();
        assert!(!b.main_session_direct_dm_authorized);
        assert_eq!(b.main_session_auth_version, 0);
    }

    // Now authorize cleanly and advertise Main key
    assert_eq!(
        patch_json(
            &client,
            &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
            &mac_tok,
            json!({ "mainSessionDirectDmAuthorized": true }),
        )
        .await
        .0,
        200
    );
    bring_online().await;

    // --- (B) Heartbeat removing Main key cancels BOTH active & QueuedOffline Main jobs ---
    let (st, m1) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &web_tok,
        json!({ "text": "hb prune test" }),
    )
    .await;
    assert_eq!(st, 201);
    let hb_active_id = m1["routingReceipts"][0]["relayJobId"].as_str().unwrap().to_string();
    let hb_offline_id = "grj_hb_prune_offline".to_string();
    {
        let mut inner = hub.inner.write().unwrap();
        let mut q = inner
            .event_log
            .group_relay_jobs
            .iter()
            .find(|j| j.job_id == hb_active_id)
            .unwrap()
            .clone();
        q.job_id = hb_offline_id.clone();
        q.state = GroupRelayJobState::QueuedOffline;
        inner.event_log.group_relay_jobs.push(q);
    }
    let (st, _) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &mac_tok,
        json!({
            "nodeId": node_id,
            "displayName": "Mac",
            "platform": "mac",
            "status": "online",
            "mainSessionDirectDmBotKeys": []
        }),
    )
    .await;
    assert_eq!(st, 200);
    {
        let inner = hub.inner.read().unwrap();
        for jid in [&hb_active_id, &hb_offline_id] {
            let j = inner.event_log.group_relay_jobs.iter().find(|x| &x.job_id == jid).unwrap();
            assert_eq!(j.state, GroupRelayJobState::RevokedCancelled, "hb prune {jid}");
            assert_eq!(j.error_code.as_deref(), Some("MAIN_SESSION_AUTH_REVOKED"));
        }
    }
    bring_online().await;

    // --- (C) Persist-failure rollback on PATCH revoke AND register_bot_with_metadata revoke ---
    let (st, m_rb) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &web_tok,
        json!({ "text": "rollback job" }),
    )
    .await;
    assert_eq!(st, 201);
    let rb_job_id = m_rb["routingReceipts"][0]["relayJobId"].as_str().unwrap().to_string();

    // C1: PATCH revoke fails to persist -> memory must keep authorized=true, version=1, node key, job Queued
    fail_event_log.store(true, Ordering::SeqCst);
    let (st, _) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_rk(&grok_rk)),
        &web_tok,
        json!({ "mainSessionDirectDmAuthorized": false }),
    )
    .await;
    assert_eq!(st, 500);
    fail_event_log.store(false, Ordering::SeqCst);
    {
        let inner = hub.inner.read().unwrap();
        let b = inner.event_log.bots.iter().find(|b| b.route_key == grok_rk).unwrap();
        assert!(b.main_session_direct_dm_authorized);
        assert_eq!(b.main_session_auth_version, 1);
        assert!(inner.event_log.execution_nodes[0].main_session_direct_dm_bot_keys.contains(&grok_rk));
        let j = inner.event_log.group_relay_jobs.iter().find(|j| j.job_id == rb_job_id).unwrap();
        assert_eq!(j.state, GroupRelayJobState::Queued);
    }

    // C2 (P2-4): register_bot_with_metadata disabling bot fails to persist -> memory rolls back completely
    fail_event_log.store(true, Ordering::SeqCst);
    let (st, _) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &mac_tok,
        json!({
            "providerId": "grok",
            "botId": "grok-p1c",
            "displayName": "Grok P1C",
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready",
            "enabled": false
        }),
    )
    .await;
    assert_eq!(st, 500);
    fail_event_log.store(false, Ordering::SeqCst);
    {
        let inner = hub.inner.read().unwrap();
        let b = inner.event_log.bots.iter().find(|b| b.route_key == grok_rk).unwrap();
        assert!(b.enabled && b.main_session_direct_dm_authorized);
        assert_eq!(b.main_session_auth_version, 1);
        assert!(inner.event_log.execution_nodes[0].main_session_direct_dm_bot_keys.contains(&grok_rk));
        let j = inner.event_log.group_relay_jobs.iter().find(|j| j.job_id == rb_job_id).unwrap();
        assert_eq!(j.state, GroupRelayJobState::Queued);
    }

    // --- (D) Checkpoints #2 (claim), #3 (heartbeat), #4 (complete) with foreign member & in-flight revoke ---
    // Checkpoint #2 (claim): inject foreign participant while rb_job_id is Queued -> claim cancels it
    {
        let mut inner = hub.inner.write().unwrap();
        inner.event_log.conversations[0].participants.push(foreign_participant());
    }
    let (st, cl_for) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({ "waitMs": 0, "mainSessionDirectDmBotKeys": [grok_rk] }),
    )
    .await;
    assert_eq!(st, 200, "{cl_for}");
    assert!(cl_for["leases"].as_array().unwrap().is_empty());
    {
        let inner = hub.inner.read().unwrap();
        let j = inner.event_log.group_relay_jobs.iter().find(|j| j.job_id == rb_job_id).unwrap();
        assert_eq!(j.state, GroupRelayJobState::RevokedCancelled);
        assert_eq!(j.error_code.as_deref(), Some("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN"));
    }
    // Remove foreign participant for next checkpoint tests
    {
        let mut inner = hub.inner.write().unwrap();
        inner.event_log.conversations[0]
            .participants
            .retain(|p| p.participant_id != "usr_intruder");
    }

    // Checkpoint #3 (heartbeat) & #4 (complete): claim a fresh job, then inject foreign participant
    let (st, _) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &web_tok,
        json!({ "text": "checkpoint 3 and 4 foreign" }),
    )
    .await;
    assert_eq!(st, 201);
    let (st, cl_ok) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({ "waitMs": 0, "mainSessionDirectDmBotKeys": [grok_rk] }),
    )
    .await;
    assert_eq!(st, 200);
    let lease_for = cl_ok["leases"][0]["leaseId"].as_str().unwrap().to_string();
    {
        let mut inner = hub.inner.write().unwrap();
        inner.event_log.conversations[0].participants.push(foreign_participant());
    }
    // Checkpoint #3 (heartbeat) with foreign participant: Hub immediately revokes & signals cancel
    let (st, hb_for) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/{}/heartbeat", api, node_id, lease_for),
        &mac_tok,
        json!({ "phase": "streaming" }),
    )
    .await;
    assert_eq!(st, 200, "heartbeat with foreign member must return cancel directive: {hb_for}");
    assert_eq!(hb_for["revoked"], json!(true), "{hb_for}");
    assert_eq!(hb_for["cancelRequested"], json!(true), "{hb_for}");
    assert_eq!(hb_for["runState"], json!("revoked_cancelled"), "{hb_for}");
    assert_eq!(hb_for["cancelReason"], json!("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN"), "{hb_for}");
    // Subsequent complete on that revoked lease is rejected with 403
    let (st, cmp_for) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/{}/complete", api, node_id, lease_for),
        &mac_tok,
        json!({ "outcome": "completed", "replyText": "should not post" }),
    )
    .await;
    assert_eq!(st, 403, "complete after foreign-member revoke must fail: {cmp_for}");
    assert_eq!(cmp_for["code"], json!("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN"));
    {
        let mut inner = hub.inner.write().unwrap();
        inner.event_log.conversations[0]
            .participants
            .retain(|p| p.participant_id != "usr_intruder");
    }

    // Checkpoint #4 (complete directly without prior heartbeat) with foreign participant
    let (st, _) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &web_tok,
        json!({ "text": "checkpoint 4 direct foreign" }),
    )
    .await;
    assert_eq!(st, 201);
    let (st, cl_for2) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({ "waitMs": 0, "mainSessionDirectDmBotKeys": [grok_rk] }),
    )
    .await;
    assert_eq!(st, 200);
    let lease_for2 = cl_for2["leases"][0]["leaseId"].as_str().unwrap().to_string();
    {
        let mut inner = hub.inner.write().unwrap();
        inner.event_log.conversations[0].participants.push(foreign_participant());
    }
    let (st, cmp_for2) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/{}/complete", api, node_id, lease_for2),
        &mac_tok,
        json!({ "outcome": "completed", "replyText": "should not post direct" }),
    )
    .await;
    assert_eq!(st, 403, "direct complete with foreign member must fail: {cmp_for2}");
    assert_eq!(cmp_for2["code"], json!("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN"));
    {
        let mut inner = hub.inner.write().unwrap();
        inner.event_log.conversations[0]
            .participants
            .retain(|p| p.participant_id != "usr_intruder");
    }

    // Checkpoints #3 (heartbeat) & #4 (complete) with in-flight revocation
    let (st, _) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &web_tok,
        json!({ "text": "checkpoint 3 and 4 revoke" }),
    )
    .await;
    assert_eq!(st, 201);
    let (st, cl_rev) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({ "waitMs": 0, "mainSessionDirectDmBotKeys": [grok_rk] }),
    )
    .await;
    assert_eq!(st, 200);
    let lease_rev = cl_rev["leases"][0]["leaseId"].as_str().unwrap().to_string();
    // Revoke authorization mid-flight (flag flipped directly to test heartbeat/complete live ACL even before cancel)
    {
        let mut inner = hub.inner.write().unwrap();
        inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.route_key == grok_rk)
            .unwrap()
            .main_session_direct_dm_authorized = false;
    }
    let (st, hb_rev) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/{}/heartbeat", api, node_id, lease_rev),
        &mac_tok,
        json!({ "phase": "streaming" }),
    )
    .await;
    assert_eq!(st, 200, "heartbeat after revoke must return cancel directive: {hb_rev}");
    assert_eq!(hb_rev["revoked"], json!(true), "{hb_rev}");
    assert_eq!(hb_rev["cancelRequested"], json!(true), "{hb_rev}");
    assert_eq!(hb_rev["runState"], json!("revoked_cancelled"), "{hb_rev}");
    assert_eq!(hb_rev["cancelReason"], json!("MAIN_SESSION_AUTH_REVOKED"), "{hb_rev}");
    let (st, cmp_rev) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/{}/complete", api, node_id, lease_rev),
        &mac_tok,
        json!({ "outcome": "completed", "replyText": "should not post" }),
    )
    .await;
    assert_eq!(st, 403, "complete after revoke must fail: {cmp_rev}");
    assert_eq!(cmp_rev["code"], json!("MAIN_SESSION_AUTH_REVOKED"));

    // P2-2a: Checkpoint #2 (claim) direct in-flight revocation (enqueue -> flip auth false -> claim)
    {
        let mut inner = hub.inner.write().unwrap();
        inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.route_key == grok_rk)
            .unwrap()
            .main_session_direct_dm_authorized = true;
    }
    bring_online().await;
    let (st, m_cl_rev) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &web_tok,
        json!({ "text": "checkpoint 2 direct revoke" }),
    )
    .await;
    assert_eq!(st, 201, "{m_cl_rev}");
    let claim_rev_job_id = m_cl_rev["routingReceipts"][0]["relayJobId"]
        .as_str()
        .unwrap()
        .to_string();
    {
        let mut inner = hub.inner.write().unwrap();
        inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.route_key == grok_rk)
            .unwrap()
            .main_session_direct_dm_authorized = false;
    }
    let (st, cl_rev_res) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({ "waitMs": 0, "mainSessionDirectDmBotKeys": [grok_rk] }),
    )
    .await;
    assert_eq!(st, 200, "{cl_rev_res}");
    assert!(cl_rev_res["leases"].as_array().unwrap().is_empty());
    {
        let inner = hub.inner.read().unwrap();
        let j = inner
            .event_log
            .group_relay_jobs
            .iter()
            .find(|j| j.job_id == claim_rev_job_id)
            .unwrap();
        assert_eq!(j.state, GroupRelayJobState::RevokedCancelled);
        assert_eq!(j.error_code.as_deref(), Some("MAIN_SESSION_AUTH_REVOKED"));
    }

    // P2-2b: Checkpoint #4 (complete) direct in-flight revocation independent of prior heartbeat
    {
        let mut inner = hub.inner.write().unwrap();
        inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.route_key == grok_rk)
            .unwrap()
            .main_session_direct_dm_authorized = true;
    }
    bring_online().await;
    let (st, m_cmp_rev) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, conv_id),
        &web_tok,
        json!({ "text": "checkpoint 4 direct revoke" }),
    )
    .await;
    assert_eq!(st, 201, "{m_cmp_rev}");
    let cmp_rev_job_id = m_cmp_rev["routingReceipts"][0]["relayJobId"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, cl_rev_direct) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &mac_tok,
        json!({ "waitMs": 0, "mainSessionDirectDmBotKeys": [grok_rk] }),
    )
    .await;
    assert_eq!(st, 200, "{cl_rev_direct}");
    let lease_rev_direct = cl_rev_direct["leases"][0]["leaseId"]
        .as_str()
        .unwrap()
        .to_string();
    {
        let mut inner = hub.inner.write().unwrap();
        inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.route_key == grok_rk)
            .unwrap()
            .main_session_direct_dm_authorized = false;
    }
    let (st, cmp_rev_direct) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/{}/complete", api, node_id, lease_rev_direct),
        &mac_tok,
        json!({ "outcome": "completed", "replyText": "should not post direct revoke" }),
    )
    .await;
    assert_eq!(st, 403, "direct complete after revoke must fail: {cmp_rev_direct}");
    assert_eq!(cmp_rev_direct["code"], json!("MAIN_SESSION_AUTH_REVOKED"));
    {
        let inner = hub.inner.read().unwrap();
        let j = inner
            .event_log
            .group_relay_jobs
            .iter()
            .find(|j| j.job_id == cmp_rev_job_id)
            .unwrap();
        assert_eq!(j.state, GroupRelayJobState::RevokedCancelled);
        assert_eq!(j.error_code.as_deref(), Some("MAIN_SESSION_AUTH_REVOKED"));
    }

    // Verify zero bot messages were posted from rejected completes
    let (_, snap_after) = get_json(
        &client,
        &format!("{}/conversations/{}/snapshot", api, conv_id),
        &web_tok,
    )
    .await;
    let bot_msgs: Vec<&Value> = snap_after["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["authorKind"].as_str() == Some("bot"))
        .collect();
    assert!(bot_msgs.is_empty(), "No bot message may be posted after rejected completes: {bot_msgs:?}");

    handle.abort();
}
