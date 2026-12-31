use axum::body::Body;
use axum::extract::Json;
use axum::http::StatusCode as AxumStatus;
use axum::response::Response as AxumResponse;
use axum::routing::post;
use axum::Router;
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::export::MAX_EXPORT_UTF8_BYTES;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::{EncryptedFileStorageBackend, InMemoryStorageBackend, StorageBackend};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message as TungMsg;

async fn spawn_hub_with_storage(
    storage: Arc<dyn StorageBackend>,
    master_key: String,
    allow_loopback_connectors: bool,
) -> (String, Arc<HubEngine>, tokio::task::JoinHandle<()>) {
    let cfg = HubConfig {
        hub_id: "hub-rhea698-test".into(),
        bootstrap_token: "bootstrap-rhea698-secret-token-12345".into(),
        master_key_base64url: master_key,
        build_commit: "rhea698sha".into(),
        require_replay_headers: true,
        allow_loopback_connectors,
        pre_auth_max_requests: 5000,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, storage).unwrap();
    let _ = hub.seed_synthetic_lab_fixtures(
        "alice",
        "SynthPass!Alice1234",
        "default",
        "usr_alice",
        "acct_alice",
        "Alice",
    );
    let _ = hub.create_user(
        "bob",
        "SynthPass!Bob1234",
        Some("Bob"),
        Some("default"),
        Some("acct_bob"),
        Some("usr_bob"),
        Some("user"),
    );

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

async fn spawn_test_hub(
    allow_loopback_connectors: bool,
) -> (String, Arc<HubEngine>, tokio::task::JoinHandle<()>) {
    spawn_hub_with_storage(
        Arc::new(InMemoryStorageBackend::new()),
        generate_master_key_base64url(),
        allow_loopback_connectors,
    )
    .await
}

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("nonce_{}", random_hex(8))),
    ]
}

