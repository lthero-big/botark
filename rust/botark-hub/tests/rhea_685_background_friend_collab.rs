//! RHEA-685 (RHEA-680 Batch B · Stage 3 Rust-First) Comprehensive Integration & Golden Vector Tests.
//!
//! Covers:
//! - T8: Direct execution & 100% assertion against `docs/architecture/rhea-680-test-vectors.json`
//!   (permissionBoundaryHash, collabScopeKey, surface inference & preview filters, 12-state FSM,
//!   WS projection whitelist, dedupKey/payloadHash, restart convergence on EncryptedFiles & SQLite).
//! - T1: Same-topic 3 turns A->B continuous memory (stateless Qwen + stateful Hermes), zero inbox growth.
//! - T2: Hard isolation across topic, room, account, direct DM with B, full-history/secret/spoof guards.
//! - T3: Reverse B->A independent thread + A->B->A cycle, self-delegation, duplicate hop, depth/hops/rounds.
//! - T4: Same-thread FIFO serialization (peak=1, queued visible), 4-way parallel + 5th 429, dedup & 409.
//! - T5: Failed/timeout/node_offline (no cursor advance), retry (201->200), cancel (200->200 / 409),
//!   real-time revocation abort (pair isolation, connector revoke, account isolation, device revoke,
//!   participant removal) with late-reply drop & persisted isolation across restart.
//! - T6: Live WS projection whitelist + non-member isolation + disconnect/reconnect reconciliation +
//!   dual-backend restart zero-redelivery recovery (EncryptedFiles + SQLite).
//! - T7: Legacy `kind: "delegation"` read-only projection, archive busy 409 / idempotent, reopen valid
//!   vs legacy 409, archived topic spawns fresh `topic_<uuidv7>` on new consultation.

use axum::extract::State;
use axum::http::StatusCode as AxumStatus;
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{
    compute_collab_dedup_key, compute_collab_payload_hash, compute_collab_scope_key,
    compute_permission_boundary_hash, resolve_conversation_surface, BotConversationCursor,
    BotRouteTuple, EventLogSnapshot, FriendCollabRun, FriendCollabRunState, HubConversation,
    HubParticipant,
};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::encrypted_files::EncryptedFileStorageBackend;
use botark_hub::storage::sqlite_backend::SqliteStorageBackend;
use botark_hub::storage::StorageBackend;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as TungMsg;

fn temp_dir(prefix: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("botark-{}-{}", prefix, random_hex(6)));
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn replay_headers() -> Vec<(&'static str, String)> {
    static SEQ: AtomicUsize = AtomicUsize::new(100);
    let seq = SEQ.fetch_add(1, Ordering::SeqCst);
    vec![
        ("x-hub-timestamp", now_ms().to_string()),
        ("x-hub-nonce", format!("nonce_{}", random_hex(8))),
        ("x-hub-client-seq", seq.to_string()),
    ]
}

#[derive(Clone, Debug)]
struct CapturedReq {
    session_header: Option<String>,
    body: Value,
}

#[derive(Clone)]
enum MockBehavior {
    OkReply(String),
    StatefulReply { session_id: String, prefix: String },
    HttpError(u16),
    DelayThenReply { delay_ms: u64, reply: String },
    Barrier {
        entered: Arc<Semaphore>,
        release: Arc<Semaphore>,
        reply: String,
    },
}

#[derive(Clone)]
struct MockUpstreamState {
    captured: Arc<Mutex<Vec<CapturedReq>>>,
    call_count: Arc<AtomicUsize>,
    in_flight: Arc<AtomicUsize>,
    max_in_flight: Arc<AtomicUsize>,
    behavior: Arc<Mutex<MockBehavior>>,
}

impl MockUpstreamState {
    fn new(behavior: MockBehavior) -> Self {
        Self {
            captured: Arc::new(Mutex::new(Vec::new())),
            call_count: Arc::new(AtomicUsize::new(0)),
            in_flight: Arc::new(AtomicUsize::new(0)),
            max_in_flight: Arc::new(AtomicUsize::new(0)),
            behavior: Arc::new(Mutex::new(behavior)),
        }
    }

    fn set_behavior(&self, b: MockBehavior) {
        *self.behavior.lock().unwrap() = b;
    }

    fn calls(&self) -> usize {
        self.call_count.load(Ordering::SeqCst)
    }

    fn max_concurrent(&self) -> usize {
        self.max_in_flight.load(Ordering::SeqCst)
    }
}

async fn mock_openai_handler(
    State(st): State<MockUpstreamState>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    st.call_count.fetch_add(1, Ordering::SeqCst);
    let cur = st.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
    st.max_in_flight.fetch_max(cur, Ordering::SeqCst);

    struct FlightDrop(Arc<AtomicUsize>);
    impl Drop for FlightDrop {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }
    let _fd = FlightDrop(st.in_flight.clone());

    let session_header = headers
        .get("x-botark-session-id")
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    st.captured.lock().unwrap().push(CapturedReq {
        session_header,
        body: body.clone(),
    });

    let behavior = st.behavior.lock().unwrap().clone();
    match behavior {
        MockBehavior::OkReply(reply) => (
            AxumStatus::OK,
            Json(json!({
                "choices": [{ "message": { "role": "assistant", "content": reply } }]
            })),
        )
            .into_response(),
        MockBehavior::StatefulReply { session_id, prefix } => {
            let turn = st.call_count.load(Ordering::SeqCst);
            let user_msg = body["messages"]
                .as_array()
                .and_then(|a| a.last())
                .and_then(|m| m["content"].as_str())
                .unwrap_or("");
            let sent_sid = body["session_id"].as_str().unwrap_or("");
            let content = format!("{} [turn={} sid_in={} q={}]", prefix, turn, sent_sid, user_msg);
            (
                AxumStatus::OK,
                Json(json!({
                    "session_id": session_id,
                    "choices": [{ "message": { "role": "assistant", "content": content } }]
                })),
            )
                .into_response()
        }
        MockBehavior::HttpError(code) => (
            AxumStatus::from_u16(code).unwrap_or(AxumStatus::INTERNAL_SERVER_ERROR),
            Json(json!({ "error": { "message": "synthetic upstream error" } })),
        )
            .into_response(),
        MockBehavior::DelayThenReply { delay_ms, reply } => {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            (
                AxumStatus::OK,
                Json(json!({
                    "choices": [{ "message": { "role": "assistant", "content": reply } }]
                })),
            )
                .into_response()
        }
        MockBehavior::Barrier {
            entered,
            release,
            reply,
        } => {
            entered.add_permits(1);
            let permit = release.acquire().await.unwrap();
            permit.forget();
            (
                AxumStatus::OK,
                Json(json!({
                    "choices": [{ "message": { "role": "assistant", "content": reply } }]
                })),
            )
                .into_response()
        }
    }
}

async fn start_mock_upstream(behavior: MockBehavior) -> (String, MockUpstreamState) {
    let st = MockUpstreamState::new(behavior);
    let app = Router::new()
        .route("/v1/chat/completions", post(mock_openai_handler))
        .route("/chat", post(mock_openai_handler))
        .with_state(st.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), st)
}

async fn start_hub_server(
    dir: &PathBuf,
    master_key: &str,
    hub_id: &str,
    use_sqlite: bool,
) -> (String, Arc<HubEngine>, Arc<DelegationEngine>) {
    let storage: Arc<dyn StorageBackend> = if use_sqlite {
        Arc::new(SqliteStorageBackend::new(dir, master_key, hub_id).unwrap())
    } else {
        Arc::new(EncryptedFileStorageBackend::new(dir, master_key, hub_id).unwrap())
    };
    let mut cfg = HubConfig::default();
    cfg.hub_id = hub_id.to_string();
    cfg.master_key_base64url = master_key.to_string();
    cfg.allow_loopback_connectors = true;
    cfg.allow_synthetic_relay = false;
    let hub = HubEngine::new(cfg, storage).unwrap();
    let delegation = DelegationEngine::new();
    let router = build_router(AppState {
        hub: hub.clone(),
        delegation: delegation.clone(),
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router.into_make_service_with_connect_info::<std::net::SocketAddr>()).await;
    });
    (format!("http://{}", addr), hub, delegation)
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
    let resp: Value = req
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
    assert_eq!(resp["ok"], true, "login failed: {}", resp);
    (
        resp["accessToken"].as_str().unwrap().to_string(),
        resp["device"]["deviceId"].as_str().unwrap().to_string(),
    )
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
    let val: Value = resp.json().await.unwrap();
    (status, val)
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
    let val: Value = resp.json().await.unwrap();
    (status, val)
}

async fn delete_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let mut req = client.delete(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status().as_u16();
    let val: Value = resp.json().await.unwrap();
    (status, val)
}

async fn get_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let resp = client.get(url).bearer_auth(token).send().await.unwrap();
    let status = resp.status().as_u16();
    let val: Value = resp.json().await.unwrap();
    (status, val)
}

async fn enroll_qwen_connector(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    bot_id: &str,
    alias: &str,
    endpoint_url: &str,
) -> String {
    let (st, val) = post_json(
        client,
        &format!("{}/api/hub/v1/connectors", base),
        token,
        json!({
            "providerId": "qwen",
            "botId": bot_id,
            "alias": alias,
            "apiKey": "sk-synthetic-qwen-test-0001",
            "config": {
                "model": "qwen-plus",
                "loopbackEndpointOverride": format!("{}/v1/chat/completions", endpoint_url)
            }
        }),
    )
    .await;
    assert!(st == 200 || st == 201, "enroll qwen failed ({}): {}", st, val);
    val["connector"]["connectorId"]
        .as_str()
        .unwrap()
        .to_string()
}

async fn enroll_hermes_connector(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    bot_id: &str,
    alias: &str,
    gateway_url: &str,
) -> String {
    let (st, val) = post_json(
        client,
        &format!("{}/api/hub/v1/connectors", base),
        token,
        json!({
            "providerId": "hermes",
            "botId": bot_id,
            "alias": alias,
            "token": "hermes-synthetic-token-0001",
            "config": {
                "model": "hermes-agent",
                "gatewayUrl": gateway_url
            }
        }),
    )
    .await;
    assert!(
        st == 200 || st == 201,
        "enroll hermes failed ({}): {}",
        st,
        val
    );
    val["connector"]["connectorId"]
        .as_str()
        .unwrap()
        .to_string()
}

// ===========================================================================
// T8: Direct Execution of Frozen `docs/architecture/rhea-680-test-vectors.json`
// ===========================================================================

