//! RHEA-714 P1 Regression & Security Matrix:
//! Entry-level event singleflight coalescing & persisted terminal deduplication ledger for
//! `POST /api/hub/v1/connector-runs`.
//!
//! Covers:
//! 1. Real concurrent double/triple race (same `sourceMessageId`, different random `requestId`s):
//!    friend collaboration & Bot A upstream each execute ONCE, snapshot persists EXACTLY 1 Bot bubble,
//!    all responses share identical `messageId` & `collabRunId`, followers return `deduplicated: true`.
//! 2. Sequential replay (after completion, new random `requestId`): `deduplicated: true`, zero upstream calls,
//!    still exactly 1 Bot bubble.
//! 3. Dual `@A @B` concurrent addressing on the same `sourceMessageId`: distinct `callerRouteKey`s execute
//!    independently in parallel, persist 2 distinct Bot bubbles with zero cross-talk, and never hide human messages.
//! 4. Failure / in-flight cancel (including cancelling via coalesced follower `requestId`) / max-retries guard:
//!    failed or cancelled attempts write 0 Bot bubbles, explicit retry succeeds with exactly 1 Bot bubble,
//!    and replays after retry success return `deduplicated: true` without creating a second success bubble.
//! 5. Security negatives: cross-account / isolated / non-member / observer cannot hit singleflight cache (403);
//!    mid-flight connector revocation aborts leader & followers (403, 0 Bot bubbles);
//!    mid-flight follower device revocation rejects revoked device (403) even when leader succeeds;
//!    mid-flight participant removal aborts run (403, 0 Bot bubbles).
//! 6. Hub restart persistence & recovery: completed runs stay deduplicated after restart (`deduplicated: true`,
//!    0 upstream calls, 1 Bot bubble); in-flight runs left by abrupt restart reconcile to
//!    `HUB_RESTART_INTERRUPTED` (`retryable: true`) and recover cleanly on explicit retry.

use axum::extract::State as AxumState;
use axum::http::{header, StatusCode};
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::connector_dedup::{
    ConnectorRunDedupMode, ConnectorRunSlotKey, MAX_CONNECTOR_RUN_ATTEMPTS,
};
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{BotRouteTuple, ConnectorRunDedupState, PersistedConnectorRunDedupEntry};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::EncryptedFileStorageBackend;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r714_{}", random_hex(8))),
    ]
}

mod tempfile_dir {
    use botark_hub::crypto::random_hex;
    use std::path::{Path, PathBuf};

    pub struct TempDir(PathBuf);
    impl TempDir {
        pub fn new(prefix: &str) -> Self {
            let p = std::env::temp_dir().join(format!("botark-{}-{}", prefix, random_hex(6)));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
        pub fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[derive(Clone)]
struct RecordedReq {
    _body: Value,
}

#[derive(Clone)]
struct StubResponse {
    status: StatusCode,
    text: String,
}

#[derive(Clone)]
struct GeminiStubState {
    requests: Arc<Mutex<Vec<RecordedReq>>>,
    responder: Arc<dyn Fn(&Value, usize) -> StubResponse + Send + Sync>,
    delay_ms: Arc<Mutex<u64>>,
    barrier: Option<(Arc<Semaphore>, Arc<Semaphore>)>,
}

async fn start_gemini_stub(
    responder: impl Fn(&Value, usize) -> StubResponse + Send + Sync + 'static,
    delay_ms: u64,
    barrier: Option<(Arc<Semaphore>, Arc<Semaphore>)>,
) -> (
    String,
    Arc<Mutex<Vec<RecordedReq>>>,
    Arc<Mutex<u64>>,
    tokio::task::JoinHandle<()>,
) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let delay_arc = Arc::new(Mutex::new(delay_ms));
    let st = GeminiStubState {
        requests: requests.clone(),
        responder: Arc::new(responder),
        delay_ms: delay_arc.clone(),
        barrier,
    };

    async fn handle_stream(
        AxumState(st): AxumState<GeminiStubState>,
        Json(body): Json<Value>,
    ) -> impl IntoResponse {
        let idx = {
            let mut guard = st.requests.lock().unwrap();
            let i = guard.len();
            guard.push(RecordedReq {
                _body: body.clone(),
            });
            i
        };
        if let Some((ref entered, ref release)) = st.barrier {
            entered.add_permits(1);
            let _ = release.acquire().await;
        }
        let d = *st.delay_ms.lock().unwrap();
        if d > 0 {
            tokio::time::sleep(Duration::from_millis(d)).await;
        }
        let resp = (st.responder)(&body, idx);
        if resp.status != StatusCode::OK {
            return (
                resp.status,
                [(header::CONTENT_TYPE, "application/json")],
                json!({ "error": { "message": resp.text } }).to_string(),
            );
        }
        let sse = format!(
            "data: {}\n\n",
            json!({
                "candidates": [{
                    "content": { "parts": [{ "text": resp.text }] },
                    "finishReason": "STOP"
                }]
            })
        );
        (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/event-stream")],
            sse,
        )
    }

    let app = Router::new()
        .route("/models/{*rest}", post(handle_stream))
        .route("/v1beta/models/{*rest}", post(handle_stream))
        .with_state(st);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), requests, delay_arc, handle)
}