async fn login(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    device_name: &str,
) -> Value {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req
        .json(&json!({
            "username": username,
            "password": password,
            "deviceName": device_name,
            "platform": "web"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    resp.json().await.unwrap()
}

async fn post_authed(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> reqwest::Response {
    let mut req = client.post(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    req.json(&body).send().await.unwrap()
}

async fn patch_authed(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> reqwest::Response {
    let mut req = client.patch(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    req.json(&body).send().await.unwrap()
}

async fn delete_authed(client: &reqwest::Client, url: &str, token: &str) -> reqwest::Response {
    let mut req = client.delete(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    req.send().await.unwrap()
}

/// Spawns a synthetic Hermes-compatible mock upstream supporting:
/// - Configurable reply text per call
/// - Optional mid-stream disconnect right after emitting `accepted` SSE frame with `sessionId`
/// - Recording received `session_id` / `x-botark-session-id` headers for assertions
async fn spawn_mock_hermes(
    mode: Arc<Mutex<String>>,
    observed_sessions: Arc<Mutex<Vec<Option<String>>>>,
    call_counter: Arc<AtomicUsize>,
    delay_ms: u64,
) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new().route(
        "/v1/chat/completions",
        post({
            let mode = Arc::clone(&mode);
            let observed_sessions = Arc::clone(&observed_sessions);
            let call_counter = Arc::clone(&call_counter);
            move |headers: axum::http::HeaderMap, Json(body): Json<Value>| {
                let mode = Arc::clone(&mode);
                let observed_sessions = Arc::clone(&observed_sessions);
                let call_counter = Arc::clone(&call_counter);
                async move {
                    let count = call_counter.fetch_add(1, Ordering::SeqCst) + 1;
                    let sid = body
                        .get("session_id")
                        .or_else(|| body.get("sessionId"))
                        .and_then(|v| v.as_str())
                        .map(String::from)
                        .or_else(|| {
                            headers
                                .get("x-botark-session-id")
                                .and_then(|h| h.to_str().ok())
                                .map(String::from)
                        });
                    observed_sessions.lock().unwrap().push(sid);
                    if delay_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                    }
                    let current_mode = mode.lock().unwrap().clone();
                    if current_mode == "drop_after_accepted" {
                        let (tx, rx) = tokio::sync::mpsc::channel::<
                            Result<Vec<u8>, std::io::Error>,
                        >(2);
                        tokio::spawn(async move {
                            let _ = tx
                                .send(Ok(
                                    b"data: {\"type\":\"accepted\",\"sessionId\":\"hermes_early_sess_42\"}\n\n"
                                        .to_vec(),
                                ))
                                .await;
                            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                            let _ = tx
                                .send(Err(std::io::Error::new(
                                    std::io::ErrorKind::ConnectionReset,
                                    "simulated mid-stream disconnect",
                                )))
                                .await;
                        });
                        let stream = futures_util::stream::unfold(rx, |mut rx| async move {
                            rx.recv().await.map(|item| (item, rx))
                        });
                        return AxumResponse::builder()
                            .status(AxumStatus::OK)
                            .header("content-type", "text/event-stream")
                            .body(Body::from_stream(stream))
                            .unwrap();
                    }
                    let reply_text = if current_mode == "tool_continuation" {
                        format!("Need another step [TOOL] run #{}", count)
                    } else {
                        format!("Synthetic Hermes reply #{}", count)
                    };
                    let payload = json!({
                        "sessionId": "hermes_early_sess_42",
                        "choices": [{ "message": { "role": "assistant", "content": reply_text } }]
                    });
                    AxumResponse::builder()
                        .status(AxumStatus::OK)
                        .header("content-type", "application/json")
                        .body(Body::from(payload.to_string()))
                        .unwrap()
                }
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), handle)
}

async fn enroll_hermes_bot(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    gateway_url: &str,
    bot_id: &str,
    alias: &str,
) -> Value {
    let resp = post_authed(
        client,
        &format!("{}/api/hub/v1/connectors", base),
        token,
        json!({
            "providerId": "hermes",
            "botId": bot_id,
            "alias": alias,
            "config": {
                "gatewayUrl": gateway_url,
                "model": "hermes-synth"
            },
            "secret": {
                "token": "synth-hermes-gw-token-0001"
            }
        }),
    )
    .await;
    assert_eq!(
        resp.status(),
        201,
        "enroll hermes failed: {}",
        resp.text().await.unwrap()
    );
    resp.json().await.unwrap()
}

#[tokio::test]
async fn group_relay_caps_ws_pause_continue_and_anti_forging_concurrency() {
    let (base, _hub, _hub_h) = spawn_test_hub(true).await;
    let mode = Arc::new(Mutex::new("normal".to_string()));
    let observed = Arc::new(Mutex::new(Vec::new()));
    let calls = Arc::new(AtomicUsize::new(0));
    let (mock_url, _mock_h) = spawn_mock_hermes(
        Arc::clone(&mode),
        Arc::clone(&observed),
        Arc::clone(&calls),
        30,
    )
    .await;

    let client = reqwest::Client::new();
    let alice = login(&client, &base, "alice", "SynthPass!Alice1234", "Alice Web").await;
    let bob = login(&client, &base, "bob", "SynthPass!Bob1234", "Bob Web").await;
    let token_a = alice["accessToken"].as_str().unwrap().to_string();
    let token_b = bob["accessToken"].as_str().unwrap().to_string();

    let bot_a = enroll_hermes_bot(&client, &base, &token_a, &mock_url, "bot-a", "Bot A").await;
    let bot_b = enroll_hermes_bot(&client, &base, &token_a, &mock_url, "bot-b", "Bot B").await;
    let bot_c = enroll_hermes_bot(&client, &base, &token_a, &mock_url, "bot-c", "Bot C").await;
    let conn_a = bot_a["connector"]["id"].as_str().unwrap().to_string();
    let conn_b = bot_b["connector"]["id"].as_str().unwrap().to_string();
    let conn_c = bot_c["connector"]["id"].as_str().unwrap().to_string();

    let route_a = json!({"hubId": "hub-rhea698-test", "providerId": "hermes", "accountId": "acct_alice", "botId": "bot-a"});
    let route_b = json!({"hubId": "hub-rhea698-test", "providerId": "hermes", "accountId": "acct_alice", "botId": "bot-b"});
    let route_c = json!({"hubId": "hub-rhea698-test", "providerId": "hermes", "accountId": "acct_alice", "botId": "bot-c"});
    let rk_a = "hub-rhea698-test::hermes::acct_alice::bot-a";
    let rk_b = "hub-rhea698-test::hermes::acct_alice::bot-b";

    // Create group room with strict caps: maxRelayHops=2, maxRevisitsPerMember=2, allowRelayReturn=false
    let conv_resp = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &token_a,
        json!({
            "kind": "group",
            "title": "Relay Caps Room",
            "groupMode": "auto",
            "maxTurns": 10,
            "maxRelayHops": 2,
            "maxRevisitsPerMember": 2,
            "allowRelayReturn": false,
            "participants": [
                { "participantId": rk_a, "kind": "bot", "role": "member", "displayName": "Bot A", "platformId": "hermes", "accountId": "acct_alice", "route": route_a },
                { "participantId": rk_b, "kind": "bot", "role": "member", "displayName": "Bot B", "platformId": "hermes", "accountId": "acct_alice", "route": route_b },
                { "participantId": "hub-rhea698-test::hermes::acct_alice::bot-c", "kind": "bot", "role": "member", "displayName": "Bot C", "platformId": "hermes", "accountId": "acct_alice", "route": route_c }
            ]
        }),
    )
    .await;
    assert_eq!(conv_resp.status(), 201);
    let conv_json: Value = conv_resp.json().await.unwrap();
    let conv_id = conv_json["data"]["conversationId"].as_str().unwrap().to_string();
    assert_eq!(conv_json["data"]["maxRelayHops"], 2);
    assert_eq!(conv_json["data"]["maxRevisitsPerMember"], 2);
    assert_eq!(conv_json["data"]["allowRelayReturn"], false);

    // Connect Alice WS subscribed to this room to assert real-time `conversation.relay_paused` push
    let ws_url = format!(
        "{}/api/hub/v1/ws?conversationId={}",
        base.replace("http://", "ws://"),
        conv_id
    );
    let mut ws_req = ws_url.into_client_request().unwrap();
    ws_req.headers_mut().insert(
        "Authorization",
        HeaderValue::from_str(&format!("Bearer {}", token_a)).unwrap(),
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    // Drain ws.ready + subscribed
    let _ = ws_stream.next().await;
    let _ = ws_stream.next().await;

    // 1. Human posts initial message
    let hmsg_resp = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id),
        &token_a,
        json!({ "text": "Start architecture review" }),
    )
    .await;
    assert_eq!(hmsg_resp.status(), 201);
    let hmsg: Value = hmsg_resp.json().await.unwrap();
    let hmsg_id = hmsg["data"]["messageId"].as_str().unwrap().to_string();

    // 2. Human triggers Bot A (depth 0)
    let run1 = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_a,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-a",
            "requestId": "req_relay_1",
            "messageId": hmsg_id,
            "prompt": "Start architecture review"
        }),
    )
    .await;
    assert!(run1.status() == 200 || run1.status() == 202);

    // Negative: replaying SAME human messageId for Bot A with a new requestId MUST be rejected!
    let replay_human = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_a,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-a",
            "requestId": "req_relay_1_replay_human",
            "messageId": hmsg_id,
            "prompt": "Replay human message to bypass caps"
        }),
    )
    .await;
    assert_eq!(replay_human.status(), 409);
    let rh_body: Value = replay_human.json().await.unwrap();
    assert_eq!(rh_body["code"], "RELAY_REPLAY_REJECTED");

    // 3. Bot A relays to Bot B (depth 1, invoked_by = Bot A)
    let run2 = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_b,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-b",
            "requestId": "req_relay_2",
            "prompt": "Bot A asks Bot B",
            "relayMeta": {
                "isRelay": true,
                "parentRequestId": "req_relay_1",
                "speakerBotId": rk_a
            }
        }),
    )
    .await;
    assert!(run2.status() == 200 || run2.status() == 202);

    // 4. Bot B attempts ping-pong return to Bot A with FORGED coordinator + depth=0 flags!
    // Server MUST ignore forged flags and pause with `relay-return` + push WS `conversation.relay_paused`!
    let run3_pingpong = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_a,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-a",
            "requestId": "req_relay_3_pingpong",
            "prompt": "Bot B tries to bounce back to Bot A",
            "relayMeta": {
                "isRelay": true,
                "parentRequestId": "req_relay_2",
                "speakerBotId": rk_b,
                "speakerDepth": 0,
                "isCoordinatorReport": true,
                "isToolContinuation": true
            }
        }),
    )
    .await;
    assert_eq!(run3_pingpong.status(), 409);
    let pp_body: Value = run3_pingpong.json().await.unwrap();
    assert_eq!(pp_body["code"], "RELAY_PAUSED");
    assert_eq!(pp_body["details"]["pause"]["reason"], "relay-return");

    // P0 #1 negative test: `isolatedRun: true` MUST NOT bypass RELAY_PAUSED in an `auto` group room!
    let isolated_bypass = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_c,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-c",
            "isolatedRun": true,
            "requestId": "req_isolated_bypass_attempt",
            "prompt": "Try to bypass RELAY_PAUSED with isolatedRun=true"
        }),
    )
    .await;
    assert_eq!(isolated_bypass.status(), 409);
    let ib_body: Value = isolated_bypass.json().await.unwrap();
    assert_eq!(ib_body["code"], "RELAY_PAUSED");

    // Verify WS received `conversation.relay_paused` event
    let mut saw_relay_paused = false;
    for _ in 0..8 {
        if let Ok(Some(Ok(TungMsg::Text(txt)))) =
            tokio::time::timeout(std::time::Duration::from_millis(400), ws_stream.next()).await
        {
            let frame: Value = serde_json::from_str(&txt).unwrap();
            if frame.pointer("/event/type").and_then(|v| v.as_str())
                == Some("conversation.relay_paused")
            {
                assert_eq!(
                    frame.pointer("/event/payload/reason").and_then(|v| v.as_str()),
                    Some("relay-return")
                );
                saw_relay_paused = true;
                break;
            }
        }
    }
    assert!(saw_relay_paused, "expected WS conversation.relay_paused event");

    // Non-member Bob MUST NOT be able to call `POST /relay/continue`
    let bob_continue = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/relay/continue", base, conv_id),
        &token_b,
        json!({}),
    )
    .await;
    assert_eq!(bob_continue.status(), 403);

    // Alice calls `POST /relay/continue` -> resets chain & allows continuation
    let cont_ok = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/relay/continue", base, conv_id),
        &token_a,
        json!({}),
    )
    .await;
    assert_eq!(cont_ok.status(), 200);
    let cont_json: Value = cont_ok.json().await.unwrap();
    assert_eq!(cont_json["relayState"]["hops"], 0);
    assert!(cont_json["relayState"]["paused"].is_null());

    // 5. Configure coordinatorId = Bot A, allowRelayReturn = true, maxRelayHops = 1, maxRevisitsPerMember = 2
    let patch_resp = patch_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}", base, conv_id),
        &token_a,
        json!({
            "coordinatorId": rk_a,
            "maxRelayHops": 1,
            "maxRevisitsPerMember": 2,
            "allowRelayReturn": true
        }),
    )
    .await;
    assert_eq!(patch_resp.status(), 200);

    // Concurrency negative test: fire 5 parallel runs targeting Bot C against maxRevisitsPerMember=2!
    // Server atomic reservation MUST allow at most 2 and reject the other 3 with 409 RELAY_PAUSED!
    let mut futs = Vec::new();
    for i in 0..5 {
        let c = client.clone();
        let u = format!("{}/api/hub/v1/connector-runs", base);
        let tok = token_a.clone();
        let cid = conv_id.clone();
        let connc = conn_c.clone();
        futs.push(tokio::spawn(async move {
            post_authed(
                &c,
                &u,
                &tok,
                json!({
                    "action": "execute",
                    "conversationId": cid,
                    "connectorId": connc,
                    "providerId": "hermes",
                    "accountId": "acct_alice",
                    "botId": "bot-c",
                    "requestId": format!("req_burst_{}", i),
                    "prompt": format!("Concurrent burst {}", i),
                    "relayMeta": { "isRelay": true }
                }),
            )
            .await
            .status()
            .as_u16()
        }));
    }
    let mut ok_count = 0usize;
    let mut paused_count = 0usize;
    for f in futs {
        match f.await.unwrap() {
            200 | 202 => ok_count += 1,
            409 => paused_count += 1,
            other => panic!("unexpected status in concurrency burst: {}", other),
        }
    }
    // With maxRelayHops=1 (first hop advances effective hop to 1) & maxRevisitsPerMember=2,
    // concurrent burst MUST NEVER exceed caps (at most 1 succeeds under maxRelayHops=1)!
    assert!(ok_count <= 1, "concurrency burst exceeded maxRelayHops=1: ok={}", ok_count);
    assert_eq!(ok_count + paused_count, 5);

    // Reset via relay/continue and verify genuine teammate B -> coordinator A report is exempted,
    // while genuine `[TOOL]` same-member continuation is also exempted!
    let _ = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/relay/continue", base, conv_id),
        &token_a,
        json!({}),
    )
    .await;
    *mode.lock().unwrap() = "tool_continuation".to_string();
    let hmsg2: Value = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id),
        &token_a,
        json!({ "text": "Coordinate team" }),
    )
    .await
    .json()
    .await
    .unwrap();
    let hmsg2_id = hmsg2["data"]["messageId"].as_str().unwrap().to_string();

    // Human -> Coordinator A (reply contains `[TOOL]`)
    let coord_start = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_a,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-a",
            "requestId": "req_coord_1",
            "messageId": hmsg2_id,
            "prompt": "Coordinate team"
        }),
    )
    .await;
    assert!(coord_start.status() == 200 || coord_start.status() == 202);

    // Same-member `[TOOL]` continuation for Coordinator A MUST succeed (server verified `[TOOL]`!)
    let cont_tool = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_a,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-a",
            "requestId": "req_coord_tool_cont",
            "prompt": "Continue after tool",
            "relayMeta": {
                "isRelay": true,
                "parentRequestId": "req_coord_1",
                "isToolContinuation": true
            }
        }),
    )
    .await;
    assert!(cont_tool.status() == 200 || cont_tool.status() == 202);

    // Coordinator A delegates to Teammate B (hop = 1, hits maxRelayHops = 1)
    let to_b = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_b,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-b",
            "requestId": "req_to_b",
            "prompt": "Bot B work",
            "relayMeta": {
                "isRelay": true,
                "parentRequestId": "req_coord_tool_cont",
                "speakerBotId": rk_a
            }
        }),
    )
    .await;
    assert!(to_b.status() == 200 || to_b.status() == 202);

    // Teammate B reports back to Coordinator A: MUST succeed despite hops == maxRelayHops == 1!
    let report_to_coord = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_a,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-a",
            "requestId": "req_b_report_coord",
            "prompt": "Report back to coordinator",
            "relayMeta": {
                "isRelay": true,
                "parentRequestId": "req_to_b",
                "isCoordinatorReport": true
            }
        }),
    )
    .await;
    // P1 #5 negative test: invalid coordinatorId on POST /conversations MUST NOT leave orphan conv,
    // and relay-only PATCH MUST enforce expectedConfigVersion (409 VERSION_CONFLICT)!
    let bad_create = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &token_a,
        json!({
            "kind": "group",
            "title": "Orphan Check Room",
            "coordinatorId": "nonexistent_bot_999",
            "participants": []
        }),
    )
    .await;
    assert_eq!(bad_create.status(), 400);
    let previews_after_bad: Value = client
        .get(format!("{}/api/hub/v1/conversations/previews", base))
        .bearer_auth(&token_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let orphan_found = previews_after_bad
        .get("previews")
        .or_else(|| previews_after_bad.get("conversations"))
        .and_then(|v| v.as_array())
        .expect("previews array")
        .iter()
        .any(|c| c["title"] == "Orphan Check Room");
    assert!(!orphan_found, "failed POST /conversations must not leave an orphan conversation");

    let stale_patch = patch_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}", base, conv_id),
        &token_a,
        json!({
            "maxRelayHops": 3,
            "expectedConfigVersion": 999999
        }),
    )
    .await;
    assert_eq!(stale_patch.status(), 409);
    let sp_json: Value = stale_patch.json().await.unwrap();
    assert_eq!(sp_json["code"], "VERSION_CONFLICT");

    // P0 #3 & P1 #4 negative tests:
    // (a) Replaying historical `hmsg_id` from an earlier chain MUST NOT reset depth to 0 or bypass caps!
    // (b) Pinning `parentRequestId` to a `depth == 0` run across multiple bots MUST advance monotonic hops
    //     and hit `maxRelayHops = 1`!
    let _ = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/relay/continue", base, conv_id),
        &token_a,
        json!({}),
    )
    .await;
    let hmsg3: Value = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id),
        &token_a,
        json!({ "text": "Fresh chain for pinning test" }),
    )
    .await
    .json()
    .await
    .unwrap();
    let hmsg3_id = hmsg3["data"]["messageId"].as_str().unwrap().to_string();

    // Depth 0 human -> Bot A (turns=1, hops=0)
    let pin_root = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_a,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-a",
            "requestId": "req_pin_root",
            "messageId": hmsg3_id,
            "prompt": "Pin root"
        }),
    )
    .await;
    assert!(pin_root.status() == 200 || pin_root.status() == 202);

    // Hop 1: pin parentRequestId=req_pin_root -> Bot B (hops becomes 1 == maxRelayHops=1)
    let pin_hop1 = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_b,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-b",
            "requestId": "req_pin_hop1",
            "prompt": "Pin hop 1",
            "relayMeta": { "isRelay": true, "parentRequestId": "req_pin_root" }
        }),
    )
    .await;
    assert!(pin_hop1.status() == 200 || pin_hop1.status() == 202);

    // Attempt to replay old historical `hmsg_id` (from earlier chain!) to bypass `maxRelayHops=1`: MUST PAUSE!
    let hist_replay = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_c,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-c",
            "requestId": "req_hist_human_replay",
            "messageId": hmsg_id,
            "prompt": "Replay old human message to bypass hops"
        }),
    )
    .await;
    assert_eq!(hist_replay.status(), 409);
    let hr_json: Value = hist_replay.json().await.unwrap();
    assert_eq!(hr_json["code"], "RELAY_PAUSED");

    // Attempt to pin `parentRequestId=req_pin_root` again to Bot C: MUST also be paused (already at hops=1)!
    let pin_hop2 = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "connectorId": conn_c,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "bot-c",
            "requestId": "req_pin_hop2",
            "prompt": "Pin hop 2",
            "relayMeta": { "isRelay": true, "parentRequestId": "req_pin_root" }
        }),
    )
    .await;
    assert_eq!(pin_hop2.status(), 409);

    assert!(report_to_coord.status() == 200 || report_to_coord.status() == 202);
}

