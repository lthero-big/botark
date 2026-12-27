//! RHEA-700 (RHEA-689 Phase C · Rust-First) Automated Integration & Golden Vector Tests (S11–S12).
//!
//! Loads `docs/architecture/rhea-689-closed-platform-test-vectors.json` directly and verifies:
//! - S11: Native Rust Streamable HTTP External MCP (`/mcp/friends`) with scoped OAuth/Bearer auth,
//!   `botark.friends.discover`, `botark.friends.delegate_parallel` (mixed T1 cloud direct + T4 Local
//!   Node Relay under one `batchId` with distinct `FriendCollabRun` IDs, partial success when offline),
//!   `botark.friends.get_status` (+ `get_batch_status`), `botark.friends.cancel`, anti-spoofing,
//!   secret rejection, replay guard, token/device revocation, and cross-channel anti-loop.
//! - S12: Mounted `grok_routine.rs` bridged onto `FriendCollabRun` (`202 -> waiting_reply ->
//!   signed Standard Webhooks HMAC callback -> completed`), default `allow_live_external_requests = false`,
//!   non-loopback `403 TLS_REQUIRED`, 5-tuple mismatch rejections, cancel (`local_wait_aborted`) +
//!   timeout late callback `409 RUN_ALREADY_TERMINAL`, and mid-flight revocation `403 COLLAB_PERMISSION_REVOKED`.

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::grok_routine::{
    sign_standard_webhook, start_loopback_grok_mcp_callback_server,
    verify_standard_webhook_signature, GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
    GROK_ROUTINE_TRIGGER_SCHEMA_VERSION,
};
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::EncryptedFileStorageBackend;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

fn vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../docs/architecture/rhea-689-closed-platform-test-vectors.json"
    ))
    .unwrap()
}

fn temp_dir(prefix: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("botark-{}-{}", prefix, random_hex(6)));
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn replay_headers() -> Vec<(&'static str, String)> {
    static SEQ: AtomicUsize = AtomicUsize::new(1000);
    let seq = SEQ.fetch_add(1, Ordering::SeqCst);
    vec![
        ("x-hub-timestamp", now_ms().to_string()),
        ("x-hub-nonce", format!("r700_{}_{}", seq, random_hex(6))),
    ]
}

