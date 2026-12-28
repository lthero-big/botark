//! RHEA-679 Stage 3 Rust-First Integration & Adversarial Security Suite (`NEG-RS-01`–`NEG-RS-08`).
//!
//! Covers:
//! - NEG-RS-01 (P0-RS-1): Cross-account connector execution strictly blocked (`403`, 0 upstream calls, deny audit)
//! - NEG-RS-02 (P0-RS-2): Vault SecretGuard on alias/systemInstruction/role/config.apiKey/conversation.title + atomic no-write
//! - NEG-RS-03: Zero-secret-leak scan across WS/HTTP/health/audit on rename + key rotation; /health builtAt/updatedAt & stats stripped; build-info.json no-store
//! - NEG-RS-04 (P0-RS-3): Half-open WS read-loop immediate termination after device revocation (ignoring Close frame)
//! - NEG-RS-05 (P0-RS-3 + P1-1): shared_workspace -> isolated_account immediate WS kick (`closedStreamCount >= 1`) + default isolated fail-closed
//! - NEG-RS-06 (P1-2): PATCH /conversations/{id} RBAC (non-participant/removed/revoked/cross-account/observer/muted/member), replay 401, Idempotency-Key 409, version conflict 409
//! - NEG-RS-07 (P1-3): 1.5s delayed synthetic upstream — R1 in-flight keeps v1 without re-run, R2 uses v2 on Gemini + Qwen + Doubao + Hermes, R3 revoked in-flight writes 0 messages
//! - NEG-RS-08: Dual-client concurrent updates, offline reconnect `afterConfigSeq` catch-up, persisted friend isolation & bot groups across restart, custom title & historical `authorRoute` preservation, deterministic availability

use axum::extract::State as AxumState;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::{EncryptedFileStorageBackend, InMemoryStorageBackend, StorageBackend};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

const BOOTSTRAP_TOKEN: &str = "bootstrap-rhea679-secret-token-987654";

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r679_{}", random_hex(8))),
    ]
}

fn with_replay(mut rb: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    for (k, v) in replay_headers() {
        rb = rb.header(k, v);
    }
    rb
}

#[derive(Clone, Debug)]
struct CapturedUpstreamReq {
    path: String,
    body: Value,
}

#[derive(Default)]
struct SynthUpstreamState {
    requests: Mutex<Vec<CapturedUpstreamReq>>,
    delay_token: Mutex<Option<(String, u64)>>,
}

async fn start_synth_upstream() -> (String, Arc<SynthUpstreamState>, tokio::task::JoinHandle<()>) {
    let state = Arc::new(SynthUpstreamState::default());

    async fn handle_gemini(
        AxumState(st): AxumState<Arc<SynthUpstreamState>>,
        uri: axum::http::Uri,
        Json(body): Json<Value>,
    ) -> (StatusCode, String) {
        let raw_text = body.to_string();
        let delay = {
            let guard = st.delay_token.lock().unwrap();
            guard
                .as_ref()
                .and_then(|(tok, ms)| if raw_text.contains(tok) { Some(*ms) } else { None })
        };
        st.requests.lock().unwrap().push(CapturedUpstreamReq {
            path: uri.path().to_string(),
            body: body.clone(),
        });
        if let Some(ms) = delay {
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        }
        let model_tag = uri.path().to_string();
        let sse = format!(
            "data: {}\n\n",
            json!({
                "candidates": [{
                    "content": { "role": "model", "parts": [{ "text": format!("synth-gemini-ok:{}", model_tag) }] }
                }]
            })
        );
        (StatusCode::OK, sse)
    }

    async fn handle_openai_compat(
        AxumState(st): AxumState<Arc<SynthUpstreamState>>,
        uri: axum::http::Uri,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        let raw_text = body.to_string();
        let delay = {
            let guard = st.delay_token.lock().unwrap();
            guard
                .as_ref()
                .and_then(|(tok, ms)| if raw_text.contains(tok) { Some(*ms) } else { None })
        };
        st.requests.lock().unwrap().push(CapturedUpstreamReq {
            path: uri.path().to_string(),
            body: body.clone(),
        });
        if let Some(ms) = delay {
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        }
        let model = body
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        (
            StatusCode::OK,
            Json(json!({
                "choices": [{
                    "message": { "role": "assistant", "content": format!("synth-oai-ok:{}", model) }
                }]
            })),
        )
    }

    async fn handle_models() -> (StatusCode, Json<Value>) {
        (
            StatusCode::OK,
            Json(json!({
                "models": [
                    { "name": "models/gemini-2.5-flash", "displayName": "Gemini 2.5 Flash", "supportedGenerationMethods": ["generateContent"] },
                    { "name": "models/gemini-2.5-pro", "displayName": "Gemini 2.5 Pro", "supportedGenerationMethods": ["generateContent"] }
                ]
            })),
        )
    }

    let app = Router::new()
        .route("/v1beta/models", get(handle_models))
        .route("/v1beta/models/{model_action}", post(handle_gemini))
        .route("/v1/chat/completions", post(handle_openai_compat))
        .route("/qwen/chat/completions", post(handle_openai_compat))
        .route("/doubao/chat/completions", post(handle_openai_compat))
        .with_state(Arc::clone(&state));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), state, handle)
}