#[tokio::test]
async fn hermes_early_session_id_persists_on_disconnect_and_enforces_scope_isolation() {
    let (base, hub, _hub_h) = spawn_test_hub(true).await;
    let mode = Arc::new(Mutex::new("drop_after_accepted".to_string()));
    let observed = Arc::new(Mutex::new(Vec::new()));
    let calls = Arc::new(AtomicUsize::new(0));
    let (mock_url, _mock_h) = spawn_mock_hermes(
        Arc::clone(&mode),
        Arc::clone(&observed),
        Arc::clone(&calls),
        0,
    )
    .await;

    let client = reqwest::Client::new();
    let alice = login(&client, &base, "alice", "SynthPass!Alice1234", "Alice Web").await;
    let token_a = alice["accessToken"].as_str().unwrap().to_string();
    let bot = enroll_hermes_bot(&client, &base, &token_a, &mock_url, "hermes-1", "Hermes").await;
    let conn_id = bot["connector"]["id"].as_str().unwrap().to_string();
    let route = json!({"hubId": "hub-rhea698-test", "providerId": "hermes", "accountId": "acct_alice", "botId": "hermes-1"});
    let rk = "hub-rhea698-test::hermes::acct_alice::hermes-1";

    let conv1: Value = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &token_a,
        json!({
            "kind": "dm",
            "title": "Hermes DM 1",
            "participants": [{ "participantId": rk, "kind": "bot", "role": "member", "displayName": "Hermes", "platformId": "hermes", "accountId": "acct_alice", "route": route }]
        }),
    )
    .await
    .json()
    .await
    .unwrap();
    let conv1_id = conv1["data"]["conversationId"].as_str().unwrap().to_string();

    let conv2: Value = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &token_a,
        json!({
            "kind": "dm",
            "title": "Hermes DM 2",
            "participants": [{ "participantId": rk, "kind": "bot", "role": "member", "displayName": "Hermes", "platformId": "hermes", "accountId": "acct_alice", "route": route }]
        }),
    )
    .await
    .json()
    .await
    .unwrap();
    let conv2_id = conv2["data"]["conversationId"].as_str().unwrap().to_string();

    // Run 1: upstream sends SSE `accepted` with `sessionId: "hermes_early_sess_42"` then drops TCP!
    let r1 = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv1_id,
            "connectorId": conn_id,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "hermes-1",
            "prompt": "First turn before stream drop"
        }),
    )
    .await;
    assert_eq!(r1.status(), 502, "mid-stream drop should return 502");

    // Verify `provider_session_id` was persisted early WITH scope binding and `last_processed_seq == 0`!
    {
        let inner = hub.inner.read().unwrap();
        let cursor_key = format!("default::{}::{}", conv1_id, rk);
        let cursor = inner
            .event_log
            .bot_cursors
            .get(&cursor_key)
            .expect("Hermes early session cursor must be persisted even after stream drop");
        assert_eq!(
            cursor.provider_session_id.as_deref(),
            Some("hermes_early_sess_42")
        );
        assert_eq!(cursor.last_processed_seq, 0);
        assert!(cursor.provider_session_scope.is_some());
    }

    // Run 2 in SAME conversation (normal upstream): MUST resume with `hermes_early_sess_42`!
    *mode.lock().unwrap() = "normal".to_string();
    let r2 = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv1_id,
            "connectorId": conn_id,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "hermes-1",
            "prompt": "Second turn resuming session"
        }),
    )
    .await;
    assert!(r2.status() == 200 || r2.status() == 202);

    // Run 3 in DIFFERENT conversation `conv2` (normal Turn 1 -> Turn 2):
    // Turn 1 MUST NOT receive `conv1`'s session, AND normal Turn 2 in `conv2` MUST resume
    // its own Turn-1 session (verifying P0 #2: commit_bot_turn_success preserves provider_session_scope!).
    let r3 = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv2_id,
            "connectorId": conn_id,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "hermes-1",
            "prompt": "Different room isolated session turn 1"
        }),
    )
    .await;
    assert!(r3.status() == 200 || r3.status() == 202);

    let r3_turn2 = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv2_id,
            "connectorId": conn_id,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "hermes-1",
            "prompt": "Different room isolated session turn 2"
        }),
    )
    .await;
    assert!(r3_turn2.status() == 200 || r3_turn2.status() == 202);

    // Run 4 with `isolatedRun: true` in `conv1`: MUST NOT send `conv1`'s session!
    let r4 = post_authed(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &token_a,
        json!({
            "action": "execute",
            "conversationId": conv1_id,
            "connectorId": conn_id,
            "providerId": "hermes",
            "accountId": "acct_alice",
            "botId": "hermes-1",
            "isolatedRun": true,
            "prompt": "Isolated run"
        }),
    )
    .await;
    assert!(r4.status() == 200 || r4.status() == 202);

    let obs = observed.lock().unwrap().clone();
    assert_eq!(obs.len(), 5);
    assert_eq!(obs[0], None); // conv1 turn 1 (before drop) had no prior session
    assert_eq!(obs[1].as_deref(), Some("hermes_early_sess_42")); // conv1 turn 2 resumed after drop!
    assert_eq!(obs[2], None); // conv2 turn 1 did NOT inherit conv1's session!
    assert_eq!(obs[3].as_deref(), Some("hermes_early_sess_42")); // conv2 turn 2 resumed after normal 200 OK turn 1 (P0 #2)!
    assert_eq!(obs[4], None); // isolatedRun did NOT read conv1's session!
}