async fn start_hub(
    dir: &PathBuf,
    master_key: &str,
    hub_id: &str,
) -> (String, Arc<HubEngine>, Arc<DelegationEngine>) {
    let storage = Arc::new(EncryptedFileStorageBackend::new(dir, master_key, hub_id).unwrap());
    let mut cfg = HubConfig::default();
    cfg.hub_id = hub_id.to_string();
    cfg.master_key_base64url = master_key.to_string();
    cfg.allow_loopback_connectors = true;
    cfg.allow_synthetic_relay = false;
    // Explicitly assert default live external Grok call gate is FALSE
    assert!(!cfg.allow_live_grok_routine_requests);
    let hub = HubEngine::new(cfg, storage).unwrap();
    let delegation = DelegationEngine::new();
    let app = build_router(AppState {
        hub: Arc::clone(&hub),
        delegation: Arc::clone(&delegation),
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (format!("http://{}", addr), hub, delegation)
}

async fn spawn_gemini_stub() -> String {
    let app = Router::new()
        .route(
            "/v1beta/models",
            get(|| async {
                Json(json!({
                    "models": [{
                        "name": "models/gemini-2.5-flash",
                        "displayName": "Gemini 2.5 Flash",
                        "supportedGenerationMethods": ["generateContent"]
                    }]
                }))
            }),
        )
        .route(
            "/v1beta/models/{model_action}",
            post(|Json(body): Json<Value>| async move {
                let prompt = body
                    .pointer("/contents/0/parts/0/text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let sse = format!(
                    "data: {}\n\n",
                    json!({
                        "candidates": [{
                            "content": { "parts": [{ "text": format!("Synthetic Gemini T1 Reply: {}", prompt) }] },
                            "finishReason": "STOP"
                        }]
                    })
                );
                (
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    sse,
                )
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{}", addr)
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
    let val = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, val)
}

async fn get_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let resp = client.get(url).bearer_auth(token).send().await.unwrap();
    let status = resp.status().as_u16();
    let val = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, val)
}

async fn login_device(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    device_name: &str,
) -> (String, String) {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let val: Value = req
        .json(&json!({
            "username": username,
            "password": password,
            "deviceName": device_name,
            "platform": "web"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    (
        val["accessToken"].as_str().unwrap().to_string(),
        val["device"]["deviceId"].as_str().unwrap().to_string(),
    )
}

async fn mcp_call(
    client: &reqwest::Client,
    mcp_url: &str,
    token: &str,
    method: &str,
    params: Value,
    with_replay: bool,
) -> (u16, Value) {
    let mut req = client.post(mcp_url).bearer_auth(token);
    if with_replay {
        for (k, v) in replay_headers() {
            req = req.header(k, v);
        }
    }
    let resp = req
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": params
        }))
        .send()
        .await
        .unwrap();
    let status = resp.status().as_u16();
    let val = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, val)
}

// ---------------------------------------------------------------------------
// S11: Rust Native External Streamable HTTP MCP (`/mcp/friends`)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn s11_rust_external_mcp_discover_parallel_cancel_and_security_guards() {
    let v = vectors();
    let s11 = &v["s9ToS12SecurityMcpRoutineVectors"]["s11RustExternalMcpParallelBatch"];
    let s10 = &v["s9ToS12SecurityMcpRoutineVectors"]["s10SecretRejectionAndCrossChannelCycleGuard"];

    let dir = temp_dir("rhea700-s11");
    let master = generate_master_key_base64url();
    let hub_id = "hub-152-lab";
    let (base, hub, _) = start_hub(&dir, &master, hub_id).await;
    let gemini_stub = spawn_gemini_stub().await;
    let client = reqwest::Client::new();
    let api = format!("{base}/api/hub/v1");
    let mcp_url = format!("{base}/mcp/friends");

    // Create owner account (shared_workspace) + isolated account (must NEVER be enumerated)
    hub.create_user(
        "alice",
        "AlicePass123!",
        Some("Alice Owner"),
        Some("default"),
        Some("acct-owner"),
        Some("usr-owner"),
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "bob_iso",
        "BobIsolated123!",
        Some("Bob Isolated"),
        Some("default"),
        Some("acct-isolated"),
        Some("usr-isolated"),
        Some("user"),
    )
    .unwrap();

    let (tok_owner, _dev_owner) =
        login_device(&client, &base, "alice", "AlicePass123!", "MacOwner").await;
    let (tok_owner_2, dev_owner_2) =
        login_device(&client, &base, "alice", "AlicePass123!", "SecondaryDevice").await;
    let (tok_iso, _) =
        login_device(&client, &base, "bob_iso", "BobIsolated123!", "IsoMac").await;

    // Put acct-owner into shared_workspace; keep acct-isolated in isolated_account
    let (st, _) = post_json(
        &client,
        &format!("{api}/accounts/policy"),
        &tok_owner,
        json!({
            "collaborationMode": "shared_workspace",
            "workspaceId": "ws-s11-main",
            "accountAlias": "Owner Main"
        }),
    )
    .await;
    assert_eq!(st, 200);
    let (st, _) = post_json(
        &client,
        &format!("{api}/accounts/policy"),
        &tok_iso,
        json!({
            "collaborationMode": "isolated_account",
            "accountAlias": "Bob Isolated"
        }),
    )
    .await;
    assert_eq!(st, 200);

    let caller_route = &s11["parallelRequest"]["callerRoute"];
    let gemini_route = &s11["parallelRequest"]["targets"][0]["targetRoute"];
    let muse_route = &s11["parallelRequest"]["targets"][1]["targetRoute"];
    let muse_key = format!(
        "{}::{}::{}::{}",
        muse_route["hubId"].as_str().unwrap(),
        muse_route["providerId"].as_str().unwrap(),
        muse_route["accountId"].as_str().unwrap(),
        muse_route["botId"].as_str().unwrap(),
    );

    // Enroll T1 Gemini cloud connector (synthetic loopback stub)
    let (st, b) = post_json(
        &client,
        &format!("{api}/connectors"),
        &tok_owner,
        json!({
            "providerId": "gemini",
            "displayName": "Gemini API E",
            "botId": gemini_route["botId"],
            "secret": { "apiKey": "AIzaSyS11SyntheticLoopbackKey0001" },
            "config": { "baseUrl": gemini_stub, "model": "gemini-2.5-flash" }
        }),
    )
    .await;
    assert_eq!(st, 201, "enroll gemini failed: {b}");

    // Register caller Dot, target T4 Meta Muse (desktop_local_node), and isolated account's bot
    let (st, b) = post_json(
        &client,
        &format!("{api}/directory/bots"),
        &tok_owner,
        json!({
            "providerId": caller_route["providerId"],
            "botId": caller_route["botId"],
            "displayName": "Dot Main A",
            "executionNodeId": "test-node-s11",
            "locality": "desktop_local_node",
            "onlineStatus": "online"
        }),
    )
    .await;
    assert_eq!(st, 201, "{b}");
    let (st, b) = post_json(
        &client,
        &format!("{api}/directory/bots"),
        &tok_owner,
        json!({
            "providerId": muse_route["providerId"],
            "botId": muse_route["botId"],
            "displayName": "Muse Friend B",
            "executionNodeId": "test-node-s11",
            "locality": "desktop_local_node",
            "onlineStatus": "online",
            "capabilities": ["design", "analysis"]
        }),
    )
    .await;
    assert_eq!(st, 201, "{b}");
    let (st, b) = post_json(
        &client,
        &format!("{api}/directory/bots"),
        &tok_iso,
        json!({
            "providerId": "gemini",
            "botId": "isolated-secret-bot",
            "displayName": "Isolated Secret Bot",
            "locality": "cloud_bot",
            "onlineStatus": "online"
        }),
    )
    .await;
    assert_eq!(st, 201, "{b}");

    // Create source conversation matching S11 vector
    let source_conv_id = s11["parallelRequest"]["sourceConversationId"]
        .as_str()
        .unwrap();
    let (st, b) = post_json(
        &client,
        &format!("{api}/conversations"),
        &tok_owner,
        json!({
            "conversationId": source_conv_id,
            "kind": "dm",
            "title": "Dot Private DM",
            "participants": [{
                "participantId": "hub-152-lab::dot::acct-owner::dot-main-a",
                "kind": "bot",
                "role": "bot",
                "displayName": "Dot Main A",
                "route": caller_route
            }]
        }),
    )
    .await;
    assert_eq!(st, 201, "{b}");

    // Issue scoped external MCP OAuth/Bearer token bound to Dot callerRoute
    let (st, tok_res) = post_json(
        &client,
        &format!("{api}/mcp/friends/tokens"),
        &tok_owner,
        json!({
            "callerRoute": caller_route,
            "callerDisplayName": "Dot Main A",
            "defaultSourceConversationId": source_conv_id
        }),
    )
    .await;
    assert_eq!(st, 201, "{tok_res}");
    let mcp_token = tok_res["token"]["accessToken"]
        .as_str()
        .unwrap()
        .to_string();
    let mcp_token_id = tok_res["token"]["tokenId"].as_str().unwrap().to_string();

    // Issue read-only scoped token (scope minimization)
    let (st, ro_res) = post_json(
        &client,
        &format!("{api}/mcp/friends/tokens"),
        &tok_owner,
        json!({
            "callerRoute": caller_route,
            "defaultSourceConversationId": source_conv_id,
            "allowedTools": ["botark.friends.discover", "botark.friends.get_status"]
        }),
    )
    .await;
    assert_eq!(st, 201, "{ro_res}");
    let ro_token = ro_res["token"]["accessToken"].as_str().unwrap().to_string();

    // 1. Auth & URL query token gates on `/mcp/friends`
    let unauth = client
        .post(&mcp_url)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), 401);

    let qtok = client
        .post(format!("{mcp_url}?token=leaked_secret_token"))
        .bearer_auth(&mcp_token)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(qtok.status(), 401);
    assert_eq!(qtok.json::<Value>().await.unwrap()["code"], "URL_TOKEN_FORBIDDEN");

    // 2. initialize & tools/list match S11 vector tool set
    let (st, init_res) = mcp_call(&client, &mcp_url, &mcp_token, "initialize", json!({}), false).await;
    assert_eq!(st, 200, "{init_res}");
    assert_eq!(init_res["result"]["serverInfo"]["name"], "botark-friend-network");

    let (st, list_res) = mcp_call(&client, &mcp_url, &mcp_token, "tools/list", json!({}), false).await;
    assert_eq!(st, 200, "{list_res}");
    let listed_names: HashSet<String> = list_res["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect();
    for expected_tool in s11["mcpAuth"]["tools"].as_array().unwrap() {
        assert!(
            listed_names.contains(expected_tool.as_str().unwrap()),
            "missing tool {}",
            expected_tool
        );
    }

    // Read-only token cannot invoke delegate_parallel (`403 TOOL_SCOPE_DENIED`)
    let (st, scope_err) = mcp_call(
        &client,
        &mcp_url,
        &ro_token,
        "tools/call",
        json!({
            "name": "botark.friends.delegate_parallel",
            "arguments": {
                "instruction": "Should fail scope",
                "targets": [{ "targetRoute": gemini_route }]
            }
        }),
        true,
    )
    .await;
    assert_eq!(st, 403, "{scope_err}");
    assert_eq!(scope_err["code"], "TOOL_SCOPE_DENIED");

    // 3. Anti-spoofing invariants: callerRoute / tenantId / accountId / humanApproved: true
    for spoof_args in [
        json!({
            "callerRoute": muse_route,
            "instruction": "spoof caller",
            "targets": [{ "targetRoute": gemini_route }]
        }),
        json!({
            "tenantId": "other-tenant",
            "instruction": "spoof tenant",
            "targets": [{ "targetRoute": gemini_route }]
        }),
        json!({
            "accountId": "acct-isolated",
            "instruction": "spoof account",
            "targets": [{ "targetRoute": gemini_route }]
        }),
        json!({
            "humanApproved": true,
            "instruction": "spoof humanApproved",
            "targets": [{ "targetRoute": gemini_route }]
        }),
    ] {
        let (st, err) = mcp_call(
            &client,
            &mcp_url,
            &mcp_token,
            "tools/call",
            json!({
                "name": "botark.friends.delegate_parallel",
                "arguments": spoof_args
            }),
            true,
        )
        .await;
        assert_eq!(st, 403, "spoof must be rejected 403: {err}");
    }

    // 4. Secret rejection (`403 SECRET_REJECTED`) & `includesFullHistory: true` (`403`)
    for secret_case in s10["syntheticSecretCases"].as_array().unwrap() {
        let (st, err) = mcp_call(
            &client,
            &mcp_url,
            &mcp_token,
            "tools/call",
            json!({
                "name": "botark.friends.delegate_parallel",
                "arguments": {
                    "instruction": secret_case["syntheticPayload"],
                    "targets": [{ "targetRoute": gemini_route }]
                }
            }),
            true,
        )
        .await;
        assert_eq!(st, 403, "{err}");
        assert_eq!(err["code"], "SECRET_REJECTED");
    }

    let (st, full_hist_err) = mcp_call(
        &client,
        &mcp_url,
        &mcp_token,
        "tools/call",
        json!({
            "name": "botark.friends.delegate_parallel",
            "arguments": {
                "instruction": "Try full history",
                "includesFullHistory": true,
                "targets": [{ "targetRoute": gemini_route }]
            }
        }),
        true,
    )
    .await;
    assert_eq!(st, 403, "{full_hist_err}");
    assert_eq!(full_hist_err["code"], "FULL_HISTORY_FORBIDDEN");

    // 5. Hard max concurrency cap = 4 (5 targets -> 429)
    let cap = s11["expectedBatchSemantics"]["maxParallelConcurrencyCap"]
        .as_u64()
        .unwrap() as usize;
    assert_eq!(cap, 4);
    let five_targets: Vec<Value> = (0..=cap)
        .map(|i| json!({ "taskId": format!("t{i}"), "targetRoute": gemini_route }))
        .collect();
    let (st, cap_err) = mcp_call(
        &client,
        &mcp_url,
        &mcp_token,
        "tools/call",
        json!({
            "name": "botark.friends.delegate_parallel",
            "arguments": {
                "instruction": "Exceed concurrency cap",
                "targets": five_targets
            }
        }),
        true,
    )
    .await;
    assert_eq!(st, 429, "{cap_err}");

    // 6. Replay guard on mutating MCP call
    let fixed_ts = now_ms().to_string();
    let fixed_nonce = format!("mcp_replay_{}", random_hex(8));
    let mut replay_req_1 = client
        .post(&mcp_url)
        .bearer_auth(&mcp_token)
        .header("x-hub-timestamp", &fixed_ts)
        .header("x-hub-nonce", &fixed_nonce);
    replay_req_1 = replay_req_1.json(&json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": "botark.friends.discover",
            "arguments": {}
        }
    }));
    assert_eq!(replay_req_1.send().await.unwrap().status(), 200);
    let replay_resp_2 = client
        .post(&mcp_url)
        .bearer_auth(&mcp_token)
        .header("x-hub-timestamp", &fixed_ts)
        .header("x-hub-nonce", &fixed_nonce)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "botark.friends.discover",
                "arguments": {}
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(replay_resp_2.status(), 401);
    assert_eq!(
        replay_resp_2.json::<Value>().await.unwrap()["code"],
        "REPLAY_DETECTED"
    );

    // 7. `botark.friends.discover`: returns authorized friends with 4-tuple + capability + availability;
    //    NEVER enumerates `isolated-secret-bot`
    let (st, disc_res) = mcp_call(
        &client,
        &mcp_url,
        &mcp_token,
        "tools/call",
        json!({ "name": "botark.friends.discover", "arguments": {} }),
        false,
    )
    .await;
    assert_eq!(st, 200, "{disc_res}");
    let friends = disc_res["result"]["structuredContent"]["data"]["friends"]
        .as_array()
        .unwrap();
    assert!(
        !friends
            .iter()
            .any(|f| f["route"]["botId"] == "isolated-secret-bot"),
        "isolated_account bot must never be enumerated"
    );
    let gemini_item = friends
        .iter()
        .find(|f| f["route"]["botId"] == "gemini-api-e")
        .expect("gemini-api-e visible");
    assert_eq!(
        gemini_item["closedPlatformCollabCapability"]["uiBadgeMode"],
        "auto_background_collab"
    );
    assert_eq!(gemini_item["availability"]["state"], "cloud_ready");
    let muse_item = friends
        .iter()
        .find(|f| f["route"]["botId"] == "muse-friend-b")
        .expect("muse-friend-b visible");
    assert_eq!(
        muse_item["closedPlatformCollabCapability"]["uiBadgeMode"],
        "requires_local_node_online"
    );

    // 8. Partial success when local node is OFFLINE: T1 Gemini completed + T4 Meta Muse node_offline
    //    with TWO distinct `FriendCollabRun` IDs (`fcr_...`) sharing one `batchId`!
    let (st, partial_res) = mcp_call(
        &client,
        &mcp_url,
        &mcp_token,
        "tools/call",
        json!({
            "name": "botark.friends.delegate_parallel",
            "arguments": {
                "batchId": "batch_s11_partial",
                "instruction": "Compare T1 Gemini and offline T4 Muse",
                "writeBackToOrigin": false,
                "targets": [
                    { "taskId": "t_gemini", "targetRoute": gemini_route },
                    { "taskId": "t_muse", "targetRoute": muse_route }
                ]
            }
        }),
        true,
    )
    .await;
    assert_eq!(st, 200, "{partial_res}");
    let partial_batch = &partial_res["result"]["structuredContent"]["data"]["batch"];
    assert_eq!(partial_batch["batchId"], "batch_s11_partial");
    assert_eq!(partial_batch["status"], "partial_success");
    let p_tasks = partial_batch["tasks"].as_array().unwrap();
    assert_eq!(p_tasks.len(), 2);
    let p_gem = p_tasks.iter().find(|t| t["taskId"] == "t_gemini").unwrap();
    let p_muse = p_tasks.iter().find(|t| t["taskId"] == "t_muse").unwrap();
    assert_eq!(
        p_gem["status"],
        s11["expectedBatchSemantics"]["partialSuccessWhenLocalNodeOffline"]["geminiT1State"]
    );
    assert_eq!(
        p_muse["status"],
        s11["expectedBatchSemantics"]["partialSuccessWhenLocalNodeOffline"]["metaMuseState"]
    );
    assert_eq!(
        p_muse["errorCode"],
        s11["expectedBatchSemantics"]["partialSuccessWhenLocalNodeOffline"]["metaMuseErrorCode"]
    );
    let p_gem_run_id = p_gem["runId"].as_str().unwrap();
    let p_muse_run_id = p_muse["runId"].as_str().unwrap();
    assert!(p_gem_run_id.starts_with("fcr_"));
    assert!(p_muse_run_id.starts_with("fcr_"));
    assert_ne!(p_gem_run_id, p_muse_run_id);

    // 9. Bring Local Node online and run true parallel mixed T1 Gemini + T4 Meta Muse!
    let node_status_url = format!("{api}/nodes/status");
    let (st, b) = post_json(
        &client,
        &node_status_url,
        &tok_owner,
        json!({
            "nodeId": "test-node-s11",
            "displayName": "S11 Local Node",
            "platform": "linux",
            "status": "online",
            "exposedBotKeys": [muse_key]
        }),
    )
    .await;
    assert_eq!(st, 200, "{b}");

    // Verify discover now reflects live `auto_background_collab` for Meta Muse
    let (st, disc_online) = mcp_call(
        &client,
        &mcp_url,
        &mcp_token,
        "tools/call",
        json!({ "name": "botark.friends.discover", "arguments": { "providerId": "meta-muse" } }),
        false,
    )
    .await;
    assert_eq!(st, 200, "{disc_online}");
    assert_eq!(
        disc_online["result"]["structuredContent"]["data"]["friends"][0]
            ["closedPlatformCollabCapability"]["uiBadgeMode"],
        "auto_background_collab"
    );

    let shared_corr = "corr_s11_mixed_parallel_001";
    let (c1, url1, tok1, gem_r, muse_r) = (
        client.clone(),
        mcp_url.clone(),
        mcp_token.clone(),
        gemini_route.clone(),
        muse_route.clone(),
    );
    let parallel_fut = tokio::spawn(async move {
        mcp_call(
            &c1,
            &url1,
            &tok1,
            "tools/call",
            json!({
                "name": "botark.friends.delegate_parallel",
                "arguments": {
                    "batchId": "batch_s11_online_mixed",
                    "correlationId": shared_corr,
                    "instruction": "Evaluate mixed parallel T1 + Local Node Relay",
                    "writeBackToOrigin": false,
                    "targets": [
                        { "taskId": "t_gemini", "targetRoute": gem_r },
                        { "taskId": "t_muse", "targetRoute": muse_r }
                    ]
                }
            }),
            true,
        )
        .await
    });

    // Synthetic Local Node Relay worker claims and completes the Meta Muse job
    let jobs_base = format!("{api}/nodes/test-node-s11/collab-jobs");
    let (st, claim_res) = post_json(
        &client,
        &format!("{jobs_base}/claim"),
        &tok_owner,
        json!({ "waitMs": 5000, "exposedBotKeys": [muse_key] }),
    )
    .await;
    assert_eq!(st, 200, "{claim_res}");
    let lease = &claim_res["leases"][0];
    let lease_id = lease["leaseId"].as_str().unwrap();
    let muse_run_id = lease["runId"].as_str().unwrap().to_string();
    assert!(muse_run_id.starts_with("fcr_"));
    assert_eq!(lease["includesFullHistory"], false);

    let (st, hb_res) = post_json(
        &client,
        &format!("{jobs_base}/{lease_id}/heartbeat"),
        &tok_owner,
        json!({ "phase": "accepted_by_platform", "acceptedAtMs": now_ms() }),
    )
    .await;
    assert_eq!(st, 200, "{hb_res}");
    assert_eq!(hb_res["runState"], "waiting_reply");

    let (st, comp_res) = post_json(
        &client,
        &format!("{jobs_base}/{lease_id}/complete"),
        &tok_owner,
        json!({
            "outcome": "completed",
            "replyText": "Synthetic Meta Muse Local Node Reply",
            "providerSessionId": "muse_s11_isolated_session_01"
        }),
    )
    .await;
    assert_eq!(st, 200, "{comp_res}");
    assert_eq!(comp_res["cursorAdvanced"], true);

    let (st, mixed_res) = parallel_fut.await.unwrap();
    assert_eq!(st, 200, "{mixed_res}");
    let mixed_batch = &mixed_res["result"]["structuredContent"]["data"]["batch"];
    assert_eq!(mixed_batch["batchId"], "batch_s11_online_mixed");
    assert_eq!(mixed_batch["status"], "completed");
    let m_tasks = mixed_batch["tasks"].as_array().unwrap();
    let m_gem = m_tasks.iter().find(|t| t["taskId"] == "t_gemini").unwrap();
    let m_muse = m_tasks.iter().find(|t| t["taskId"] == "t_muse").unwrap();
    assert_eq!(m_gem["status"], "completed");
    assert_eq!(m_muse["status"], "completed");
    assert!(m_gem["rawResponse"]
        .as_str()
        .unwrap()
        .contains("Synthetic Gemini T1 Reply"));
    assert!(m_muse["rawResponse"]
        .as_str()
        .unwrap()
        .contains("Synthetic Meta Muse Local Node Reply"));
    let gem_run_id = m_gem["runId"].as_str().unwrap();
    assert!(gem_run_id.starts_with("fcr_"));
    assert_eq!(m_muse["runId"].as_str().unwrap(), muse_run_id);
    assert_ne!(gem_run_id, muse_run_id);

    // 10. `botark.friends.get_status` (by batchId & by runId) + compat `get_batch_status`
    let (st, st_batch) = mcp_call(
        &client,
        &mcp_url,
        &mcp_token,
        "tools/call",
        json!({
            "name": "botark.friends.get_status",
            "arguments": { "batchId": "batch_s11_online_mixed" }
        }),
        false,
    )
    .await;
    assert_eq!(st, 200, "{st_batch}");
    assert_eq!(
        st_batch["result"]["structuredContent"]["data"]["runs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let (st, st_compat) = mcp_call(
        &client,
        &mcp_url,
        &mcp_token,
        "tools/call",
        json!({
            "name": "botark.friends.get_batch_status",
            "arguments": { "batchId": "batch_s11_online_mixed" }
        }),
        false,
    )
    .await;
    assert_eq!(st, 200, "{st_compat}");
    let (st, st_run) = mcp_call(
        &client,
        &mcp_url,
        &mcp_token,
        "tools/call",
        json!({
            "name": "botark.friends.get_status",
            "arguments": { "runId": muse_run_id }
        }),
        false,
    )
    .await;
    assert_eq!(st, 200, "{st_run}");
    assert_eq!(
        st_run["result"]["structuredContent"]["data"]["run"]["state"],
        "completed"
    );

    // 11. Cross-channel anti-loop: external MCP (Dot -> Muse under shared_corr) followed by
    //     reverse hop (Muse -> Dot under SAME shared_corr) MUST be hard-rejected `403 DELEGATION_GUARD_BLOCKED`!
    let (st, muse_tok_res) = post_json(
        &client,
        &format!("{api}/mcp/friends/tokens"),
        &tok_owner,
        json!({
            "callerRoute": muse_route,
            "defaultSourceConversationId": source_conv_id
        }),
    )
    .await;
    assert_eq!(st, 201, "{muse_tok_res}");
    let muse_mcp_token = muse_tok_res["token"]["accessToken"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, loop_err) = mcp_call(
        &client,
        &mcp_url,
        &muse_mcp_token,
        "tools/call",
        json!({
            "name": "botark.friends.delegate_parallel",
            "arguments": {
                "correlationId": shared_corr,
                "instruction": "Reverse loop back to Dot",
                "targets": [{ "targetRoute": caller_route }]
            }
        }),
        true,
    )
    .await;
    assert_eq!(st, 403, "{loop_err}");
    assert_eq!(loop_err["code"], "DELEGATION_GUARD_BLOCKED");
    assert_eq!(loop_err["details"]["denyCode"], "cycle_detected");

    // 12. Honest cancellation via `botark.friends.cancel` (propagates `cancellationOutcome`)
    let (c2, url2, tok2, muse_r2) = (
        client.clone(),
        mcp_url.clone(),
        mcp_token.clone(),
        muse_route.clone(),
    );
    let cancel_batch_fut = tokio::spawn(async move {
        mcp_call(
            &c2,
            &url2,
            &tok2,
            "tools/call",
            json!({
                "name": "botark.friends.delegate_parallel",
                "arguments": {
                    "batchId": "batch_s11_cancel_me",
                    "instruction": "Long running task to be cancelled via MCP",
                    "writeBackToOrigin": false,
                    "targets": [{ "taskId": "t_cancel_muse", "targetRoute": muse_r2 }]
                }
            }),
            true,
        )
        .await
    });

    let (st, claim_c) = post_json(
        &client,
        &format!("{jobs_base}/claim"),
        &tok_owner,
        json!({ "waitMs": 5000, "exposedBotKeys": [muse_key] }),
    )
    .await;
    assert_eq!(st, 200, "{claim_c}");
    let c_lease = &claim_c["leases"][0];
    let c_lease_id = c_lease["leaseId"].as_str().unwrap();
    let c_run_id = c_lease["runId"].as_str().unwrap();
    post_json(
        &client,
        &format!("{jobs_base}/{c_lease_id}/heartbeat"),
        &tok_owner,
        json!({ "phase": "accepted_by_platform", "acceptedAtMs": now_ms() }),
    )
    .await;

    // Issue `botark.friends.cancel` by `runId`
    let (st, cancel_res) = mcp_call(
        &client,
        &mcp_url,
        &mcp_token,
        "tools/call",
        json!({
            "name": "botark.friends.cancel",
            "arguments": { "runId": c_run_id, "reason": "User cancelled via Dot MCP" }
        }),
        true,
    )
    .await;
    assert_eq!(st, 200, "{cancel_res}");

    // Local node observes `cancelRequested: true` and finishes honest remote_interrupted
    let (st, hb_cancel) = post_json(
        &client,
        &format!("{jobs_base}/{c_lease_id}/heartbeat"),
        &tok_owner,
        json!({ "phase": "streaming" }),
    )
    .await;
    assert_eq!(st, 200, "{hb_cancel}");
    assert_eq!(hb_cancel["cancelRequested"], true);

    let (st, done_cancel) = post_json(
        &client,
        &format!("{jobs_base}/{c_lease_id}/complete"),
        &tok_owner,
        json!({ "outcome": "cancelled", "cancellationOutcome": "remote_interrupted" }),
    )
    .await;
    assert_eq!(st, 200, "{done_cancel}");
    assert_eq!(done_cancel["cancellationOutcome"], "remote_interrupted");

    let (st, cancelled_batch_res) = cancel_batch_fut.await.unwrap();
    assert_eq!(st, 200, "{cancelled_batch_res}");
    assert_eq!(
        cancelled_batch_res["result"]["structuredContent"]["data"]["batch"]["tasks"][0]
            ["cancellationOutcome"],
        "remote_interrupted"
    );

    // 13. Token revocation & backing device revocation never bypassed
    let (st, rev_tok) = post_json(
        &client,
        &format!("{api}/mcp/friends/tokens/{mcp_token_id}/revoke"),
        &tok_owner,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{rev_tok}");
    let (st, after_rev) =
        mcp_call(&client, &mcp_url, &mcp_token, "tools/list", json!({}), false).await;
    assert_eq!(st, 403, "{after_rev}");
    assert_eq!(after_rev["code"], "TOKEN_REVOKED");

    // Issue token on second device, revoke the backing device -> MCP token immediately rejected!
    let (st, dev2_tok_res) = post_json(
        &client,
        &format!("{api}/mcp/friends/tokens"),
        &tok_owner_2,
        json!({
            "callerRoute": caller_route,
            "defaultSourceConversationId": source_conv_id
        }),
    )
    .await;
    assert_eq!(st, 201, "{dev2_tok_res}");
    let dev2_mcp_tok = dev2_tok_res["token"]["accessToken"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, _) = post_json(
        &client,
        &format!("{api}/auth/devices/{dev_owner_2}/revoke"),
        &tok_owner,
        json!({}),
    )
    .await;
    assert_eq!(st, 200);
    let (st, after_dev_rev) =
        mcp_call(&client, &mcp_url, &dev2_mcp_tok, "tools/list", json!({}), false).await;
    assert_eq!(st, 403, "{after_dev_rev}");
    assert_eq!(after_dev_rev["code"], "DEVICE_REVOKED");

    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// S12: Grok Official Routine Webhook + Signed Callback Bridged to FriendCollabRun
// ---------------------------------------------------------------------------

#[derive(Default)]
struct RoutineWebhookStubState {
    received_count: usize,
    last_headers: Vec<(String, String)>,
    last_body: String,
    status_code: u16,
}

async fn spawn_routine_webhook_stub(st: Arc<Mutex<RoutineWebhookStubState>>) -> String {
    let app = Router::new()
        .route(
            "/grok-routine-hook",
            post(
                |State(s): State<Arc<Mutex<RoutineWebhookStubState>>>,
                 headers: HeaderMap,
                 body: Bytes| async move {
                    let code = {
                        let mut g = s.lock().unwrap();
                        g.received_count += 1;
                        g.last_body = String::from_utf8_lossy(&body).to_string();
                        g.last_headers = headers
                            .iter()
                            .filter_map(|(k, v)| {
                                v.to_str()
                                    .ok()
                                    .map(|vs| (k.as_str().to_ascii_lowercase(), vs.to_string()))
                            })
                            .collect();
                        if g.status_code == 0 {
                            202
                        } else {
                            g.status_code
                        }
                    };
                    (
                        StatusCode::from_u16(code).unwrap_or(StatusCode::ACCEPTED),
                        r#"{"accepted":true}"#,
                    )
                        .into_response()
                },
            ),
        )
        .with_state(st);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{}/grok-routine-hook", addr)
}

async fn send_signed_routine_callback(
    client: &reqwest::Client,
    cb_url: &str,
    cb_bearer: &str,
    signing_secret: &str,
    webhook_id: &str,
    ts_sec: i64,
    args: Value,
) -> (u16, Value) {
    let raw_body = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 99,
        "method": "tools/call",
        "params": {
            "name": GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
            "arguments": args
        }
    }))
    .unwrap();
    let sig = sign_standard_webhook(webhook_id, ts_sec, &raw_body, signing_secret).unwrap();
    let resp = client
        .post(cb_url)
        .bearer_auth(cb_bearer)
        .header("content-type", "application/json")
        .header("webhook-id", sig.webhook_id)
        .header("webhook-timestamp", sig.webhook_timestamp)
        .header("webhook-signature", sig.webhook_signature)
        .body(raw_body)
        .send()
        .await
        .unwrap();
    let status = resp.status().as_u16();
    let val = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, val)
}