async fn start_hub_at(
    dir_path: &Path,
    master_key: &str,
    hub_id: &str,
) -> (String, Arc<HubEngine>, tokio::task::JoinHandle<()>) {
    let storage =
        Arc::new(EncryptedFileStorageBackend::new(dir_path, master_key, hub_id).unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = HubEngine::new(
        HubConfig {
            allowed_origins: vec![format!("http://{}", addr)],
            hub_id: hub_id.to_string(),
            bootstrap_token: "bootstrap_rhea714_secret_123456".into(),
            master_key_base64url: master_key.to_string(),
            allow_loopback_connectors: true,
            allow_synthetic_relay: true,
            require_replay_headers: true,
            ..HubConfig::default()
        },
        storage,
    )
    .unwrap();

    let _ = hub.ensure_user(
        "main",
        "Main#Pass123",
        Some("Main Owner"),
        Some("default"),
        Some("acct_main"),
        Some("usr_main"),
        Some("owner"),
    );
    let _ = hub.ensure_user(
        "observer",
        "Obs#Pass123",
        Some("Group Observer"),
        Some("default"),
        Some("acct_observer"),
        Some("usr_observer"),
        Some("member"),
    );
    let _ = hub.ensure_user(
        "peer1",
        "Peer1#Pass123",
        Some("Workspace Peer 1"),
        Some("default"),
        Some("acct_peer1"),
        Some("usr_peer1"),
        Some("member"),
    );
    let _ = hub.ensure_user(
        "peer2",
        "Peer2#Pass123",
        Some("Workspace Peer 2"),
        Some("default"),
        Some("acct_peer2"),
        Some("usr_peer2"),
        Some("member"),
    );
    let _ = hub.ensure_user(
        "isolated",
        "Iso#Pass123",
        Some("Isolated User"),
        Some("default"),
        Some("acct_iso"),
        Some("usr_iso"),
        Some("member"),
    );

    let app = build_router(AppState {
        hub: hub.clone(),
        delegation: DelegationEngine::new(),
    });
    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (format!("http://{}", addr), hub, handle)
}

async fn login_with_device(
    client: &reqwest::Client,
    base: &str,
    u: &str,
    p: &str,
    device_name: &str,
) -> (String, String) {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req
        .json(&json!({
            "username": u,
            "password": p,
            "deviceName": device_name,
            "platform": "web"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let v: Value = resp.json().await.unwrap();
    let token = v["accessToken"].as_str().unwrap().to_string();
    let device_id = v["device"]["deviceId"].as_str().unwrap().to_string();
    (token, device_id)
}

async fn login(client: &reqwest::Client, base: &str, u: &str, p: &str) -> String {
    login_with_device(client, base, u, p, &format!("{}-dev", u))
        .await
        .0
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> (u16, Value) {
    let mut req = client
        .post(url)
        .header("Authorization", format!("Bearer {}", token));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.json(&body).send().await.unwrap();
    let status = resp.status().as_u16();
    let v: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    (status, v)
}

async fn delete_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let mut req = client
        .delete(url)
        .header("Authorization", format!("Bearer {}", token));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status().as_u16();
    let v: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    (status, v)
}

async fn get_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let resp = client
        .get(url)
        .header("Authorization", format!("Bearer {}", token))
        .send()
        .await
        .unwrap();
    let status = resp.status().as_u16();
    let v: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    (status, v)
}

async fn enroll_gemini(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    bot_id: &str,
    alias: &str,
    endpoint: &str,
) -> String {
    let (st, v) = post_json(
        client,
        &format!("{}/api/hub/v1/connectors", base),
        token,
        json!({
            "providerId": "gemini",
            "botId": bot_id,
            "alias": alias,
            "secret": { "apiKey": format!("AIzaSySyntheticTestKey_{}", bot_id) },
            "config": {
                "model": "gemini-2.5-flash",
                "baseUrl": endpoint
            }
        }),
    )
    .await;
    assert!(st == 200 || st == 201, "enroll failed: {} {}", st, v);
    v["connector"]["connectorId"].as_str().unwrap().to_string()
}

fn extract_last_prompt_text(body: &Value) -> String {
    body["contents"]
        .as_array()
        .and_then(|arr| arr.last())
        .and_then(|c| c["parts"].as_array())
        .map(|parts| {
            parts
                .iter()
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

// ============================================================================
// 1. Concurrent Race + Sequential Replay + Dual `@A @B` Independence
// ============================================================================

#[tokio::test]
async fn rhea_714_concurrent_race_sequential_replay_and_dual_at_independence() {
    let dir = tempfile_dir::TempDir::new("rhea714-race");
    let master = generate_master_key_base64url();
    let hub_id = "hub-rhea714-race";
    let (base, _hub, _srv) = start_hub_at(dir.path(), &master, hub_id).await;
    let client = reqwest::Client::new();
    let tok_main = login(&client, &base, "main", "Main#Pass123").await;

    let (ep_a, reqs_a, _delay_a, _ha) = start_gemini_stub(
        |body, _| {
            let text = extract_last_prompt_text(body);
            if text.contains("846") {
                StubResponse {
                    status: StatusCode::OK,
                    text: "已收到好友 B 的结果：47×18 = 846。".to_string(),
                }
            } else if text.contains("23×17") {
                StubResponse {
                    status: StatusCode::OK,
                    text: "Gemini A 独立回答：23×17 = 391。".to_string(),
                }
            } else {
                StubResponse {
                    status: StatusCode::OK,
                    text: "后台运行中尚未收到".to_string(),
                }
            }
        },
        0,
        None,
    )
    .await;

    let (ep_b, reqs_b, delay_b, _hb) = start_gemini_stub(
        |body, _| {
            let text = extract_last_prompt_text(body);
            if text.contains("47×18") || text.contains("47") {
                StubResponse {
                    status: StatusCode::OK,
                    text: "B 实算结果：846".to_string(),
                }
            } else if text.contains("26×19") {
                StubResponse {
                    status: StatusCode::OK,
                    text: "Gemini B 独立回答：26×19 = 494。".to_string(),
                }
            } else {
                StubResponse {
                    status: StatusCode::OK,
                    text: "B 收到".to_string(),
                }
            }
        },
        180,
        None,
    )
    .await;

    let _conn_a = enroll_gemini(&client, &base, &tok_main, "gemini-a", "Gemini A", &ep_a).await;
    let _conn_b = enroll_gemini(&client, &base, &tok_main, "gemini-b", "Gemini B", &ep_b).await;

    let route_a = BotRouteTuple {
        hub_id: hub_id.into(),
        provider_id: "gemini".into(),
        account_id: "acct_main".into(),
        bot_id: "gemini-a".into(),
    };
    let route_b = BotRouteTuple {
        hub_id: hub_id.into(),
        provider_id: "gemini".into(),
        account_id: "acct_main".into(),
        bot_id: "gemini-b".into(),
    };

    let (st_g, group_res) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_main,
        json!({
            "kind": "group",
            "title": "RHEA-714 QA Group",
            "groupMode": "manual",
            "participants": [
                {
                    "participantId": route_a.route_key(),
                    "kind": "bot",
                    "displayName": "Gemini A",
                    "role": "member",
                    "route": route_a
                },
                {
                    "participantId": route_b.route_key(),
                    "kind": "bot",
                    "displayName": "Gemini B",
                    "role": "member",
                    "route": route_b
                }
            ]
        }),
    )
    .await;
    assert_eq!(st_g, 201);
    let group_id = group_res["data"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();

    // ----- T1: Real concurrent race (3 simultaneous requests, same sourceMessageId, different random requestIds) -----
    let (_, m1) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": "请 Gemini A 现在去找好友 Gemini B 协作，问他 47×18 等于多少" }),
    )
    .await;
    let m1_id = m1["data"]["messageId"].as_str().unwrap().to_string();

    let url = format!("{}/api/hub/v1/connector-runs", base);
    let make_body = |rid: &str| {
        json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "requestId": rid,
            "messageId": m1_id,
            "prompt": "请 Gemini A 现在去找好友 Gemini B 协作，问他 47×18 等于多少"
        })
    };

    let ((st1, r1), (st2, r2), (st3, r3)) = tokio::join!(
        post_json(&client, &url, &tok_main, make_body("run_conc_random_1")),
        post_json(&client, &url, &tok_main, make_body("run_conc_random_2")),
        post_json(&client, &url, &tok_main, make_body("run_conc_random_3")),
    );
    assert_eq!(st1, 202, "r1={}", r1);
    assert_eq!(st2, 202, "r2={}", r2);
    assert_eq!(st3, 202, "r3={}", r3);

    let msg_id_1 = r1["messageId"].as_str().unwrap().to_string();
    assert_eq!(r2["messageId"].as_str().unwrap(), msg_id_1);
    assert_eq!(r3["messageId"].as_str().unwrap(), msg_id_1);
    assert_eq!(
        r1["autonomousFriendCollaboration"]["collabRunId"],
        r2["autonomousFriendCollaboration"]["collabRunId"]
    );
    assert_eq!(
        r1["autonomousFriendCollaboration"]["collabRunId"],
        r3["autonomousFriendCollaboration"]["collabRunId"]
    );

    let dedup_true_count = [&r1, &r2, &r3]
        .iter()
        .filter(|r| r["deduplicated"] == Value::Bool(true))
        .count();
    let dedup_false_count = [&r1, &r2, &r3]
        .iter()
        .filter(|r| r["deduplicated"] == Value::Bool(false))
        .count();
    assert_eq!(dedup_false_count, 1, "exactly 1 leader must execute");
    assert_eq!(dedup_true_count, 2, "both concurrent followers must be deduplicated");
    for r in [&r1, &r2, &r3] {
        if r["deduplicated"] == Value::Bool(true) {
            assert_eq!(
                r["autonomousFriendCollaboration"]["deduplicated"],
                Value::Bool(true)
            );
        }
        assert!(
            r["finalText"].as_str().unwrap().contains("846"),
            "all coalesced responses must carry final 846 synthesis, got: {}",
            r["finalText"]
        );
    }

    assert_eq!(
        reqs_b.lock().unwrap().len(),
        1,
        "target Bot B upstream MUST be invoked exactly once"
    );
    assert_eq!(
        reqs_a.lock().unwrap().len(),
        1,
        "caller Bot A upstream MUST be invoked exactly once (no second interim call)"
    );

    // Snapshot MUST contain 1 human message + EXACTLY 1 Bot A message (no double bubble!)
    let (_, snap1) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base, group_id),
        &tok_main,
    )
    .await;
    let msgs1 = snap1["messages"].as_array().unwrap();
    let human_msgs: Vec<&Value> = msgs1.iter().filter(|m| m["authorKind"] == "human").collect();
    let bot_a_msgs: Vec<&Value> = msgs1
        .iter()
        .filter(|m| m["authorKind"] == "bot" && m["authorRoute"]["botId"] == "gemini-a")
        .collect();
    assert_eq!(human_msgs.len(), 1, "human message must NEVER be hidden");
    assert_eq!(
        bot_a_msgs.len(),
        1,
        "concurrent race MUST persist EXACTLY 1 Bot A bubble, found {}: {:?}",
        bot_a_msgs.len(),
        bot_a_msgs
    );
    assert_eq!(bot_a_msgs[0]["messageId"], msg_id_1);
    assert!(bot_a_msgs[0]["text"].as_str().unwrap().contains("846"));
    assert!(
        !bot_a_msgs[0]["text"]
            .as_str()
            .unwrap()
            .contains("后台运行中尚未收到")
    );

    // ----- T2: Sequential replay with new random requestId -> deduplicated, 0 upstream calls, still 1 bubble -----
    let (st_seq, r_seq) = post_json(
        &client,
        &url,
        &tok_main,
        make_body("run_seq_random_after_complete"),
    )
    .await;
    assert_eq!(st_seq, 202);
    assert_eq!(r_seq["messageId"].as_str().unwrap(), msg_id_1);
    assert_eq!(r_seq["deduplicated"], Value::Bool(true));
    assert_eq!(
        r_seq["autonomousFriendCollaboration"]["deduplicated"],
        Value::Bool(true)
    );
    assert_eq!(reqs_a.lock().unwrap().len(), 1);
    assert_eq!(reqs_b.lock().unwrap().len(), 1);

    let (_, snap2) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base, group_id),
        &tok_main,
    )
    .await;
    let bot_a_msgs_after = snap2["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["authorKind"] == "bot" && m["authorRoute"]["botId"] == "gemini-a")
        .count();
    assert_eq!(bot_a_msgs_after, 1);

    // ----- T3: Dual `@A @B` same `sourceMessageId` concurrent independence -----
    *delay_b.lock().unwrap() = 0;
    let (_, m_dual) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": "@Gemini A 请只回答你的问题：23×17 等于多少？ @Gemini B 请只回答你的问题：26×19 等于多少？" }),
    )
    .await;
    let m_dual_id = m_dual["data"]["messageId"].as_str().unwrap().to_string();

    let dual_a = json!({
        "action": "execute",
        "providerId": "gemini",
        "accountId": "acct_main",
        "botId": "gemini-a",
        "conversationId": group_id,
        "requestId": "run_dual_a_1",
        "messageId": m_dual_id,
        "prompt": "@Gemini A 请只回答你的问题：23×17 等于多少？ @Gemini B 请只回答你的问题：26×19 等于多少？"
    });
    let dual_b = json!({
        "action": "execute",
        "providerId": "gemini",
        "accountId": "acct_main",
        "botId": "gemini-b",
        "conversationId": group_id,
        "requestId": "run_dual_b_1",
        "messageId": m_dual_id,
        "prompt": "@Gemini A 请只回答你的问题：23×17 等于多少？ @Gemini B 请只回答你的问题：26×19 等于多少？"
    });

    let ((st_da, res_da), (st_db, res_db)) = tokio::join!(
        post_json(&client, &url, &tok_main, dual_a),
        post_json(&client, &url, &tok_main, dual_b),
    );
    assert_eq!(st_da, 202);
    assert_eq!(st_db, 202);
    assert_eq!(res_da["deduplicated"], Value::Bool(false));
    assert_eq!(res_db["deduplicated"], Value::Bool(false));
    assert_ne!(res_da["messageId"], res_db["messageId"]);
    assert!(res_da["finalText"].as_str().unwrap().contains("391"));
    assert!(!res_da["finalText"].as_str().unwrap().contains("494"));
    assert!(res_db["finalText"].as_str().unwrap().contains("494"));
    assert!(!res_db["finalText"].as_str().unwrap().contains("391"));

    // Replaying dual message for A and B separately deduplicates each to its own unique bubble
    let (st_da_rep, res_da_rep) = post_json(
        &client,
        &url,
        &tok_main,
        json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "requestId": "run_dual_a_replay",
            "messageId": m_dual_id,
            "prompt": "@Gemini A 请只回答你的问题：23×17 等于多少？ @Gemini B 请只回答你的问题：26×19 等于多少？"
        }),
    )
    .await;
    assert_eq!(st_da_rep, 202);
    assert_eq!(res_da_rep["deduplicated"], Value::Bool(true));
    assert_eq!(res_da_rep["messageId"], res_da["messageId"]);

    let (_, snap_dual) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base, group_id),
        &tok_main,
    )
    .await;
    let msgs_dual = snap_dual["messages"].as_array().unwrap();
    // 2 human messages (m1 + m_dual) + 2 Bot A bubbles (m1 + m_dual) + 1 Bot B bubble (m_dual) = 5 total
    assert_eq!(
        msgs_dual.iter().filter(|m| m["authorKind"] == "human").count(),
        2
    );
    assert_eq!(
        msgs_dual
            .iter()
            .filter(|m| m["authorKind"] == "bot" && m["authorRoute"]["botId"] == "gemini-a")
            .count(),
        2
    );
    assert_eq!(
        msgs_dual
            .iter()
            .filter(|m| m["authorKind"] == "bot" && m["authorRoute"]["botId"] == "gemini-b")
            .count(),
        1
    );
}