#[tokio::test]
async fn prompt_templates_crud_secret_block_account_isolation_ws_sync_and_encrypted_restart() {
    let dir = std::env::temp_dir().join(format!("botark-rhea698-tpl-{}", random_hex(6)));
    std::fs::create_dir_all(&dir).unwrap();
    let master_key = generate_master_key_base64url();
    let storage: Arc<dyn StorageBackend> = Arc::new(
        EncryptedFileStorageBackend::new(dir.clone(), &master_key, "hub-rhea698-test").unwrap(),
    );

    let (base, _hub, hub_h) = spawn_hub_with_storage(storage, master_key.clone(), false).await;
    let client = reqwest::Client::new();
    let alice_dev1 = login(&client, &base, "alice", "SynthPass!Alice1234", "Alice Dev 1").await;
    let alice_dev2 = login(&client, &base, "alice", "SynthPass!Alice1234", "Alice Dev 2").await;
    let bob_dev = login(&client, &base, "bob", "SynthPass!Bob1234", "Bob Dev").await;

    let tok_a1 = alice_dev1["accessToken"].as_str().unwrap().to_string();
    let tok_a2 = alice_dev2["accessToken"].as_str().unwrap().to_string();
    let tok_b = bob_dev["accessToken"].as_str().unwrap().to_string();

    // Connect Alice Dev 2 & Bob Dev via WS to verify `<1s` real-time same-account sync & cross-account isolation
    let ws_url = format!("{}/api/hub/v1/ws", base.replace("http://", "ws://"));
    let mut req_a2 = ws_url.clone().into_client_request().unwrap();
    req_a2.headers_mut().insert(
        "Authorization",
        HeaderValue::from_str(&format!("Bearer {}", tok_a2)).unwrap(),
    );
    let (mut ws_a2, _) = tokio_tungstenite::connect_async(req_a2).await.unwrap();
    let _ = ws_a2.next().await; // ws.ready

    let mut req_b = ws_url.into_client_request().unwrap();
    req_b.headers_mut().insert(
        "Authorization",
        HeaderValue::from_str(&format!("Bearer {}", tok_b)).unwrap(),
    );
    let (mut ws_b, _) = tokio_tungstenite::connect_async(req_b).await.unwrap();
    let _ = ws_b.next().await; // ws.ready

    // 1. Secret injection in template MUST be rejected with 422 SECRET_REJECTED
    let secret_resp = post_authed(
        &client,
        &format!("{}/api/hub/v1/prompt-templates", base),
        &tok_a1,
        json!({
            "title": "Leak",
            "trigger": "leak",
            "body": "Use sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890 here"
        }),
    )
    .await;
    assert_eq!(secret_resp.status(), 422);
    let sec_json: Value = secret_resp.json().await.unwrap();
    assert_eq!(sec_json["code"], "SECRET_REJECTED");

    // 2. Valid create by Alice Dev 1 -> Alice Dev 2 receives WS `config.changed` within <1s, Bob receives NOTHING
    let create_resp = post_authed(
        &client,
        &format!("{}/api/hub/v1/prompt-templates", base),
        &tok_a1,
        json!({
            "title": "Architecture Review",
            "trigger": "/ArchReview",
            "category": "Engineering",
            "body": "Review {{component}} for security invariants.\n{{cursor}}"
        }),
    )
    .await;
    assert_eq!(create_resp.status(), 201);
    let created: Value = create_resp.json().await.unwrap();
    let tpl_id = created["template"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["template"]["trigger"], "archreview");

    let ws_frame_a2 = tokio::time::timeout(std::time::Duration::from_millis(800), ws_a2.next())
        .await
        .expect("Alice Dev 2 must receive prompt template config.changed within <1s")
        .unwrap()
        .unwrap();
    let parsed_a2: Value = serde_json::from_str(&ws_frame_a2.into_text().unwrap()).unwrap();
    assert_eq!(
        parsed_a2.pointer("/event/type").and_then(|v| v.as_str()),
        Some("config.changed")
    );
    assert_eq!(
        parsed_a2.pointer("/event/payload/domain").and_then(|v| v.as_str()),
        Some("prompt_templates")
    );

    // Bob MUST receive NO WS event for Alice's template write
    let bob_recv = tokio::time::timeout(std::time::Duration::from_millis(200), ws_b.next()).await;
    assert!(bob_recv.is_err(), "Bob must NOT receive Alice's prompt template WS events");

    // Account isolation: Bob sees 0 templates and gets 404 when attempting PATCH/DELETE on Alice's template
    let bob_list: Value = client
        .get(format!("{}/api/hub/v1/prompt-templates", base))
        .bearer_auth(&tok_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bob_list["templates"].as_array().unwrap().len(), 0);
    assert_eq!(
        patch_authed(
            &client,
            &format!("{}/api/hub/v1/prompt-templates/{}", base, tpl_id),
            &tok_b,
            json!({ "pinned": true }),
        )
        .await
        .status(),
        404
    );
    assert_eq!(
        delete_authed(
            &client,
            &format!("{}/api/hub/v1/prompt-templates/{}", base, tpl_id),
            &tok_b,
        )
        .await
        .status(),
        404
    );

    // 3. Verify encrypted file on disk does NOT contain plaintext template body, and survives restart!
    let raw_disk = std::fs::read_to_string(dir.join("event-log.json")).unwrap();
    assert!(raw_disk.contains("botark-hub-enc-v1"));
    assert!(!raw_disk.contains("Review {{component}} for security invariants"));

    hub_h.abort();
    let storage2: Arc<dyn StorageBackend> = Arc::new(
        EncryptedFileStorageBackend::new(dir.clone(), &master_key, "hub-rhea698-test").unwrap(),
    );
    let (base2, _hub2, _hub_h2) = spawn_hub_with_storage(storage2, master_key, false).await;
    let alice_restarted = login(&client, &base2, "alice", "SynthPass!Alice1234", "Alice After Restart").await;
    let tok_a_after = alice_restarted["accessToken"].as_str().unwrap().to_string();
    let after_list: Value = client
        .get(format!("{}/api/hub/v1/prompt-templates", base2))
        .bearer_auth(&tok_a_after)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_list["templates"].as_array().unwrap().len(), 1);
    assert_eq!(after_list["templates"][0]["id"], tpl_id);

    // 4. Enforce 200-template hard cap per account (already have 1, add 199, 201st fails!)
    for i in 0..199 {
        let r = post_authed(
            &client,
            &format!("{}/api/hub/v1/prompt-templates", base2),
            &tok_a_after,
            json!({
                "title": format!("Template {}", i),
                "body": format!("Prompt body {}", i)
            }),
        )
        .await;
        assert_eq!(r.status(), 201);
    }
    let over_cap = post_authed(
        &client,
        &format!("{}/api/hub/v1/prompt-templates", base2),
        &tok_a_after,
        json!({
            "title": "Template 201",
            "body": "Over limit"
        }),
    )
    .await;
    assert_eq!(over_cap.status(), 400);
    let over_json: Value = over_cap.json().await.unwrap();
    assert_eq!(over_json["code"], "PROMPT_TEMPLATE_LIMIT_EXCEEDED");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn export_acl_redaction_content_disposition_injection_and_2mib_cap() {
    let (base, hub, _hub_h) = spawn_test_hub(false).await;
    let client = reqwest::Client::new();
    let alice = login(&client, &base, "alice", "SynthPass!Alice1234", "Alice Web").await;
    let alice_revoked = login(&client, &base, "alice", "SynthPass!Alice1234", "Alice Old").await;
    let bob = login(&client, &base, "bob", "SynthPass!Bob1234", "Bob Web").await;

    let tok_a = alice["accessToken"].as_str().unwrap().to_string();
    let tok_a_revoked = alice_revoked["accessToken"].as_str().unwrap().to_string();
    let revoked_dev_id = alice_revoked["device"]["deviceId"].as_str().unwrap().to_string();
    let tok_b = bob["accessToken"].as_str().unwrap().to_string();

    // Revoke Alice's second device
    let rev = post_authed(
        &client,
        &format!("{}/api/hub/v1/auth/devices/{}/revoke", base, revoked_dev_id),
        &tok_a,
        json!({}),
    )
    .await;
    assert_eq!(rev.status(), 200);

    // Create conversation with malicious header-injection & path-traversal title!
    let conv: Value = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_a,
        json!({
            "kind": "dm",
            "title": "../../etc/passwd\r\nX-Injected: evil \"quote\" CON"
        }),
    )
    .await
    .json()
    .await
    .unwrap();
    let conv_id = conv["data"]["conversationId"].as_str().unwrap().to_string();

    // Post active message containing inline base64, local path, and raw base64 blob
    let b64_blob = "A".repeat(600);
    let msg_resp = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id),
        &tok_a,
        json!({
            "text": format!("Hello from /Users/alice/secret.txt data:image/png;base64,iVBORw0KGgo= {}", b64_blob)
        }),
    )
    .await;
    assert_eq!(msg_resp.status(), 201);

    // Post another message and physically delete it -> must NOT appear in export
    let del_msg: Value = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id),
        &tok_a,
        json!({ "text": "Deleted secret sentence never export" }),
    )
    .await
    .json()
    .await
    .unwrap();
    let del_id = del_msg["data"]["messageId"].as_str().unwrap().to_string();
    assert_eq!(
        delete_authed(
            &client,
            &format!("{}/api/hub/v1/conversations/{}/messages/{}", base, conv_id, del_id),
            &tok_a,
        )
        .await
        .status(),
        200
    );

    // 1. ACL negative checks: unauth -> 401, revoked device -> 401, non-member Bob -> 403
    assert_eq!(
        client
            .get(format!("{}/api/hub/v1/conversations/{}/export?format=json", base, conv_id))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        client
            .get(format!("{}/api/hub/v1/conversations/{}/export?format=json", base, conv_id))
            .bearer_auth(&tok_a_revoked)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        client
            .get(format!("{}/api/hub/v1/conversations/{}/export?format=json", base, conv_id))
            .bearer_auth(&tok_b)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );

    // 2. Authorized JSON export: verify Content-Disposition sanitization & strict whitelist redaction
    let exp_json_resp = client
        .get(format!("{}/api/hub/v1/conversations/{}/export?format=json", base, conv_id))
        .bearer_auth(&tok_a)
        .send()
        .await
        .unwrap();
    assert_eq!(exp_json_resp.status(), 200);
    let cd = exp_json_resp
        .headers()
        .get("content-disposition")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(!cd.contains('\r') && !cd.contains('\n'));
    assert!(!cd.contains("X-Injected"));
    assert!(!cd.contains(".."));
    assert!(cd.contains(".json"));
    assert_eq!(
        exp_json_resp
            .headers()
            .get("x-export-truncated")
            .unwrap()
            .to_str()
            .unwrap(),
        "false"
    );

    let body_text = exp_json_resp.text().await.unwrap();
    assert!(!body_text.contains("content_slot"));
    assert!(!body_text.contains("currentContentSlotId"));
    assert!(!body_text.contains("authorDeviceId"));
    assert!(!body_text.contains("/Users/alice/secret.txt"));
    assert!(!body_text.contains("data:image/png;base64"));
    assert!(!body_text.contains(&b64_blob));
    assert!(!body_text.contains("Deleted secret sentence never export"));
    assert!(body_text.contains("[local path omitted]"));
    assert!(body_text.contains("[inline file]"));
    assert!(body_text.contains("[base64 data omitted]"));
    let parsed: Value = serde_json::from_str(&body_text).unwrap();
    assert_eq!(parsed["schemaVersion"], 2);
    assert_eq!(parsed["truncated"], false);

    // 3. Hard 2 MiB UTF-8 cap test (inject > 2.3 MiB of multi-byte UTF-8 messages directly in storage)
    let big_conv: Value = post_authed(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_a,
        json!({ "kind": "dm", "title": "CON" }),
    )
    .await
    .json()
    .await
    .unwrap();
    let big_conv_id = big_conv["data"]["conversationId"].as_str().unwrap().to_string();
    let big_chunk = "中".repeat(16_000); // ~48 KiB UTF-8 per message -> 50 messages = ~2.4 MiB
    for i in 0..50 {
        let mut inner = hub.inner.write().unwrap();
        let slot_id = format!("slot_big_{}", i);
        inner
            .content_slots
            .slots
            .insert(slot_id.clone(), format!("msg-{} {}", i, big_chunk));
        let key = format!("default::{}", big_conv_id);
        inner
            .event_log
            .messages_by_conversation
            .entry(key)
            .or_default()
            .push(botark_hub::models::HubMessageRecord {
                tenant_id: "default".into(),
                message_id: format!("msg_big_{}", i),
                conversation_id: big_conv_id.clone(),
                seq: (i + 2) as u64,
                thread_id: None,
                parent_message_id: None,
                reply_to_message_id: None,
                author_id: "usr_alice".into(),
                author_kind: "human".into(),
                author_display_name: Some("Alice".into()),
                author_route: None,
                author_device_id: "dev_secret".into(),
                current_content_slot_id: slot_id,
                version: 1,
                status: "active".into(),
                visibility: botark_hub::models::MessageVisibility::All,
                metadata: Some(json!({ "internalPath": "/root/private" })),
                created_at_ms: 1_700_000_000_000 + i as i64 * 1000,
                updated_at_ms: 1_700_000_000_000 + i as i64 * 1000,
                deleted_at_ms: None,
                deleted_by: None,
                revisions: vec![],
                audit: botark_hub::models::MessageAuditMeta {
                    created_event_id: format!("ev_{}", i),
                    created_by: "usr_alice".into(),
                    created_device_id: "dev_secret".into(),
                    idempotency_key: None,
                    last_event_id: format!("ev_{}", i),
                    content_sha256: "sha".into(),
                    deleted_audit_reason: None,
                },
                external_ref: None,
                attachments: vec![],
                references: vec![],
                consult_intent: None,
            });
    }

    // Both JSON and Markdown MUST stay <= 2 MiB, set `X-Export-Truncated: true`, and stay syntactically valid!
    let big_json_resp = client
        .get(format!("{}/api/hub/v1/conversations/{}/export?format=json", base, big_conv_id))
        .bearer_auth(&tok_a)
        .send()
        .await
        .unwrap();
    assert_eq!(big_json_resp.status(), 200);
    assert_eq!(
        big_json_resp
            .headers()
            .get("x-export-truncated")
            .unwrap()
            .to_str()
            .unwrap(),
        "true"
    );
    let cd_con = big_json_resp
        .headers()
        .get("content-disposition")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(cd_con.contains("filename=\"_CON.json\""));
    let big_json_body = big_json_resp.text().await.unwrap();
    assert!(big_json_body.len() <= MAX_EXPORT_UTF8_BYTES);
    let big_parsed: Value = serde_json::from_str(&big_json_body).expect("truncated 2 MiB JSON must be valid");
    assert_eq!(big_parsed["truncated"], true);
    assert!(big_parsed["omittedMessageCount"].as_u64().unwrap() > 0);

    let big_md_resp = client
        .get(format!("{}/api/hub/v1/conversations/{}/export?format=md", base, big_conv_id))
        .bearer_auth(&tok_a)
        .send()
        .await
        .unwrap();
    assert_eq!(big_md_resp.status(), 200);
    assert_eq!(
        big_md_resp
            .headers()
            .get("x-export-truncated")
            .unwrap()
            .to_str()
            .unwrap(),
        "true"
    );
    let big_md_body = big_md_resp.text().await.unwrap();
    assert!(big_md_body.len() <= MAX_EXPORT_UTF8_BYTES);
    assert!(big_md_body.contains("Export truncated at 2 MiB UTF-8 limit"));
}