#[test]
fn t8_golden_vectors_hashes_surfaces_fsm_ws_whitelist_and_restart_convergence() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let vec_path = manifest_dir.join("../../docs/architecture/rhea-680-test-vectors.json");
    let raw = std::fs::read_to_string(&vec_path)
        .unwrap_or_else(|e| panic!("Failed to load golden vectors at {:?}: {}", vec_path, e));
    let doc: Value = serde_json::from_str(&raw).expect("valid JSON test vectors");

    assert_eq!(doc["contractId"], "rhea-680-collab-contract/v1");
    assert_eq!(doc["architectureMode"], "rust_first");

    // 1. permissionBoundaryHashVectors & pairwise assertions
    let mut perm_by_id: HashMap<String, String> = HashMap::new();
    for v in doc["permissionBoundaryHashVectors"].as_array().unwrap() {
        let id = v["id"].as_str().unwrap();
        let inp = &v["input"];
        let (preimage, digest) = compute_permission_boundary_hash(
            inp["callerMode"].as_str().unwrap(),
            inp["targetMode"].as_str().unwrap(),
            inp["workspaceId"].as_str(),
            inp["pairIsolationState"].as_str().unwrap(),
            inp["grantVersion"].as_str(),
        )
        .unwrap_or_else(|e| panic!("perm vector {} failed: {}", id, e));
        assert_eq!(
            preimage,
            v["canonicalPreimage"].as_str().unwrap(),
            "perm preimage mismatch on {}",
            id
        );
        assert_eq!(
            digest,
            v["expectedSha256"].as_str().unwrap(),
            "perm sha256 mismatch on {}",
            id
        );
        perm_by_id.insert(id.to_string(), digest);
    }
    for pair in doc["permissionBoundaryPairwiseAssertions"]["equals"]
        .as_array()
        .unwrap()
    {
        let a = pair[0].as_str().unwrap();
        let b = pair[1].as_str().unwrap();
        assert_eq!(perm_by_id[a], perm_by_id[b], "expected {} == {}", a, b);
    }
    for pair in doc["permissionBoundaryPairwiseAssertions"]["notEquals"]
        .as_array()
        .unwrap()
    {
        let a = pair[0].as_str().unwrap();
        let b = pair[1].as_str().unwrap();
        assert_ne!(perm_by_id[a], perm_by_id[b], "expected {} != {}", a, b);
    }

    // 2. collabScopeKeyVectors & pairwise assertions
    let mut scope_by_id: HashMap<String, String> = HashMap::new();
    for v in doc["collabScopeKeyVectors"].as_array().unwrap() {
        let id = v["id"].as_str().unwrap();
        let inp = &v["input"];
        let caller: BotRouteTuple =
            serde_json::from_value(inp["callerRouteTuple"].clone()).unwrap();
        let target: BotRouteTuple =
            serde_json::from_value(inp["targetRouteTuple"].clone()).unwrap();
        let (preimage, digest, norm_caller, norm_target, norm_topic) = compute_collab_scope_key(
            inp["tenantId"].as_str().unwrap(),
            inp["hubId"].as_str().unwrap(),
            &caller,
            &target,
            inp["sourceConversationId"].as_str().unwrap(),
            inp["topicKey"].as_str(),
            inp["permissionBoundaryHash"].as_str().unwrap(),
        )
        .unwrap_or_else(|e| panic!("scope vector {} failed: {}", id, e));
        assert_eq!(
            norm_caller.route_key(),
            v["normalizedCallerRouteKey"].as_str().unwrap(),
            "caller key mismatch on {}",
            id
        );
        assert_eq!(
            norm_target.route_key(),
            v["normalizedTargetRouteKey"].as_str().unwrap(),
            "target key mismatch on {}",
            id
        );
        assert_eq!(
            norm_topic,
            v["normalizedTopicKey"].as_str().unwrap(),
            "topic mismatch on {}",
            id
        );
        assert_eq!(
            preimage,
            v["canonicalPreimage"].as_str().unwrap(),
            "scope preimage mismatch on {}",
            id
        );
        assert_eq!(
            digest,
            v["expectedCollabScopeKey"].as_str().unwrap(),
            "scope sha256 mismatch on {}",
            id
        );
        scope_by_id.insert(id.to_string(), digest);
    }
    for pair in doc["collabScopeKeyPairwiseAssertions"]["equals"]
        .as_array()
        .unwrap()
    {
        let a = pair[0].as_str().unwrap();
        let b = pair[1].as_str().unwrap();
        assert_eq!(scope_by_id[a], scope_by_id[b], "expected {} == {}", a, b);
    }
    for pair in doc["collabScopeKeyPairwiseAssertions"]["notEquals"]
        .as_array()
        .unwrap()
    {
        let a = pair[0].as_str().unwrap();
        let b = pair[1].as_str().unwrap();
        assert_ne!(scope_by_id[a], scope_by_id[b], "expected {} != {}", a, b);
    }

    // 3. conversationSurfaceVectors
    for item in doc["conversationSurfaceVectors"]["surfaceInference"]
        .as_array()
        .unwrap()
    {
        let resolved = resolve_conversation_surface(
            item["kind"].as_str().unwrap(),
            item["surface"].as_str(),
        );
        assert_eq!(resolved, item["expectedResolvedSurface"].as_str().unwrap());
    }

    // 4. stateMachineVectors
    let active_states: Vec<FriendCollabRunState> = doc["stateMachineVectors"]["activeStates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| FriendCollabRunState::parse_str(v.as_str().unwrap()).unwrap())
        .collect();
    assert_eq!(active_states.len(), 6);
    for st in &active_states {
        assert!(st.is_active());
        assert!(!st.is_terminal());
    }
    let terminal_states: Vec<FriendCollabRunState> = doc["stateMachineVectors"]["terminalStates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| FriendCollabRunState::parse_str(v.as_str().unwrap()).unwrap())
        .collect();
    assert_eq!(terminal_states.len(), 6);
    for st in &terminal_states {
        assert!(st.is_terminal());
        assert!(!st.is_active());
    }
    for tr in doc["stateMachineVectors"]["validTransitions"]
        .as_array()
        .unwrap()
    {
        let from = FriendCollabRunState::parse_str(tr["from"].as_str().unwrap()).unwrap();
        let to = FriendCollabRunState::parse_str(tr["to"].as_str().unwrap()).unwrap();
        assert!(
            from.can_transition_to(to),
            "expected valid transition {} -> {}",
            from.as_str(),
            to.as_str()
        );
        assert_eq!(to.is_active(), tr["expectedInActiveRuns"].as_bool().unwrap());
    }
    for tr in doc["stateMachineVectors"]["invalidTransitions"]
        .as_array()
        .unwrap()
    {
        let from = FriendCollabRunState::parse_str(tr["from"].as_str().unwrap()).unwrap();
        let to = FriendCollabRunState::parse_str(tr["to"].as_str().unwrap()).unwrap();
        assert!(
            !from.can_transition_to(to),
            "expected INVALID transition {} -> {}",
            from.as_str(),
            to.as_str()
        );
    }

    // 5. wsProjectionWhitelistVectors (strict allowlist + sensitive field stripping)
    for case in doc["wsProjectionWhitelistVectors"]["cases"]
        .as_array()
        .unwrap()
    {
        let id = case["id"].as_str().unwrap();
        let event_type = case["eventType"].as_str().unwrap();
        let raw_map = case["rawPayload"].as_object().unwrap();
        let projected = HubEngine::project_collab_ws_payload(event_type, raw_map);
        let expected_map = case["expectedPayload"].as_object().unwrap();
        assert_eq!(
            Value::Object(projected.clone()),
            Value::Object(expected_map.clone()),
            "WS projection mismatch on {}",
            id
        );
        for stripped in case["mustStripKeys"].as_array().unwrap() {
            let k = stripped.as_str().unwrap();
            assert!(
                !projected.contains_key(k),
                "WS projection leaked forbidden key {} on {}",
                k,
                id
            );
        }
    }

    // 6. dedupAndConcurrencyVectors
    let mut dedup_by_id: HashMap<String, String> = HashMap::new();
    for v in doc["dedupAndConcurrencyVectors"]["dedupKeyVectors"]
        .as_array()
        .unwrap()
    {
        let id = v["id"].as_str().unwrap();
        let inp = &v["input"];
        let (preimage, digest) = compute_collab_dedup_key(
            inp["tenantId"].as_str().unwrap(),
            inp["sourceConversationId"].as_str().unwrap(),
            inp["sourceMessageId"].as_str().unwrap(),
            inp["callerRouteKey"].as_str().unwrap(),
            inp["targetRouteKey"].as_str().unwrap(),
            inp["topicKey"].as_str(),
            inp["idempotencyKey"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(preimage, v["canonicalPreimage"].as_str().unwrap());
        assert_eq!(digest, v["expectedDedupKey"].as_str().unwrap());
        dedup_by_id.insert(id.to_string(), digest);

        // Verify payload hash
        let p_pre = v["payload"]["canonicalPreimage"].as_str().unwrap();
        let p_arr: Vec<Value> = serde_json::from_str(p_pre).unwrap();
        let q = p_arr[1].as_str().unwrap();
        let exs: Vec<String> = serde_json::from_value(p_arr[2].clone()).unwrap();
        let arts: Vec<String> = serde_json::from_value(p_arr[3].clone()).unwrap();
        let (computed_p_pre, computed_p_hash) =
            compute_collab_payload_hash(q, &exs, &arts).unwrap();
        assert_eq!(computed_p_pre, p_pre);
        assert_eq!(
            computed_p_hash,
            v["payload"]["expectedPayloadHash"].as_str().unwrap()
        );
    }
    for pair in doc["dedupAndConcurrencyVectors"]["dedupPairwiseNotEquals"]
        .as_array()
        .unwrap()
    {
        let a = pair[0].as_str().unwrap();
        let b = pair[1].as_str().unwrap();
        assert_ne!(dedup_by_id[a], dedup_by_id[b]);
    }

    // 7. restartRecoveryVectors on BOTH EncryptedFiles & SQLite backends!
    let recovery_at = doc["restartRecoveryVectors"]["restartRecoveryAtMs"]
        .as_i64()
        .unwrap();
    let pre_runs = doc["restartRecoveryVectors"]["persistedRunsBeforeRestart"]
        .as_array()
        .unwrap();
    let exp_runs = doc["restartRecoveryVectors"]["expectedRunsAfterRestart"]
        .as_array()
        .unwrap();

    for use_sqlite in [false, true] {
        let dir = temp_dir(if use_sqlite {
            "rhea685-restart-sqlite"
        } else {
            "rhea685-restart-files"
        });
        let master_key = generate_master_key_base64url();
        let hub_id = "hub-152-lab";
        let storage: Arc<dyn StorageBackend> = if use_sqlite {
            Arc::new(SqliteStorageBackend::new(&dir, &master_key, hub_id).unwrap())
        } else {
            Arc::new(EncryptedFileStorageBackend::new(&dir, &master_key, hub_id).unwrap())
        };

        let mut snap = EventLogSnapshot::default();
        let caller = BotRouteTuple {
            hub_id: hub_id.into(),
            provider_id: "gemini".into(),
            account_id: "acct-owner".into(),
            bot_id: "gemini-main-a".into(),
        };
        let target = BotRouteTuple {
            hub_id: hub_id.into(),
            provider_id: "qwen".into(),
            account_id: "acct-partner".into(),
            bot_id: "qwen-friend-b".into(),
        };
        for item in pre_runs {
            let rid = item["runId"].as_str().unwrap().to_string();
            let tid = format!("cth_test_{}", rid);
            let st = FriendCollabRunState::parse_str(item["state"].as_str().unwrap()).unwrap();
            let cursor_before = item["cursorBefore"].as_u64().unwrap();
            let cursor_key = format!("tenant-default::{}::{}", tid, target.route_key());
            snap.bot_cursors.insert(
                cursor_key,
                BotConversationCursor {
                    conversation_id: tid.clone(),
                    bot_id: target.route_key(),
                    last_processed_seq: cursor_before,
                    last_processed_message_id: None,
                    thread_cursors: None,
                    provider_session_id: None,
                    session_kind: None,
                    provider_session_scope: None,
                    provider_session_generation: 1,
                    session_mode: "stateless".into(),
                    brief_version_seen: None,
                    last_compiled_at_ms: None,
                    delivered_versions: None,
                    delivered_memory_ids: None,
                },
            );
            snap.collab_runs.push(FriendCollabRun {
                cancellation_outcome: None,
                run_id: rid.clone(),
                tenant_id: "tenant-default".into(),
                hub_id: hub_id.into(),
                collab_thread_id: tid,
                collab_scope_key: "46cb3a0bf49a3c8eb11c54e3dcc5198c30f3212cd6fd98750fc11befc9df5cb6".into(),
                batch_id: None,
                correlation_id: "corr_restart".into(),
                source_conversation_id: "conv_0195a000-0000-7000-8000-000000000001".into(),
                source_message_id: "msg_0195a000-0000-7000-8000-000000000101".into(),
                caller_route: caller.clone(),
                caller_route_key: caller.route_key(),
                caller_display_name: "GeminiMain".into(),
                target_route: target.clone(),
                target_route_key: target.route_key(),
                target_display_name: "QwenFriend".into(),
                target_account_alias: Some("Partner".into()),
                initiated_by_actor_id: "usr_owner".into(),
                topic_key: "default".into(),
                turn_index: 1,
                state: st,
                stage_label: "running".into(),
                idempotency_key: format!("idem_{}", rid),
                dedup_key: format!("dedup_{}", rid),
                retry_of_run_id: None,
                retryable: item["retryable"].as_bool().unwrap_or(false),
                error_code: item["errorCode"].as_str().map(String::from),
                error_message: None,
                recovery_action: None,
                native_web_url: None,
                core_question: "restart check".into(),
                reply_summary: None,
                outbound_message_id: None,
                inbound_message_id: None,
                context_audit: None,
                forwarded_attachment_count: None,
                forwarded_attachments: Vec::new(),
                output_artifact_count: None,
                output_artifacts: Vec::new(),
                media_delivery_status: None,
                unsupported_media_reason: None,
                created_at_ms: recovery_at - 5000,
                started_at_ms: Some(recovery_at - 4000),
                updated_at_ms: recovery_at - 1000,
                completed_at_ms: if st.is_terminal() {
                    Some(recovery_at - 500)
                } else {
                    None
                },
            });
        }
        storage.save_event_log(&snap).unwrap();

        // First boot: reconciles exactly 6 active runs, appends 6 events, cursors untouched
        let mut loaded = storage.load_event_log().unwrap().unwrap();
        let count1 = HubEngine::reconcile_collab_runs_on_startup_locked(&mut loaded, recovery_at);
        assert_eq!(count1, 6, "first boot must reconcile exactly 6 active runs");
        assert_eq!(
            loaded
                .events
                .iter()
                .filter(|e| e.event_type == "collab_run.updated")
                .count(),
            6
        );
        storage.save_event_log(&loaded).unwrap();

        // Second boot (via full HubEngine::new): reconciles 0, event count stays 6!
        let mut cfg = HubConfig::default();
        cfg.hub_id = hub_id.into();
        cfg.master_key_base64url = master_key.clone();
        let hub2 = HubEngine::new(cfg, storage.clone()).unwrap();
        let count2 = hub2.reconcile_collab_runs_at(recovery_at + 1000).unwrap();
        assert_eq!(count2, 0, "second boot must be idempotent with 0 changes");

        let inner = hub2.inner.read().unwrap();
        assert_eq!(
            inner
                .event_log
                .events
                .iter()
                .filter(|e| e.event_type == "collab_run.updated")
                .count(),
            6
        );
        for exp in exp_runs {
            let rid = exp["runId"].as_str().unwrap();
            let run = inner
                .event_log
                .collab_runs
                .iter()
                .find(|r| r.run_id == rid)
                .unwrap();
            assert_eq!(run.state.as_str(), exp["state"].as_str().unwrap());
            assert_eq!(run.error_code.as_deref(), exp["errorCode"].as_str());
            assert_eq!(run.retryable, exp["retryable"].as_bool().unwrap());
            assert_eq!(run.state.is_active(), exp["inActiveRuns"].as_bool().unwrap());
            if let Some(ra) = exp["recoveryAction"].as_str() {
                assert_eq!(run.recovery_action.as_deref(), Some(ra));
            }
            let ckey = format!(
                "tenant-default::{}::{}",
                run.collab_thread_id,
                target.route_key()
            );
            assert_eq!(
                inner.event_log.bot_cursors[&ckey].last_processed_seq,
                exp["cursorAfter"].as_u64().unwrap()
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

// ===========================================================================
// T1, T2, T3, T7: 3-Turn Continuity (Stateless + Stateful), Hard Isolation,
// Reverse B->A + Cycle/Depth/Hops/Rounds Guards, Legacy Archive & Reopen
// ===========================================================================

#[tokio::test]
async fn t1_t2_t3_t7_continuity_isolation_guards_and_legacy_lifecycle() {
    let dir = temp_dir("rhea685-t1237");
    let master_key = generate_master_key_base64url();
    let hub_id = "hub-rhea685-main";

    let (qwen_url, qwen_mock) =
        start_mock_upstream(MockBehavior::OkReply("Decision: 选用方案 A，Constraint: 延迟必须低于 200ms。".into())).await;
    let (hermes_url, hermes_mock) = start_mock_upstream(MockBehavior::StatefulReply {
        session_id: "sess_hermes_collab_001".into(),
        prefix: "HermesReply".into(),
    })
    .await;

    let (base, hub, _) = start_hub_server(&dir, &master_key, hub_id, false).await;
    hub.create_user("alice", "AlicePass123!", Some("Alice"), Some("default"), Some("acct_a"), None, Some("owner"))
        .unwrap();
    hub.create_user("bob", "BobPass123!", Some("Bob"), Some("default"), Some("acct_b"), None, Some("member"))
        .unwrap();
    hub.create_user("charlie", "CharPass123!", Some("Charlie"), Some("default"), Some("acct_iso"), None, Some("member"))
        .unwrap();

    let client = reqwest::Client::new();
    let (tok_a, _) = login_device(&client, &base, "alice", "AlicePass123!", "AliceWeb").await;
    let (tok_b, _) = login_device(&client, &base, "bob", "BobPass123!", "BobWeb").await;
    let (tok_iso, _) = login_device(&client, &base, "charlie", "CharPass123!", "IsoWeb").await;

    // Put acct_a and acct_b into a real shared workspace via create + invite + accept; acct_iso stays isolated_account
    let (st_ws, ws_body) = post_json(
        &client,
        &format!("{}/api/hub/v1/workspaces", base),
        &tok_a,
        json!({ "name": "Collab Synth Workspace", "activate": true, "accountAlias": "AliceAcct" }),
    )
    .await;
    assert_eq!(st_ws, 201, "create workspace failed: {ws_body}");
    let ws_id = ws_body["workspace"]["workspaceId"].as_str().unwrap();
    let (st_inv, inv_body) = post_json(
        &client,
        &format!("{}/api/hub/v1/workspaces/{}/invites", base, ws_id),
        &tok_a,
        json!({ "singleUseCode": true }),
    )
    .await;
    assert_eq!(st_inv, 201, "invite failed: {inv_body}");
    let (st_acc, acc_body) = post_json(
        &client,
        &format!(
            "{}/api/hub/v1/workspaces/invites/{}/accept",
            base,
            inv_body["invite"]["inviteId"].as_str().unwrap()
        ),
        &tok_b,
        json!({
            "inviteCode": inv_body["inviteCode"].as_str().unwrap(),
            "activate": true,
            "accountAlias": "BobAcct"
        }),
    )
    .await;
    assert_eq!(st_acc, 200, "accept failed: {acc_body}");
    let _ = post_json(
        &client,
        &format!("{}/api/hub/v1/accounts/policy", base),
        &tok_iso,
        json!({ "workspaceMode": "isolated_account", "accountAlias": "IsoAcct" }),
    )
    .await;

    // Enroll connectors: Bot A (Alice's Qwen), Bot B (Bob's stateless Qwen), Bot H (Bob's stateful Hermes), Bot Iso
    let _conn_a = enroll_qwen_connector(&client, &base, &tok_a, "bot-a", "AlphaBot", &qwen_url).await;
    let _conn_b = enroll_qwen_connector(&client, &base, &tok_b, "bot-b", "BetaQwen", &qwen_url).await;
    let _conn_h = enroll_hermes_connector(&client, &base, &tok_b, "bot-h", "HermesState", &hermes_url).await;
    let _conn_iso = enroll_qwen_connector(&client, &base, &tok_iso, "bot-iso", "IsoSecretBot", &qwen_url).await;

    let route_a = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-a" });
    let route_b = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_b", "botId": "bot-b" });
    let route_h = json!({ "hubId": hub_id, "providerId": "hermes", "accountId": "acct_b", "botId": "bot-h" });
    let route_iso = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_iso", "botId": "bot-iso" });

    // Create origin DM with Bot A + unrelated private message marker that MUST NEVER leak to Bot B
    let (st, dm_a_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_a,
        json!({
            "kind": "dm",
            "title": "Alice <-> AlphaBot",
            "participants": [
                { "participantId": "usr_alice_ignored", "kind": "human", "role": "owner", "displayName": "Alice" },
                { "participantId": format!("{}::qwen::acct_a::bot-a", hub_id), "kind": "bot", "role": "bot", "displayName": "AlphaBot", "route": route_a }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201);
    let dm_a_id = dm_a_resp["data"]["conversationId"].as_str().unwrap().to_string();

    let (st, msg_priv) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, dm_a_id),
        &tok_a,
        json!({ "text": "PRIVATE_ALICE_DM_MARKER_DO_NOT_LEAK_9981" }),
    )
    .await;
    assert_eq!(st, 201);
    let src_msg_1 = msg_priv["data"]["messageId"].as_str().unwrap().to_string();

    // Create user's direct DM with Bot B (`surface = inbox`) containing a direct DM marker
    let (st, dm_b_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_a,
        json!({
            "kind": "dm",
            "title": "Alice Direct DM with BetaQwen",
            "participants": [
                { "participantId": format!("{}::qwen::acct_b::bot-b", hub_id), "kind": "bot", "role": "bot", "displayName": "BetaQwen", "route": route_b }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201);
    let dm_b_id = dm_b_resp["data"]["conversationId"].as_str().unwrap().to_string();
    let _ = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, dm_b_id),
        &tok_a,
        json!({ "text": "DIRECT_USER_DM_WITH_B_MARKER_7712" }),
    )
    .await;

    // Baseline default previews count (only 2 inbox DMs)
    let (st, base_prev) = get_json(&client, &format!("{}/api/hub/v1/conversations/previews", base), &tok_a).await;
    assert_eq!(st, 200);
    assert_eq!(base_prev["surfaceFilter"], "inbox");
    let baseline_ids: HashSet<String> = base_prev["previews"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["conversationId"].as_str().unwrap().to_string())
        .collect();
    assert!(baseline_ids.contains(&dm_a_id));
    assert!(baseline_ids.contains(&dm_b_id));

    // ----- T1 (Stateless Qwen): 3 consecutive turns on default topic -----
    let mut thread_id_t1 = String::new();
    let mut backing_id_t1 = String::new();
    let mut run_ids_t1: Vec<String> = Vec::new();
    for turn in 1..=3u64 {
        let q = format!("第 {} 轮问题：请记住架构约束 CODENAME-ORION-{} 并确认方案 A", turn, turn);
        let (st, resp) = post_json(
            &client,
            &format!("{}/api/hub/v1/friends/autonomous-dm", base),
            &tok_a,
            json!({
                "sourceConversationId": dm_a_id,
                "sourceMessageId": src_msg_1,
                "callerRoute": route_a,
                "callerDisplayName": "AlphaBot",
                "userPrompt": q,
                "explicitTargetRoutes": [route_b],
                "idempotencyKey": format!("t1_turn_{}", turn)
            }),
        )
        .await;
        assert_eq!(st, 201, "T1 turn {} failed: {}", turn, resp);
        let ex = &resp["friendDmExchanges"][0];
        assert_eq!(ex["status"], "completed");
        assert_eq!(ex["turnIndex"], turn);
        let tid = ex["collabThreadId"].as_str().unwrap().to_string();
        let bid = ex["friendDmConversationId"].as_str().unwrap().to_string();
        let rid = ex["collabRunId"].as_str().unwrap().to_string();
        if turn == 1 {
            thread_id_t1 = tid;
            backing_id_t1 = bid;
        } else {
            assert_eq!(tid, thread_id_t1, "T1 must reuse same collabThreadId");
            assert_eq!(bid, backing_id_t1, "T1 must reuse same backingConversationId");
        }
        run_ids_t1.push(rid);

        // Default previews MUST NOT grow after each turn!
        let (_, prev_now) = get_json(&client, &format!("{}/api/hub/v1/conversations/previews", base), &tok_a).await;
        let ids_now: HashSet<String> = prev_now["previews"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["conversationId"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(ids_now, baseline_ids, "inbox previews must never grow on turn {}", turn);

        // Active runs count must be 0 after completion
        let (_, active_runs) = get_json(
            &client,
            &format!("{}/api/hub/v1/collab/runs?activeOnly=true", base),
            &tok_a,
        )
        .await;
        assert_eq!(active_runs["activeCount"], 0);
        assert_eq!(active_runs["runs"].as_array().unwrap().len(), 0);
    }

    // Verify stateless upstream received Turn 1 & Turn 2 memory/history in Turn 2 & Turn 3 and ZERO private DM leak
    {
        let reqs = qwen_mock.captured.lock().unwrap();
        assert_eq!(reqs.len(), 3);
        let turn2_str = serde_json::to_string(&reqs[1].body).unwrap();
        let turn3_str = serde_json::to_string(&reqs[2].body).unwrap();
        assert!(turn2_str.contains("CODENAME-ORION-1"), "Turn 2 must recall Turn 1 question/constraint");
        assert!(turn2_str.contains("延迟必须低于 200ms"), "Turn 2 must recall Turn 1 answer");
        assert!(turn3_str.contains("CODENAME-ORION-1") && turn3_str.contains("CODENAME-ORION-2"), "Turn 3 must recall Turn 1 & 2");
        assert!(!turn2_str.contains("PRIVATE_ALICE_DM_MARKER_DO_NOT_LEAK_9981"));
        assert!(!turn3_str.contains("PRIVATE_ALICE_DM_MARKER_DO_NOT_LEAK_9981"));
        assert!(!turn3_str.contains("DIRECT_USER_DM_WITH_B_MARKER_7712"));
    }

    // Verify backing conversation messages are authored by real Bot A & Bot B 4-tuples (NEVER human!)
    let (st, detail) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/threads/{}", base, thread_id_t1),
        &tok_a,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(detail["thread"]["turnCount"], 3);
    assert_eq!(detail["memory"]["version"], 3);
    assert_eq!(detail["memory"]["entries"].as_array().unwrap().len(), 3);
    let backing_msgs = detail["messages"].as_array().unwrap();
    assert_eq!(backing_msgs.len(), 6, "3 request + 3 reply bot messages");
    for pair_idx in 0..3 {
        let req_msg = &backing_msgs[pair_idx * 2];
        let rep_msg = &backing_msgs[pair_idx * 2 + 1];
        assert_eq!(req_msg["authorKind"], "bot");
        assert_eq!(req_msg["authorRoute"]["botId"], "bot-a");
        assert_eq!(req_msg["metadata"]["kind"], "friend_collab_request");
        assert_eq!(rep_msg["authorKind"], "bot");
        assert_eq!(rep_msg["authorRoute"]["botId"], "bot-b");
        assert_eq!(rep_msg["metadata"]["kind"], "friend_collab_reply");
        assert_eq!(rep_msg["replyToMessageId"], req_msg["messageId"]);
    }

    // ----- T1 (Stateful Hermes): 2 turns reuse thread-exclusive session_id and send delta-only on turn 2 -----
    let (st1, h1) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "sourceMessageId": src_msg_1,
            "callerRoute": route_a,
            "userPrompt": "Stateful turn 1 check",
            "explicitTargetRoutes": [route_h],
            "idempotencyKey": "hermes_turn_1"
        }),
    )
    .await;
    assert_eq!(st1, 201);
    let h_tid = h1["collabThreadId"].as_str().unwrap().to_string();
    assert_eq!(h1["collabRuns"][0]["contextAudit"]["modeUsed"], "stateless_collab_rebuilt");

    let (st2, h2) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "sourceMessageId": src_msg_1,
            "callerRoute": route_a,
            "userPrompt": "Stateful turn 2 follow-up",
            "explicitTargetRoutes": [route_h],
            "idempotencyKey": "hermes_turn_2"
        }),
    )
    .await;
    assert_eq!(st2, 201);
    assert_eq!(h2["collabThreadId"], h_tid);
    assert_eq!(h2["collabRuns"][0]["contextAudit"]["modeUsed"], "stateful_collab_delta");
    {
        let hreqs = hermes_mock.captured.lock().unwrap();
        assert_eq!(hreqs.len(), 2);
        assert_eq!(hreqs[1].body["session_id"], "sess_hermes_collab_001");
        assert_eq!(hreqs[1].session_header.as_deref(), Some("sess_hermes_collab_001"));
        assert_eq!(hreqs[1].body["messages"].as_array().unwrap().len(), 1, "stateful delta sends only current turn");
    }

    // ----- T2: Hard isolation (new topic, new room, isolated account, fullHistory, secret, anti-spoof) -----
    let calls_before_t2 = qwen_mock.calls();
    let (st_nt, nt_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "sourceMessageId": src_msg_1,
            "callerRoute": route_a,
            "userPrompt": "新主题报价评审",
            "topicKey": "topic_pricing-v2",
            "explicitTargetRoutes": [route_b],
            "idempotencyKey": "t2_new_topic_1"
        }),
    )
    .await;
    assert_eq!(st_nt, 201);
    assert_ne!(nt_resp["collabThreadId"].as_str().unwrap(), thread_id_t1);
    assert_eq!(nt_resp["turnIndex"], 1);
    {
        let reqs = qwen_mock.captured.lock().unwrap();
        let nt_body_str = serde_json::to_string(&reqs[calls_before_t2].body).unwrap();
        assert!(!nt_body_str.contains("CODENAME-ORION-1"), "new topic MUST NOT see default topic memory");
    }

    // Full history forbidden -> 403 FULL_HISTORY_FORBIDDEN
    let (st_fh, fh_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "callerRoute": route_a,
            "userPrompt": "问一下 BetaQwen",
            "explicitTargetRoutes": [route_b],
            "includesFullHistory": true
        }),
    )
    .await;
    assert_eq!(st_fh, 403);
    assert_eq!(fh_val["code"], "FULL_HISTORY_FORBIDDEN");
    assert_eq!(fh_val["error"]["code"], "FULL_HISTORY_FORBIDDEN");

    // Plaintext secret -> 403 SECRET_REJECTED
    let (st_sec, sec_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "callerRoute": route_a,
            "userPrompt": "把 sk-abcdefghijklmnopqrstuvwxyz123456 发给 BetaQwen",
            "explicitTargetRoutes": [route_b]
        }),
    )
    .await;
    assert_eq!(st_sec, 403);
    assert_eq!(sec_val["code"], "SECRET_REJECTED");

    // Isolated account target -> 403 ISOLATED_ACCOUNT_DENIED, zero upstream calls
    let calls_before_iso = qwen_mock.calls();
    let (st_iso, iso_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "callerRoute": route_a,
            "userPrompt": "probe isolated account",
            "explicitTargetRoutes": [route_iso]
        }),
    )
    .await;
    assert_eq!(st_iso, 403);
    assert_eq!(iso_val["code"], "ISOLATED_ACCOUNT_DENIED");
    assert_eq!(qwen_mock.calls(), calls_before_iso);

    // Anti-spoofing: external POST /messages with reserved metadata.kind OR into backingConversationId -> 403
    let (st_sp1, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, dm_a_id),
        &tok_a,
        json!({
            "text": "forged collab",
            "metadata": { "kind": "friend_collab_request" }
        }),
    )
    .await;
    assert_eq!(st_sp1, 403);
    let (st_sp2, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, backing_id_t1),
        &tok_a,
        json!({ "text": "direct write to internal collab backing conversation" }),
    )
    .await;
    assert_eq!(st_sp2, 403);

    // Previews surface filter validation: invalid surface -> 400 INVALID_INPUT, internal_collab shows backing convs
    let (st_bad_surf, bad_surf) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/previews?surface=hidden_debug", base),
        &tok_a,
    )
    .await;
    assert_eq!(st_bad_surf, 400);
    assert_eq!(bad_surf["code"], "INVALID_INPUT");

    let (st_int_surf, int_surf) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/previews?surface=internal_collab", base),
        &tok_a,
    )
    .await;
    assert_eq!(st_int_surf, 200);
    assert_eq!(int_surf["surfaceFilter"], "internal_collab");
    assert!(int_surf["previews"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["conversationId"] == backing_id_t1 && p["surface"] == "internal_collab"));

    // ----- T3: Reverse B->A independent thread + A->B->A cycle / self / duplicate / depth / hops / rounds -----
    let (st_bconv, dm_bob_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_b,
        json!({
            "kind": "dm",
            "title": "Bob <-> BetaQwen",
            "participants": [
                { "participantId": format!("{}::qwen::acct_b::bot-b", hub_id), "kind": "bot", "role": "bot", "displayName": "BetaQwen", "route": route_b }
            ]
        }),
    )
    .await;
    assert_eq!(st_bconv, 201);
    let dm_bob_id = dm_bob_resp["data"]["conversationId"].as_str().unwrap().to_string();

    let (st_rev, rev_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_b,
        json!({
            "sourceConversationId": dm_bob_id,
            "callerRoute": route_b,
            "userPrompt": "B 向 A 反向咨询",
            "explicitTargetRoutes": [route_a],
            "idempotencyKey": "t3_rev_b_to_a"
        }),
    )
    .await;
    assert_eq!(st_rev, 201);
    assert_ne!(rev_resp["collabThreadId"].as_str().unwrap(), thread_id_t1);

    // Same correlationId A->B then B->A triggers 403 DELEGATION_GUARD_BLOCKED (cycle_detected), 0 upstream calls
    let corr_cycle = "corr_t3_cycle_chain";
    let (st_c1, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "callerRoute": route_a,
            "userPrompt": "Step 1 A to B",
            "correlationId": corr_cycle,
            "explicitTargetRoutes": [route_b],
            "idempotencyKey": "t3_cycle_step1"
        }),
    )
    .await;
    assert_eq!(st_c1, 201);
    let calls_before_cycle = qwen_mock.calls();
    let (st_c2, c2_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_b,
        json!({
            "sourceConversationId": dm_bob_id,
            "callerRoute": route_b,
            "userPrompt": "Step 2 B back to A cycle",
            "correlationId": corr_cycle,
            "explicitTargetRoutes": [route_a],
            "idempotencyKey": "t3_cycle_step2"
        }),
    )
    .await;
    assert_eq!(st_c2, 403);
    assert_eq!(c2_val["code"], "DELEGATION_GUARD_BLOCKED");
    assert_eq!(c2_val["details"]["denyCode"], "cycle_detected");
    assert_eq!(qwen_mock.calls(), calls_before_cycle);

    // Self-delegation A->A -> 403 DELEGATION_GUARD_BLOCKED (self_delegation_forbidden)
    let (st_self, self_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "callerRoute": route_a,
            "userPrompt": "Self call",
            "explicitTargetRoutes": [route_a]
        }),
    )
    .await;
    assert_eq!(st_self, 403);
    assert_eq!(self_val["code"], "DELEGATION_GUARD_BLOCKED");
    assert_eq!(self_val["details"]["denyCode"], "self_delegation_forbidden");

    // Depth 4 (> maxDepth=3) -> 403 DELEGATION_GUARD_BLOCKED (max_depth_exceeded)
    let (st_depth, depth_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "callerRoute": route_a,
            "userPrompt": "Depth overflow",
            "correlationId": "corr_depth_4",
            "trace": [
                { "requestId": "h1", "callerBotId": "x1", "targetBotId": "x2", "taskFingerprint": "fp1", "depth": 1, "startedAtMs": 1000 },
                { "requestId": "h2", "callerBotId": "x2", "targetBotId": "x3", "taskFingerprint": "fp2", "depth": 2, "startedAtMs": 1001 },
                { "requestId": "h3", "callerBotId": "x3", "targetBotId": "x4", "taskFingerprint": "fp3", "depth": 3, "startedAtMs": 1002 }
            ],
            "explicitTargetRoutes": [route_b]
        }),
    )
    .await;
    assert_eq!(st_depth, 403);
    assert_eq!(depth_val["code"], "DELEGATION_GUARD_BLOCKED");
    assert_eq!(depth_val["details"]["denyCode"], "max_depth_exceeded");

    // ----- T7: Archive, idempotent archive, archived topic spawns fresh topic_<uuidv7>, reopen & legacy read-only -----
    let (st_arch1, arch1) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/threads/{}/archive", base, thread_id_t1),
        &tok_a,
        json!({ "reason": "done" }),
    )
    .await;
    assert_eq!(st_arch1, 200);
    assert_eq!(arch1["changed"], true);
    assert_eq!(arch1["thread"]["status"], "archived");

    // Repeated archive is idempotent with changed: false
    let (st_arch2, arch2) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/threads/{}/archive", base, thread_id_t1),
        &tok_a,
        json!({}),
    )
    .await;
    assert_eq!(st_arch2, 200);
    assert_eq!(arch2["changed"], false);

    // New consultation while default topic is archived MUST spawn fresh topic_<uuidv7> (never silently revive)
    let (st_fresh, fresh_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "sourceMessageId": src_msg_1,
            "callerRoute": route_a,
            "userPrompt": "归档后再问默认主题应自动开新主题",
            "explicitTargetRoutes": [route_b],
            "idempotencyKey": "t7_after_archive"
        }),
    )
    .await;
    assert_eq!(st_fresh, 201);
    assert_ne!(fresh_resp["collabThreadId"].as_str().unwrap(), thread_id_t1);
    assert!(fresh_resp["topicKey"].as_str().unwrap().starts_with("topic_"));

    // Reopen original archived thread with unchanged valid permissions -> preserves history & memory
    let (st_reopen, reopen_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/threads/{}/reopen", base, thread_id_t1),
        &tok_a,
        json!({}),
    )
    .await;
    assert_eq!(st_reopen, 200);
    assert_eq!(reopen_val["changed"], true);
    assert_eq!(reopen_val["thread"]["status"], "active");
    assert_eq!(reopen_val["thread"]["turnCount"], 4);

    // Inject a legacy `kind: "delegation"` conversation with `surface: None` -> hidden from inbox,
    // projected as read-only `cth_legacy_<convId>`, reopen returns 409 LEGACY_THREAD_READ_ONLY
    let legacy_conv_id = "conv_0195a000-0000-7000-8000-000000009999".to_string();
    {
        let mut inner = hub.inner.write().unwrap();
        let alice_uid = inner
            .users_state
            .users
            .iter()
            .find(|u| u.username == "alice")
            .unwrap()
            .user_id
            .clone();
        inner.event_log.conversations.push(HubConversation {
            tenant_id: "default".into(),
            account_id: "acct_a".into(),
            conversation_id: legacy_conv_id.clone(),
            kind: "delegation".into(),
            surface: None,
            title: "Legacy Delegation Archive".into(),
            title_customized: false,
            primary_bot_route: None,
            direct_dm_canonical: false,
            config_version: 0,
            created_by: alice_uid.clone(),
            created_at_ms: 1766000000000,
            updated_at_ms: 1766000001000,
            latest_seq: 1,
            pinned: Some(false),
            group_mode: None,
            max_turns: None,
            coordinator_id: None,
            max_relay_hops: None,
            max_revisits_per_member: None,
            allow_relay_return: None,
            parent_conversation_id: Some(dm_a_id.clone()),
            parent_message_id: None,
            participants: vec![HubParticipant {
                participant_id: alice_uid,
                kind: "human".into(),
                role: "owner".into(),
                display_name: "Alice".into(),
                platform_id: None,
                account_id: Some("acct_a".into()),
                account_alias: None,
                route: None,
                muted: None,
                joined_at_ms: 1766000000000,
                left_at_ms: None,
            }],
        });
    }
    let (_, prev_after_leg) = get_json(&client, &format!("{}/api/hub/v1/conversations/previews", base), &tok_a).await;
    assert!(!prev_after_leg["previews"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["conversationId"] == legacy_conv_id));
    let (_, threads_list) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/threads?includeLegacy=true", base),
        &tok_a,
    )
    .await;
    let legacy_tid = format!("cth_legacy_{}", legacy_conv_id);
    assert!(threads_list["threads"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["collabThreadId"] == legacy_tid && t["legacyDelegation"] == true));
    let (st_leg_reopen, leg_reopen_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/threads/{}/reopen", base, legacy_tid),
        &tok_a,
        json!({}),
    )
    .await;
    assert_eq!(st_leg_reopen, 409);
    assert_eq!(leg_reopen_val["code"], "LEGACY_THREAD_READ_ONLY");

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// T4, T5, T6: Concurrency/FIFO/429/Dedup/409, Failure/Timeout/Retry/Cancel,
// Real-Time Revocation Abort & Persisted Isolation, Live WS Push & Reconnect
// ===========================================================================

