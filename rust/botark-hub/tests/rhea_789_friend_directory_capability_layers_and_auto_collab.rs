//! End-to-end Rust Hub regression suite for `RHEA-789` (Stage 6):
//! 1. Complete authorized 4-layer friend directory (`owner_catalog_only` / `direct_dm_capable` /
//!    `auto_collab_capable` / ACL `relationship` / truthful `online` & unavailability reasons)
//!    delivered to Gemini API Key cloud bot with 0 cross-account isolated leakage.
//! 2. Per-platform isolated auto-collab roundtrip for `grok` & `meta-muse` under explicit
//!    authorization (0 primary DM contamination, `includesFullHistory=false`, `fresh_session`),
//!    honest fail-closed blocking for `dot` Calpico (`TARGET_NO_ISOLATED_SESSION`), unverified
//!    local providers (`CAPABILITY_RESTRICTED_MANUAL_BRIDGE`), direct-DM-only opt-out
//!    (`DELEGATION_DISABLED`), and offline/unready connectors.

use axum::{routing::post, Json, Router};
use botark_hub::{
    crypto::{generate_master_key_base64url, now_ms, random_hex},
    delegation::DelegationEngine,
    hub_state::{HubConfig, HubEngine},
    server::{build_router, AppState},
    storage::EncryptedFileStorageBackend,
};
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};
use tokio::net::TcpListener;

static SEQ: AtomicU64 = AtomicU64::new(1);