#[tokio::test]
async fn capability_negotiation_backward_compat_and_non_authorization_invariant() {
    let (base, _hub, _hub_h) = spawn_test_hub(false).await;
    let client = reqwest::Client::new();

    // 1. Legacy client without `X-Hub-Capabilities`: full backward compat, zero `stats` leak (RHEA-679)
    let legacy_resp = client
        .get(format!("{}/api/hub/v1/health", base))
        .send()
        .await
        .unwrap();
    assert_eq!(legacy_resp.status(), 200);
    let legacy_json: Value = legacy_resp.json().await.unwrap();
    assert!(legacy_json.get("stats").is_none(), "unauthenticated /health MUST NOT expose stats");
    assert!(legacy_json.get("negotiatedCapabilities").is_none());
    let server_caps: Vec<String> = legacy_json["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    for required in [
        "workspace-contacts/1",
        "collab-runs-v1",
        "prompt-templates-v1",
        "export-v1",
        "relay-caps-v1",
        "capability-negotiation-v1",
    ] {
        assert!(server_caps.iter().any(|c| c == required), "missing capability {}", required);
    }

    // 2. Modern client sending `X-Hub-Capabilities` (with unknown/malformed tokens mixed in)
    let modern_resp = client
        .get(format!("{}/api/hub/v1/health", base))
        .header(
            "X-Hub-Capabilities",
            "export-v1, prompt-templates-v1, unknown-future-cap, bad cap!@#, relay-caps-v1",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(modern_resp.status(), 200);
    let echoed = modern_resp
        .headers()
        .get("x-hub-capabilities")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert_eq!(echoed, "prompt-templates-v1,export-v1,relay-caps-v1");
    let modern_json: Value = modern_resp.json().await.unwrap();
    assert!(modern_json.get("stats").is_none());
    assert_eq!(
        modern_json["negotiatedCapabilities"],
        json!(["prompt-templates-v1", "export-v1", "relay-caps-v1"])
    );

    // 3. WS handshake with `X-Hub-Capabilities` header + `client.capabilities` control frame
    let alice = login(&client, &base, "alice", "SynthPass!Alice1234", "Alice WS").await;
    let tok_a = alice["accessToken"].as_str().unwrap().to_string();
    let ws_url = format!("{}/api/hub/v1/ws", base.replace("http://", "ws://"));
    let mut ws_req = ws_url.into_client_request().unwrap();
    ws_req.headers_mut().insert(
        "Authorization",
        HeaderValue::from_str(&format!("Bearer {}", tok_a)).unwrap(),
    );
    ws_req.headers_mut().insert(
        "X-Hub-Capabilities",
        HeaderValue::from_static("collab-runs-v1,export-v1"),
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    let ready_txt = ws_stream.next().await.unwrap().unwrap().into_text().unwrap();
    let ready_json: Value = serde_json::from_str(&ready_txt).unwrap();
    assert_eq!(ready_json["type"], "ws.ready");
    assert_eq!(
        ready_json["negotiatedCapabilities"],
        json!(["collab-runs-v1", "export-v1"])
    );

    // Send `client.capabilities` frame (browser WS path)
    ws_stream
        .send(TungMsg::Text(
            json!({
                "type": "client.capabilities",
                "capabilities": ["prompt-templates-v1", "relay-caps-v1", "admin-spoof"]
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let neg_txt = ws_stream.next().await.unwrap().unwrap().into_text().unwrap();
    let neg_json: Value = serde_json::from_str(&neg_txt).unwrap();
    assert_eq!(neg_json["type"], "capabilities.negotiated");
    assert_eq!(
        neg_json["negotiatedCapabilities"],
        json!(["prompt-templates-v1", "relay-caps-v1"])
    );

    // 4. Security invariant: advertising capabilities NEVER grants authorization!
    for unauth_url in [
        format!("{}/api/hub/v1/stats", base),
        format!("{}/api/hub/v1/prompt-templates", base),
        format!("{}/api/hub/v1/conversations/conv_nonexistent/export?format=json", base),
    ] {
        let resp = client
            .get(&unauth_url)
            .header(
                "X-Hub-Capabilities",
                "workspace-contacts/1,collab-runs-v1,prompt-templates-v1,export-v1,relay-caps-v1,admin,stats",
            )
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            401,
            "capability header MUST NEVER bypass auth on {}",
            unauth_url
        );
    }
}