async fn start_test_hub(
    storage: Arc<dyn StorageBackend>,
    master_key: String,
    web_dist: Option<std::path::PathBuf>,
) -> (String, String, Arc<HubEngine>, tokio::task::JoinHandle<()>) {
    let cfg = HubConfig {
        hub_id: "hub-rhea679-lab".into(),
        bootstrap_token: BOOTSTRAP_TOKEN.into(),
        master_key_base64url: master_key,
        build_commit: "r679sha".into(),
        built_at: "2026-12-27T04:00:00Z".into(),
        updated_at: "2026-12-27T04:30:00Z".into(),
        allow_loopback_connectors: true,
        web_dist_dir: web_dist,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, storage).unwrap();
    let app = build_router(AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (format!("http://{}", addr), format!("ws://{}", addr), hub, handle)
}

async fn register_and_login(
    hub: &HubEngine,
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    account_id: &str,
    device_name: &str,
) -> (String, String, String) {
    // Seed synthetic identities offline. Registration now ignores client-selected accounts.
    hub.create_user(username, password, None, None, Some(account_id), None, None)
        .unwrap();
    login_device(client, base, username, password, device_name).await
}

async fn login_device(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    device_name: &str,
) -> (String, String, String) {
    let resp = with_replay(client.post(format!("{}/api/hub/v1/auth/login", base)))
        .json(&json!({
            "username": username,
            "password": password,
            "deviceName": device_name,
            "platform": "web"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK, "login failed for {}", username);
    let body: Value = resp.json().await.unwrap();
    (
        body["accessToken"].as_str().unwrap().to_string(),
        body["device"]["deviceId"].as_str().unwrap().to_string(),
        body["user"]["userId"].as_str().unwrap().to_string(),
    )
}

async fn open_ws_with_ticket(
    client: &reqwest::Client,
    base: &str,
    ws_base: &str,
    token: &str,
) -> (
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    Value,
) {
    let ticket_resp: Value = with_replay(client.post(format!("{}/api/hub/v1/ws/tickets", base)))
        .bearer_auth(token)
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ticket = ticket_resp["ticket"].as_str().unwrap();
    let mut req = format!("{}/api/hub/v1/ws", ws_base)
        .into_client_request()
        .unwrap();
    req.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        format!("botark-hub-v1, botark-ticket.{}", ticket)
            .parse()
            .unwrap(),
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    let ready = next_ws_json(&mut ws).await;
    assert_eq!(ready["type"], "ws.ready");
    (ws, ready)
}

async fn next_ws_json(
    stream: &mut (impl StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin),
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

async fn wait_for_ws_type(
    stream: &mut (impl StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin),
    expected_type: &str,
) -> Value {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let now = tokio::time::Instant::now();
        assert!(now < deadline, "timed out waiting for WS frame type={}", expected_type);
        let msg = tokio::time::timeout(deadline - now, stream.next())
            .await
            .expect("timed out waiting for WS frame")
            .expect("WS stream ended")
            .expect("WS error");
        if let Message::Text(t) = msg {
            let v: Value = serde_json::from_str(&t).unwrap();
            if v["type"] == expected_type {
                return v;
            }
        }
    }
}

async fn collect_ws_frames(
    stream: &mut (impl StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin),
    wait_ms: u64,
) -> Vec<Value> {
    let mut out = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(wait_ms);
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        match tokio::time::timeout(deadline - now, stream.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(&t) {
                    out.push(v);
                }
            }
            _ => break,
        }
    }
    out
}

#[tokio::test]
async fn neg_rs_01_cross_account_connector_run_strictly_forbidden() {
    let (upstream_url, upstream_st, upstream_handle) = start_synth_upstream().await;
    let storage = Arc::new(InMemoryStorageBackend::new());
    let (base, _ws_base, hub, server_handle) =
        start_test_hub(storage, generate_master_key_base64url(), None).await;
    let client = reqwest::Client::new();

    let (tok_a, _dev_a, _uid_a) = register_and_login(
        &hub,
        &client,
        &base,
        "iso_user_a",
        "SynthPass!A123",
        "acct_a",
        "DevA",
    )
    .await;
    let (tok_b, _dev_b, _uid_b) = register_and_login(
        &hub,
        &client,
        &base,
        "iso_user_b",
        "SynthPass!B123",
        "acct_b",
        "DevB",
    )
    .await;

    // B enrolls a Gemini connector pointing to our synthetic upstream
    let enroll_b: Value = with_replay(client.post(format!("{}/api/hub/v1/connectors", base)))
        .bearer_auth(&tok_b)
        .json(&json!({
            "providerId": "gemini",
            "botId": "bot_b_secret",
            "displayName": "VictimBot",
            "secret": { "apiKey": "synth-victim-key-123456" },
            "config": { "baseUrl": upstream_url, "model": "gemini-2.5-flash" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conn_b_id = enroll_b["connector"]["connectorId"].as_str().unwrap();

    // A creates its own DM conversation
    let conv_a: Value = with_replay(client.post(format!("{}/api/hub/v1/conversations", base)))
        .bearer_auth(&tok_a)
        .json(&json!({
            "kind": "dm",
            "title": "A Private DM",
            "participants": []
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conv_a_id = conv_a["data"]["conversationId"].as_str().unwrap();

    // Attack 1: A targets B's connector by (accountId, botId)
    let atk1 = with_replay(client.post(format!("{}/api/hub/v1/connector-runs", base)))
        .bearer_auth(&tok_a)
        .json(&json!({
            "conversationId": conv_a_id,
            "providerId": "gemini",
            "accountId": "acct_b",
            "botId": "bot_b_secret",
            "prompt": "steal victim quota"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(atk1.status(), StatusCode::FORBIDDEN);

    // Attack 2: A targets B's connector by explicit connectorId + accountId="acct_b"
    let atk2 = with_replay(client.post(format!("{}/api/hub/v1/connector-runs", base)))
        .bearer_auth(&tok_a)
        .json(&json!({
            "conversationId": conv_a_id,
            "providerId": "gemini",
            "accountId": "acct_b",
            "connectorId": conn_b_id,
            "prompt": "steal via connectorId"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(atk2.status(), StatusCode::FORBIDDEN);

    // Attack 3: A passes spoofed accountId="acct_a" with victim's connectorId
    let atk3 = with_replay(client.post(format!("{}/api/hub/v1/connector-runs", base)))
        .bearer_auth(&tok_a)
        .json(&json!({
            "conversationId": conv_a_id,
            "providerId": "gemini",
            "accountId": "acct_a",
            "connectorId": conn_b_id,
            "prompt": "spoofed accountId + victim connectorId"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(atk3.status(), StatusCode::FORBIDDEN);

    // Assert ZERO upstream calls and deny audit recorded
    assert_eq!(upstream_st.requests.lock().unwrap().len(), 0);
    let audit: Value = client
        .get(format!("{}/api/hub/v1/audit", base))
        .bearer_auth(&tok_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let entries = audit["entries"].as_array().unwrap();
    assert!(
        entries
            .iter()
            .filter(|e| e["action"] == "acl.denied" && e["outcome"] == "deny")
            .count()
            >= 3,
        "expected >= 3 acl.denied audit entries, got {:?}",
        entries
    );

    server_handle.abort();
    upstream_handle.abort();
}

#[tokio::test]
async fn neg_rs_02_vault_secret_guard_and_atomic_no_write_on_reject() {
    let (upstream_url, _upstream_st, upstream_handle) = start_synth_upstream().await;
    let storage = Arc::new(InMemoryStorageBackend::new());
    let (base, _ws_base, hub, server_handle) =
        start_test_hub(storage, generate_master_key_base64url(), None).await;
    let client = reqwest::Client::new();

    let (tok, _dev, _uid) = register_and_login(
        &hub,
        &client,
        &base,
        "guard_user",
        "SynthPass!G123",
        "acct_g",
        "DevG",
    )
    .await;

    // Enroll with secret in alias must fail and not persist
    let bad_enroll = with_replay(client.post(format!("{}/api/hub/v1/connectors", base)))
        .bearer_auth(&tok)
        .json(&json!({
            "providerId": "gemini",
            "displayName": "sk-1234567890abcdef1234567890",
            "secret": { "apiKey": "synth-valid-key-123456" },
            "config": { "baseUrl": upstream_url }
        }))
        .send()
        .await
        .unwrap();
    assert!(
        matches!(
            bad_enroll.status(),
            StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN
        ),
        "expected secret rejection on enroll, got {}",
        bad_enroll.status()
    );

    // Valid enroll
    let ok_enroll: Value = with_replay(client.post(format!("{}/api/hub/v1/connectors", base)))
        .bearer_auth(&tok)
        .json(&json!({
            "providerId": "gemini",
            "botId": "bot_safe",
            "displayName": "SafeBot",
            "secret": { "apiKey": "synth-valid-key-123456" },
            "config": {
                "baseUrl": upstream_url,
                "model": "gemini-2.5-flash",
                "systemInstruction": "Original safe prompt"
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conn_id = ok_enroll["connector"]["connectorId"].as_str().unwrap();
    let dm_id = ok_enroll["conversationId"].as_str().unwrap();

    // Inject secrets into alias, systemInstruction, role, config.apiKey, conversation.title
    let bad_patches = vec![
        json!({ "displayName": "sk-1234567890abcdef1234567890" }),
        json!({ "config": { "systemInstruction": "Use AIzaSyFakeSecretValue12345678901234567" } }),
        json!({ "config": { "role": "__Secure-1PSID=fakeCookieSecretValue123456" } }),
        json!({ "config": { "apiKey": "synth-leaked-in-config-123456" } }),
    ];
    for body in bad_patches {
        let resp = with_replay(client.patch(format!("{}/api/hub/v1/connectors/{}/config", base, conn_id)))
            .bearer_auth(&tok)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert!(
            matches!(
                resp.status(),
                StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN
            ),
            "expected rejection for {:?}, got {}",
            body,
            resp.status()
        );
    }

    // Secret in PATCH /conversations/{id} title
    let bad_conv = with_replay(client.patch(format!("{}/api/hub/v1/conversations/{}", base, dm_id)))
        .bearer_auth(&tok)
        .json(&json!({ "title": "sk-1234567890abcdef1234567890" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_conv.status(), StatusCode::UNPROCESSABLE_ENTITY);

    // Verify Vault + Directory remain completely intact with original values
    let conn_after: Value = client
        .get(format!("{}/api/hub/v1/connectors/{}", base, conn_id))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(conn_after["connector"]["alias"], "SafeBot");
    assert_eq!(
        conn_after["connector"]["config"]["systemInstruction"],
        "Original safe prompt"
    );

    server_handle.abort();
    upstream_handle.abort();
}

#[tokio::test]
async fn neg_rs_03_zero_secret_leak_on_rename_key_rotation_health_and_build_info() {
    let (upstream_url, _upstream_st, upstream_handle) = start_synth_upstream().await;
    let web_dist = std::env::temp_dir().join(format!("botark-r679-web-{}", random_hex(6)));
    fs::create_dir_all(&web_dist).unwrap();
    fs::write(web_dist.join("index.html"), "<!doctype html><html><body>OK</body></html>").unwrap();
    fs::write(
        web_dist.join("build-info.json"),
        json!({
            "buildCommit": "r679sha",
            "builtAt": "2026-12-27T04:00:00Z",
            "version": "0.27.0"
        })
        .to_string(),
    )
    .unwrap();

    let storage = Arc::new(InMemoryStorageBackend::new());
    let (base, ws_base, hub, server_handle) = start_test_hub(
        storage,
        generate_master_key_base64url(),
        Some(web_dist.clone()),
    )
    .await;
    let client = reqwest::Client::new();

    // Verify /health has builtAt/updatedAt/webBuild, NO unauthenticated stats, and /build-info.json is no-store
    let health_resp = client
        .get(format!("{}/api/hub/v1/health", base))
        .send()
        .await
        .unwrap();
    assert_eq!(health_resp.status(), StatusCode::OK);
    let health: Value = health_resp.json().await.unwrap();
    assert_eq!(health["runtime"], "rust");
    assert_eq!(health["buildCommit"], "r679sha");
    assert_eq!(health["builtAt"], "2026-12-27T04:00:00Z");
    assert_eq!(health["updatedAt"], "2026-12-27T04:30:00Z");
    assert_eq!(health["proxy"]["webBuild"]["buildCommit"], "r679sha");
    assert!(
        health.get("stats").is_none(),
        "unauthenticated /health must not leak internal stats"
    );

    let build_info_resp = client
        .get(format!("{}/build-info.json", base))
        .send()
        .await
        .unwrap();
    assert_eq!(build_info_resp.status(), StatusCode::OK);
    assert_eq!(
        build_info_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );

    // Unauthenticated GET /api/hub/v1/stats must be 401
    let unauth_stats = client
        .get(format!("{}/api/hub/v1/stats", base))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_stats.status(), StatusCode::UNAUTHORIZED);

    let (tok_a1, _dev_a1, _uid_a) = register_and_login(
        &hub,
        &client,
        &base,
        "rot_user_a",
        "SynthPass!R123",
        "acct_ra",
        "DevA1",
    )
    .await;
    let (tok_a2, _dev_a2, _) =
        login_device(&client, &base, "rot_user_a", "SynthPass!R123", "DevA2").await;
    let (tok_b, _dev_b, _uid_b) = register_and_login(
        &hub,
        &client,
        &base,
        "rot_user_b",
        "SynthPass!R456",
        "acct_rb",
        "DevB",
    )
    .await;

    // Authenticated GET /api/hub/v1/stats succeeds
    let auth_stats: Value = client
        .get(format!("{}/api/hub/v1/stats", base))
        .bearer_auth(&tok_a1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(auth_stats["ok"], true);
    assert!(auth_stats["stats"]["deviceCount"].as_u64().unwrap() >= 2);

    let init_secret = "SYNTH_INIT_SECRET_11111111";
    let rot_secret = "SYNTH_ROTATED_SECRET_99999999";

    let enroll: Value = with_replay(client.post(format!("{}/api/hub/v1/connectors", base)))
        .bearer_auth(&tok_a1)
        .json(&json!({
            "providerId": "gemini",
            "botId": "bot_alpha",
            "displayName": "AlphaBot",
            "secret": { "apiKey": init_secret },
            "config": { "baseUrl": upstream_url, "model": "gemini-2.5-flash" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conn_id = enroll["connector"]["connectorId"].as_str().unwrap();

    let (mut ws_a2, _) = open_ws_with_ticket(&client, &base, &ws_base, &tok_a2).await;
    let (mut ws_b, _) = open_ws_with_ticket(&client, &base, &ws_base, &tok_b).await;

    // Rename + rotate secret.apiKey simultaneously
    let patch_resp: Value = with_replay(
        client.patch(format!("{}/api/hub/v1/connectors/{}/config", base, conn_id)),
    )
    .bearer_auth(&tok_a1)
    .json(&json!({
        "displayName": "AlphaBot-Renamed",
        "secret": { "apiKey": rot_secret },
        "config": {
            "model": "gemini-2.5-pro",
            "role": "Lead Architect",
            "avatar": { "kind": "emoji", "value": "🌟" }
        }
    }))
    .send()
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(patch_resp["ok"], true);
    assert_eq!(patch_resp["connector"]["keyVersion"], 2);

    let a2_frames = collect_ws_frames(&mut ws_a2, 400).await;
    let b_frames = collect_ws_frames(&mut ws_b, 200).await;

    // B (isolated account) must receive ZERO frames
    assert!(b_frames.is_empty(), "isolated account B received leaked frames: {:?}", b_frames);

    // A2 must receive bot.updated + conversation.updated with metadata and ZERO plaintext secrets
    assert!(
        a2_frames.iter().any(|f| f["event"]["type"] == "bot.updated"
            && f["event"]["payload"]["displayName"] == "AlphaBot-Renamed"
            && f["event"]["payload"]["keyVersion"] == 2
            && f["event"]["payload"]["credentialRotated"] == true
            && f["event"]["payload"]["hasCredential"] == true
            && f["event"]["payload"]["keyFingerprint"].as_str().unwrap().len() == 16),
        "A2 missing expected bot.updated frame: {:?}",
        a2_frames
    );
    assert!(
        a2_frames
            .iter()
            .any(|f| f["event"]["type"] == "conversation.updated"
                && f["event"]["payload"]["title"] == "AlphaBot-Renamed"),
        "A2 missing expected conversation.updated frame: {:?}",
        a2_frames
    );

    // Full-surface zero-secret scan across WS frames, /connectors, /health, /audit, /config/events
    let conns_text = client
        .get(format!("{}/api/hub/v1/connectors", base))
        .bearer_auth(&tok_a1)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let audit_text = client
        .get(format!("{}/api/hub/v1/audit", base))
        .bearer_auth(&tok_a1)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let cfg_events_text = client
        .get(format!("{}/api/hub/v1/config/events?afterConfigSeq=0", base))
        .bearer_auth(&tok_a1)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let all_surfaces = format!(
        "{}\n{}\n{}\n{}\n{}",
        serde_json::to_string(&a2_frames).unwrap(),
        conns_text,
        health,
        audit_text,
        cfg_events_text
    );
    assert!(!all_surfaces.contains(init_secret), "initial secret leaked!");
    assert!(!all_surfaces.contains(rot_secret), "rotated secret leaked!");

    let _ = fs::remove_dir_all(&web_dist);
    server_handle.abort();
    upstream_handle.abort();
}

#[tokio::test]
async fn neg_rs_04_half_open_ws_revoked_device_immediately_terminated() {
    let storage = Arc::new(InMemoryStorageBackend::new());
    let (base, ws_base, hub, server_handle) =
        start_test_hub(storage, generate_master_key_base64url(), None).await;
    let client = reqwest::Client::new();

    let (tok_a1, _dev_a1, _uid) = register_and_login(
        &hub,
        &client,
        &base,
        "rev_user",
        "SynthPass!V123",
        "acct_v",
        "DevA1",
    )
    .await;
    let (tok_a2, dev_a2, _) =
        login_device(&client, &base, "rev_user", "SynthPass!V123", "DevA2").await;

    let conv: Value = with_replay(client.post(format!("{}/api/hub/v1/conversations", base)))
        .bearer_auth(&tok_a1)
        .json(&json!({ "kind": "group", "title": "Revoke Room", "participants": [] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conv_id = conv["data"]["conversationId"].as_str().unwrap();

    let (mut ws_a2, _) = open_ws_with_ticket(&client, &base, &ws_base, &tok_a2).await;
    ws_a2
        .send(Message::Text(
            json!({ "type": "subscribe", "conversationId": conv_id })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let sub = wait_for_ws_type(&mut ws_a2, "subscribed").await;
    assert_eq!(sub["type"], "subscribed");

    // Device A1 revokes Device A2
    let rev = with_replay(
        client.post(format!("{}/api/hub/v1/auth/devices/{}/revoke", base, dev_a2)),
    )
    .bearer_auth(&tok_a1)
    .json(&json!({}))
    .send()
    .await
    .unwrap();
    assert_eq!(rev.status(), StatusCode::OK);

    // Give server a tick to fire revoke_tx, then attacker IGNORES Close frame and keeps sending message.send + subscribe!
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let _ = ws_a2
        .send(Message::Text(
            json!({
                "type": "message.send",
                "conversationId": conv_id,
                "text": "unauthorized post after revoke",
                "idempotencyKey": "evil_after_revoke_1"
            })
            .to_string()
            .into(),
        ))
        .await;
    let _ = ws_a2
        .send(Message::Text(
            json!({ "type": "subscribe", "conversationId": conv_id })
                .to_string()
                .into(),
        ))
        .await;

    // Drain until close: must see session.revoked and NO ack
    let mut saw_revoked = false;
    let mut saw_ack = false;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(std::time::Duration::from_millis(300), ws_a2.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "session.revoked" {
                    saw_revoked = true;
                }
                if v["type"] == "ack" {
                    saw_ack = true;
                }
            }
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => break,
            _ => break,
        }
    }
    assert!(saw_revoked, "expected session.revoked frame on revoked WS");
    assert!(!saw_ack, "revoked WS must never ack message.send");

    // Verify ZERO messages were created in the conversation
    let snap: Value = client
        .get(format!("{}/api/hub/v1/conversations/{}/snapshot", base, conv_id))
        .bearer_auth(&tok_a1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(snap["messages"].as_array().unwrap().len(), 0);

    server_handle.abort();
}

#[tokio::test]
async fn neg_rs_05_isolation_policy_immediately_kicks_cross_account_group_ws_and_default_fail_closed() {
    let storage = Arc::new(InMemoryStorageBackend::new());
    let (base, ws_base, hub, server_handle) =
        start_test_hub(storage, generate_master_key_base64url(), None).await;
    let client = reqwest::Client::new();

    let (tok_a, _dev_a, uid_a) = register_and_login(
        &hub,
        &client,
        &base,
        "ws_owner_a",
        "SynthPass!W123",
        "acct_wa",
        "DevA",
    )
    .await;
    let (tok_b, _dev_b, uid_b) = register_and_login(
        &hub,
        &client,
        &base,
        "ws_peer_b",
        "SynthPass!W456",
        "acct_wb",
        "DevB",
    )
    .await;

    // P1-1: Before ANY account_policies exist, A creates a group with B; B must be denied (default isolated fail-closed)
    let conv: Value = with_replay(client.post(format!("{}/api/hub/v1/conversations", base)))
        .bearer_auth(&tok_a)
        .json(&json!({
            "kind": "group",
            "title": "Shared Boardroom",
            "participants": [
                { "participantId": uid_a, "kind": "human", "role": "owner", "displayName": "A", "accountId": "acct_wa" },
                { "participantId": uid_b, "kind": "human", "role": "member", "displayName": "B", "accountId": "acct_wb" }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let group_id = conv["data"]["conversationId"].as_str().unwrap();

    let denied_default = client
        .get(format!("{}/api/hub/v1/conversations/{}/snapshot", base, group_id))
        .bearer_auth(&tok_b)
        .send()
        .await
        .unwrap();
    assert_eq!(
        denied_default.status(),
        StatusCode::FORBIDDEN,
        "P1-1: cross-account group must default fail-closed without explicit shared_workspace"
    );

    // Enable shared_workspace for both A and B via real create + invite + accept flow
    let create_ws = with_replay(client.post(format!("{}/api/hub/v1/workspaces", base)))
        .bearer_auth(&tok_a)
        .json(&json!({ "name": "Shared WS 1", "activate": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_ws.status(), StatusCode::CREATED);
    let ws_id = create_ws.json::<Value>().await.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();
    let inv_resp = with_replay(client.post(format!(
        "{}/api/hub/v1/workspaces/{}/invites",
        base, ws_id
    )))
    .bearer_auth(&tok_a)
    .json(&json!({ "singleUseCode": true }))
    .send()
    .await
    .unwrap();
    assert_eq!(inv_resp.status(), StatusCode::CREATED);
    let inv_body = inv_resp.json::<Value>().await.unwrap();
    let inv_id = inv_body["invite"]["inviteId"].as_str().unwrap();
    let inv_code = inv_body["inviteCode"].as_str().unwrap();
    let acc_resp = with_replay(client.post(format!(
        "{}/api/hub/v1/workspaces/invites/{}/accept",
        base, inv_id
    )))
    .bearer_auth(&tok_b)
    .json(&json!({ "inviteCode": inv_code, "activate": true }))
    .send()
    .await
    .unwrap();
    assert_eq!(acc_resp.status(), StatusCode::OK);

    // Now B subscribes to the shared group via WS
    let (mut ws_b, _) = open_ws_with_ticket(&client, &base, &ws_base, &tok_b).await;
    ws_b.send(Message::Text(
        json!({ "type": "subscribe", "conversationId": group_id })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let sub = wait_for_ws_type(&mut ws_b, "subscribed").await;
    assert_eq!(sub["type"], "subscribed");

    // A switches back to isolated_account -> must immediately kick B's WS and report closedStreamCount >= 1
    let iso_resp: Value = with_replay(client.post(format!("{}/api/hub/v1/accounts/policy", base)))
        .bearer_auth(&tok_a)
        .json(&json!({
            "accountId": "acct_wa",
            "workspaceMode": "isolated_account"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(iso_resp["ok"], true);
    assert!(
        iso_resp["impact"]["closedStreamCount"].as_u64().unwrap() >= 1,
        "expected closedStreamCount >= 1, got {:?}",
        iso_resp["impact"]
    );
    assert!(
        iso_resp["impact"]["revokedGroupConversationIds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == group_id)
    );

    // B receives session.revoked (account_isolated) and closes
    let kicked = next_ws_json(&mut ws_b).await;
    assert_eq!(kicked["type"], "session.revoked");
    assert_eq!(kicked["code"], "account_isolated");

    // B can no longer read the group snapshot
    let post_iso_snap = client
        .get(format!("{}/api/hub/v1/conversations/{}/snapshot", base, group_id))
        .bearer_auth(&tok_b)
        .send()
        .await
        .unwrap();
    assert_eq!(post_iso_snap.status(), StatusCode::FORBIDDEN);

    server_handle.abort();
}

#[tokio::test]
async fn neg_rs_06_patch_conversation_rbac_replay_idempotency_and_version_conflict() {
    let storage = Arc::new(InMemoryStorageBackend::new());
    let (base, _ws_base, hub, server_handle) =
        start_test_hub(storage, generate_master_key_base64url(), None).await;
    let client = reqwest::Client::new();

    let (tok_owner, _dev_o, uid_owner) = register_and_login(
        &hub,
        &client,
        &base,
        "conv_owner",
        "SynthPass!O123",
        "acct_c1",
        "DevO",
    )
    .await;
    let (tok_member, _dev_m, uid_member) = register_and_login(
        &hub,
        &client,
        &base,
        "conv_member",
        "SynthPass!M123",
        "acct_member",
        "DevM",
    )
    .await;
    let (tok_obs, _dev_obs, uid_obs) = register_and_login(
        &hub,
        &client,
        &base,
        "conv_obs",
        "SynthPass!Ob12",
        "acct_obs",
        "DevObs",
    )
    .await;
    let (tok_muted, _dev_mu, uid_muted) = register_and_login(
        &hub,
        &client,
        &base,
        "conv_muted",
        "SynthPass!Mu12",
        "acct_muted",
        "DevMu",
    )
    .await;
    let (tok_outsider, _dev_out, _uid_out) = register_and_login(
        &hub,
        &client,
        &base,
        "conv_out",
        "SynthPass!Ou12",
        "acct_c2",
        "DevOut",
    )
    .await;

    let conv: Value = with_replay(client.post(format!("{}/api/hub/v1/conversations", base)))
        .bearer_auth(&tok_owner)
        .json(&json!({
            "kind": "group",
            "title": "Initial Group",
            "participants": [
                { "participantId": uid_owner, "kind": "human", "role": "owner", "displayName": "Owner" },
                { "participantId": uid_member, "kind": "human", "role": "member", "displayName": "Member" },
                { "participantId": uid_obs, "kind": "human", "role": "observer", "displayName": "Obs" },
                { "participantId": uid_muted, "kind": "human", "role": "admin", "displayName": "MutedAdmin" }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let gid = conv["data"]["conversationId"].as_str().unwrap();

    // Mute the muted admin participant in state to test muted fail-closed
    {
        let mut inner = hub.inner.write().unwrap();
        let c = inner
            .event_log
            .conversations
            .iter_mut()
            .find(|c| c.conversation_id == gid)
            .unwrap();
        let p = c
            .participants
            .iter_mut()
            .find(|p| p.participant_id == uid_muted)
            .unwrap();
        p.muted = Some(true);
    }

    // Outsider, plain member, observer, muted admin -> all 403
    for (label, tok) in [
        ("outsider", &tok_outsider),
        ("member", &tok_member),
        ("observer", &tok_obs),
        ("muted", &tok_muted),
    ] {
        let r = with_replay(client.patch(format!("{}/api/hub/v1/conversations/{}", base, gid)))
            .bearer_auth(tok)
            .json(&json!({ "title": format!("Hijack by {}", label) }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            r.status(),
            StatusCode::FORBIDDEN,
            "expected 403 for {} PATCH conversation",
            label
        );
    }

    // Replay nonce test -> 401 REPLAY_DETECTED
    let fixed_ts = now_ms().to_string();
    let fixed_nonce = format!("fixed_nonce_{}", random_hex(6));
    let first_ok = client
        .patch(format!("{}/api/hub/v1/conversations/{}", base, gid))
        .bearer_auth(&tok_owner)
        .header("X-Hub-Timestamp", &fixed_ts)
        .header("X-Hub-Nonce", &fixed_nonce)
        .header("Idempotency-Key", "idem_patch_1")
        .json(&json!({ "title": "Renamed Group", "groupMode": "manual", "maxTurns": 4 }))
        .send()
        .await
        .unwrap();
    assert_eq!(first_ok.status(), StatusCode::OK);
    let first_body: Value = first_ok.json().await.unwrap();
    assert_eq!(first_body["conversation"]["title"], "Renamed Group");
    assert_eq!(first_body["conversation"]["titleCustomized"], true);
    assert_eq!(first_body["conversation"]["groupMode"], "manual");
    assert_eq!(first_body["conversation"]["maxTurns"], 4);

    let replay_resp = client
        .patch(format!("{}/api/hub/v1/conversations/{}", base, gid))
        .bearer_auth(&tok_owner)
        .header("X-Hub-Timestamp", &fixed_ts)
        .header("X-Hub-Nonce", &fixed_nonce)
        .json(&json!({ "title": "Replay Attempt" }))
        .send()
        .await
        .unwrap();
    assert_eq!(replay_resp.status(), StatusCode::UNAUTHORIZED);

    // Same Idempotency-Key with DIFFERENT title -> 409 IDEMPOTENCY_CONFLICT
    let idem_conflict = with_replay(client.patch(format!("{}/api/hub/v1/conversations/{}", base, gid)))
        .bearer_auth(&tok_owner)
        .header("Idempotency-Key", "idem_patch_1")
        .json(&json!({ "title": "Different Title Same Key" }))
        .send()
        .await
        .unwrap();
    assert_eq!(idem_conflict.status(), StatusCode::CONFLICT);
    let conflict_body: Value = idem_conflict.json().await.unwrap();
    assert_eq!(conflict_body["code"], "IDEMPOTENCY_CONFLICT");

    // Stale expectedConfigVersion -> 409 VERSION_CONFLICT
    let ver_conflict = with_replay(client.patch(format!("{}/api/hub/v1/conversations/{}", base, gid)))
        .bearer_auth(&tok_owner)
        .json(&json!({ "title": "Stale Update", "expectedConfigVersion": 0 }))
        .send()
        .await
        .unwrap();
    assert_eq!(ver_conflict.status(), StatusCode::CONFLICT);
    let vc_body: Value = ver_conflict.json().await.unwrap();
    assert_eq!(vc_body["code"], "VERSION_CONFLICT");

    server_handle.abort();
}

#[tokio::test]
async fn neg_rs_07_inflight_snapshot_next_request_params_and_inflight_revocation() {
    let (upstream_url, upstream_st, upstream_handle) = start_synth_upstream().await;
    let storage = Arc::new(InMemoryStorageBackend::new());
    let (base, _ws_base, hub, server_handle) =
        start_test_hub(storage, generate_master_key_base64url(), None).await;
    let client = reqwest::Client::new();

    let (tok, _dev, _uid) = register_and_login(
        &hub,
        &client,
        &base,
        "param_user",
        "SynthPass!P123",
        "acct_p",
        "DevP",
    )
    .await;

    // 1. Gemini: 1.5s delayed R1 while config updates v1 -> v2 mid-flight, then R2 uses v2
    *upstream_st.delay_token.lock().unwrap() = Some(("SLOW_INFLIGHT".into(), 1200));

    let enroll_gem: Value = with_replay(client.post(format!("{}/api/hub/v1/connectors", base)))
        .bearer_auth(&tok)
        .json(&json!({
            "providerId": "gemini",
            "botId": "bot_gem",
            "displayName": "GemBot",
            "secret": { "apiKey": "synth-gem-key-123456" },
            "config": {
                "baseUrl": upstream_url,
                "model": "gemini-2.5-flash",
                "temperature": 0.2,
                "systemInstruction": "SYS_V1_ORIGINAL",
                "thinkingLevel": "low"
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let gem_cid = enroll_gem["connector"]["connectorId"].as_str().unwrap().to_string();
    let gem_dm = enroll_gem["conversationId"].as_str().unwrap().to_string();

    // Fire R1 in background
    let client_r1 = client.clone();
    let base_r1 = base.clone();
    let tok_r1 = tok.clone();
    let dm_r1 = gem_dm.clone();
    let cid_r1 = gem_cid.clone();
    let r1_task = tokio::spawn(async move {
        with_replay(client_r1.post(format!("{}/api/hub/v1/connector-runs", base_r1)))
            .bearer_auth(&tok_r1)
            .json(&json!({
                "conversationId": dm_r1,
                "providerId": "gemini",
                "connectorId": cid_r1,
                "prompt": "SLOW_INFLIGHT_R1"
            }))
            .send()
            .await
            .unwrap()
    });

    // Wait 250ms while R1 is in-flight, then update model/systemInstruction/temperature/thinkingLevel to v2
    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    let upd_v2 = with_replay(
        client.patch(format!("{}/api/hub/v1/connectors/{}/config", base, gem_cid)),
    )
    .bearer_auth(&tok)
    .json(&json!({
        "config": {
            "model": "gemini-2.5-pro",
            "temperature": 0.9,
            "systemInstruction": "SYS_V2_UPDATED",
            "thinkingLevel": "high"
        }
    }))
    .send()
    .await
    .unwrap();
    assert_eq!(upd_v2.status(), StatusCode::OK);

    // Wait for R1 to finish cleanly with v1 snapshot
    let r1_resp = r1_task.await.unwrap();
    assert_eq!(r1_resp.status(), StatusCode::ACCEPTED);
    let r1_body: Value = r1_resp.json().await.unwrap();
    assert_eq!(r1_body["appliedConfig"]["model"], "gemini-2.5-flash");
    assert_eq!(r1_body["appliedConfig"]["temperature"], 0.2);

    // Fire R2 -> must immediately use v2!
    let r2_resp = with_replay(client.post(format!("{}/api/hub/v1/connector-runs", base)))
        .bearer_auth(&tok)
        .json(&json!({
            "conversationId": gem_dm,
            "providerId": "gemini",
            "connectorId": gem_cid,
            "prompt": "FAST_NEXT_R2"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2_resp.status(), StatusCode::ACCEPTED);
    let r2_body: Value = r2_resp.json().await.unwrap();
    assert_eq!(r2_body["appliedConfig"]["model"], "gemini-2.5-pro");
    assert_eq!(r2_body["appliedConfig"]["temperature"], 0.9);
    assert_eq!(r2_body["appliedConfig"]["thinkingLevel"], "high");

    {
        let reqs = upstream_st.requests.lock().unwrap();
        assert_eq!(reqs.len(), 2, "R1 must NOT be re-run; expected exactly 2 requests");
        assert!(reqs[0].path.contains("gemini-2.5-flash"));
        assert_eq!(reqs[0].body["generationConfig"]["temperature"], 0.2);
        assert_eq!(reqs[0].body["generationConfig"]["thinkingConfig"]["thinkingLevel"], "LOW");
        assert!(reqs[0].body["systemInstruction"]["parts"][0]["text"]
            .as_str()
            .unwrap()
            .contains("SYS_V1_ORIGINAL"));

        assert!(reqs[1].path.contains("gemini-2.5-pro"));
        assert_eq!(reqs[1].body["generationConfig"]["temperature"], 0.9);
        assert_eq!(reqs[1].body["generationConfig"]["thinkingConfig"]["thinkingLevel"], "HIGH");
        assert!(reqs[1].body["systemInstruction"]["parts"][0]["text"]
            .as_str()
            .unwrap()
            .contains("SYS_V2_UPDATED"));
    }

    // 2. Qwen + Doubao + Hermes: verify updated model + temperature + systemInstruction hit synthetic upstream
    for (prov, endpoint_suffix, m1, m2, temp2, sys2) in [
        ("qwen", "/qwen/chat/completions", "qwen-plus", "qwen-max", 0.75, "QWEN_SYS_V2"),
        ("doubao", "/doubao/chat/completions", "doubao-seed-2-2-turbo-261215", "doubao-seed-2-1-pro-260915", 0.65, "DOUBAO_SYS_V2"),
        ("hermes", "", "hermes-v1", "hermes-v2", 0.55, "HERMES_SYS_V2"),
    ] {
        let mut cfg_obj = json!({ "model": m1, "temperature": 0.1, "systemInstruction": "OLD_SYS" });
        let secret_obj = if prov == "hermes" {
            cfg_obj["gatewayUrl"] = json!(upstream_url);
            json!({ "token": "synth-hermes-tok-123456" })
        } else {
            cfg_obj["loopbackEndpointOverride"] = json!(format!("{}{}", upstream_url, endpoint_suffix));
            json!({ "apiKey": "synth-provider-key-123456" })
        };
        let enr: Value = with_replay(client.post(format!("{}/api/hub/v1/connectors", base)))
            .bearer_auth(&tok)
            .json(&json!({
                "providerId": prov,
                "displayName": format!("Bot-{}", prov),
                "secret": secret_obj,
                "config": cfg_obj
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let cid = enr["connector"]["connectorId"].as_str().unwrap();
        let dm = enr["conversationId"].as_str().unwrap();

        let p = with_replay(client.patch(format!("{}/api/hub/v1/connectors/{}/config", base, cid)))
            .bearer_auth(&tok)
            .json(&json!({
                "config": {
                    "model": m2,
                    "temperature": temp2,
                    "systemInstruction": sys2
                }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(p.status(), StatusCode::OK, "patch failed for {}", prov);

        let before_len = upstream_st.requests.lock().unwrap().len();
        let run = with_replay(client.post(format!("{}/api/hub/v1/connector-runs", base)))
            .bearer_auth(&tok)
            .json(&json!({
                "conversationId": dm,
                "providerId": prov,
                "connectorId": cid,
                "prompt": format!("check {} params", prov)
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(run.status(), StatusCode::ACCEPTED, "run failed for {}", prov);

        let reqs = upstream_st.requests.lock().unwrap();
        assert_eq!(reqs.len(), before_len + 1);
        let last = reqs.last().unwrap();
        assert_eq!(last.body["model"], m2, "{} model mismatch", prov);
        assert_eq!(last.body["temperature"], temp2, "{} temperature mismatch", prov);
        assert!(
            last.body["messages"][0]["role"] == "system"
                && last.body["messages"][0]["content"]
                    .as_str()
                    .unwrap()
                    .contains(sys2),
            "{} systemInstruction mismatch: {:?}",
            prov,
            last.body
        );
    }

    // 3. R3: In-flight revocation -> aborted / 403 REVOKED and ZERO message written back to conversation
    let snap_before: Value = client
        .get(format!("{}/api/hub/v1/conversations/{}/snapshot", base, gem_dm))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let msg_count_before = snap_before["messages"].as_array().unwrap().len();

    let client_r3 = client.clone();
    let base_r3 = base.clone();
    let tok_r3 = tok.clone();
    let dm_r3 = gem_dm.clone();
    let cid_r3 = gem_cid.clone();
    let r3_task = tokio::spawn(async move {
        with_replay(client_r3.post(format!("{}/api/hub/v1/connector-runs", base_r3)))
            .bearer_auth(&tok_r3)
            .json(&json!({
                "conversationId": dm_r3,
                "providerId": "gemini",
                "connectorId": cid_r3,
                "prompt": "SLOW_INFLIGHT_R3_REVOKE"
            }))
            .send()
            .await
            .unwrap()
    });

    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let rev_conn = with_replay(
        client.delete(format!("{}/api/hub/v1/connectors/{}", base, gem_cid)),
    )
    .bearer_auth(&tok)
    .send()
    .await
    .unwrap();
    assert_eq!(rev_conn.status(), StatusCode::OK);

    let r3_resp = r3_task.await.unwrap();
    assert_eq!(
        r3_resp.status(),
        StatusCode::FORBIDDEN,
        "R3 revoked in-flight must return 403 REVOKED"
    );

    let snap_after: Value = client
        .get(format!("{}/api/hub/v1/conversations/{}/snapshot", base, gem_dm))
        .bearer_auth(&tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        snap_after["messages"].as_array().unwrap().len(),
        msg_count_before,
        "revoked in-flight run must NOT write back any message"
    );

    server_handle.abort();
    upstream_handle.abort();
}

#[tokio::test]
async fn neg_rs_08_reconnect_catchup_custom_title_author_route_persistence_and_availability() {
    let (upstream_url, _upstream_st, upstream_handle) = start_synth_upstream().await;
    let data_dir = std::env::temp_dir().join(format!("botark-r679-persist-{}", random_hex(6)));
    fs::create_dir_all(&data_dir).unwrap();
    let master_key = generate_master_key_base64url();

    let storage1: Arc<dyn StorageBackend> = Arc::new(
        EncryptedFileStorageBackend::new(&data_dir, &master_key, "hub-rhea679-lab").unwrap(),
    );
    let (base, ws_base, hub, server_handle1) =
        start_test_hub(storage1, master_key.clone(), None).await;
    let client = reqwest::Client::new();

    let (tok_a1, _dev_a1, uid_a) = register_and_login(
        &hub,
        &client,
        &base,
        "sync_user",
        "SynthPass!S123",
        "acct_s",
        "DevS1",
    )
    .await;
    let (tok_a2, _dev_a2, _) =
        login_device(&client, &base, "sync_user", "SynthPass!S123", "DevS2").await;

    // Enroll AlphaBot + BetaBot
    let enr_alpha: Value = with_replay(client.post(format!("{}/api/hub/v1/connectors", base)))
        .bearer_auth(&tok_a1)
        .json(&json!({
            "providerId": "gemini",
            "botId": "bot_alpha",
            "displayName": "Alpha-0",
            "secret": { "apiKey": "synth-alpha-key-123456" },
            "config": { "baseUrl": upstream_url, "model": "gemini-2.5-flash" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let alpha_cid = enr_alpha["connector"]["connectorId"].as_str().unwrap();
    let dm1_id = enr_alpha["conversationId"].as_str().unwrap();

    let enr_beta: Value = with_replay(client.post(format!("{}/api/hub/v1/connectors", base)))
        .bearer_auth(&tok_a1)
        .json(&json!({
            "providerId": "gemini",
            "botId": "bot_beta",
            "displayName": "Beta-0",
            "secret": { "apiKey": "synth-beta-key-123456" },
            "config": { "baseUrl": upstream_url, "model": "gemini-2.5-flash" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let _beta_cid = enr_beta["connector"]["connectorId"].as_str().unwrap();

    // Create a second DM with AlphaBot and set explicit custom title
    let alpha_route = json!({
        "hubId": "hub-rhea679-lab",
        "providerId": "gemini",
        "accountId": "acct_s",
        "botId": "bot_alpha"
    });
    let dm2_create: Value = with_replay(client.post(format!("{}/api/hub/v1/conversations", base)))
        .bearer_auth(&tok_a1)
        .json(&json!({
            "kind": "dm",
            "title": "Alpha-0",
            "participants": [
                {
                    "participantId": "hub-rhea679-lab::gemini::acct_s::bot_alpha",
                    "kind": "bot",
                    "role": "bot",
                    "displayName": "Alpha-0",
                    "platformId": "gemini",
                    "accountId": "acct_s",
                    "route": alpha_route
                }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let dm2_id = dm2_create["data"]["conversationId"].as_str().unwrap();

    // Explicitly customize DM2's title
    let dm2_patch = with_replay(client.patch(format!("{}/api/hub/v1/conversations/{}", base, dm2_id)))
        .bearer_auth(&tok_a1)
        .json(&json!({ "title": "My Custom Architecture DM" }))
        .send()
        .await
        .unwrap();
    assert_eq!(dm2_patch.status(), StatusCode::OK);

    // Run 1 turn in DM1 to create a historical bot message with immutable authorRoute
    let run1 = with_replay(client.post(format!("{}/api/hub/v1/connector-runs", base)))
        .bearer_auth(&tok_a1)
        .json(&json!({
            "conversationId": dm1_id,
            "providerId": "gemini",
            "connectorId": alpha_cid,
            "prompt": "hello history"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(run1.status(), StatusCode::ACCEPTED);

    // Connect A2 WS, note latestConfigSeq, then disconnect A2
    let (mut ws_a2_initial, ready1) = open_ws_with_ticket(&client, &base, &ws_base, &tok_a2).await;
    let saved_seq = ready1["latestConfigSeq"].as_u64().unwrap();
    let _ = ws_a2_initial.close(None).await;

    // While A2 is offline: 3 consecutive renames + bot group creation + friend isolation
    for next_name in ["Alpha-1", "Alpha-2", "Alpha-3"] {
        let p = with_replay(
            client.patch(format!("{}/api/hub/v1/connectors/{}/config", base, alpha_cid)),
        )
        .bearer_auth(&tok_a1)
        .json(&json!({ "displayName": next_name }))
        .send()
        .await
        .unwrap();
        assert_eq!(p.status(), StatusCode::OK);
    }

    let grp_resp: Value = with_replay(client.post(format!("{}/api/hub/v1/bot-groups", base)))
        .bearer_auth(&tok_a1)
        .json(&json!({
            "name": "Core Architects",
            "sortOrder": 1,
            "botRouteKeys": ["hub-rhea679-lab::gemini::acct_s::bot_alpha"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(grp_resp["ok"], true);
    let grp_id = grp_resp["group"]["groupId"].as_str().unwrap().to_string();

    // Finding 1 regression guard: cross-account PATCH /api/hub/v1/bot-groups/{otherId} MUST return 403
    // with ZERO configSeq increment and ZERO bogus config_events written!
    let (tok_outsider, _dev_out, _uid_out) = register_and_login(
        &hub,
        &client,
        &base,
        "sync_outsider",
        "SynthPass!Out9",
        "acct_out",
        "DevOut",
    )
    .await;
    let before_hijack_pull: Value = client
        .get(format!("{}/api/hub/v1/config/events?afterConfigSeq=0", base))
        .bearer_auth(&tok_a1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let seq_before_hijack = before_hijack_pull["latestConfigSeq"].as_u64().unwrap();
    let events_count_before_hijack = before_hijack_pull["events"].as_array().unwrap().len();

    let hijack_grp = with_replay(client.patch(format!("{}/api/hub/v1/bot-groups/{}", base, grp_id)))
        .bearer_auth(&tok_outsider)
        .json(&json!({ "name": "Hijacked Group Name" }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        hijack_grp.status(),
        StatusCode::FORBIDDEN,
        "cross-account PATCH /bot-groups/{{id}} must be rejected with 403"
    );
    let after_hijack_pull: Value = client
        .get(format!("{}/api/hub/v1/config/events?afterConfigSeq=0", base))
        .bearer_auth(&tok_a1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        after_hijack_pull["latestConfigSeq"].as_u64().unwrap(),
        seq_before_hijack,
        "failed cross-account PATCH /bot-groups must NOT increment configSeq"
    );
    assert_eq!(
        after_hijack_pull["events"].as_array().unwrap().len(),
        events_count_before_hijack,
        "failed cross-account PATCH /bot-groups must NOT emit any config_events"
    );

    // Finding 3 regression guard: delete a conversation while Device A2 is offline; on reconnect via
    // `config.sync` / `GET /config/events`, Device A2 MUST receive the redacted deletion event while
    // outsider Account B does NOT receive it.
    let temp_conv: Value = with_replay(client.post(format!("{}/api/hub/v1/conversations", base)))
        .bearer_auth(&tok_a1)
        .json(&json!({
            "kind": "group",
            "title": "Ephemeral Group To Delete Offline",
            "participants": [
                { "participantId": uid_a, "kind": "human", "role": "owner", "displayName": "Owner" }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let deleted_conv_id = temp_conv["data"]["conversationId"].as_str().unwrap().to_string();
    let del_resp = with_replay(
        client.delete(format!("{}/api/hub/v1/conversations/{}", base, deleted_conv_id)),
    )
    .bearer_auth(&tok_a1)
    .send()
    .await
    .unwrap();
    assert_eq!(del_resp.status(), StatusCode::OK);

    let iso_friend: Value = with_replay(
        client.patch(format!("{}/api/hub/v1/friends/relationships", base)),
    )
    .bearer_auth(&tok_a1)
    .json(&json!({
        "callerRoute": alpha_route,
        "targetRoute": {
            "hubId": "hub-rhea679-lab",
            "providerId": "gemini",
            "accountId": "acct_s",
            "botId": "bot_beta"
        },
        "isolated": true
    }))
    .send()
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(iso_friend["ok"], true);
    assert_eq!(iso_friend["isolated"], true);

    // Reconnect A2 WS and request config.sync(afterConfigSeq = saved_seq)
    let (mut ws_a2_reconn, ready2) = open_ws_with_ticket(&client, &base, &ws_base, &tok_a2).await;
    assert!(ready2["latestConfigSeq"].as_u64().unwrap() > saved_seq);
    ws_a2_reconn
        .send(Message::Text(
            json!({ "type": "config.sync", "afterConfigSeq": saved_seq })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();

    let replayed = collect_ws_frames(&mut ws_a2_reconn, 500).await;
    assert!(
        replayed.iter().any(|f| f["type"] == "config.synced" && f["requiresFullRefresh"] == false),
        "expected config.synced ack: {:?}",
        replayed
    );
    let bot_names: Vec<&str> = replayed
        .iter()
        .filter(|f| f["type"] == "event" && f["event"]["type"] == "bot.updated")
        .filter_map(|f| f["event"]["payload"]["displayName"].as_str())
        .collect();
    assert_eq!(
        bot_names,
        vec!["Alpha-1", "Alpha-2", "Alpha-3"],
        "expected strictly monotonic convergence to Alpha-3"
    );
    assert!(
        replayed.iter().any(|f| {
            f["type"] == "event"
                && f["event"]["type"] == "config.changed"
                && f["event"]["payload"]["conversationId"] == deleted_conv_id
                && f["event"]["payload"]["deleted"] == true
        }),
        "offline Device A2 must receive deleted conversation event on config.sync catch-up: {:?}",
        replayed
    );
    let outsider_events: Value = client
        .get(format!("{}/api/hub/v1/config/events?afterConfigSeq={}", base, saved_seq))
        .bearer_auth(&tok_outsider)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        !outsider_events["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["payload"]["conversationId"] == deleted_conv_id),
        "outsider account must NEVER receive another account's deleted conversation event"
    );

    // Check previews & snapshots: DM1 updated to Alpha-3 with primaryBotRoute, DM2 kept custom title, historical authorRoute unchanged
    let previews: Value = client
        .get(format!("{}/api/hub/v1/conversations/previews", base))
        .bearer_auth(&tok_a2)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let p_list = previews["previews"].as_array().unwrap();
    let p1 = p_list.iter().find(|p| p["conversationId"] == dm1_id).unwrap();
    let p2 = p_list.iter().find(|p| p["conversationId"] == dm2_id).unwrap();
    assert_eq!(p1["title"], "Alpha-3");
    assert_eq!(p1["titleCustomized"], false);
    assert_eq!(p1["primaryBotRoute"]["botId"], "bot_alpha");
    assert_eq!(p2["title"], "My Custom Architecture DM");
    assert_eq!(p2["titleCustomized"], true);

    let dm1_snap: Value = client
        .get(format!("{}/api/hub/v1/conversations/{}/snapshot", base, dm1_id))
        .bearer_auth(&tok_a2)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bot_msg = dm1_snap["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["authorKind"] == "bot")
        .unwrap();
    assert_eq!(bot_msg["authorRoute"]["botId"], "bot_alpha");
    assert_eq!(bot_msg["authorRoute"]["accountId"], "acct_s");

    // Deterministic availability check when revoked + active connector share same 4-tuple
    let rev_old = with_replay(
        client.delete(format!("{}/api/hub/v1/connectors/{}", base, alpha_cid)),
    )
    .bearer_auth(&tok_a1)
    .send()
    .await
    .unwrap();
    assert_eq!(rev_old.status(), StatusCode::OK);
    let re_enr = with_replay(client.post(format!("{}/api/hub/v1/connectors", base)))
        .bearer_auth(&tok_a1)
        .json(&json!({
            "providerId": "gemini",
            "botId": "bot_alpha",
            "displayName": "Alpha-3",
            "secret": { "apiKey": "synth-alpha-fresh-123456" },
            "config": { "baseUrl": upstream_url, "model": "gemini-2.5-flash" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(re_enr.status(), StatusCode::CREATED);

    for _ in 0..5 {
        let av: Value = client
            .get(format!("{}/api/hub/v1/directory/bots/availability", base))
            .bearer_auth(&tok_a1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let alpha_av = av["bots"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["bot"]["route"]["botId"] == "bot_alpha")
            .unwrap();
        assert_eq!(
            alpha_av["availability"]["state"], "cloud_ready",
            "availability must deterministically prefer active over revoked connector"
        );
    }

    // Restart Hub over the same encrypted data_dir -> verify friend isolation & bot groups persisted!
    server_handle1.abort();
    let storage2: Arc<dyn StorageBackend> = Arc::new(
        EncryptedFileStorageBackend::new(&data_dir, &master_key, "hub-rhea679-lab").unwrap(),
    );
    let (base2, _ws_base2, _hub2, server_handle2) =
        start_test_hub(storage2, master_key, None).await;

    let rels: Value = client
        .get(format!(
            "{}/api/hub/v1/friends/relationships?callerProviderId=gemini&callerBotId=bot_alpha",
            base2
        ))
        .bearer_auth(&tok_a1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let beta_rel = rels["relationships"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["targetRoute"]["botId"] == "bot_beta")
        .unwrap();
    assert_eq!(
        beta_rel["isolated"], true,
        "friend pair isolation must persist across Rust Hub restart"
    );

    let groups_after: Value = client
        .get(format!("{}/api/hub/v1/bot-groups", base2))
        .bearer_auth(&tok_a1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        groups_after["groups"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["name"] == "Core Architects"),
        "bot groups must persist across Rust Hub restart"
    );

    let _ = fs::remove_dir_all(&data_dir);
    server_handle2.abort();
    upstream_handle.abort();
}