fn replay_headers() -> Vec<(&'static str, String)> {
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    vec![
        ("x-hub-timestamp", now_ms().to_string()),
        ("x-hub-nonce", format!("nonce_r789_{}_{}", seq, random_hex(4))),
        ("x-hub-client-seq", seq.to_string()),
    ]
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> (u16, Value) {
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

async fn patch_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> (u16, Value) {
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
) -> String {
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
    v["accessToken"].as_str().unwrap().to_string()
}

async fn spawn_gemini_stub<F>(
    handler: F,
) -> (String, Arc<Mutex<Vec<Value>>>, tokio::task::JoinHandle<()>)
where
    F: Fn(&Value, usize) -> String + Send + Sync + 'static,
{
    let captured: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let cap_clone = Arc::clone(&captured);
    let handler = Arc::new(handler);
    let app = Router::new()
        .route(
            "/v1beta/models",
            axum::routing::get(|| async {
                Json(json!({ "models": [{ "name": "models/gemini-2.5-flash" }] }))
            }),
        )
        .route(
            "/v1beta/models/{model_action}",
            post(move |Json(body): Json<Value>| {
                let cap = Arc::clone(&cap_clone);
                let h = Arc::clone(&handler);
                async move {
                    let idx = {
                        let mut list = cap.lock().unwrap();
                        let i = list.len();
                        list.push(body.clone());
                        i
                    };
                    let text = h(&body, idx);
                    Json(json!({
                        "candidates": [{
                            "content": { "parts": [{ "text": text }] }
                        }]
                    }))
                }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), captured, handle)
}

async fn start_synth_hub(
    hub_id: &str,
) -> (String, Arc<HubEngine>, tokio::task::JoinHandle<()>) {
    let dir = std::env::temp_dir().join(format!("botark-r789-{}-{}", hub_id, random_hex(6)));
    fs::create_dir_all(&dir).unwrap();
    let master = generate_master_key_base64url();
    let backend = Arc::new(EncryptedFileStorageBackend::new(&dir, &master, hub_id).unwrap());
    let cfg = HubConfig {
        hub_id: hub_id.to_string(),
        bootstrap_token: "bootstrap-r789-synth-token".to_string(),
        master_key_base64url: master,
        allow_loopback_connectors: true,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, backend).unwrap();
    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (format!("http://{}", addr), hub, handle)
}

#[tokio::test]
async fn rhea_789_gemini_api_key_complete_authorized_friend_directory_and_fail_closed_loopback() {
    let hub_id = "hub-rhea789-dir";
    let node_id = "node-r789-mac-1";
    let (base, hub, hub_handle) = start_synth_hub(hub_id).await;
    let api = format!("{}/api/hub/v1", base);
    let client = reqwest::Client::new();

    // Stub Gemini API Key:
    // - Turn 1 ("你有哪些好友"): echoes back verification of systemInstruction sections
    // - Turn 2 ("尝试问 Dot 和 Muse"): emits [[BOTARK_FRIEND_DM]] targeting non-auto-collab visible bots,
    //   then on synthesis pass echoes the fail-closed `[好友协作受限说明]` injected by Hub!
    let (gemini_url, gemini_reqs, stub_handle) = spawn_gemini_stub(|body, _idx| {
        let sys_text = body["systemInstruction"]["parts"][0]["text"]
            .as_str()
            .unwrap_or("");
        let contents = body["contents"].as_array().cloned().unwrap_or_default();
        let last_user_text = contents
            .last()
            .and_then(|c| c["parts"][0]["text"].as_str())
            .unwrap_or("");

        if last_user_text.contains("TRY_BLOCKED_LOOPBACK")
            && !last_user_text.contains("[好友协作受限说明]")
        {
            return "[[BOTARK_FRIEND_DM]]\n{\"targets\":[\"Dot1\",\"MuseDirectOnly\"],\"question\":\"你好\"}\n[[/BOTARK_FRIEND_DM]]".to_string();
        }
        if last_user_text.contains("[好友协作受限说明]") {
            return format!("FAIL_CLOSED_SYNTH::{}", last_user_text);
        }
        format!("DIRECTORY_PROMPT_SEEN::{}", sys_text)
    })
    .await;

    hub.create_user(
        "owner_r789",
        "OwnerPass!789",
        Some("Owner"),
        Some("default"),
        Some("acct_r789_owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "isolated_r789",
        "IsoPass!789",
        Some("IsolatedPeer"),
        Some("default"),
        Some("acct_r789_iso"),
        None,
        Some("user"),
    )
    .unwrap();

    let tok_owner_mac = login(&client, &base, "owner_r789", "OwnerPass!789", "OwnerMac", "mac").await;
    let tok_owner_web = login(&client, &base, "owner_r789", "OwnerPass!789", "OwnerWeb", "web").await;
    let tok_iso = login(&client, &base, "isolated_r789", "IsoPass!789", "IsoMac", "mac").await;

    // Enroll Owner's Gemini API Key cloud connector
    let (st, enrolled) = post_json(
        &client,
        &format!("{}/connectors", api),
        &tok_owner_web,
        json!({
            "providerId": "gemini",
            "botId": "gemini-api-main",
            "alias": "Gemini API Key",
            "config": {
                "baseUrl": gemini_url,
                "model": "gemini-2.5-flash"
            },
            "secret": {
                "apiKey": "AIzaSySynthRhea789TestKey00001"
            }
        }),
    )
    .await;
    assert_eq!(st, 201, "{enrolled}");
    let gemini_conn_id = enrolled["connector"]["connectorId"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, test_res) = post_json(
        &client,
        &format!("{}/connectors/{}/test", api, gemini_conn_id),
        &tok_owner_web,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{test_res}");

    // Register Owner's 5 local bots spanning ALL orthogonal layers:
    // 1. GrokOnline: auto_collab_capable + online (acceptsDelegation=true, exposedBotKeys)
    // 2. GeminiWebUnauth: auto_collab_capable + offline/unready (connectorState=login_required)
    // 3. MuseDirectOnly: direct_dm_capable ONLY (acceptsDelegation=false, directDmBotKeys only)
    // 4. Dot1: owner_catalog_only (TARGET_NO_ISOLATED_SESSION)
    // 5. HarkCatalog: owner_catalog_only (CAPABILITY_RESTRICTED_MANUAL_BRIDGE)
    let (st, batch_resp) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &tok_owner_mac,
        json!({
            "atomic": true,
            "bots": [
                {
                    "providerId": "meta-muse",
                    "botId": "local-muse-online",
                    "displayName": "MuseOnline",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": true,
                    "capabilities": ["search", "reasoning"]
                },
                {
                    "providerId": "gemini-web",
                    "botId": "local-gw-unauth",
                    "displayName": "GeminiWebUnauth",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "login_required",
                    "acceptsDelegation": true,
                    "capabilities": ["chat"]
                },
                {
                    "providerId": "meta-muse",
                    "botId": "local-muse-dm-only",
                    "displayName": "MuseDirectOnly",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": false,
                    "capabilities": ["design"]
                },
                {
                    "providerId": "dot",
                    "botId": "local-dot-1",
                    "displayName": "Dot1",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": false,
                    "capabilities": ["chat"]
                },
                {
                    "providerId": "hark",
                    "botId": "local-hark-1",
                    "displayName": "HarkCatalog",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": false,
                    "capabilities": ["chat"]
                }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201, "{batch_resp}");

    let grok_rk = format!("{}::meta-muse::acct_r789_owner::local-muse-online", hub_id);
    let gw_rk = format!("{}::gemini-web::acct_r789_owner::local-gw-unauth", hub_id);
    let muse_rk = format!("{}::meta-muse::acct_r789_owner::local-muse-dm-only", hub_id);
    let dot_rk = format!("{}::dot::acct_r789_owner::local-dot-1", hub_id);
    let hark_rk = format!("{}::hark::acct_r789_owner::local-hark-1", hub_id);

    // Owner Mac node online: grok in exposedBotKeys + directDmBotKeys; muse ONLY in directDmBotKeys
    let (st, node_resp) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &tok_owner_mac,
        json!({
            "nodeId": node_id,
            "displayName": "Owner Mac",
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": [grok_rk],
            "directDmBotKeys": [grok_rk, muse_rk],
            "catalogBotKeys": [grok_rk, gw_rk, muse_rk, dot_rk, hark_rk]
        }),
    )
    .await;
    assert_eq!(st, 200, "{node_resp}");

    // Cross-account isolated user registers a secret bot -> MUST NEVER leak to Owner!
    let (st, iso_bot) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &tok_iso,
        json!({
            "providerId": "gemini",
            "botId": "iso-secret-bot-999",
            "displayName": "IsoSecretBot999",
            "locality": "cloud_bot",
            "onlineStatus": "online",
            "acceptsDelegation": true
        }),
    )
    .await;
    assert_eq!(st, 201, "{iso_bot}");

    // 1. Verify GET /friends/discover returns COMPLETE authorized visible directory with 4-layer fields
    let (st, disc) = get_json(
        &client,
        &format!(
            "{}/friends/discover?callerProviderId=gemini&callerBotId=gemini-api-main",
            api
        ),
        &tok_owner_web,
    )
    .await;
    assert_eq!(st, 200, "{disc}");
    let friends = disc["friends"].as_array().unwrap();
    assert_eq!(friends.len(), 5, "all 5 owner local bots must be visible: {disc}");
    assert!(
        !disc.to_string().contains("IsoSecretBot999")
            && !disc.to_string().contains("iso-secret-bot-999"),
        "cross-account isolated bot MUST NEVER leak"
    );
    assert_eq!(disc["summary"]["totalVisible"], 5);
    assert_eq!(disc["summary"]["autoCollabOnline"], 1);
    assert_eq!(disc["summary"]["autoCollabOffline"], 1);
    assert_eq!(disc["summary"]["directDmOnly"], 1);
    assert_eq!(disc["summary"]["ownerCatalogOnly"], 2);

    let find = |name: &str| friends.iter().find(|f| f["displayName"] == name).unwrap();

    let f_grok = find("MuseOnline");
    assert_eq!(f_grok["capabilityLayer"], "auto_collab_capable");
    assert_eq!(f_grok["autoCollabCapable"], true);
    assert_eq!(f_grok["autoCollabReady"], true);
    assert_eq!(f_grok["directDmCapable"], true);
    assert_eq!(f_grok["directDmAvailable"], true);
    assert_eq!(f_grok["ownerCatalogOnly"], false);
    assert_eq!(f_grok["online"], true);
    assert_eq!(f_grok["relationship"], "same_account");
    assert!(f_grok["autoCollabUnavailableReason"].is_null());

    let f_gw = find("GeminiWebUnauth");
    assert_eq!(f_gw["capabilityLayer"], "auto_collab_capable");
    assert_eq!(f_gw["autoCollabCapable"], true);
    assert_eq!(f_gw["autoCollabReady"], false);
    assert_eq!(f_gw["online"], false);
    assert_eq!(f_gw["autoCollabUnavailableCode"], "CONNECTOR_LOGIN_REQUIRED");
    assert!(f_gw["autoCollabUnavailableReason"]
        .as_str()
        .unwrap()
        .contains("未授权"));

    let f_muse = find("MuseDirectOnly");
    assert_eq!(f_muse["capabilityLayer"], "direct_dm_capable");
    assert_eq!(f_muse["directDmCapable"], true);
    assert_eq!(f_muse["directDmAvailable"], true);
    assert_eq!(f_muse["autoCollabCapable"], false);
    assert_eq!(f_muse["autoCollabReady"], false);
    assert_eq!(f_muse["online"], true);
    assert_eq!(
        f_muse["autoCollabUnavailableCode"],
        "DIRECT_DM_ONLY_DELEGATION_DISABLED"
    );
    assert!(f_muse["autoCollabUnavailableReason"]
        .as_str()
        .unwrap()
        .contains("仅支持本人直聊"));

    let f_dot = find("Dot1");
    assert_eq!(f_dot["capabilityLayer"], "owner_catalog_only");
    assert_eq!(f_dot["ownerCatalogOnly"], true);
    assert_eq!(f_dot["directDmCapable"], false);
    assert_eq!(f_dot["autoCollabCapable"], false);
    assert_eq!(f_dot["autoCollabUnavailableCode"], "TARGET_NO_ISOLATED_SESSION");

    let f_hark = find("HarkCatalog");
    assert_eq!(f_hark["capabilityLayer"], "owner_catalog_only");
    assert_eq!(f_hark["ownerCatalogOnly"], true);
    assert_eq!(
        f_hark["autoCollabUnavailableCode"],
        "CATALOG_ONLY_MANUAL_BRIDGE"
    );

    // 2. Ask Gemini API Key bot about its friends via real conversation run!
    let (st, conv) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_owner_web,
        json!({ "kind": "dm", "title": "Gemini API Key DM", "participants": [] }),
    )
    .await;
    assert_eq!(st, 201, "{conv}");
    let conv_id = conv["data"]["conversationId"].as_str().unwrap().to_string();

    let (st, run1) = post_json(
        &client,
        &format!("{}/connector-runs", api),
        &tok_owner_web,
        json!({
            "providerId": "gemini",
            "accountId": "acct_r789_owner",
            "botId": "gemini-api-main",
            "conversationId": conv_id,
            "prompt": "你有哪些好友？各自在线和协作状态是什么？"
        }),
    )
    .await;
    assert_eq!(st, 202, "{run1}");
    let reply1 = run1["finalText"].as_str().unwrap_or("");
    assert!(reply1.contains("【可自动协作 · 当前在线】"), "{reply1}");
    assert!(reply1.contains("MuseOnline"), "{reply1}");
    assert!(reply1.contains("【可自动协作 · 当前离线或未就绪】"), "{reply1}");
    assert!(reply1.contains("GeminiWebUnauth"), "{reply1}");
    assert!(reply1.contains("连接器未授权"), "{reply1}");
    assert!(reply1.contains("【可见但当前不可自动协作】"), "{reply1}");
    assert!(reply1.contains("MuseDirectOnly"), "{reply1}");
    assert!(reply1.contains("仅支持本人直聊"), "{reply1}");
    assert!(reply1.contains("Dot1"), "{reply1}");
    assert!(reply1.contains("暂不支持自动协作（无隔离会话）"), "{reply1}");
    assert!(reply1.contains("HarkCatalog"), "{reply1}");
    assert!(
        !reply1.contains("IsoSecretBot999"),
        "isolated account must NEVER appear in Gemini API Key system prompt"
    );

    // 3. Even if LLM mistakenly emits [[BOTARK_FRIEND_DM]] for Dot1 & MuseDirectOnly,
    // Hub intercepts fail-closed (0 relay jobs) and passes truthful reasons into synthesis pass!
    let (st, run2) = post_json(
        &client,
        &format!("{}/connector-runs", api),
        &tok_owner_web,
        json!({
            "providerId": "gemini",
            "accountId": "acct_r789_owner",
            "botId": "gemini-api-main",
            "conversationId": conv_id,
            "prompt": "TRY_BLOCKED_LOOPBACK"
        }),
    )
    .await;
    assert_eq!(st, 202, "{run2}");
    let reply2 = run2["finalText"].as_str().unwrap_or("");
    assert!(reply2.contains("FAIL_CLOSED_SYNTH::"), "{reply2}");
    assert!(reply2.contains("TARGET_NO_ISOLATED_SESSION"), "{reply2}");
    assert!(
        reply2.contains("DIRECT_DM_ONLY_DELEGATION_DISABLED"),
        "{reply2}"
    );
    // Confirm 0 relay jobs were enqueued on Mac node
    let (st, claim_res) = post_json(
        &client,
        &format!("{}/nodes/{}/collab-jobs/claim", api, node_id),
        &tok_owner_mac,
        json!({ "waitMs": 50, "exposedBotKeys": [grok_rk] }),
    )
    .await;
    assert_eq!(st, 200, "{claim_res}");
    assert_eq!(claim_res["leases"].as_array().unwrap().len(), 0);
    assert!(gemini_reqs.lock().unwrap().len() >= 3);

    stub_handle.abort();
    hub_handle.abort();
}

#[tokio::test]
async fn rhea_789_grok_and_meta_muse_isolated_auto_collab_roundtrip_and_zero_primary_contamination() {
    let hub_id = "hub-rhea789-collab";
    let node_id = "node-r789-mac-collab";
    let (base, hub, hub_handle) = start_synth_hub(hub_id).await;
    let api = format!("{}/api/hub/v1", base);
    let client = reqwest::Client::new();

    hub.create_user(
        "owner_c789",
        "OwnerPass!789",
        Some("OwnerCollab"),
        Some("default"),
        Some("acct_c789_owner"),
        None,
        Some("owner"),
    )
    .unwrap();

    let tok_mac = login(&client, &base, "owner_c789", "OwnerPass!789", "OwnerMac", "mac").await;
    let tok_web = login(&client, &base, "owner_c789", "OwnerPass!789", "OwnerWeb", "web").await;

    // Register owner's Gemini Web & Meta Muse (both explicitly authorized for isolated auto-collab) + Dot (Calpico)
    let (st, reg) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &tok_mac,
        json!({
            "atomic": true,
            "bots": [
                {
                    "providerId": "gemini-web",
                    "botId": "local-gw-collab",
                    "displayName": "GeminiWebCollab",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": true,
                    "capabilities": ["search"]
                },
                {
                    "providerId": "meta-muse",
                    "botId": "local-muse-collab",
                    "displayName": "MuseCollab",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": true,
                    "capabilities": ["design"]
                },
                {
                    "providerId": "dot",
                    "botId": "local-dot-calpico",
                    "displayName": "DotCalpico",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": true,
                    "capabilities": ["chat"]
                }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201, "{reg}");

    let grok_rk = format!("{}::gemini-web::acct_c789_owner::local-gw-collab", hub_id);
    let muse_rk = format!("{}::meta-muse::acct_c789_owner::local-muse-collab", hub_id);
    let dot_rk = format!("{}::dot::acct_c789_owner::local-dot-calpico", hub_id);

    let (st, node_resp) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &tok_mac,
        json!({
            "nodeId": node_id,
            "displayName": "Owner Mac Collab",
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": [grok_rk, muse_rk, dot_rk],
            "directDmBotKeys": [grok_rk, muse_rk, dot_rk],
            "catalogBotKeys": [grok_rk, muse_rk, dot_rk]
        }),
    )
    .await;
    assert_eq!(st, 200, "{node_resp}");
    // Server strips dot from both exposedBotKeys and directDmBotKeys, keeping grok & meta-muse!
    let exposed = node_resp["node"]["exposedBotKeys"].as_array().unwrap();
    assert_eq!(exposed.len(), 2);
    assert!(exposed.contains(&json!(grok_rk)));
    assert!(exposed.contains(&json!(muse_rk)));
    assert!(!exposed.contains(&json!(dot_rk)));

    // Create a primary canonical DM with Grok containing private history that MUST NEVER leak
    let (st, primary_dm) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_web,
        json!({ "targetRouteKey": grok_rk }),
    )
    .await;
    assert_eq!(st, 201, "{primary_dm}");
    let primary_dm_id = primary_dm["conversation"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, primary_dm_id),
        &tok_web,
        json!({ "text": "PRIVATE_PRIMARY_DM_DO_NOT_LEAK_789" }),
    )
    .await;
    assert_eq!(st, 201);

    // A collab-only poll must not pick up a pending private message, even
    // when it runs before both parallel consultations have entered the queue.
    let claim_url = format!("{api}/nodes/{node_id}/collab-jobs/claim");
    let (st, collab_only) = post_json(
        &client, &claim_url, &tok_mac,
        json!({"waitMs": 0, "exposedBotKeys": [grok_rk, muse_rk]}),
    ).await;
    assert_eq!(st, 200);
    assert_eq!(collab_only["leases"].as_array().unwrap().len(), 0);

    // Create a separate source DM (as if talking to Gemini API Key)
    let (st, src_conv) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_web,
        json!({ "kind": "dm", "title": "Gemini Source DM", "participants": [] }),
    )
    .await;
    assert_eq!(st, 201, "{src_conv}");
    let src_conv_id = src_conv["data"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. Dot Calpico delegation MUST fail closed with 403 TARGET_NO_ISOLATED_SESSION
    let (st, dot_err) = post_json(
        &client,
        &format!("{}/delegations", api),
        &tok_web,
        json!({
            "sourceConversationId": src_conv_id,
            "targetRoute": {
                "hubId": hub_id,
                "providerId": "dot",
                "accountId": "acct_c789_owner",
                "botId": "local-dot-calpico"
            },
            "instruction": "Dot Calpico must stay blocked"
        }),
    )
    .await;
    assert_eq!(st, 403, "{dot_err}");
    assert_eq!(dot_err["code"], "TARGET_NO_ISOLATED_SESSION");

    // 2. Spawn simulated Mac LocalRelayWorker claiming BOTH grok & meta-muse auto-collab jobs
    let worker_client = client.clone();
    let worker_api = api.clone();
    let worker_tok = tok_mac.clone();
    let worker_node = node_id.to_string();
    let worker_grok_rk = grok_rk.clone();
    let worker_muse_rk = muse_rk.clone();
    let worker_primary_dm = primary_dm_id.clone();

    let worker_handle = tokio::spawn(async move {
        let mut completed = 0usize;
        for _ in 0..40 {
            if completed >= 2 {
                break;
            }
            let (st, claim) = post_json(
                &worker_client,
                &format!("{}/nodes/{}/collab-jobs/claim", worker_api, worker_node),
                &worker_tok,
                json!({
                    "maxJobs": 2,
                    "waitMs": 200,
                    "exposedBotKeys": [worker_grok_rk, worker_muse_rk],
                    "supportedProviders": ["grok", "meta-muse", "gemini-web"]
                }),
            )
            .await;
            if st != 200 {
                continue;
            }
            let leases = claim["leases"].as_array().cloned().unwrap_or_default();
            for lease in leases {
                let lease_id = lease["leaseId"].as_str().unwrap();
                let provider = lease["targetRoute"]["providerId"].as_str().unwrap();
                // Verify strict isolation invariants on the relay lease!
                assert_eq!(lease["includesFullHistory"], false);
                assert_eq!(lease["isolatedSessionMode"], "fresh_session");
                assert_ne!(
                    lease["collabThreadId"].as_str().unwrap_or(""),
                    worker_primary_dm
                );
                assert!(
                    !lease.to_string().contains("PRIVATE_PRIMARY_DM_DO_NOT_LEAK_789"),
                    "auto-collab lease MUST NEVER contain primary private DM history"
                );
                let (reply_text, iso_sid) = if provider == "gemini-web" {
                    ("GeminiWeb isolated auto-collab reply: verified", "gw_iso_collab_sess_1")
                } else {
                    ("Muse isolated auto-collab reply: verified", "muse_iso_collab_sess_1")
                };
                let (cst, cres) = post_json(
                    &worker_client,
                    &format!(
                        "{}/nodes/{}/collab-jobs/{}/complete",
                        worker_api, worker_node, lease_id
                    ),
                    &worker_tok,
                    json!({
                        "outcome": "completed",
                        "replyText": reply_text,
                        "providerSessionId": iso_sid,
                        "acceptedAtMs": now_ms()
                    }),
                )
                .await;
                assert_eq!(cst, 200, "complete failed: {cres}");
                completed += 1;
            }
        }
        completed
    });

    // Execute real parallel friend collaboration to BOTH Grok and Meta Muse via /friends/delegate-parallel
    let caller_route = json!({
        "hubId": hub_id,
        "providerId": "gemini",
        "accountId": "acct_c789_owner",
        "botId": "gemini-api-caller"
    });
    let (st_par, par_resp) = post_json(
        &client,
        &format!("{}/friends/delegate-parallel", api),
        &tok_web,
        json!({
            "sourceConversationId": src_conv_id,
            "callerRoute": caller_route,
            "instruction": "并行咨询 Grok 与 Meta Muse 的意见",
            "includesFullHistory": false,
            "targets": [
                {
                    "taskId": "task_grok_1",
                    "targetRoute": {
                        "hubId": hub_id,
                        "providerId": "gemini-web",
                        "accountId": "acct_c789_owner",
                        "botId": "local-gw-collab"
                    },
                    "instruction": "请给出简短架构意见"
                },
                {
                    "taskId": "task_muse_1",
                    "targetRoute": {
                        "hubId": hub_id,
                        "providerId": "meta-muse",
                        "accountId": "acct_c789_owner",
                        "botId": "local-muse-collab"
                    },
                    "instruction": "请给出简短设计意见"
                }
            ]
        }),
    )
    .await;
    assert_eq!(st_par, 201, "{par_resp}");
    assert_eq!(par_resp["batch"]["status"], "completed", "{par_resp}");
    assert_eq!(par_resp["batch"]["completedCount"], 2);
    let tasks = par_resp["batch"]["tasks"].as_array().unwrap();
    let t_grok = tasks.iter().find(|t| t["taskId"] == "task_grok_1").unwrap();
    let t_muse = tasks.iter().find(|t| t["taskId"] == "task_muse_1").unwrap();
    assert_eq!(t_grok["status"], "completed", "{t_grok}");
    assert_eq!(t_grok["targetRoute"]["providerId"], "gemini-web");
    assert_eq!(t_grok["attribution"]["impersonationForbidden"], true);
    assert!(
        t_grok["rawResponse"]
            .as_str()
            .unwrap()
            .contains("GeminiWeb isolated auto-collab reply: verified"),
        "{t_grok}"
    );
    assert!(t_grok["quotedForCaller"]
        .as_str()
        .unwrap()
        .contains("GeminiWebCollab"));
    assert_eq!(t_muse["status"], "completed", "{t_muse}");
    assert_eq!(t_muse["targetRoute"]["providerId"], "meta-muse");
    assert_eq!(t_muse["attribution"]["impersonationForbidden"], true);
    assert!(
        t_muse["rawResponse"]
            .as_str()
            .unwrap()
            .contains("Muse isolated auto-collab reply: verified"),
        "{t_muse}"
    );
    assert!(t_muse["quotedForCaller"]
        .as_str()
        .unwrap()
        .contains("MuseCollab"));

    assert_eq!(worker_handle.await.unwrap(), 2);

    let (st, private) = post_json(
        &client, &claim_url, &tok_mac,
        json!({"waitMs": 0, "directDmBotKeys": [grok_rk]}),
    ).await;
    assert_eq!(st, 200);
    assert_eq!(private["leases"][0]["jobPurpose"], "direct_dm");
    assert_eq!(private["leases"][0]["conversationId"], primary_dm_id);

    // Verify primary Direct DM conversation has ZERO contamination from auto-collab replies!
    let (st, dm_snap) = get_json(
        &client,
        &format!("{}/conversations/{}/messages", api, primary_dm_id),
        &tok_web,
    )
    .await;
    assert_eq!(st, 200, "{dm_snap}");
    let dm_msgs = dm_snap["messages"]
        .as_array()
        .or_else(|| dm_snap["data"]["messages"].as_array())
        .unwrap_or_else(|| panic!("missing messages array in {dm_snap}"));
    assert!(
        dm_msgs
            .iter()
            .all(|m| !m["text"].as_str().unwrap_or("").contains("isolated auto-collab reply")),
        "primary DM must have zero contamination from auto-collab"
    );

    hub_handle.abort();
}

#[tokio::test]
async fn rhea_789_server_authoritative_accepts_delegation_orthogonal_gate_and_live_patch_revoke() {
    let hub_id = "hub-rhea789-ortho";
    let node_id = "node-r789-ortho-mac";
    let (base, hub, hub_handle) = start_synth_hub(hub_id).await;
    let api = format!("{}/api/hub/v1", base);
    let client = reqwest::Client::new();

    hub.create_user(
        "owner_o789",
        "OwnerPass!789",
        Some("OrthoOwner"),
        Some("default"),
        Some("acct_o789_owner"),
        None,
        Some("owner"),
    )
    .unwrap();

    let tok_mac = login(&client, &base, "owner_o789", "OwnerPass!789", "Mac", "mac").await;
    let tok_web = login(&client, &base, "owner_o789", "OwnerPass!789", "Web", "web").await;

    // 1. Register grok (acceptsDelegation=false), meta-muse (acceptsDelegation=false),
    //    gemini-web (acceptsDelegation=true)
    let (st, reg) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &tok_mac,
        json!({
            "atomic": true,
            "bots": [
                {
                    "providerId": "gemini-web",
                    "botId": "ortho-gw-2",
                    "displayName": "OrthoGw2",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": false
                },
                {
                    "providerId": "meta-muse",
                    "botId": "ortho-muse",
                    "displayName": "OrthoMuse",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": false
                },
                {
                    "providerId": "gemini-web",
                    "botId": "ortho-gw",
                    "displayName": "OrthoGeminiWeb",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": true
                }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201, "{reg}");

    let grok_rk = format!("{}::gemini-web::acct_o789_owner::ortho-gw-2", hub_id);
    let muse_rk = format!("{}::meta-muse::acct_o789_owner::ortho-muse", hub_id);
    let gw_rk = format!("{}::gemini-web::acct_o789_owner::ortho-gw", hub_id);

    // 2. Node attempts to expose grok & meta-muse (acceptsDelegation=false) in exposedBotKeys:
    //    Server MUST strip grok & meta-muse from exposedBotKeys while keeping all 3 in directDmBotKeys!
    let (st, node_res) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &tok_mac,
        json!({
            "nodeId": node_id,
            "displayName": "Ortho Mac",
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": [grok_rk, muse_rk, gw_rk],
            "directDmBotKeys": [grok_rk, muse_rk, gw_rk],
            "catalogBotKeys": [grok_rk, muse_rk, gw_rk]
        }),
    )
    .await;
    assert_eq!(st, 200, "{node_res}");
    assert_eq!(node_res["node"]["exposedBotKeys"], json!([gw_rk]));
    let dm_keys = node_res["node"]["directDmBotKeys"].as_array().unwrap();
    assert_eq!(dm_keys.len(), 3);
    assert!(dm_keys.contains(&json!(grok_rk)));
    assert!(dm_keys.contains(&json!(muse_rk)));

    // 3. Group chat dispatch to acceptsDelegation=false grok & meta-muse MUST fail closed
    //    with DELEGATION_DISABLED and enqueue 0 relayJobs!
    let grok_route = json!({
        "hubId": hub_id,
        "providerId": "gemini-web",
        "accountId": "acct_o789_owner",
        "botId": "ortho-gw-2"
    });
    let muse_route = json!({
        "hubId": hub_id,
        "providerId": "meta-muse",
        "accountId": "acct_o789_owner",
        "botId": "ortho-muse"
    });
    let (st, grp) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_web,
        json!({
            "kind": "group",
            "title": "Ortho Group",
            "participants": [
                { "participantId": grok_rk, "kind": "bot", "role": "bot", "displayName": "OrthoGrok", "route": grok_route },
                { "participantId": muse_rk, "kind": "bot", "role": "bot", "displayName": "OrthoMuse", "route": muse_route }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201, "{grp}");
    let grp_id = grp["data"]["conversationId"].as_str().unwrap().to_string();

    let (st, disp) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, grp_id),
        &tok_web,
        json!({
            "targetRoutes": [grok_route, muse_route],
            "prompt": "Group dispatch must be blocked when acceptsDelegation=false"
        }),
    )
    .await;
    assert_eq!(st, 200, "{disp}");
    assert_eq!(disp["relayJobs"].as_array().unwrap().len(), 0);
    for receipt in disp["receipts"].as_array().unwrap() {
        assert_eq!(receipt["deliveryStatus"], "capability_restricted");
        assert_eq!(receipt["queueable"], false);
        assert_eq!(receipt["errorCode"], "DELEGATION_DISABLED");
    }

    // With failOnAllOffline=true, dispatch MUST preserve exact 403 DELEGATION_DISABLED!
    let (st, disp_fail) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, grp_id),
        &tok_web,
        json!({
            "targetRoutes": [grok_route],
            "prompt": "Fail closed error code check",
            "failOnAllOffline": true
        }),
    )
    .await;
    assert_eq!(st, 403, "{disp_fail}");
    assert_eq!(disp_fail["code"], "DELEGATION_DISABLED");

    // 4. Meanwhile, Owner's Direct DM to grok STILL works orthogonally!
    let (st, dm_open) = post_json(
        &client,
        &format!("{}/conversations/direct", api),
        &tok_web,
        json!({ "targetRouteKey": grok_rk }),
    )
    .await;
    assert_eq!(st, 201, "{dm_open}");
    let dm_id = dm_open["conversation"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, dm_msg) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, dm_id),
        &tok_web,
        json!({ "text": "Direct DM works even when acceptsDelegation=false" }),
    )
    .await;
    assert_eq!(st, 201, "{dm_msg}");
    let dm_job_id_1 = dm_msg["relayJobs"][0]["jobId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(dm_msg["relayJobs"][0]["jobPurpose"], "direct_dm");

    // 5. Enable acceptsDelegation=true on grok, expose on node, enqueue BOTH a group relay job
    //    AND a second Direct DM job, then PATCH acceptsDelegation=false!
    let (st, patch_on) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, grok_rk),
        &tok_mac,
        json!({ "acceptsDelegation": true }),
    )
    .await;
    assert_eq!(st, 200, "{patch_on}");
    assert_eq!(patch_on["bot"]["acceptsDelegation"], true);

    let (st, node_on) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &tok_mac,
        json!({
            "nodeId": node_id,
            "displayName": "Ortho Mac",
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": [grok_rk, gw_rk],
            "directDmBotKeys": [grok_rk, muse_rk, gw_rk],
            "catalogBotKeys": [grok_rk, muse_rk, gw_rk]
        }),
    )
    .await;
    assert_eq!(st, 200, "{node_on}");
    assert!(node_on["node"]["exposedBotKeys"]
        .as_array()
        .unwrap()
        .contains(&json!(grok_rk)));

    let (st, grp_ok) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, grp_id),
        &tok_web,
        json!({
            "targetRoutes": [grok_route],
            "prompt": "Group job to be revoked when acceptsDelegation turns off"
        }),
    )
    .await;
    assert_eq!(st, 200, "{grp_ok}");
    let grp_job_id = grp_ok["relayJobs"][0]["jobId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(grp_ok["relayJobs"][0]["jobPurpose"], "group_chat_relay");

    // Dynamically PATCH acceptsDelegation: false!
    let (st, patch_off) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, grok_rk),
        &tok_mac,
        json!({ "acceptsDelegation": false }),
    )
    .await;
    assert_eq!(st, 200, "{patch_off}");
    assert_eq!(patch_off["bot"]["acceptsDelegation"], false);

    // Node's exposedBotKeys MUST be atomically pruned of grok_rk, while directDmBotKeys keeps grok_rk!
    let (st, nodes_after) = get_json(&client, &format!("{}/nodes/status", api), &tok_web).await;
    assert_eq!(st, 200, "{nodes_after}");
    let node_after = &nodes_after["nodes"][0];
    assert!(
        !node_after["exposedBotKeys"]
            .as_array()
            .unwrap()
            .contains(&json!(grok_rk)),
        "PATCH acceptsDelegation=false must prune grok_rk from exposedBotKeys: {node_after}"
    );
    assert!(
        node_after["directDmBotKeys"]
            .as_array()
            .unwrap()
            .contains(&json!(grok_rk)),
        "PATCH acceptsDelegation=false must NOT touch directDmBotKeys: {node_after}"
    );

    // Group relay job MUST be revoked (`revoked_cancelled`), while Direct DM job MUST remain queued!
    let (st, grp_jobs) = get_json(
        &client,
        &format!("{}/conversations/{}/relay-jobs", api, grp_id),
        &tok_web,
    )
    .await;
    assert_eq!(st, 200, "{grp_jobs}");
    let gjob = grp_jobs["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["jobId"] == grp_job_id)
        .unwrap();
    assert_eq!(gjob["state"], "revoked_cancelled", "{gjob}");

    let (st, dm_jobs) = get_json(
        &client,
        &format!("{}/conversations/{}/relay-jobs", api, dm_id),
        &tok_web,
    )
    .await;
    assert_eq!(st, 200, "{dm_jobs}");
    let djob = dm_jobs["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["jobId"] == dm_job_id_1)
        .unwrap();
    assert_eq!(
        djob["state"], "queued",
        "Direct DM job must stay intact when acceptsDelegation is turned off: {djob}"
    );

    hub_handle.abort();
}

#[tokio::test]
async fn rhea_789_scoped_mcp_token_recomputes_summary_and_only_delegatable_matches_auto_collab_capable() {
    let hub_id = "hub-rhea789-mcp";
    let node_id = "node-r789-mcp-mac";
    let (base, hub, hub_handle) = start_synth_hub(hub_id).await;
    let api = format!("{}/api/hub/v1", base);
    let client = reqwest::Client::new();

    hub.create_user(
        "owner_m789",
        "OwnerPass!789",
        Some("McpOwner"),
        Some("default"),
        Some("acct_m789_owner"),
        None,
        Some("owner"),
    )
    .unwrap();

    let tok_mac = login(&client, &base, "owner_m789", "OwnerPass!789", "Mac", "mac").await;
    let tok_web = login(&client, &base, "owner_m789", "OwnerPass!789", "Web", "web").await;

    // Register 4 bots across all layers:
    // - grok: auto_collab_capable + online
    // - gemini-web: auto_collab_capable + offline (login_required)
    // - meta-muse: direct_dm_capable only (acceptsDelegation=false)
    // - dot: owner_catalog_only (no_isolated_session)
    let (st, reg) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &tok_mac,
        json!({
            "atomic": true,
            "bots": [
                {
                    "providerId": "gemini-web",
                    "botId": "mcp-gw-on",
                    "displayName": "McpGwOn",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": true
                },
                {
                    "providerId": "gemini-web",
                    "botId": "mcp-gw-off",
                    "displayName": "McpGeminiWeb",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "login_required",
                    "acceptsDelegation": true
                },
                {
                    "providerId": "meta-muse",
                    "botId": "mcp-muse-dm",
                    "displayName": "McpMuse",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": false
                },
                {
                    "providerId": "dot",
                    "botId": "mcp-dot-cat",
                    "displayName": "McpDot",
                    "locality": "desktop_local_node",
                    "executionNodeId": node_id,
                    "visibilityScope": "owner_only",
                    "connectorState": "ready",
                    "acceptsDelegation": false
                }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201, "{reg}");

    let grok_rk = format!("{}::gemini-web::acct_m789_owner::mcp-gw-on", hub_id);
    let gw_rk = format!("{}::gemini-web::acct_m789_owner::mcp-gw-off", hub_id);
    let muse_rk = format!("{}::meta-muse::acct_m789_owner::mcp-muse-dm", hub_id);
    let dot_rk = format!("{}::dot::acct_m789_owner::mcp-dot-cat", hub_id);

    let (st, _) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &tok_mac,
        json!({
            "nodeId": node_id,
            "displayName": "Mcp Mac",
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": [grok_rk],
            "directDmBotKeys": [grok_rk, muse_rk],
            "catalogBotKeys": [grok_rk, gw_rk, muse_rk, dot_rk]
        }),
    )
    .await;
    assert_eq!(st, 200);

    // 1. Issue a scoped Friend MCP token restricted to ONLY `grok_rk`!
    let (st, conv) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_web,
        json!({ "kind": "dm", "title": "MCP Caller DM", "participants": [] }),
    )
    .await;
    assert_eq!(st, 201, "{conv}");
    let conv_id = conv["data"]["conversationId"].as_str().unwrap().to_string();

    let (st, tok_res) = post_json(
        &client,
        &format!("{}/mcp/friends/tokens", api),
        &tok_web,
        json!({
            "callerRoute": {
                "hubId": hub_id,
                "providerId": "gemini",
                "accountId": "acct_m789_owner",
                "botId": "mcp-caller"
            },
            "defaultSourceConversationId": conv_id,
            "allowedTargetRouteKeys": [grok_rk]
        }),
    )
    .await;
    assert_eq!(st, 201, "{tok_res}");
    let scoped_mcp_tok = tok_res["token"]["accessToken"].as_str().unwrap().to_string();

    // Call `botark.friends.discover` via `/mcp/friends` using scoped token:
    // `summary` MUST be recomputed from the 1 authorized friend only (ZERO count leakage of the other 3 bots!)
    let mcp_resp = client
        .post(format!("{}/mcp/friends", base))
        .bearer_auth(&scoped_mcp_tok)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "botark.friends.discover",
                "arguments": {}
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_resp.status().as_u16(), 200);
    let mcp_body: Value = mcp_resp.json().await.unwrap();
    let structured = &mcp_body["result"]["structuredContent"]["data"];
    assert_eq!(structured["friends"].as_array().unwrap().len(), 1, "{mcp_body}");
    assert_eq!(structured["totalVisible"], 1, "{mcp_body}");
    assert_eq!(
        structured["summary"],
        json!({
            "totalVisible": 1,
            "autoCollabOnline": 1,
            "autoCollabOffline": 0,
            "directDmOnly": 0,
            "ownerCatalogOnly": 0,
            "delegatableCount": 1
        }),
        "scoped MCP token MUST recompute summary so unauthorized bots never leak via counts: {mcp_body}"
    );

    // 2. Inject a legacy/stale `dot` entry with `accepts_delegation = true` directly into state
    //    and verify `onlyDelegatable=true` STILL strictly matches `autoCollabCapable == true`!
    {
        let mut inner = hub.inner.write().unwrap();
        if let Some(dot_bot) = inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.route_key == dot_rk)
        {
            dot_bot.accepts_delegation = true;
            dot_bot.locality = "cloud_bot".to_string();
        }
    }
    let (st, del_only) = get_json(
        &client,
        &format!(
            "{}/friends/discover?callerProviderId=gemini&callerBotId=mcp-caller&onlyDelegatable=true",
            api
        ),
        &tok_web,
    )
    .await;
    assert_eq!(st, 200, "{del_only}");
    let del_friends = del_only["friends"].as_array().unwrap();
    assert!(
        del_friends
            .iter()
            .all(|f| f["autoCollabCapable"].as_bool() == Some(true)),
        "onlyDelegatable=true MUST strictly return only autoCollabCapable==true bots: {del_only}"
    );
    assert!(
        !del_friends.iter().any(|f| f["routeKey"] == dot_rk),
        "no_isolated_session dot MUST be excluded by onlyDelegatable=true even if legacy accepts_delegation=true: {del_only}"
    );

    hub_handle.abort();
}