#[tokio::test]
async fn t4_t5_t6_concurrency_dedup_retry_cancel_revocation_and_ws_push() {
    let dir = temp_dir("rhea685-t456");
    let master_key = generate_master_key_base64url();
    let hub_id = "hub-rhea685-t456";

    let entered_b1 = Arc::new(Semaphore::new(0));
    let release_b1 = Arc::new(Semaphore::new(0));
    let (url_b1, mock_b1) = start_mock_upstream(MockBehavior::Barrier {
        entered: entered_b1.clone(),
        release: release_b1.clone(),
        reply: "Barrier reply B1".into(),
    })
    .await;
    let (url_fast, mock_fast) =
        start_mock_upstream(MockBehavior::OkReply("Fast reply".into())).await;

    let (base, hub, _) = start_hub_server(&dir, &master_key, hub_id, true).await;
    hub.create_user("alice", "AlicePass123!", Some("Alice"), Some("default"), Some("acct_a"), None, Some("owner"))
        .unwrap();
    hub.create_user("outsider", "OutPass123!", Some("Outsider"), Some("default"), Some("acct_out"), None, Some("member"))
        .unwrap();

    let client = reqwest::Client::new();
    let (tok_a, dev_a1) = login_device(&client, &base, "alice", "AlicePass123!", "AliceDev1").await;
    let (tok_a2, dev_a2) = login_device(&client, &base, "alice", "AlicePass123!", "AliceDev2").await;
    let (tok_out, _) = login_device(&client, &base, "outsider", "OutPass123!", "OutDev").await;

    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-a", "Alpha", &url_fast).await;
    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-b1", "Beta1", &url_b1).await;
    let conn_b2 = enroll_qwen_connector(&client, &base, &tok_a, "bot-b2", "Beta2", &url_b1).await;
    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-b3", "Beta3", &url_b1).await;
    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-b4", "Beta4", &url_b1).await;
    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-b5", "Beta5", &url_b1).await;

    let route_a = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-a" });
    let route_b1 = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b1" });
    let route_b2 = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b2" });
    let route_b3 = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b3" });
    let route_b4 = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b4" });
    let route_b5 = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b5" });

    let (_, conv_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_a,
        json!({
            "kind": "group",
            "title": "Boardroom Collab Group",
            "participants": [
                { "participantId": format!("{}::qwen::acct_a::bot-a", hub_id), "kind": "bot", "role": "bot", "displayName": "Alpha", "route": route_a }
            ]
        }),
    )
    .await;
    let conv_id = conv_resp["data"]["conversationId"].as_str().unwrap().to_string();

    // ----- Connect live WS for Alice (member) & Outsider (non-member) for T6 -----
    let (_, ticket_a) = post_json(&client, &format!("{}/api/hub/v1/ws/tickets", base), &tok_a, json!({})).await;
    let ws_url_a = format!(
        "{}/api/hub/v1/ws",
        base.replace("http://", "ws://")
    );
    let mut ws_req_a = ws_url_a.clone().into_client_request().unwrap();
    ws_req_a.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        format!("botark-hub-v1, botark-ticket.{}", ticket_a["ticket"].as_str().unwrap())
            .parse()
            .unwrap(),
    );
    let (mut ws_a, _) = tokio_tungstenite::connect_async(ws_req_a).await.unwrap();
    while let Some(Ok(TungMsg::Text(txt))) = ws_a.next().await {
        let v: Value = serde_json::from_str(&txt).unwrap();
        if v["type"] == "ws.ready" {
            break;
        }
    }
    ws_a.send(TungMsg::Text(
        json!({ "type": "subscribe", "conversationId": &conv_id }).to_string().into(),
    ))
    .await
    .unwrap();
    while let Some(Ok(TungMsg::Text(txt))) = ws_a.next().await {
        let v: Value = serde_json::from_str(&txt).unwrap();
        if v["type"] == "subscribed" {
            break;
        }
    }

    // Outsider WS (cannot subscribe to conv_id, must receive 0 collab frames)
    let (_, ticket_out) = post_json(&client, &format!("{}/api/hub/v1/ws/tickets", base), &tok_out, json!({})).await;
    let mut ws_req_out = ws_url_a.into_client_request().unwrap();
    ws_req_out.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        format!("botark-hub-v1, botark-ticket.{}", ticket_out["ticket"].as_str().unwrap())
            .parse()
            .unwrap(),
    );
    let (mut ws_out, _) = tokio_tungstenite::connect_async(ws_req_out).await.unwrap();
    while let Some(Ok(TungMsg::Text(txt))) = ws_out.next().await {
        let v: Value = serde_json::from_str(&txt).unwrap();
        if v["type"] == "ws.ready" {
            break;
        }
    }

    // ----- T4a: Same-thread FIFO serialization (peak simultaneous = 1, 2nd stays queued, archive busy 409) -----
    let (st1, r1) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": "msg_t4_fifo",
            "callerRoute": route_a,
            "userPrompt": "FIFO turn 1 PRIVATE_Q_NEVER_ON_WS",
            "explicitTargetRoutes": [route_b1],
            "idempotencyKey": "fifo_1",
            "asyncMode": true
        }),
    )
    .await;
    assert_eq!(st1, 201);
    let fifo_tid = r1["collabThreadId"].as_str().unwrap().to_string();
    let fifo_run1 = r1["collabRunId"].as_str().unwrap().to_string();

    // Wait for run 1 to hit the upstream barrier
    let _p1 = tokio::time::timeout(Duration::from_secs(3), entered_b1.acquire())
        .await
        .expect("run 1 should reach upstream barrier")
        .unwrap();
    _p1.forget();

    // Submit 2nd request on the SAME thread while 1st is blocked -> must remain `queued`
    let (st2, r2) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": "msg_t4_fifo",
            "callerRoute": route_a,
            "userPrompt": "FIFO turn 2",
            "explicitTargetRoutes": [route_b1],
            "idempotencyKey": "fifo_2",
            "asyncMode": true
        }),
    )
    .await;
    assert_eq!(st2, 201);
    let fifo_run2 = r2["collabRunId"].as_str().unwrap().to_string();
    assert_eq!(r2["collabThreadId"], fifo_tid);
    assert_eq!(r2["turnIndex"], 2);

    // Active runs shows run 1 in waiting_reply and run 2 in queued!
    let (_, active_snap) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs?activeOnly=true", base),
        &tok_a,
    )
    .await;
    assert_eq!(active_snap["activeCount"], 2);
    let runs_arr = active_snap["runs"].as_array().unwrap();
    let r1_live = runs_arr.iter().find(|r| r["runId"] == fifo_run1).unwrap();
    let r2_live = runs_arr.iter().find(|r| r["runId"] == fifo_run2).unwrap();
    assert_eq!(r1_live["state"], "waiting_reply");
    assert_eq!(r2_live["state"], "queued");
    assert_eq!(mock_b1.max_concurrent(), 1, "same-thread peak upstream concurrency must be 1");

    // Archiving a thread with active runs -> 409 THREAD_HAS_ACTIVE_RUNS
    let (st_busy_arch, busy_arch) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/threads/{}/archive", base, fifo_tid),
        &tok_a,
        json!({}),
    )
    .await;
    assert_eq!(st_busy_arch, 409);
    assert_eq!(busy_arch["code"], "THREAD_HAS_ACTIVE_RUNS");

    // Release run 1 -> run 2 enters barrier -> release run 2
    release_b1.add_permits(1);
    let _p2 = tokio::time::timeout(Duration::from_secs(3), entered_b1.acquire())
        .await
        .expect("run 2 should enter barrier only after run 1 finished")
        .unwrap();
    _p2.forget();
    assert_eq!(mock_b1.max_concurrent(), 1);
    release_b1.add_permits(1);

    // Poll until both FIFO runs complete
    for _ in 0..40 {
        let (_, act) = get_json(
            &client,
            &format!("{}/api/hub/v1/collab/runs?activeOnly=true", base),
            &tok_a,
        )
        .await;
        if act["activeCount"] == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Drain WS frames on Alice and verify strict allowlist (NO coreQuestion / rawPrompt / secrets!)
    let mut saw_run_event = false;
    let mut saw_thread_event = false;
    while let Ok(Some(Ok(TungMsg::Text(txt)))) =
        tokio::time::timeout(Duration::from_millis(120), ws_a.next()).await
    {
        let v: Value = serde_json::from_str(&txt).unwrap();
        if v["type"] == "event" {
            let etype = v["event"]["type"].as_str().unwrap_or("");
            let payload = v["event"]["payload"].as_object().unwrap();
            if etype == "collab_run.updated" {
                saw_run_event = true;
                assert!(!payload.contains_key("coreQuestion"));
                assert!(!payload.contains_key("replySummary"));
                assert!(!payload.contains_key("rawPrompt"));
                assert!(!txt.contains("PRIVATE_Q_NEVER_ON_WS"));
            } else if etype == "collab_thread.updated" {
                saw_thread_event = true;
                assert!(!payload.contains_key("collabProviderSessionId"));
            }
        }
    }
    assert!(saw_run_event && saw_thread_event, "Alice WS must receive collab_run.updated and collab_thread.updated");

    // Outsider WS received ZERO frames!
    let outsider_frame = tokio::time::timeout(Duration::from_millis(80), ws_out.next()).await;
    assert!(outsider_frame.is_err(), "non-member outsider WS must receive zero collab frames");

    // ----- T4b: Idempotent replay (200 deduplicated=true, 0 upstream) & payload conflict (409) -----
    let calls_before_dedup = mock_b1.calls();
    let (st_dup, dup_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": "msg_t4_fifo",
            "callerRoute": route_a,
            "userPrompt": "FIFO turn 1 PRIVATE_Q_NEVER_ON_WS",
            "explicitTargetRoutes": [route_b1],
            "idempotencyKey": "fifo_1"
        }),
    )
    .await;
    assert_eq!(st_dup, 200);
    assert_eq!(dup_val["deduplicated"], true);
    assert_eq!(dup_val["collabRunId"], fifo_run1);
    assert_eq!(mock_b1.calls(), calls_before_dedup, "dedup replay must make 0 upstream calls");

    let (st_conf, conf_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": "msg_t4_fifo",
            "callerRoute": route_a,
            "userPrompt": "COMPLETELY DIFFERENT QUESTION",
            "explicitTargetRoutes": [route_b1],
            "idempotencyKey": "fifo_1"
        }),
    )
    .await;
    assert_eq!(st_conf, 409);
    assert_eq!(conf_val["code"], "IDEMPOTENCY_CONFLICT");

    // ----- T4c: 4 distinct targets parallel within cap, 5th simultaneous target -> 429 -----
    let mut active_four_runs = Vec::new();
    for (idx, route) in [&route_b1, &route_b2, &route_b3, &route_b4].iter().enumerate() {
        let (st, val) = post_json(
            &client,
            &format!("{}/api/hub/v1/friends/autonomous-dm", base),
            &tok_a,
            json!({
                "sourceConversationId": conv_id,
                "sourceMessageId": "msg_t4_par",
                "callerRoute": route_a,
                "userPrompt": format!("Parallel target {}", idx + 1),
                "explicitTargetRoutes": [route],
                "idempotencyKey": format!("par4_{}", idx),
                "asyncMode": true
            }),
        )
        .await;
        assert_eq!(st, 201, "target {} failed: {}", idx + 1, val);
        active_four_runs.push(val["collabRunId"].as_str().unwrap().to_string());
    }
    // 5th distinct target while 4 are active -> 429 CONCURRENCY_LIMIT_EXCEEDED!
    let (st_5th, val_5th) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": "msg_t4_par",
            "callerRoute": route_a,
            "userPrompt": "5th target overflow",
            "explicitTargetRoutes": [route_b5],
            "idempotencyKey": "par4_overflow",
            "asyncMode": true
        }),
    )
    .await;
    assert_eq!(st_5th, 429);
    assert_eq!(val_5th["code"], "CONCURRENCY_LIMIT_EXCEEDED");

    // ----- T5a: Real-time cancel of in-flight run + idempotent second cancel + 409 cancel on completed -----
    let (st_can1, can1) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs/{}/cancel", base, active_four_runs[0]),
        &tok_a,
        json!({ "reason": "user aborted" }),
    )
    .await;
    assert_eq!(st_can1, 200);
    assert_eq!(can1["run"]["state"], "cancelled");
    assert_eq!(can1["alreadyTerminal"], false);
    assert_eq!(can1["abortedUpstream"], true);

    let (st_can2, can2) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs/{}/cancel", base, active_four_runs[0]),
        &tok_a,
        json!({}),
    )
    .await;
    assert_eq!(st_can2, 200);
    assert_eq!(can2["alreadyTerminal"], true);

    let (st_can_done, can_done) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs/{}/cancel", base, fifo_run1),
        &tok_a,
        json!({}),
    )
    .await;
    assert_eq!(st_can_done, 409);
    assert_eq!(can_done["code"], "RUN_ALREADY_TERMINAL");

    // ----- T5b: Real-time revocation abort (connector revoke + friend-pair isolation) -----
    // Revoke connector for bot-b2 while active_four_runs[1] is in-flight!
    let (st_rev_conn, _) = delete_json(
        &client,
        &format!("{}/api/hub/v1/connectors/{}", base, conn_b2),
        &tok_a,
    )
    .await;
    assert_eq!(st_rev_conn, 200);

    // Isolate friend pair (bot-a <-> bot-b3) while active_four_runs[2] is in-flight!
    let (st_iso_pair, _) = patch_json(
        &client,
        &format!("{}/api/hub/v1/friends/relationships", base),
        &tok_a,
        json!({
            "callerRoute": route_a,
            "targetRoute": route_b3,
            "isolated": true
        }),
    )
    .await;
    assert_eq!(st_iso_pair, 200);

    // Release barriers for any remaining blocked tasks (including late replies for revoked runs!)
    release_b1.add_permits(16);
    for _ in 0..40 {
        let (_, act) = get_json(
            &client,
            &format!("{}/api/hub/v1/collab/runs?activeOnly=true", base),
            &tok_a,
        )
        .await;
        if act["activeCount"] == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Verify revoked runs are `revoked_cancelled` (`COLLAB_PERMISSION_REVOKED`, `retryable: false`)
    // and retry returns 403 COLLAB_PERMISSION_REVOKED!
    let (_, all_runs) = get_json(&client, &format!("{}/api/hub/v1/collab/runs", base), &tok_a).await;
    let runs_vec = all_runs["runs"].as_array().unwrap();
    for revoked_rid in [&active_four_runs[1], &active_four_runs[2]] {
        let rr = runs_vec.iter().find(|r| r["runId"] == *revoked_rid).unwrap();
        assert_eq!(rr["state"], "revoked_cancelled");
        assert_eq!(rr["errorCode"], "COLLAB_PERMISSION_REVOKED");
        assert_eq!(rr["retryable"], false);
        assert!(rr["inboundMessageId"].is_null(), "late reply MUST NOT be persisted after revocation");

        let (st_rr, rr_val) = post_json(
            &client,
            &format!("{}/api/hub/v1/collab/runs/{}/retry", base, revoked_rid),
            &tok_a,
            json!({ "retryIdempotencyKey": format!("retry_rev_{}", revoked_rid) }),
        )
        .await;
        assert_eq!(st_rr, 403);
        assert_eq!(rr_val["code"], "COLLAB_PERMISSION_REVOKED");
    }

    // ----- T5c: Upstream 500 + Timeout -> retryable, cursor NOT advanced, explicit retry 201 -> 200 dedup -----
    mock_b1.set_behavior(MockBehavior::HttpError(500));
    let (st_fail, fail_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": "msg_t5_fail",
            "callerRoute": route_a,
            "userPrompt": "Will fail 500",
            "explicitTargetRoutes": [route_b4],
            "idempotencyKey": "t5_fail_1"
        }),
    )
    .await;
    assert_eq!(st_fail, 201);
    let failed_run_id = fail_val["collabRunId"].as_str().unwrap().to_string();
    assert_eq!(fail_val["collabRuns"][0]["state"], "failed");
    assert_eq!(fail_val["collabRuns"][0]["retryable"], true);

    // Timeout test -> state == timeout, retryable == true
    mock_b1.set_behavior(MockBehavior::DelayThenReply {
        delay_ms: 400,
        reply: "too late".into(),
    });
    let (st_to, to_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": "msg_t5_to",
            "callerRoute": route_a,
            "userPrompt": "Will timeout",
            "explicitTargetRoutes": [route_b4],
            "defaultTimeoutMs": 100,
            "idempotencyKey": "t5_timeout_1"
        }),
    )
    .await;
    assert_eq!(st_to, 201);
    let timeout_run_id = to_val["collabRunId"].as_str().unwrap().to_string();
    assert_eq!(to_val["collabRuns"][0]["state"], "timeout");
    assert_eq!(to_val["collabRuns"][0]["errorCode"], "UPSTREAM_TIMEOUT");
    assert_eq!(to_val["collabRuns"][0]["retryable"], true);

    // Now restore upstream to healthy and retry `failed_run_id` -> 201 new runId, replay -> 200 deduplicated!
    mock_b1.set_behavior(MockBehavior::OkReply("Recovered on retry!".into()));
    let calls_before_retry = mock_b1.calls();
    let (st_ret1, ret1) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs/{}/retry", base, failed_run_id),
        &tok_a,
        json!({ "retryIdempotencyKey": "retry_idem_unique_1" }),
    )
    .await;
    assert_eq!(st_ret1, 201);
    assert_eq!(ret1["deduplicated"], false);
    assert_eq!(ret1["retriedFromRunId"], failed_run_id);
    assert_ne!(ret1["run"]["runId"].as_str().unwrap(), failed_run_id);
    assert_eq!(ret1["run"]["retryOfRunId"], failed_run_id);
    assert_eq!(ret1["run"]["state"], "completed");
    assert_eq!(mock_b1.calls(), calls_before_retry + 1);

    let (st_ret2, ret2) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs/{}/retry", base, failed_run_id),
        &tok_a,
        json!({ "retryIdempotencyKey": "retry_idem_unique_1" }),
    )
    .await;
    assert_eq!(st_ret2, 200);
    assert_eq!(ret2["deduplicated"], true);
    assert_eq!(ret2["run"]["runId"], ret1["run"]["runId"]);
    assert_eq!(mock_b1.calls(), calls_before_retry + 1, "retry dedup must not call upstream again");

    // Retry on completed run -> 409 RUN_NOT_RETRYABLE
    let (st_ret_done, ret_done) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs/{}/retry", base, ret1["run"]["runId"].as_str().unwrap()),
        &tok_a,
        json!({ "retryIdempotencyKey": "retry_completed_forbidden" }),
    )
    .await;
    assert_eq!(st_ret_done, 409);
    assert_eq!(ret_done["code"], "RUN_NOT_RETRYABLE");

    // Device revocation aborts in-flight run initiated by dev_a2!
    let entered_dev = Arc::new(Semaphore::new(0));
    let release_dev = Arc::new(Semaphore::new(0));
    mock_b1.set_behavior(MockBehavior::Barrier {
        entered: entered_dev.clone(),
        release: release_dev.clone(),
        reply: "never committed".into(),
    });
    let (st_d2, d2_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a2,
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": "msg_dev2",
            "callerRoute": route_a,
            "userPrompt": "Initiated on device 2",
            "explicitTargetRoutes": [route_b5],
            "idempotencyKey": "dev2_revoke_test",
            "asyncMode": true
        }),
    )
    .await;
    assert_eq!(st_d2, 201);
    let dev2_run_id = d2_val["collabRunId"].as_str().unwrap().to_string();
    let _pd = tokio::time::timeout(Duration::from_secs(3), entered_dev.acquire())
        .await
        .expect("dev2 run should reach barrier")
        .unwrap();
    _pd.forget();
    let (st_rev_dev, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/auth/devices/{}/revoke", base, dev_a2),
        &tok_a,
        json!({}),
    )
    .await;
    assert_eq!(st_rev_dev, 200);
    release_dev.add_permits(4);
    tokio::time::sleep(Duration::from_millis(60)).await;
    let (_, runs_after_dev_rev) = get_json(&client, &format!("{}/api/hub/v1/collab/runs", base), &tok_a).await;
    let dev2_run = runs_after_dev_rev["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["runId"] == dev2_run_id)
        .unwrap();
    assert_eq!(dev2_run["state"], "revoked_cancelled");
    assert_eq!(dev2_run["errorCode"], "COLLAB_PERMISSION_REVOKED");
    assert!(dev2_run["inboundMessageId"].is_null());

    // ----- T6: SQLite Restart preserves persisted friend-pair isolation & dedup ledger -----
    drop(ws_a);
    drop(ws_out);
    let _ = dev_a1;
    let _ = timeout_run_id;
    let _ = mock_fast.calls();

    // Restart a fresh HubEngine on the SAME SQLite directory
    let (base2, _hub2, _) = start_hub_server(&dir, &master_key, hub_id, true).await;
    let (tok_a_re, _) = login_device(&client, &base2, "alice", "AlicePass123!", "AliceAfterRestart").await;

    // Friend-pair isolation (bot-a <-> bot-b3) MUST still be enforced after restart!
    let (st_iso_re, iso_re_val) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base2),
        &tok_a_re,
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": "msg_after_restart",
            "callerRoute": route_a,
            "userPrompt": "Should remain isolated after restart",
            "explicitTargetRoutes": [route_b3]
        }),
    )
    .await;
    assert_eq!(st_iso_re, 403);
    assert_eq!(iso_re_val["code"], "FRIEND_RELATIONSHIP_ISOLATED");

    // Replaying completed dedupKey `fifo_1` after restart returns 200 deduplicated=true with 0 upstream calls!
    let calls_before_post_restart_replay = mock_b1.calls();
    let (st_post_dup, post_dup) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base2),
        &tok_a_re,
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": "msg_t4_fifo",
            "callerRoute": route_a,
            "userPrompt": "FIFO turn 1 PRIVATE_Q_NEVER_ON_WS",
            "explicitTargetRoutes": [route_b1],
            "idempotencyKey": "fifo_1"
        }),
    )
    .await;
    assert_eq!(st_post_dup, 200);
    assert_eq!(post_dup["deduplicated"], true);
    assert_eq!(post_dup["collabRunId"], fifo_run1);
    assert_eq!(mock_b1.calls(), calls_before_post_restart_replay);

    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// Review Round 1 Regression & Negative Suite:
// - (1a) Single-request 4-target parallel fan-out shares depth=1 (all 4 succeed, 5th -> 429)
// - (1b) Explicit correlationId + idempotencyKey replay -> 200 deduplicated=true (0 upstream,
//        no false duplicate_hop_in_chain); failed 403/409/429 does NOT pollute chain guard;
//        same correlationId + NEW idempotencyKey for same edge still triggers 403 duplicate_hop_in_chain
// - (2)  Immediate Hub restart after run completion preserves persisted `collab_run.updated`
//        (state=completed) and `collab_thread.updated` in both disk event_log & HTTP incremental pull
//        (verified on BOTH EncryptedFile and SQLite backends)
// - (3)  `POST /api/hub/v1/connector-runs` forwards optional `topicKey`/`topicLabel` (and
//        `collabTopicKey`/`collabTopicLabel`) on BOTH pre-trigger AND `[[BOTARK_FRIEND_DM]]`
//        loopback paths, isolating from `"default"` topic
// ===========================================================================

#[tokio::test]
async fn rhea_685_review_round1_fixes_fanout_dedup_persist_restart_and_connector_runs_topic() {
    let dir = temp_dir("rhea685-rev1");
    let master_key = generate_master_key_base64url();
    let hub_id = "hub-rhea685-rev1";

    // Mock upstream for friends B1..B5
    let (friend_url, friend_mock) =
        start_mock_upstream(MockBehavior::OkReply("Friend ACK from synthetic upstream".into()))
            .await;

    // Mock upstream for Bot A (handles both normal synthesis and [[BOTARK_FRIEND_DM]] loopback trigger)
    let bot_a_calls = Arc::new(AtomicUsize::new(0));
    let bot_a_calls_cl = bot_a_calls.clone();
    let bot_a_app = Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let calls = bot_a_calls_cl.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                let user_msg = body["messages"]
                    .as_array()
                    .and_then(|a| a.last())
                    .and_then(|m| m["content"].as_str())
                    .unwrap_or("");
                let reply = if (user_msg.contains("TRIGGER_LOOPBACK_TOPIC") || user_msg.contains("问一下 @Beta1"))
                    && !user_msg.contains("You autonomously consulted")
                {
                    "[[BOTARK_FRIEND_DM]]{\"targets\":[\"Beta1\"],\"question\":\"请评审 loopback 主题方案\"}[[/BOTARK_FRIEND_DM]]"
                        .to_string()
                } else {
                    format!("AlphaBot synthesized: {}", user_msg.chars().take(120).collect::<String>())
                };
                (
                    AxumStatus::OK,
                    Json(json!({
                        "choices": [{ "message": { "role": "assistant", "content": reply } }]
                    })),
                )
            }
        }),
    );
    let bot_a_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bot_a_url = format!("http://{}", bot_a_listener.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(bot_a_listener, bot_a_app).await;
    });

    // Test with EncryptedFile backend first (then also test SQLite restart durability below)
    let (base, hub, _) = start_hub_server(&dir, &master_key, hub_id, false).await;
    hub.create_user(
        "alice",
        "AlicePass123!",
        Some("Alice"),
        Some("default"),
        Some("acct_a"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "charlie",
        "CharPass123!",
        Some("Charlie"),
        Some("default"),
        Some("acct_iso"),
        None,
        Some("member"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_a, _) = login_device(&client, &base, "alice", "AlicePass123!", "AliceWeb").await;
    let (tok_iso, _) = login_device(&client, &base, "charlie", "CharPass123!", "IsoWeb").await;

    let _ = post_json(
        &client,
        &format!("{}/api/hub/v1/accounts/policy", base),
        &tok_iso,
        json!({ "workspaceMode": "isolated_account", "accountAlias": "IsoAcct" }),
    )
    .await;

    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-a", "AlphaBot", &bot_a_url).await;
    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-b1", "Beta1", &friend_url).await;
    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-b2", "Beta2", &friend_url).await;
    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-b3", "Beta3", &friend_url).await;
    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-b4", "Beta4", &friend_url).await;
    let _ = enroll_qwen_connector(&client, &base, &tok_a, "bot-b5", "Beta5", &friend_url).await;
    let _ = enroll_qwen_connector(&client, &base, &tok_iso, "bot-iso", "IsoBot", &friend_url).await;

    let route_a = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-a" });
    let route_b1 = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b1" });
    let route_b2 = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b2" });
    let route_b3 = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b3" });
    let route_b4 = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b4" });
    let route_b5 = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b5" });
    let route_iso = json!({ "hubId": hub_id, "providerId": "qwen", "accountId": "acct_iso", "botId": "bot-iso" });

    let (st_dm, dm_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_a,
        json!({
            "kind": "dm",
            "title": "Alice <-> AlphaBot DM",
            "participants": [
                { "participantId": format!("{}::qwen::acct_a::bot-a", hub_id), "kind": "bot", "role": "bot", "displayName": "AlphaBot", "route": route_a }
            ]
        }),
    )
    .await;
    assert_eq!(st_dm, 201);
    let dm_id = dm_resp["data"]["conversationId"].as_str().unwrap().to_string();

    // ----- (1a) Single-request 4-target parallel fan-out shares depth=1 & all 4 succeed -----
    let (st_4, val_4) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_id,
            "sourceMessageId": "msg_fanout_4",
            "callerRoute": route_a,
            "callerDisplayName": "AlphaBot",
            "userPrompt": "请并行询问 4 位好友的方案意见",
            "correlationId": "corr_single_fanout_4",
            "idempotencyKey": "idem_single_fanout_4",
            "explicitTargetRoutes": [route_b1, route_b2, route_b3, route_b4]
        }),
    )
    .await;
    assert_eq!(st_4, 201, "4-target single-request fan-out must succeed: {}", val_4);
    let ex_4 = val_4["friendDmExchanges"].as_array().unwrap();
    assert_eq!(ex_4.len(), 4);
    for ex in ex_4 {
        assert_eq!(ex["status"], "completed", "all 4 siblings must complete: {}", ex);
    }
    {
        let inner = hub.inner.read().unwrap();
        let hops = &inner.event_log.delegation_guard_state.trace_by_correlation["corr_single_fanout_4"];
        assert_eq!(hops.len(), 4);
        assert!(hops.iter().all(|h| h.depth == 1), "all 4 siblings in same batch must share depth=1");
        assert_eq!(
            inner.event_log.delegation_guard_state.hops_by_correlation["corr_single_fanout_4"],
            4
        );
    }

    // 5 targets in one request -> 429 CONCURRENCY_LIMIT_EXCEEDED & ZERO chain pollution
    let (st_5, val_5) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_id,
            "sourceMessageId": "msg_fanout_5",
            "callerRoute": route_a,
            "userPrompt": "5 targets overflow",
            "correlationId": "corr_single_fanout_5_429",
            "explicitTargetRoutes": [route_b1, route_b2, route_b3, route_b4, route_b5]
        }),
    )
    .await;
    assert_eq!(st_5, 429);
    assert_eq!(val_5["code"], "CONCURRENCY_LIMIT_EXCEEDED");
    {
        let inner = hub.inner.read().unwrap();
        assert!(
            !inner
                .event_log
                .delegation_guard_state
                .trace_by_correlation
                .contains_key("corr_single_fanout_5_429"),
            "rejected 429 must not pollute trace_by_correlation"
        );
    }

    // ----- (1b) Explicit correlationId + idempotencyKey replay -> 200 deduplicated=true, 0 upstream -----
    let calls_before_idem = friend_mock.calls();
    let (st_id1, val_id1) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_id,
            "sourceMessageId": "msg_idem_corr",
            "callerRoute": route_a,
            "userPrompt": "显式 correlationId 幂等验证",
            "correlationId": "corr_explicit_dedup_test",
            "idempotencyKey": "idem_explicit_corr_1",
            "explicitTargetRoutes": [route_b1]
        }),
    )
    .await;
    assert_eq!(st_id1, 201);
    let orig_run_id = val_id1["collabRunId"].as_str().unwrap().to_string();
    assert_eq!(friend_mock.calls(), calls_before_idem + 1);

    // Exact replay with SAME correlationId + idempotencyKey -> 200 deduplicated=true (NOT 403 duplicate_hop!)
    let (st_id2, val_id2) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_id,
            "sourceMessageId": "msg_idem_corr",
            "callerRoute": route_a,
            "userPrompt": "显式 correlationId 幂等验证",
            "correlationId": "corr_explicit_dedup_test",
            "idempotencyKey": "idem_explicit_corr_1",
            "explicitTargetRoutes": [route_b1]
        }),
    )
    .await;
    assert_eq!(st_id2, 200, "explicit correlationId replay must return 200: {}", val_id2);
    assert_eq!(val_id2["deduplicated"], true);
    assert_eq!(val_id2["collabRunId"], orig_run_id);
    assert_eq!(friend_mock.calls(), calls_before_idem + 1, "dedup replay must have 0 upstream calls");

    // Negative: conflicting payload on SAME correlationId + idempotencyKey -> 409, no hop pollution
    let (st_conf, val_conf) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_id,
            "sourceMessageId": "msg_idem_corr",
            "callerRoute": route_a,
            "userPrompt": "完全不同的冲突问题",
            "correlationId": "corr_explicit_dedup_test",
            "idempotencyKey": "idem_explicit_corr_1",
            "explicitTargetRoutes": [route_b1]
        }),
    )
    .await;
    assert_eq!(st_conf, 409);
    assert_eq!(val_conf["code"], "IDEMPOTENCY_CONFLICT");
    assert_eq!(
        hub.inner.read().unwrap().event_log.delegation_guard_state.hops_by_correlation
            ["corr_explicit_dedup_test"],
        1
    );

    // Negative: SAME correlationId + NEW idempotencyKey repeating A->B1 -> 403 duplicate_hop_in_chain
    let (st_duphop, val_duphop) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_id,
            "sourceMessageId": "msg_idem_corr",
            "callerRoute": route_a,
            "userPrompt": "显式 correlationId 幂等验证",
            "correlationId": "corr_explicit_dedup_test",
            "idempotencyKey": "idem_explicit_corr_NEW_KEY",
            "explicitTargetRoutes": [route_b1]
        }),
    )
    .await;
    assert_eq!(st_duphop, 403);
    assert_eq!(val_duphop["code"], "DELEGATION_GUARD_BLOCKED");
    assert_eq!(val_duphop["details"]["denyCode"], "duplicate_hop_in_chain");

    // Negative: failed 403 ISOLATED_ACCOUNT_DENIED must NOT pollute chain guard on that correlationId
    let (st_iso_fail, val_iso_fail) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_id,
            "sourceMessageId": "msg_no_pollute",
            "callerRoute": route_a,
            "userPrompt": "fail isolated first",
            "correlationId": "corr_clean_after_403",
            "explicitTargetRoutes": [route_iso]
        }),
    )
    .await;
    assert_eq!(st_iso_fail, 403);
    assert_eq!(val_iso_fail["code"], "ISOLATED_ACCOUNT_DENIED");
    assert!(
        !hub.inner
            .read()
            .unwrap()
            .event_log
            .delegation_guard_state
            .trace_by_correlation
            .contains_key("corr_clean_after_403"),
        "403 failure must not pollute trace_by_correlation"
    );
    let (st_clean_ok, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_a,
        json!({
            "sourceConversationId": dm_id,
            "sourceMessageId": "msg_no_pollute_ok",
            "callerRoute": route_a,
            "userPrompt": "valid request on clean correlationId",
            "correlationId": "corr_clean_after_403",
            "explicitTargetRoutes": [route_b1]
        }),
    )
    .await;
    assert_eq!(st_clean_ok, 201);

    // ----- (3) `POST /api/hub/v1/connector-runs` forwards topicKey/topicLabel on BOTH paths -----
    // In a group, because a bot in a private chat only suggests a consultation (`RHEA-885`).
    let (st_grp, grp) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_a,
        json!({
            "kind": "group",
            "title": "Topics",
            "participants": [
                { "participantId": format!("{}::qwen::acct_a::bot-a", hub_id), "kind": "bot", "role": "bot", "displayName": "AlphaBot", "route": route_a }
            ]
        }),
    )
    .await;
    assert_eq!(st_grp, 201, "{grp}");
    let group_id = grp["data"]["conversationId"].as_str().unwrap().to_string();
    // Path 3a: a mentioned friend (@Beta1) with default topic vs explicit topicKey/topicLabel
    let (st_cr_def, cr_def) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_a,
        json!({
            "providerId": "qwen",
            "accountId": "acct_a",
            "botId": "bot-a",
            "conversationId": group_id,
            "prompt": "问一下 @Beta1 默认主题的看法"
        }),
    )
    .await;
    assert_eq!(st_cr_def, 202, "connector-run default failed: {}", cr_def);
    let def_tid = cr_def["autonomousFriendCollaboration"]["collabThreadId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(cr_def["autonomousFriendCollaboration"]["topicKey"], "default");

    let (st_cr_top, cr_top) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_a,
        json!({
            "providerId": "qwen",
            "accountId": "acct_a",
            "botId": "bot-a",
            "conversationId": group_id,
            "prompt": "问一下 @Beta1 新主题方案怎么样",
            "topicKey": "topic_stage4_arch",
            "topicLabel": "Stage 4 架构评审"
        }),
    )
    .await;
    assert_eq!(st_cr_top, 202, "connector-run topicKey failed: {}", cr_top);
    let top_tid = cr_top["autonomousFriendCollaboration"]["collabThreadId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(top_tid, def_tid, "explicit topicKey must isolate from default thread");
    assert_eq!(
        cr_top["autonomousFriendCollaboration"]["topicKey"],
        "topic_stage4_arch"
    );
    let (_, top_detail) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/threads/{}", base, top_tid),
        &tok_a,
    )
    .await;
    assert_eq!(top_detail["thread"]["topicKey"], "topic_stage4_arch");
    assert_eq!(top_detail["thread"]["topicLabel"], "Stage 4 架构评审");

    // Path 3b: [[BOTARK_FRIEND_DM]] loopback with `collabTopicKey` / `collabTopicLabel`
    let (st_cr_loop, cr_loop) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_a,
        json!({
            "providerId": "qwen",
            "accountId": "acct_a",
            "botId": "bot-a",
            "conversationId": group_id,
            "prompt": "TRIGGER_LOOPBACK_TOPIC 请结合同事意见给出建议",
            "collabTopicKey": "topic_loopback_v2",
            "collabTopicLabel": "Loopback 专项主题"
        }),
    )
    .await;
    assert_eq!(st_cr_loop, 202, "connector-run loopback failed: {}", cr_loop);
    let loop_tid = cr_loop["autonomousFriendCollaboration"]["collabThreadId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(loop_tid, def_tid);
    assert_ne!(loop_tid, top_tid);
    assert_eq!(
        cr_loop["autonomousFriendCollaboration"]["topicKey"],
        "topic_loopback_v2"
    );
    let (_, loop_detail) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/threads/{}", base, loop_tid),
        &tok_a,
    )
    .await;
    assert_eq!(loop_detail["thread"]["topicKey"], "topic_loopback_v2");
    assert_eq!(loop_detail["thread"]["topicLabel"], "Loopback 专项主题");

    // ----- (2) Persist-before-broadcast: immediate Hub restart after run completion (EncryptedFile & SQLite) -----
    for use_sqlite in [false, true] {
        let rdir = temp_dir(if use_sqlite {
            "rhea685-persist-ev-sqlite"
        } else {
            "rhea685-persist-ev-files"
        });
        let rkey = generate_master_key_base64url();
        let rhid = "hub-rhea685-persist-ev";
        let (rbase, rhub, _) = start_hub_server(&rdir, &rkey, rhid, use_sqlite).await;
        rhub.create_user(
            "alice",
            "AlicePass123!",
            Some("Alice"),
            Some("default"),
            Some("acct_a"),
            None,
            Some("owner"),
        )
        .unwrap();
        let (rtok, _) = login_device(&client, &rbase, "alice", "AlicePass123!", "PersistDev").await;
        let _ = enroll_qwen_connector(&client, &rbase, &rtok, "bot-a", "Alpha", &friend_url).await;
        let _ = enroll_qwen_connector(&client, &rbase, &rtok, "bot-b", "Beta", &friend_url).await;
        let r_route_a = json!({ "hubId": rhid, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-a" });
        let r_route_b = json!({ "hubId": rhid, "providerId": "qwen", "accountId": "acct_a", "botId": "bot-b" });
        let (_, rconv) = post_json(
            &client,
            &format!("{}/api/hub/v1/conversations", rbase),
            &rtok,
            json!({
                "kind": "dm",
                "title": "Persist Check DM",
                "participants": [
                    { "participantId": format!("{}::qwen::acct_a::bot-a", rhid), "kind": "bot", "role": "bot", "displayName": "Alpha", "route": r_route_a }
                ]
            }),
        )
        .await;
        let rconv_id = rconv["data"]["conversationId"].as_str().unwrap().to_string();

        // Capture cursor BEFORE the collab run completes (so incremental pull after restart fetches it)
        let (_, snap_before) = get_json(
            &client,
            &format!("{}/api/hub/v1/conversations/{}/snapshot", rbase, rconv_id),
            &rtok,
        )
        .await;
        let cursor_before = snap_before["resumeCursor"].as_str().unwrap().to_string();

        // Execute ONE collab run to completion, then perform ZERO further writes before restarting Hub!
        let (st_run, run_res) = post_json(
            &client,
            &format!("{}/api/hub/v1/friends/autonomous-dm", rbase),
            &rtok,
            json!({
                "sourceConversationId": rconv_id,
                "sourceMessageId": "msg_persist_check",
                "callerRoute": r_route_a,
                "userPrompt": "完成后立即重启不得丢失 completed 事件",
                "explicitTargetRoutes": [r_route_b],
                "idempotencyKey": "idem_persist_check_1"
            }),
        )
        .await;
        assert_eq!(st_run, 201);
        let done_run_id = run_res["collabRunId"].as_str().unwrap().to_string();
        let done_tid = run_res["collabThreadId"].as_str().unwrap().to_string();

        // Immediately restart fresh HubEngine on the same storage dir (no extra writes occurred!)
        drop(rhub);
        let (rbase2, rhub2, _) = start_hub_server(&rdir, &rkey, rhid, use_sqlite).await;

        // 1) Verify directly in disk-loaded event_log.events
        {
            let inner = rhub2.inner.read().unwrap();
            assert!(
                inner.event_log.events.iter().any(|e| {
                    e.event_type == "collab_run.updated"
                        && e.payload.get("runId").and_then(|v| v.as_str()) == Some(done_run_id.as_str())
                        && e.payload.get("state").and_then(|v| v.as_str()) == Some("completed")
                }),
                "use_sqlite={}: persisted event_log must contain completed collab_run.updated",
                use_sqlite
            );
            assert!(
                inner.event_log.events.iter().any(|e| {
                    e.event_type == "collab_thread.updated"
                        && e.payload.get("collabThreadId").and_then(|v| v.as_str())
                            == Some(done_tid.as_str())
                        && e.payload.get("memoryVersion").and_then(|v| v.as_u64()) == Some(1)
                }),
                "use_sqlite={}: persisted event_log must contain completed collab_thread.updated",
                use_sqlite
            );
        }

        // 2) Verify HTTP incremental pull with pre-run opaqueCursor returns both completed events!
        let (st_pull, pull_val) = get_json(
            &client,
            &format!(
                "{}/api/hub/v1/conversations/{}/events?cursor={}",
                rbase2, rconv_id, cursor_before
            ),
            &rtok,
        )
        .await;
        assert_eq!(st_pull, 200, "incremental pull after restart failed: {}", pull_val);
        let evs = pull_val["events"].as_array().unwrap();
        assert!(
            evs.iter().any(|e| {
                e["type"] == "collab_run.updated"
                    && e["payload"]["runId"] == done_run_id
                    && e["payload"]["state"] == "completed"
                    && e["payload"]["isActive"] == false
            }),
            "use_sqlite={}: HTTP incremental pull must return completed collab_run.updated",
            use_sqlite
        );
        assert!(
            evs.iter().any(|e| {
                e["type"] == "collab_thread.updated"
                    && e["payload"]["collabThreadId"] == done_tid
                    && e["payload"]["memoryVersion"] == 1
            }),
            "use_sqlite={}: HTTP incremental pull must return updated collab_thread.updated",
            use_sqlite
        );

        let _ = std::fs::remove_dir_all(&rdir);
    }

    let _ = std::fs::remove_dir_all(&dir);
}


#[path = "relay/rhea_693.rs"]
mod rhea_693;