// ============================================================================
// 2. Failure / In-Flight Cancel / Explicit Retry & Max Retries Guard
// ============================================================================

#[tokio::test]
async fn rhea_714_failure_cancel_explicit_retry_and_max_retries_guard() {
    let dir = tempfile_dir::TempDir::new("rhea714-retry");
    let master = generate_master_key_base64url();
    let hub_id = "hub-rhea714-retry";
    let (base, _hub, _srv) = start_hub_at(dir.path(), &master, hub_id).await;
    let client = reqwest::Client::new();
    let tok_main = login(&client, &base, "main", "Main#Pass123").await;

    // Stub 1: fails on first call (502), succeeds thereafter
    let fail_once_counter = Arc::new(AtomicUsize::new(0));
    let fail_once_clone = fail_once_counter.clone();
    let (ep_flaky, reqs_flaky, _, _hf) = start_gemini_stub(
        move |_, _| {
            let n = fail_once_clone.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                StubResponse {
                    status: StatusCode::BAD_GATEWAY,
                    text: "synthetic upstream 502 failure".to_string(),
                }
            } else {
                StubResponse {
                    status: StatusCode::OK,
                    text: "RETRY_SUCCEEDED_714".to_string(),
                }
            }
        },
        80,
        None,
    )
    .await;

    // Stub 2: barrier-controlled for in-flight cancel test
    let entered = Arc::new(Semaphore::new(0));
    let release = Arc::new(Semaphore::new(0));
    let (ep_cancel, reqs_cancel, _, _hc) = start_gemini_stub(
        |_, _| StubResponse {
            status: StatusCode::OK,
            text: "CANCEL_RETRY_SUCCEEDED_714".to_string(),
        },
        0,
        Some((entered.clone(), release.clone())),
    )
    .await;

    // Stub 3: always fails (502) to verify MAX_CONNECTOR_RUN_ATTEMPTS ceiling
    let (ep_always_fail, reqs_always_fail, _, _haf) = start_gemini_stub(
        |_, _| StubResponse {
            status: StatusCode::BAD_GATEWAY,
            text: "persistent upstream failure".to_string(),
        },
        0,
        None,
    )
    .await;

    let _conn_flaky = enroll_gemini(&client, &base, &tok_main, "bot-flaky", "Bot Flaky", &ep_flaky).await;
    let _conn_cancel = enroll_gemini(&client, &base, &tok_main, "bot-cancel", "Bot Cancel", &ep_cancel).await;
    let _conn_fail = enroll_gemini(&client, &base, &tok_main, "bot-fail", "Bot Fail", &ep_always_fail).await;

    let (_, conv_res) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_main,
        json!({ "kind": "dm", "title": "RHEA-714 Retry DM" }),
    )
    .await;
    let conv_id = conv_res["data"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();
    let url = format!("{}/api/hub/v1/connector-runs", base);

    // ----- T4a: Concurrent failure -> 1 upstream call, 0 Bot bubbles -> explicit retry succeeds -> 1 Bot bubble -----
    let (_, m_fail) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id),
        &tok_main,
        json!({ "text": "Trigger flaky bot" }),
    )
    .await;
    let m_fail_id = m_fail["data"]["messageId"].as_str().unwrap().to_string();

    let ((st_f1, _), (st_f2, _)) = tokio::join!(
        post_json(
            &client,
            &url,
            &tok_main,
            json!({
                "action": "execute",
                "providerId": "gemini",
                "accountId": "acct_main",
                "botId": "bot-flaky",
                "conversationId": conv_id,
                "requestId": "req_fail_1",
                "messageId": m_fail_id,
                "prompt": "Trigger flaky bot"
            }),
        ),
        post_json(
            &client,
            &url,
            &tok_main,
            json!({
                "action": "execute",
                "providerId": "gemini",
                "accountId": "acct_main",
                "botId": "bot-flaky",
                "conversationId": conv_id,
                "requestId": "req_fail_2",
                "messageId": m_fail_id,
                "prompt": "Trigger flaky bot"
            }),
        ),
    );
    assert!(st_f1 >= 500, "expected upstream failure, got {}", st_f1);
    assert!(st_f2 >= 500, "coalesced follower must also see failure, got {}", st_f2);
    assert_eq!(
        reqs_flaky.lock().unwrap().len(),
        1,
        "concurrent failure must still invoke upstream AT MOST ONCE"
    );

    let (_, snap_after_fail) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base, conv_id),
        &tok_main,
    )
    .await;
    assert_eq!(
        snap_after_fail["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["authorKind"] == "bot")
            .count(),
        0,
        "failed attempt must persist 0 Bot bubbles"
    );

    // Explicit retry with retryIdempotencyKey succeeds
    let (st_ret, ret_body) = post_json(
        &client,
        &url,
        &tok_main,
        json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "bot-flaky",
            "conversationId": conv_id,
            "requestId": "req_retry_ok_1",
            "messageId": m_fail_id,
            "retry": true,
            "retryIdempotencyKey": "retry_flaky_key_1",
            "prompt": "Trigger flaky bot"
        }),
    )
    .await;
    assert_eq!(st_ret, 202, "explicit retry must succeed: {}", ret_body);
    assert_eq!(ret_body["deduplicated"], Value::Bool(false));
    assert_eq!(ret_body["finalText"], "RETRY_SUCCEEDED_714");
    let ok_msg_id = ret_body["messageId"].as_str().unwrap().to_string();
    assert_eq!(reqs_flaky.lock().unwrap().len(), 2);

    // Replay same retryIdempotencyKey, default (no retry key), AND a second retry key -> ALL deduplicate to ok_msg_id!
    for (rid, extra) in [
        ("req_replay_same_retry", json!({ "retryIdempotencyKey": "retry_flaky_key_1" })),
        ("req_replay_default_after_retry", json!({})),
        ("req_replay_second_retry_after_ok", json!({ "retry": true, "retryIdempotencyKey": "retry_flaky_key_2" })),
    ] {
        let mut body = json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "bot-flaky",
            "conversationId": conv_id,
            "requestId": rid,
            "messageId": m_fail_id,
            "prompt": "Trigger flaky bot"
        });
        for (k, v) in extra.as_object().unwrap() {
            body[k] = v.clone();
        }
        let (st_dup, dup_body) = post_json(&client, &url, &tok_main, body).await;
        assert_eq!(st_dup, 202);
        assert_eq!(dup_body["deduplicated"], Value::Bool(true));
        assert_eq!(dup_body["messageId"], ok_msg_id);
    }
    assert_eq!(
        reqs_flaky.lock().unwrap().len(),
        2,
        "no further upstream calls after retry succeeded"
    );

    // ----- T4b: In-flight cancel (via coalesced follower requestId!) + explicit retry -----
    let (_, m_cancel) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id),
        &tok_main,
        json!({ "text": "Trigger cancellable bot" }),
    )
    .await;
    let m_cancel_id = m_cancel["data"]["messageId"].as_str().unwrap().to_string();

    let c_leader = client.clone();
    let u_leader = url.clone();
    let t_leader = tok_main.clone();
    let cid_l = conv_id.clone();
    let mid_l = m_cancel_id.clone();
    let h_leader = tokio::spawn(async move {
        post_json(
            &c_leader,
            &u_leader,
            &t_leader,
            json!({
                "action": "execute",
                "providerId": "gemini",
                "accountId": "acct_main",
                "botId": "bot-cancel",
                "conversationId": cid_l,
                "requestId": "req_cancel_leader",
                "messageId": mid_l,
                "prompt": "Trigger cancellable bot"
            }),
        )
        .await
    });

    // Wait until leader enters upstream barrier
    let p = tokio::time::timeout(Duration::from_secs(3), entered.acquire())
        .await
        .expect("leader should reach upstream barrier")
        .unwrap();
    p.forget();

    // Launch concurrent follower while leader is blocked in-flight
    let c_follower = client.clone();
    let u_follower = url.clone();
    let t_follower = tok_main.clone();
    let cid_f = conv_id.clone();
    let mid_f = m_cancel_id.clone();
    let h_follower = tokio::spawn(async move {
        post_json(
            &c_follower,
            &u_follower,
            &t_follower,
            json!({
                "action": "execute",
                "providerId": "gemini",
                "accountId": "acct_main",
                "botId": "bot-cancel",
                "conversationId": cid_f,
                "requestId": "req_cancel_follower",
                "messageId": mid_f,
                "prompt": "Trigger cancellable bot"
            }),
        )
        .await
    });

    // Allow follower to attach onto the in-flight singleflight slot
    tokio::time::sleep(Duration::from_millis(60)).await;

    // Cancel using the FOLLOWER's requestId (must resolve alias and abort the unique leader!)
    let (st_can, can_body) = post_json(
        &client,
        &url,
        &tok_main,
        json!({
            "action": "cancel",
            "requestId": "req_cancel_follower"
        }),
    )
    .await;
    assert_eq!(st_can, 202, "cancel response={}", can_body);
    assert_eq!(can_body["cancelled"], Value::Bool(true));

    let (st_l, body_l) = h_leader.await.unwrap();
    let (st_f, body_f) = h_follower.await.unwrap();
    assert_eq!(st_l, 200, "leader must report cancelled: {}", body_l);
    assert_eq!(body_l["cancelled"], Value::Bool(true));
    assert_eq!(st_f, 200, "follower must report cancelled: {}", body_f);
    assert_eq!(body_f["cancelled"], Value::Bool(true));
    assert_eq!(reqs_cancel.lock().unwrap().len(), 1);

    // Zero Bot Cancel bubbles persisted
    let (_, snap_can) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base, conv_id),
        &tok_main,
    )
    .await;
    assert_eq!(
        snap_can["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["authorKind"] == "bot" && m["authorRoute"]["botId"] == "bot-cancel")
            .count(),
        0
    );

    // Explicit retry after cancel succeeds with exactly 1 Bot bubble!
    release.add_permits(4);
    let (st_can_retry, can_retry_body) = post_json(
        &client,
        &url,
        &tok_main,
        json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "bot-cancel",
            "conversationId": conv_id,
            "requestId": "req_cancel_retry_ok",
            "messageId": m_cancel_id,
            "retry": true,
            "retryIdempotencyKey": "retry_after_cancel_714",
            "prompt": "Trigger cancellable bot"
        }),
    )
    .await;
    assert_eq!(st_can_retry, 202, "retry after cancel must succeed: {}", can_retry_body);
    assert_eq!(can_retry_body["finalText"], "CANCEL_RETRY_SUCCEEDED_714");

    // ----- T4c: Max retries ceiling (MAX_CONNECTOR_RUN_ATTEMPTS) -----
    let (_, m_max) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id),
        &tok_main,
        json!({ "text": "Always fail bot" }),
    )
    .await;
    let m_max_id = m_max["data"]["messageId"].as_str().unwrap().to_string();

    for i in 1..=MAX_CONNECTOR_RUN_ATTEMPTS {
        let (st_e, _) = post_json(
            &client,
            &url,
            &tok_main,
            json!({
                "action": "execute",
                "providerId": "gemini",
                "accountId": "acct_main",
                "botId": "bot-fail",
                "conversationId": conv_id,
                "requestId": format!("req_max_fail_{}", i),
                "messageId": m_max_id,
                "retry": i > 1,
                "retryIdempotencyKey": format!("retry_max_{}", i),
                "prompt": "Always fail bot"
            }),
        )
        .await;
        assert!(st_e >= 500, "attempt {} expected upstream error, got {}", i, st_e);
    }
    assert_eq!(
        reqs_always_fail.lock().unwrap().len(),
        MAX_CONNECTOR_RUN_ATTEMPTS as usize
    );

    // Attempt beyond max ceiling must be rejected 429 MAX_RETRIES_EXCEEDED without calling upstream
    let (st_cap, cap_body) = post_json(
        &client,
        &url,
        &tok_main,
        json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "bot-fail",
            "conversationId": conv_id,
            "requestId": "req_max_fail_over",
            "messageId": m_max_id,
            "retry": true,
            "retryIdempotencyKey": "retry_max_over",
            "prompt": "Always fail bot"
        }),
    )
    .await;
    assert_eq!(st_cap, 429, "expected 429 MAX_RETRIES_EXCEEDED: {}", cap_body);
    assert_eq!(cap_body["code"], "MAX_RETRIES_EXCEEDED");
    assert_eq!(
        reqs_always_fail.lock().unwrap().len(),
        MAX_CONNECTOR_RUN_ATTEMPTS as usize
    );
}