#[tokio::test]
async fn s12_grok_routine_webhook_mounted_friend_collab_run_lifecycle() {
    let v = vectors();
    let s12 = &v["s9ToS12SecurityMcpRoutineVectors"]["s12GrokRoutineWebhookAsyncCallback"];
    assert_eq!(
        s12["callbackToolName"],
        GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME
    );
    assert_eq!(s12["allowLiveExternalRequestsDefault"], false);

    let dir = temp_dir("rhea700-s12");
    let master = generate_master_key_base64url();
    let hub_id = "hub-152-lab";
    let (base, hub, _) = start_hub(&dir, &master, hub_id).await;
    let client = reqwest::Client::new();
    let api = format!("{base}/api/hub/v1");
    let cb_url = format!("{base}/mcp/grok-routine-callback");

    // Verify non-loopback standalone bind ALSO rejected with `403 TLS_REQUIRED`
    let bind_err = start_loopback_grok_mcp_callback_server(Arc::clone(&hub.grok_routine), "0.0.0.0", 0)
        .await
        .err()
        .unwrap();
    assert_eq!(
        bind_err.status.as_u16(),
        s12["nonLoopbackCallbackExpectedHttpStatus"].as_u64().unwrap() as u16
    );
    assert_eq!(
        bind_err.code,
        s12["nonLoopbackCallbackExpectedErrorCode"].as_str().unwrap()
    );

    // Verify mounted `/mcp/grok-routine-callback` rejects non-loopback Host without TLS (`403 TLS_REQUIRED`)
    let non_loopback_resp = client
        .post(&cb_url)
        .header("host", "public.example.com:80")
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(non_loopback_resp.status(), 403);
    assert_eq!(
        non_loopback_resp.json::<Value>().await.unwrap()["code"],
        "TLS_REQUIRED"
    );

    // Setup owner, bots, and source conversation
    hub.create_user(
        "alice",
        "AlicePass123!",
        Some("Alice"),
        Some("default"),
        Some("acct-owner"),
        Some("usr-owner"),
        Some("owner"),
    )
    .unwrap();
    let (tok, _) = login_device(&client, &base, "alice", "AlicePass123!", "MacS12").await;

    let caller_route = json!({
        "hubId": hub_id,
        "providerId": "dot",
        "accountId": "acct-owner",
        "botId": "dot-main-a"
    });
    let grok_route = json!({
        "hubId": hub_id,
        "providerId": "grok",
        "accountId": "acct-owner",
        "botId": "grok-friend-c"
    });

    for (r, name) in [(&caller_route, "Dot Main A"), (&grok_route, "Grok Friend C")] {
        let (st, b) = post_json(
            &client,
            &format!("{api}/directory/bots"),
            &tok,
            json!({
                "providerId": r["providerId"],
                "botId": r["botId"],
                "displayName": name,
                "executionNodeId": "test-node-s12",
                "locality": "desktop_local_node",
                "onlineStatus": "online"
            }),
        )
        .await;
        assert_eq!(st, 201, "{b}");
    }

    let (st, conv_res) = post_json(
        &client,
        &format!("{api}/conversations"),
        &tok,
        json!({
            "kind": "dm",
            "title": "S12 Dot DM",
            "participants": [{
                "participantId": "hub-152-lab::dot::acct-owner::dot-main-a",
                "kind": "bot",
                "role": "bot",
                "displayName": "Dot Main A",
                "route": caller_route
            }]
        }),
    )
    .await;
    assert_eq!(st, 201, "{conv_res}");
    let conv_id = conv_res["data"]["conversationId"].as_str().unwrap().to_string();

    // 1. Default `allow_live_external_requests = false` MUST block real Grok domain (`403`)
    let (st, live_block) = post_json(
        &client,
        &format!("{api}/grok-routines/trigger"),
        &tok,
        json!({
            "sourceConversationId": conv_id,
            "callerRoute": caller_route,
            "targetRoute": grok_route,
            "targetRoutineId": "rt-live-blocked",
            "webhookUrl": "https://hooks.grok.com/v1/routines/rt-live-blocked",
            "idempotencyKey": "idem_s12_live_block",
            "prompt": "Must never hit live Grok"
        }),
    )
    .await;
    assert_eq!(st, 403, "{live_block}");
    assert_eq!(
        live_block["details"]["bridgeCode"],
        "LIVE_EXTERNAL_CALL_DISABLED"
    );

    // 2. Register callback credential + Standard Webhooks signing secret (`whsec_`)
    let whsec = format!(
        "whsec_{}",
        BASE64_STD.encode(b"s12-synthetic-signing-secret-key-0123456789")
    );
    let cb_bearer = "s12_grok_cb_bearer_secret_9876543210";
    let trigger_bearer = "s12_grok_trigger_bearer_1234567890";

    let (st, cred_res) = post_json(
        &client,
        &format!("{api}/grok-routines/callback-credentials"),
        &tok,
        json!({
            "tokenId": "tok-s12-cb-1",
            "bearerToken": cb_bearer,
            "signingSecret": whsec
        }),
    )
    .await;
    assert_eq!(st, 201, "{cred_res}");

    // Verify mounted callback MCP `tools/list` exposes `botark_grok_routine_callback`
    let tools_res: Value = client
        .post(&cb_url)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        tools_res["result"]["tools"][0]["name"],
        GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME
    );

    // 3. Start loopback synthetic Grok Routine Webhook stub (HTTP 202)
    let stub_state = Arc::new(Mutex::new(RoutineWebhookStubState {
        status_code: 202,
        ..Default::default()
    }));
    let webhook_url = spawn_routine_webhook_stub(Arc::clone(&stub_state)).await;

    // === S12 Step A & B: 202 -> waiting_reply (NO cursor advance) -> signed callback -> completed ===
    let (st, trig_res) = post_json(
        &client,
        &format!("{api}/grok-routines/trigger"),
        &tok,
        json!({
            "sourceConversationId": conv_id,
            "callerRoute": caller_route,
            "targetRoute": grok_route,
            "targetRoutineId": "rt-s12-happy",
            "webhookUrl": webhook_url,
            "idempotencyKey": "idem_s12_happy_001",
            "prompt": "Synthetic S12 Grok Routine question",
            "timeoutMs": 15000,
            "auth": {
                "bearerToken": trigger_bearer,
                "signingSecret": whsec
            }
        }),
    )
    .await;
    assert_eq!(st, 202, "{trig_res}");
    assert_eq!(
        trig_res["webhookHttpStatus"],
        s12["webhookAcceptedStep"]["syntheticWebhookHttpStatus"]
    );
    assert_eq!(
        trig_res["run"]["state"],
        s12["webhookAcceptedStep"]["expectedRunStateAfterWebhook"]
    );
    assert_eq!(
        trig_res["awaitingMcpCallback"],
        s12["webhookAcceptedStep"]["expectedAwaitingMcpCallback"]
    );
    assert_eq!(
        trig_res["cursorAdvanced"],
        s12["webhookAcceptedStep"]["expectedCursorAdvanced"]
    );
    assert!(trig_res["run"]["completedAtMs"].is_null());

    let req_id_1 = trig_res["requestId"].as_str().unwrap().to_string();
    let corr_id_1 = trig_res["correlationId"].as_str().unwrap().to_string();
    let run_id_1 = trig_res["runId"].as_str().unwrap().to_string();
    let thread_id_1 = trig_res["collabThreadId"].as_str().unwrap().to_string();
    assert!(run_id_1.starts_with("fcr_"));

    // Verify outbound webhook HMAC signature and wire schema
    {
        let g = stub_state.lock().unwrap();
        let hdr = |k: &str| {
            g.last_headers
                .iter()
                .find(|(hk, _)| hk == k)
                .map(|(_, v)| v.as_str())
        };
        verify_standard_webhook_signature(
            hdr("webhook-id"),
            hdr("webhook-timestamp"),
            hdr("webhook-signature"),
            &g.last_body,
            &[whsec.clone()],
            None,
            "s12-stub",
            300,
            now_ms(),
        )
        .unwrap();
        let wire: Value = serde_json::from_str(&g.last_body).unwrap();
        assert_eq!(wire["schemaVersion"], GROK_ROUTINE_TRIGGER_SCHEMA_VERSION);
        assert_eq!(wire["callbackTool"], GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME);
    }

    // Confirm bot cursor has NOT advanced while waiting_reply
    let cursor_key = format!("default::{}::hub-152-lab::grok::acct-owner::grok-friend-c", thread_id_1);
    assert!(
        !hub.inner
            .read()
            .unwrap()
            .event_log
            .bot_cursors
            .contains_key(&cursor_key),
        "cursor must NOT advance on HTTP 202 webhook acceptance"
    );

    // Security negatives while waiting_reply:
    // (a) Invalid signature -> 401 SIGNATURE_INVALID
    let bad_sig_raw = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
            "arguments": {
                "requestId": req_id_1,
                "correlationId": corr_id_1,
                "accountId": "acct-owner",
                "targetRoutineId": "rt-s12-happy",
                "callbackIdempotencyKey": "cb_bad_sig",
                "outcome": "completed",
                "result": { "text": "Forged reply" }
            }
        }
    }))
    .unwrap();
    let bad_sig_resp = client
        .post(&cb_url)
        .bearer_auth(cb_bearer)
        .header("content-type", "application/json")
        .header("webhook-id", "msg_s12_badsig_0001")
        .header("webhook-timestamp", (now_ms() / 1000).to_string())
        .header("webhook-signature", "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
        .body(bad_sig_raw)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_sig_resp.status(), 401);
    assert_eq!(
        bad_sig_resp.json::<Value>().await.unwrap()["code"],
        "SIGNATURE_INVALID"
    );

    // (b) Stale timestamp (> ±300s) -> 401 REPLAY_DETECTED
    let (st, stale_res) = send_signed_routine_callback(
        &client,
        &cb_url,
        cb_bearer,
        &whsec,
        "msg_s12_stale_0001",
        (now_ms() / 1000) - 600,
        json!({
            "requestId": req_id_1,
            "correlationId": corr_id_1,
            "accountId": "acct-owner",
            "targetRoutineId": "rt-s12-happy",
            "callbackIdempotencyKey": "cb_stale",
            "outcome": "completed",
            "result": { "text": "Stale reply" }
        }),
    )
    .await;
    assert_eq!(st, 401, "{stale_res}");
    assert_eq!(stale_res["code"], "REPLAY_DETECTED");

    // (c) 5-tuple mismatches (wrong accountId, wrong targetRoutineId, wrong correlationId, unknown requestId)
    for (idx, bad_args, expected_status) in [
        (
            1,
            json!({
                "requestId": req_id_1,
                "correlationId": corr_id_1,
                "accountId": "acct-wrong",
                "targetRoutineId": "rt-s12-happy",
                "callbackIdempotencyKey": "cb_m1",
                "outcome": "completed",
                "result": { "text": "Mismatch account" }
            }),
            403u16,
        ),
        (
            2,
            json!({
                "requestId": req_id_1,
                "correlationId": corr_id_1,
                "accountId": "acct-owner",
                "targetRoutineId": "rt-wrong-routine",
                "callbackIdempotencyKey": "cb_m2",
                "outcome": "completed",
                "result": { "text": "Mismatch routine" }
            }),
            403u16,
        ),
        (
            3,
            json!({
                "requestId": req_id_1,
                "correlationId": "corr_wrong_tuple",
                "accountId": "acct-owner",
                "targetRoutineId": "rt-s12-happy",
                "callbackIdempotencyKey": "cb_m3",
                "outcome": "completed",
                "result": { "text": "Mismatch corr" }
            }),
            403u16,
        ),
        (
            4,
            json!({
                "requestId": "grq_unknown_9999",
                "correlationId": corr_id_1,
                "accountId": "acct-owner",
                "targetRoutineId": "rt-s12-happy",
                "callbackIdempotencyKey": "cb_m4",
                "outcome": "completed",
                "result": { "text": "Unknown req" }
            }),
            404u16,
        ),
    ] {
        let (st, m_res) = send_signed_routine_callback(
            &client,
            &cb_url,
            cb_bearer,
            &whsec,
            &format!("msg_s12_mismatch_000{idx}"),
            now_ms() / 1000,
            bad_args,
        )
        .await;
        assert_eq!(st, expected_status, "mismatch case {idx}: {m_res}");
    }

    // (c2) Inbound callback containing synthetic secret -> 403 SECRET_REJECTED
    let (st, cb_secret_err) = send_signed_routine_callback(
        &client,
        &cb_url,
        cb_bearer,
        &whsec,
        "msg_s12_secret_cb_0001",
        now_ms() / 1000,
        json!({
            "requestId": req_id_1,
            "correlationId": corr_id_1,
            "accountId": "acct-owner",
            "targetRoutineId": "rt-s12-happy",
            "callbackIdempotencyKey": "cb_secret_leak",
            "outcome": "completed",
            "result": { "text": "SYNTHETIC_TEST_ONLY __Secure-1PSID=synthetic_cookie_never_leak" }
        }),
    )
    .await;
    assert_eq!(st, 403, "{cb_secret_err}");
    assert_eq!(cb_secret_err["code"], "SECRET_REJECTED");

    // (c3) Cross-channel anti-loop: Grok Routine (Dot -> Grok under corr_id_1) followed by
    //      external MCP reverse hop (Grok -> Dot under SAME corr_id_1) -> 403 DELEGATION_GUARD_BLOCKED
    let (st, grok_mcp_tok_res) = post_json(
        &client,
        &format!("{api}/mcp/friends/tokens"),
        &tok,
        json!({
            "callerRoute": grok_route,
            "defaultSourceConversationId": conv_id
        }),
    )
    .await;
    assert_eq!(st, 201, "{grok_mcp_tok_res}");
    let grok_mcp_tok = grok_mcp_tok_res["token"]["accessToken"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, grok_loop_err) = mcp_call(
        &client,
        &format!("{base}/mcp/friends"),
        &grok_mcp_tok,
        "tools/call",
        json!({
            "name": "botark.friends.delegate_parallel",
            "arguments": {
                "correlationId": corr_id_1,
                "instruction": "Reverse loop from Grok back to Dot",
                "targets": [{ "targetRoute": caller_route }]
            }
        }),
        true,
    )
    .await;
    assert_eq!(st, 403, "{grok_loop_err}");
    assert_eq!(grok_loop_err["code"], "DELEGATION_GUARD_BLOCKED");
    assert_eq!(grok_loop_err["details"]["denyCode"], "cycle_detected");

    // (d) Valid signed callback completes FriendCollabRun and advances cursor!
    let happy_cb_args = json!({
        "requestId": req_id_1,
        "correlationId": corr_id_1,
        "accountId": "acct-owner",
        "targetRoutineId": "rt-s12-happy",
        "callbackIdempotencyKey": "cb_s12_happy_001",
        "outcome": "completed",
        "result": {
            "text": "Synthetic Grok Routine Completed Result",
            "providerRunId": "grok_rt_run_001"
        }
    });
    let happy_wid = "msg_s12_happy_cb_0001";
    let happy_ts = now_ms() / 1000;
    let (st, cb_ok) = send_signed_routine_callback(
        &client,
        &cb_url,
        cb_bearer,
        &whsec,
        happy_wid,
        happy_ts,
        happy_cb_args.clone(),
    )
    .await;
    assert_eq!(
        st,
        s12["signedCallbackCompletedStep"]["expectedHttpStatus"]
            .as_u64()
            .unwrap() as u16,
        "{cb_ok}"
    );
    let sc = &cb_ok["result"]["structuredContent"];
    assert_eq!(
        sc["run"]["state"],
        s12["signedCallbackCompletedStep"]["expectedRunState"]
    );
    assert_eq!(
        sc["cursorAdvanced"],
        s12["signedCallbackCompletedStep"]["expectedCursorAdvanced"]
    );
    assert!(
        hub.inner
            .read()
            .unwrap()
            .event_log
            .bot_cursors
            .contains_key(&cursor_key),
        "cursor MUST advance on signed completed callback"
    );
    let cursor_seq_after_happy = hub
        .inner
        .read()
        .unwrap()
        .event_log
        .bot_cursors
        .get(&cursor_key)
        .unwrap()
        .last_processed_seq;

    // Replaying exact same `webhook-id` -> 401 REPLAY_DETECTED
    let (st, replay_cb) = send_signed_routine_callback(
        &client,
        &cb_url,
        cb_bearer,
        &whsec,
        happy_wid,
        happy_ts,
        happy_cb_args,
    )
    .await;
    assert_eq!(st, 401, "{replay_cb}");
    assert_eq!(replay_cb["code"], "REPLAY_DETECTED");

    // === S12 Step C: Cancel (`local_wait_aborted`) + late callback `409 RUN_ALREADY_TERMINAL` ===
    let (st, trig_cancel) = post_json(
        &client,
        &format!("{api}/grok-routines/trigger"),
        &tok,
        json!({
            "sourceConversationId": conv_id,
            "callerRoute": caller_route,
            "targetRoute": grok_route,
            "targetRoutineId": "rt-s12-cancel",
            "webhookUrl": webhook_url,
            "idempotencyKey": "idem_s12_cancel_002",
            "prompt": "Routine to be cancelled before callback",
            "timeoutMs": 15000
        }),
    )
    .await;
    assert_eq!(st, 202, "{trig_cancel}");
    let req_id_2 = trig_cancel["requestId"].as_str().unwrap().to_string();
    let corr_id_2 = trig_cancel["correlationId"].as_str().unwrap().to_string();
    let run_id_2 = trig_cancel["runId"].as_str().unwrap().to_string();

    // Cancel via RHEA-680 standard collab run cancel endpoint
    let (st, cancel_res) = post_json(
        &client,
        &format!("{api}/collab/runs/{run_id_2}/cancel"),
        &tok,
        json!({ "reason": "Stop waiting for routine" }),
    )
    .await;
    assert_eq!(st, 200, "{cancel_res}");
    assert_eq!(
        cancel_res["run"]["state"],
        s12["lateCallbackAfterCancelOrTimeoutStep"]["runStateBeforeLateCallback"]
    );
    assert_eq!(
        cancel_res["run"]["cancellationOutcome"],
        s12["lateCallbackAfterCancelOrTimeoutStep"]["cancelCancellationOutcome"]
    );

    // Late signed callback MUST return `409 RUN_ALREADY_TERMINAL` with ZERO overwrite / cursor advance
    let (st, late_cancel_cb) = send_signed_routine_callback(
        &client,
        &cb_url,
        cb_bearer,
        &whsec,
        "msg_s12_late_cancel_0001",
        now_ms() / 1000,
        json!({
            "requestId": req_id_2,
            "correlationId": corr_id_2,
            "accountId": "acct-owner",
            "targetRoutineId": "rt-s12-cancel",
            "callbackIdempotencyKey": "cb_late_cancel",
            "outcome": "completed",
            "result": { "text": "Late reply MUST be rejected" }
        }),
    )
    .await;
    assert_eq!(
        st,
        s12["lateCallbackAfterCancelOrTimeoutStep"]["expectedHttpStatus"]
            .as_u64()
            .unwrap() as u16,
        "{late_cancel_cb}"
    );
    assert_eq!(
        late_cancel_cb["code"],
        s12["lateCallbackAfterCancelOrTimeoutStep"]["expectedErrorCode"]
    );
    assert_eq!(
        hub.inner
            .read()
            .unwrap()
            .event_log
            .bot_cursors
            .get(&cursor_key)
            .unwrap()
            .last_processed_seq,
        cursor_seq_after_happy,
        "late callback after cancel MUST NOT advance cursor"
    );

    // === S12 Step D: Timeout convergence + late callback `409 RUN_ALREADY_TERMINAL` ===
    let (st, trig_to) = post_json(
        &client,
        &format!("{api}/grok-routines/trigger"),
        &tok,
        json!({
            "sourceConversationId": conv_id,
            "callerRoute": caller_route,
            "targetRoute": grok_route,
            "targetRoutineId": "rt-s12-timeout",
            "webhookUrl": webhook_url,
            "idempotencyKey": "idem_s12_timeout_003",
            "prompt": "Routine that times out",
            "timeoutMs": 5000
        }),
    )
    .await;
    assert_eq!(st, 202, "{trig_to}");
    let req_id_3 = trig_to["requestId"].as_str().unwrap().to_string();
    let corr_id_3 = trig_to["correlationId"].as_str().unwrap().to_string();
    let run_id_3 = trig_to["runId"].as_str().unwrap().to_string();

    hub.grok_routine.advance_clock_ms(10_000);
    let (st, runs_after_to) = get_json(&client, &format!("{api}/collab/runs"), &tok).await;
    assert_eq!(st, 200);
    let to_run = runs_after_to["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["runId"] == run_id_3)
        .unwrap();
    assert_eq!(to_run["state"], "timeout");

    // Sign with logical clock matching grok_routine's advanced clock (+10s, well within ±300s)
    let (st, late_to_cb) = send_signed_routine_callback(
        &client,
        &cb_url,
        cb_bearer,
        &whsec,
        "msg_s12_late_timeout_0001",
        (now_ms() + 10_000) / 1000,
        json!({
            "requestId": req_id_3,
            "correlationId": corr_id_3,
            "accountId": "acct-owner",
            "targetRoutineId": "rt-s12-timeout",
            "callbackIdempotencyKey": "cb_late_timeout",
            "outcome": "completed",
            "result": { "text": "Late reply after timeout MUST be rejected" }
        }),
    )
    .await;
    assert_eq!(st, 409, "{late_to_cb}");
    assert_eq!(late_to_cb["code"], "RUN_ALREADY_TERMINAL");
    assert_eq!(
        hub.inner
            .read()
            .unwrap()
            .event_log
            .bot_cursors
            .get(&cursor_key)
            .unwrap()
            .last_processed_seq,
        cursor_seq_after_happy,
        "late callback after timeout MUST NOT advance cursor"
    );

    // === S12 Step E: Mid-flight revocation + late callback `403 COLLAB_PERMISSION_REVOKED` ===
    let (st, trig_rev) = post_json(
        &client,
        &format!("{api}/grok-routines/trigger"),
        &tok,
        json!({
            "sourceConversationId": conv_id,
            "callerRoute": caller_route,
            "targetRoute": grok_route,
            "targetRoutineId": "rt-s12-revoked",
            "webhookUrl": webhook_url,
            "idempotencyKey": "idem_s12_revoked_004",
            "prompt": "Routine revoked mid-flight",
            "timeoutMs": 15000
        }),
    )
    .await;
    assert_eq!(st, 202, "{trig_rev}");
    let req_id_4 = trig_rev["requestId"].as_str().unwrap().to_string();
    let corr_id_4 = trig_rev["correlationId"].as_str().unwrap().to_string();
    let run_id_4 = trig_rev["runId"].as_str().unwrap().to_string();

    hub.revoke_collab_runs_matching(
        "default",
        "s12_mid_flight_revocation",
        |r, _| r.run_id == run_id_4,
        |_| false,
    )
    .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    let (st, late_rev_cb) = send_signed_routine_callback(
        &client,
        &cb_url,
        cb_bearer,
        &whsec,
        "msg_s12_late_revoked_0001",
        (now_ms() + 10_000) / 1000,
        json!({
            "requestId": req_id_4,
            "correlationId": corr_id_4,
            "accountId": "acct-owner",
            "targetRoutineId": "rt-s12-revoked",
            "callbackIdempotencyKey": "cb_late_revoked",
            "outcome": "completed",
            "result": { "text": "Late reply after revocation MUST be rejected" }
        }),
    )
    .await;
    assert_eq!(st, 403, "{late_rev_cb}");
    assert_eq!(late_rev_cb["code"], "COLLAB_PERMISSION_REVOKED");
    assert_eq!(
        hub.inner
            .read()
            .unwrap()
            .event_log
            .bot_cursors
            .get(&cursor_key)
            .unwrap()
            .last_processed_seq,
        cursor_seq_after_happy,
        "late callback after revocation MUST NOT advance cursor"
    );

    let _ = std::fs::remove_dir_all(&dir);
}