// ============================================================================
// 3. Security Negatives: Cross-Account / Isolated / Observer / Mid-Flight Revocation
// ============================================================================

#[tokio::test]
async fn rhea_714_security_isolation_and_mid_flight_revocation() {
    let dir = tempfile_dir::TempDir::new("rhea714-sec");
    let master = generate_master_key_base64url();
    let hub_id = "hub-rhea714-sec";
    let (base, _hub, _srv) = start_hub_at(dir.path(), &master, hub_id).await;
    let client = reqwest::Client::new();

    let (tok_d1, _dev1_id) =
        login_with_device(&client, &base, "main", "Main#Pass123", "main-dev-1").await;
    let (tok_d2, dev2_id) =
        login_with_device(&client, &base, "main", "Main#Pass123", "main-dev-2").await;
    let tok_obs = login(&client, &base, "observer", "Obs#Pass123").await;
    let tok_p2 = login(&client, &base, "peer2", "Peer2#Pass123").await;
    let tok_iso = login(&client, &base, "isolated", "Iso#Pass123").await;

    let (ep_fast, reqs_fast, _, _hf) = start_gemini_stub(
        |_, _| StubResponse {
            status: StatusCode::OK,
            text: "CONFIDENTIAL_MAIN_REPLY_714".to_string(),
        },
        0,
        None,
    )
    .await;

    let entered_conn = Arc::new(Semaphore::new(0));
    let release_conn = Arc::new(Semaphore::new(0));
    let (ep_rev_conn, _, _, _hrc) = start_gemini_stub(
        |_, _| StubResponse {
            status: StatusCode::OK,
            text: "REVOKED_CONNECTOR_MUST_NOT_WRITE".to_string(),
        },
        0,
        Some((entered_conn.clone(), release_conn.clone())),
    )
    .await;

    let entered_dev = Arc::new(Semaphore::new(0));
    let release_dev = Arc::new(Semaphore::new(0));
    let (ep_rev_dev, _, _, _hrd) = start_gemini_stub(
        |_, _| StubResponse {
            status: StatusCode::OK,
            text: "LEADER_D1_OK_FOLLOWER_D2_REVOKED".to_string(),
        },
        0,
        Some((entered_dev.clone(), release_dev.clone())),
    )
    .await;

    let _conn_fast = enroll_gemini(&client, &base, &tok_d1, "bot-fast", "Bot Fast", &ep_fast).await;
    let conn_rev = enroll_gemini(&client, &base, &tok_d1, "bot-rev-conn", "Bot Rev Conn", &ep_rev_conn).await;
    let _conn_dev = enroll_gemini(&client, &base, &tok_d1, "bot-rev-dev", "Bot Rev Dev", &ep_rev_dev).await;

    let (_, group_res) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_d1,
        json!({
            "kind": "group",
            "title": "RHEA-714 Security Group",
            "groupMode": "manual",
            "participants": [
                {
                    "participantId": "usr_observer",
                    "kind": "human",
                    "displayName": "Group Observer",
                    "role": "observer"
                }
            ]
        }),
    )
    .await;
    let group_id = group_res["data"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();
    let url = format!("{}/api/hub/v1/connector-runs", base);

    // ----- T5a: Completed run for usr_main MUST NEVER be readable/hittable by isolated/non-member/observer -----
    let (_, m_sec) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_d1,
        json!({ "text": "Sensitive secret discussion" }),
    )
    .await;
    let m_sec_id = m_sec["data"]["messageId"].as_str().unwrap().to_string();

    let (st_ok, ok_body) = post_json(
        &client,
        &url,
        &tok_d1,
        json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "bot-fast",
            "conversationId": group_id,
            "requestId": "req_sec_owner_1",
            "messageId": m_sec_id,
            "prompt": "Sensitive secret discussion"
        }),
    )
    .await;
    assert_eq!(st_ok, 202);
    assert_eq!(ok_body["finalText"], "CONFIDENTIAL_MAIN_REPLY_714");

    for (label, tok) in [
        ("isolated", &tok_iso),
        ("non-member peer2", &tok_p2),
        ("observer", &tok_obs),
    ] {
        let (st_atk, atk_body) = post_json(
            &client,
            &url,
            tok,
            json!({
                "action": "execute",
                "providerId": "gemini",
                "accountId": "acct_main",
                "botId": "bot-fast",
                "conversationId": group_id,
                "requestId": format!("req_atk_{}", random_hex(4)),
                "messageId": m_sec_id,
                "prompt": "Sensitive secret discussion"
            }),
        )
        .await;
        assert_eq!(
            st_atk, 403,
            "{} must receive strict 403, got {} body={}",
            label, st_atk, atk_body
        );
        assert!(
            !atk_body.to_string().contains("CONFIDENTIAL_MAIN_REPLY_714"),
            "{} must never leak cached reply",
            label
        );
    }
    assert_eq!(reqs_fast.lock().unwrap().len(), 1);

    // ----- T5b: Mid-flight connector revocation aborts Leader & coalesced Follower -> 403, 0 Bot bubbles -----
    let (_, m_rc) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_d1,
        json!({ "text": "Run before connector revoke" }),
    )
    .await;
    let m_rc_id = m_rc["data"]["messageId"].as_str().unwrap().to_string();

    let h_rc1 = {
        let c = client.clone();
        let u = url.clone();
        let t = tok_d1.clone();
        let gid = group_id.clone();
        let mid = m_rc_id.clone();
        tokio::spawn(async move {
            post_json(
                &c,
                &u,
                &t,
                json!({
                    "action": "execute",
                    "providerId": "gemini",
                    "accountId": "acct_main",
                    "botId": "bot-rev-conn",
                    "conversationId": gid,
                    "requestId": "req_rc_leader",
                    "messageId": mid,
                    "prompt": "Run before connector revoke"
                }),
            )
            .await
        })
    };

    let p = tokio::time::timeout(Duration::from_secs(3), entered_conn.acquire())
        .await
        .expect("connector revoke leader should enter barrier")
        .unwrap();
    p.forget();

    let h_rc2 = {
        let c = client.clone();
        let u = url.clone();
        let t = tok_d1.clone();
        let gid = group_id.clone();
        let mid = m_rc_id.clone();
        tokio::spawn(async move {
            post_json(
                &c,
                &u,
                &t,
                json!({
                    "action": "execute",
                    "providerId": "gemini",
                    "accountId": "acct_main",
                    "botId": "bot-rev-conn",
                    "conversationId": gid,
                    "requestId": "req_rc_follower",
                    "messageId": mid,
                    "prompt": "Run before connector revoke"
                }),
            )
            .await
        })
    };
    tokio::time::sleep(Duration::from_millis(60)).await;

    let (st_del, _) = delete_json(
        &client,
        &format!("{}/api/hub/v1/connectors/{}", base, conn_rev),
        &tok_d1,
    )
    .await;
    assert_eq!(st_del, 200);
    release_conn.add_permits(2);

    let (st_rc1, body_rc1) = h_rc1.await.unwrap();
    let (st_rc2, body_rc2) = h_rc2.await.unwrap();
    assert_eq!(st_rc1, 403, "leader must fail 403 on mid-flight revoke: {}", body_rc1);
    assert_eq!(st_rc2, 403, "coalesced follower must fail 403 on mid-flight revoke: {}", body_rc2);

    let (_, snap_rc) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base, group_id),
        &tok_d1,
    )
    .await;
    assert_eq!(
        snap_rc["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["authorRoute"]["botId"] == "bot-rev-conn")
            .count(),
        0,
        "revoked connector run must persist ZERO Bot messages"
    );

    // ----- T5c: Mid-flight follower device revocation -> Leader D1 succeeds, revoked Follower D2 gets 403 -----
    let (_, m_rd) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_d1,
        json!({ "text": "Run across two devices" }),
    )
    .await;
    let m_rd_id = m_rd["data"]["messageId"].as_str().unwrap().to_string();

    let h_d1 = {
        let c = client.clone();
        let u = url.clone();
        let t = tok_d1.clone();
        let gid = group_id.clone();
        let mid = m_rd_id.clone();
        tokio::spawn(async move {
            post_json(
                &c,
                &u,
                &t,
                json!({
                    "action": "execute",
                    "providerId": "gemini",
                    "accountId": "acct_main",
                    "botId": "bot-rev-dev",
                    "conversationId": gid,
                    "requestId": "req_d1_leader",
                    "messageId": mid,
                    "prompt": "Run across two devices"
                }),
            )
            .await
        })
    };

    let p2 = tokio::time::timeout(Duration::from_secs(3), entered_dev.acquire())
        .await
        .expect("d1 leader should enter barrier")
        .unwrap();
    p2.forget();

    let h_d2 = {
        let c = client.clone();
        let u = url.clone();
        let t = tok_d2.clone();
        let gid = group_id.clone();
        let mid = m_rd_id.clone();
        tokio::spawn(async move {
            post_json(
                &c,
                &u,
                &t,
                json!({
                    "action": "execute",
                    "providerId": "gemini",
                    "accountId": "acct_main",
                    "botId": "bot-rev-dev",
                    "conversationId": gid,
                    "requestId": "req_d2_follower",
                    "messageId": mid,
                    "prompt": "Run across two devices"
                }),
            )
            .await
        })
    };
    tokio::time::sleep(Duration::from_millis(60)).await;

    // Revoke follower device D2 while D1 is still executing
    let (st_rev_d2, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/auth/devices/{}/revoke", base, dev2_id),
        &tok_d1,
        json!({}),
    )
    .await;
    assert_eq!(st_rev_d2, 200);
    release_dev.add_permits(2);

    let (st_d1, body_d1) = h_d1.await.unwrap();
    let (st_d2, body_d2) = h_d2.await.unwrap();
    assert_eq!(st_d1, 202, "active leader device D1 should complete: {}", body_d1);
    assert!(
        st_d2 == 401 || st_d2 == 403,
        "revoked follower device D2 MUST be rejected 401/403 before receiving cached/coalesced reply: status={} body={}",
        st_d2,
        body_d2
    );
    assert!(!body_d2.to_string().contains("LEADER_D1_OK_FOLLOWER_D2_REVOKED"));

    // Also verify mid-flight participant removal aborts in-flight run (403, 0 Bot bubbles)
    let entered_rm = Arc::new(Semaphore::new(0));
    let release_rm = Arc::new(Semaphore::new(0));
    let (ep_rev_rm, _, _, _hrm) = start_gemini_stub(
        |_, _| StubResponse {
            status: StatusCode::OK,
            text: "REMOVED_PARTICIPANT_MUST_NOT_WRITE".to_string(),
        },
        0,
        Some((entered_rm.clone(), release_rm.clone())),
    )
    .await;
    let tok_p1 = login(&client, &base, "peer1", "Peer1#Pass123").await;
    let (st_ws, ws_body) = post_json(
        &client,
        &format!("{}/api/hub/v1/workspaces", base),
        &tok_d1,
        json!({ "name": "RHEA-714 Shared Workspace", "activate": true, "accountAlias": "Main" }),
    )
    .await;
    assert_eq!(st_ws, 201, "create workspace failed: {}", ws_body);
    let ws_id = ws_body["workspace"]["workspaceId"].as_str().unwrap();
    let (st_inv, inv_body) = post_json(
        &client,
        &format!("{}/api/hub/v1/workspaces/{}/invites", base, ws_id),
        &tok_d1,
        json!({ "singleUseCode": true }),
    )
    .await;
    assert_eq!(st_inv, 201, "invite failed: {}", inv_body);
    let (st_acc, acc_body) = post_json(
        &client,
        &format!(
            "{}/api/hub/v1/workspaces/invites/{}/accept",
            base,
            inv_body["invite"]["inviteId"].as_str().unwrap()
        ),
        &tok_p1,
        json!({
            "inviteCode": inv_body["inviteCode"].as_str().unwrap(),
            "activate": true,
            "accountAlias": "Peer1"
        }),
    )
    .await;
    assert_eq!(st_acc, 200, "accept failed: {}", acc_body);
    let _conn_p1 =
        enroll_gemini(&client, &base, &tok_p1, "bot-p1-rm", "Bot P1 Rm", &ep_rev_rm).await;

    let (st_add_p1, add_p1_body) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/participants", base, group_id),
        &tok_d1,
        json!({
            "participantId": "usr_peer1",
            "kind": "human",
            "displayName": "Workspace Peer 1",
            "accountId": "acct_peer1",
            "role": "member"
        }),
    )
    .await;
    assert!(
        st_add_p1 == 200 || st_add_p1 == 201,
        "add participant failed: {} {}",
        st_add_p1,
        add_p1_body
    );

    let (st_m_rm, m_rm) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_p1,
        json!({ "text": "Peer1 run before removal" }),
    )
    .await;
    assert_eq!(st_m_rm, 201, "peer1 post message failed: {}", m_rm);
    let m_rm_id = m_rm["data"]["messageId"].as_str().unwrap().to_string();

    let h_rm = {
        let c = client.clone();
        let u = url.clone();
        let t = tok_p1.clone();
        let gid = group_id.clone();
        let mid = m_rm_id.clone();
        tokio::spawn(async move {
            post_json(
                &c,
                &u,
                &t,
                json!({
                    "action": "execute",
                    "providerId": "gemini",
                    "accountId": "acct_peer1",
                    "botId": "bot-p1-rm",
                    "conversationId": gid,
                    "requestId": "req_p1_rm_leader",
                    "messageId": mid,
                    "prompt": "Peer1 run before removal"
                }),
            )
            .await
        })
    };
    let p_rm = tokio::time::timeout(Duration::from_secs(3), entered_rm.acquire())
        .await
        .expect("peer1 run should enter barrier")
        .unwrap();
    p_rm.forget();

    // Group owner removes usr_peer1 mid-flight!
    let (st_kick, _) = delete_json(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/participants/usr_peer1",
            base, group_id
        ),
        &tok_d1,
    )
    .await;
    assert_eq!(st_kick, 200);
    release_rm.add_permits(2);

    let (st_rm_res, body_rm_res) = h_rm.await.unwrap();
    assert_eq!(
        st_rm_res, 403,
        "removed participant run MUST fail 403 mid-flight: {}",
        body_rm_res
    );
    let (_, snap_rm) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base, group_id),
        &tok_d1,
    )
    .await;
    assert_eq!(
        snap_rm["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["authorRoute"]["botId"] == "bot-p1-rm")
            .count(),
        0,
        "removed participant run must persist ZERO Bot bubbles"
    );
}

// ============================================================================
// 4. Hub Restart Persistence & Interrupted Recovery (`HUB_RESTART_INTERRUPTED`)
// ============================================================================

#[tokio::test]
async fn rhea_714_hub_restart_dedup_persistence_and_interrupted_retry_recovery() {
    let dir = tempfile_dir::TempDir::new("rhea714-restart");
    let master = generate_master_key_base64url();
    let hub_id = "hub-rhea714-restart";
    let client = reqwest::Client::new();

    let (ep_a, reqs_a, _, _ha) = start_gemini_stub(
        |body, _| {
            let text = extract_last_prompt_text(body);
            if text.contains("interrupted-turn") {
                StubResponse {
                    status: StatusCode::OK,
                    text: "RECOVERED_AFTER_RESTART_714".to_string(),
                }
            } else {
                StubResponse {
                    status: StatusCode::OK,
                    text: "PERSISTED_BEFORE_RESTART_714".to_string(),
                }
            }
        },
        0,
        None,
    )
    .await;

    // ----- Phase 1: Boot Hub #1, complete M_PERSIST, and simulate an abrupt in-flight crash for M_CRASH -----
    let (base1, hub1, srv1) = start_hub_at(dir.path(), &master, hub_id).await;
    let tok1 = login(&client, &base1, "main", "Main#Pass123").await;
    let conn_id = enroll_gemini(&client, &base1, &tok1, "bot-persist", "Bot Persist", &ep_a).await;

    let (_, conv_res) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base1),
        &tok1,
        json!({ "kind": "dm", "title": "RHEA-714 Restart DM" }),
    )
    .await;
    let conv_id = conv_res["data"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();

    let (_, m_persist) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base1, conv_id),
        &tok1,
        json!({ "text": "completed-before-restart" }),
    )
    .await;
    let m_persist_id = m_persist["data"]["messageId"].as_str().unwrap().to_string();

    let (st1, r1) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base1),
        &tok1,
        json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "bot-persist",
            "conversationId": conv_id,
            "requestId": "req_before_restart_1",
            "messageId": m_persist_id,
            "prompt": "completed-before-restart"
        }),
    )
    .await;
    assert_eq!(st1, 202);
    let persisted_msg_id = r1["messageId"].as_str().unwrap().to_string();
    assert_eq!(reqs_a.lock().unwrap().len(), 1);

    // Post M_CRASH and inject a persisted InFlight entry to simulate abrupt process crash mid-flight
    let (_, m_crash) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base1, conv_id),
        &tok1,
        json!({ "text": "interrupted-turn" }),
    )
    .await;
    let m_crash_id = m_crash["data"]["messageId"].as_str().unwrap().to_string();

    let caller_route_key = BotRouteTuple {
        hub_id: hub_id.into(),
        provider_id: "gemini".into(),
        account_id: "acct_main".into(),
        bot_id: "bot-persist".into(),
    }
    .route_key();
    let crash_slot = ConnectorRunSlotKey::new(
        "default",
        "acct_main",
        "usr_main",
        &conv_id,
        &m_crash_id,
        &caller_route_key,
        "interrupted-turn",
        ConnectorRunDedupMode::Default,
    );
    let now = now_ms();
    {
        let mut inner = hub1.inner.write().unwrap();
        inner.event_log.connector_run_dedup_ledger.insert(
            crash_slot.dedup_key.clone(),
            PersistedConnectorRunDedupEntry {
                dedup_key: crash_slot.dedup_key.clone(),
                base_event_key: crash_slot.base_event_key.clone(),
                tenant_id: "default".into(),
                account_id: "acct_main".into(),
                actor_id: "usr_main".into(),
                conversation_id: conv_id.clone(),
                source_message_id: m_crash_id.clone(),
                caller_route_key: caller_route_key.clone(),
                retry_attempt_scope: "default".into(),
                prompt_sha256: crash_slot.prompt_sha256.clone(),
                state: ConnectorRunDedupState::InFlight,
                request_id: "req_crashed_inflight".into(),
                connector_id: conn_id.clone(),
                attempt_count: 1,
                message_id: None,
                chunk_id: None,
                final_text: None,
                response_payload: None,
                error_code: None,
                error_message: None,
                error_status: None,
                retryable: false,
                created_at_ms: now,
                updated_at_ms: now,
                completed_at_ms: None,
                expires_at_ms: now + 60_000,
            },
        );
        hub1.storage.save_event_log(&inner.event_log).unwrap();
    }

    // Shut down Hub #1
    srv1.abort();
    drop(hub1);

    // ----- Phase 2: Boot Hub #2 from the SAME encrypted storage -----
    let (base2, hub2, _srv2) = start_hub_at(dir.path(), &master, hub_id).await;
    let tok2 = login(&client, &base2, "main", "Main#Pass123").await;

    // Verify startup reconciliation converted M_CRASH from InFlight -> Failed(HUB_RESTART_INTERRUPTED, retryable=true)
    {
        let inner = hub2.inner.read().unwrap();
        let rec = inner
            .event_log
            .connector_run_dedup_ledger
            .get(&crash_slot.dedup_key)
            .expect("reconciled crash entry must exist");
        assert_eq!(rec.state, ConnectorRunDedupState::Failed);
        assert_eq!(rec.error_code.as_deref(), Some("HUB_RESTART_INTERRUPTED"));
        assert!(rec.retryable);
    }

    // T6a: Replay M_PERSIST with brand-new random requestId after restart -> deduplicated: true, 0 upstream calls, 1 bubble!
    let (st_after, r_after) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base2),
        &tok2,
        json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "bot-persist",
            "conversationId": conv_id,
            "requestId": "req_after_restart_random_99",
            "messageId": m_persist_id,
            "prompt": "completed-before-restart"
        }),
    )
    .await;
    assert_eq!(st_after, 202, "post-restart replay failed: {}", r_after);
    assert_eq!(r_after["deduplicated"], Value::Bool(true));
    assert_eq!(r_after["messageId"], persisted_msg_id);
    assert_eq!(r_after["finalText"], "PERSISTED_BEFORE_RESTART_714");
    assert_eq!(
        reqs_a.lock().unwrap().len(),
        1,
        "post-restart replay MUST invoke upstream 0 additional times"
    );

    // T6b: Explicit retry of M_CRASH (HUB_RESTART_INTERRUPTED) succeeds and deduplicates subsequent replays!
    let (st_rec, r_rec) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base2),
        &tok2,
        json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "bot-persist",
            "conversationId": conv_id,
            "requestId": "req_retry_crash_1",
            "messageId": m_crash_id,
            "retry": true,
            "retryIdempotencyKey": "retry_crash_recovery_1",
            "prompt": "interrupted-turn"
        }),
    )
    .await;
    assert_eq!(st_rec, 202, "explicit retry after HUB_RESTART_INTERRUPTED must succeed: {}", r_rec);
    assert_eq!(r_rec["deduplicated"], Value::Bool(false));
    assert_eq!(r_rec["finalText"], "RECOVERED_AFTER_RESTART_714");
    let recovered_msg_id = r_rec["messageId"].as_str().unwrap().to_string();
    assert_eq!(reqs_a.lock().unwrap().len(), 2);

    // Subsequent default replay of M_CRASH deduplicates cleanly to recovered_msg_id
    let (st_rec_dup, r_rec_dup) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base2),
        &tok2,
        json!({
            "action": "execute",
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "bot-persist",
            "conversationId": conv_id,
            "requestId": "req_retry_crash_dup",
            "messageId": m_crash_id,
            "prompt": "interrupted-turn"
        }),
    )
    .await;
    assert_eq!(st_rec_dup, 202);
    assert_eq!(r_rec_dup["deduplicated"], Value::Bool(true));
    assert_eq!(r_rec_dup["messageId"], recovered_msg_id);
    assert_eq!(reqs_a.lock().unwrap().len(), 2);

    // Final snapshot has 2 human messages + EXACTLY 2 Bot messages (1 for m_persist + 1 for m_crash)
    let (_, snap_end) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base2, conv_id),
        &tok2,
    )
    .await;
    let msgs_end = snap_end["messages"].as_array().unwrap();
    assert_eq!(msgs_end.iter().filter(|m| m["authorKind"] == "human").count(), 2);
    assert_eq!(msgs_end.iter().filter(|m| m["authorKind"] == "bot").count(), 2);
}
