//! Integration & security negative tests for `RHEA-665`:
//! - `POST /api/hub/v1/connectors/:provider/models` (`gemini` / `qwen` / `doubao`)
//! - `POST /api/hub/v1/connectors/:connectorId/models`
//! - `PATCH /api/hub/v1/connectors/:connectorId/config`
//! - Idempotent `POST /api/hub/v1/connectors` + automatic DM conversation creation
//! - Chat execution injection (`systemInstruction`, `enableSearchGrounding`, `showThinking`, `thinkingLevel`, multi-turn history)
//! - All 7 mandatory RHEA-665 §4 security negative cases (zero secret leak, Base URL swap guard,
//!   cross-account/tenant ACL, revoked connector, secret-in-config, SSRF, no `?key=` query string).

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::EncryptedFileStorageBackend;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r665_{}", random_hex(8))),
    ]
}

#[derive(Default)]
struct StubRecorder {
    models_calls: usize,
    saw_query_key: bool,
    last_api_key_header: Option<String>,
    last_chat_body: Option<Value>,
    force_status: Option<u16>,
}

async fn spawn_rhea665_upstream_stub(
    rec: Arc<Mutex<StubRecorder>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/v1beta/models",
            get(
                |State(r): State<Arc<Mutex<StubRecorder>>>,
                 headers: HeaderMap,
                 Query(q): Query<HashMap<String, String>>| async move {
                    let forced = {
                        let mut g = r.lock().unwrap();
                        g.models_calls += 1;
                        if q.contains_key("key") {
                            g.saw_query_key = true;
                        }
                        g.last_api_key_header = headers
                            .get("x-goog-api-key")
                            .and_then(|v| v.to_str().ok())
                            .map(String::from);
                        g.force_status
                    };
                    if let Some(st) = forced {
                        let echoed = headers
                            .get("x-goog-api-key")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("none");
                        return (
                            StatusCode::from_u16(st).unwrap_or(StatusCode::BAD_GATEWAY),
                            Json(json!({
                                "error": {
                                    "message": format!("upstream error echoing key={}", echoed)
                                }
                            })),
                        );
                    }
                    let page_tok = q.get("pageToken").map(String::as_str).unwrap_or("");
                    if page_tok.is_empty() {
                        (
                            StatusCode::OK,
                            Json(json!({
                                "models": [
                                    {
                                        "name": "models/gemini-2.5-flash",
                                        "displayName": "Gemini 2.5 Flash",
                                        "supportedGenerationMethods": ["generateContent"],
                                        "thinking": true
                                    },
                                    {
                                        "name": "models/text-embedding-004",
                                        "displayName": "Text Embedding",
                                        "supportedGenerationMethods": ["embedContent"]
                                    }
                                ],
                                "nextPageToken": "page_2"
                            })),
                        )
                    } else {
                        (
                            StatusCode::OK,
                            Json(json!({
                                "models": [
                                    {
                                        "name": "models/gemini-2.5-pro",
                                        "displayName": "Gemini 2.5 Pro",
                                        "supportedGenerationMethods": ["generateContent"],
                                        "thinking": true
                                    }
                                ]
                            })),
                        )
                    }
                },
            ),
        )
        .route(
            "/v1beta/models/{model_action}",
            post(
                |State(r): State<Arc<Mutex<StubRecorder>>>,
                 headers: HeaderMap,
                 Query(q): Query<HashMap<String, String>>,
                 Json(body): Json<Value>| async move {
                    {
                        let mut g = r.lock().unwrap();
                        if q.contains_key("key") {
                            g.saw_query_key = true;
                        }
                        g.last_api_key_header = headers
                            .get("x-goog-api-key")
                            .and_then(|v| v.to_str().ok())
                            .map(String::from);
                        g.last_chat_body = Some(body);
                    }
                    let sse = format!(
                        "data: {}\n\ndata: {}\n\n",
                        json!({
                            "candidates": [{
                                "content": {
                                    "parts": [
                                        { "text": "step-by-step reasoning", "thought": true },
                                        { "text": "Verified Gemini Reply" }
                                    ]
                                },
                                "finishReason": "STOP"
                            }],
                            "usageMetadata": {
                                "promptTokenCount": 42,
                                "candidatesTokenCount": 18,
                                "totalTokenCount": 60
                            }
                        }),
                        "[DONE]"
                    );
                    (
                        StatusCode::OK,
                        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                        sse,
                    )
                },
            ),
        )
        // Qwen/Doubao OpenAI-compatible stub routes
        .route(
            "/qwen/models",
            get(|| async {
                Json(json!({
                    "data": [
                        { "id": "qwen3-max" },
                        { "id": "qwen-plus" }
                    ]
                }))
            }),
        )
        .route(
            "/doubao/chat/completions",
            post(|| async {
                Json(json!({
                    "choices": [{ "message": { "content": "pong" } }]
                }))
            }),
        )
        .with_state(rec);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), handle)
}

async fn start_hub() -> (String, tempfile_dir::TempDir, tokio::task::JoinHandle<()>) {
    let dir = tempfile_dir::TempDir::new("rhea665");
    let master = generate_master_key_base64url();
    let storage = Arc::new(
        EncryptedFileStorageBackend::new(dir.path(), &master, "hub-rhea665-test").unwrap(),
    );
    let hub = HubEngine::new(
        HubConfig {
            hub_id: "hub-rhea665-test".into(),
            bootstrap_token: "bootstrap_rhea665_secret_123456".into(),
            master_key_base64url: master,
            allow_loopback_connectors: true,
            allow_synthetic_relay: true,
            require_replay_headers: true,
            ..HubConfig::default()
        },
        storage,
    )
    .unwrap();
    let _ = hub.ensure_user("alice", "Alice#Pass123", Some("Alice"), Some("default"), Some("acct_alice"), Some("usr_alice"), Some("owner"));
    let _ = hub.ensure_user("bob", "Bob#Pass123", Some("Bob"), Some("default"), Some("acct_bob"), Some("usr_bob"), Some("member"));
    let _ = hub.ensure_user("carol", "Carol#Pass123", Some("Carol"), Some("tenant_other"), Some("acct_carol"), Some("usr_carol"), Some("owner"));

    let app = build_router(AppState {
        hub,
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
    (format!("http://{}", addr), dir, handle)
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

async fn login(client: &reqwest::Client, base: &str, u: &str, p: &str, tenant: &str) -> String {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let res: Value = req
        .json(&json!({ "username": u, "password": p, "tenantId": tenant, "deviceName": format!("{}-dev", u), "platform": "mac" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    res["accessToken"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn rhea_665_models_config_idempotent_enroll_injection_and_security_negatives() {
    let rec = Arc::new(Mutex::new(StubRecorder::default()));
    let (stub_url, stub_handle) = spawn_rhea665_upstream_stub(Arc::clone(&rec)).await;
    let (base, dir, hub_handle) = start_hub().await;
    let client = reqwest::Client::new();

    let tok_alice = login(&client, &base, "alice", "Alice#Pass123", "default").await;
    let tok_bob = login(&client, &base, "bob", "Bob#Pass123", "default").await;
    let tok_carol = login(&client, &base, "carol", "Carol#Pass123", "tenant_other").await;

    let synth_key = "AIzaSySyntheticTestKeyForRhea665Only999999";

    // 1. Draft model discovery for Gemini via POST /connectors/gemini/models (paginated, x-goog-api-key ONLY)
    let mut r = client
        .post(format!("{}/api/hub/v1/connectors/gemini/models", base))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        r = r.header(k, v);
    }
    let resp = r
        .json(&json!({
            "secret": { "apiKey": synth_key },
            "config": { "baseUrl": stub_url }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["providerId"], "gemini");
    assert_eq!(body["modelListMode"], "dynamic");
    let models = body["models"].as_array().unwrap();
    assert_eq!(models.len(), 2); // filtered out text-embedding-004, kept flash + pro across 2 pages
    assert!(!body.to_string().contains(synth_key));
    {
        let g = rec.lock().unwrap();
        assert!(!g.saw_query_key, "MUST NEVER send ?key= in query string");
        assert_eq!(g.last_api_key_header.as_deref(), Some(synth_key));
    }

    // 2. Qwen dynamic model discovery + Doubao manual_required
    let mut rq = client
        .post(format!("{}/api/hub/v1/connectors/qwen/models", base))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        rq = rq.header(k, v);
    }
    let q_res: Value = rq
        .json(&json!({
            "secret": { "apiKey": "synth_qwen_key_123456789" },
            "config": { "loopbackEndpointOverride": format!("{}/qwen/chat/completions", stub_url) }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_res["ok"], true);
    assert_eq!(q_res["modelListMode"], "dynamic");
    assert_eq!(q_res["models"].as_array().unwrap().len(), 2);

    let mut rd = client
        .post(format!("{}/api/hub/v1/connectors/doubao/models", base))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        rd = rd.header(k, v);
    }
    let d_res: Value = rd
        .json(&json!({
            "secret": { "apiKey": "synth_doubao_key_123456789" },
            "config": { "loopbackEndpointOverride": format!("{}/doubao/chat/completions", stub_url) }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(d_res["ok"], true);
    assert_eq!(d_res["modelListMode"], "manual_required");
    assert!(d_res["notice"].as_str().unwrap().contains("火山方舟"));

    // 3. Idempotent POST /connectors with Idempotency-Key + auto DM conversationId
    let mut e1 = client
        .post(format!("{}/api/hub/v1/connectors", base))
        .bearer_auth(&tok_alice)
        .header("Idempotency-Key", "idem-enroll-gem-001");
    for (k, v) in replay_headers() {
        e1 = e1.header(k, v);
    }
    let enrolled1: Value = e1
        .json(&json!({
            "providerId": "gemini",
            "displayName": "Gemini Alpha",
            "secret": { "apiKey": synth_key },
            "config": { "baseUrl": stub_url, "model": "gemini-2.5-flash" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conn_id = enrolled1["connector"]["connectorId"].as_str().unwrap().to_string();
    let conv_id = enrolled1["conversationId"].as_str().unwrap().to_string();
    assert!(!conv_id.is_empty());
    let orig_fp = enrolled1["connector"]["keyFingerprint"].as_str().unwrap().to_string();

    // Retry with same Idempotency-Key -> returns same connectorId & conversationId without duplicating
    let mut e2 = client
        .post(format!("{}/api/hub/v1/connectors", base))
        .bearer_auth(&tok_alice)
        .header("Idempotency-Key", "idem-enroll-gem-001");
    for (k, v) in replay_headers() {
        e2 = e2.header(k, v);
    }
    let enrolled2: Value = e2
        .json(&json!({
            "providerId": "gemini",
            "displayName": "Gemini Alpha",
            "secret": { "apiKey": synth_key },
            "config": { "baseUrl": stub_url, "model": "gemini-2.5-flash" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(enrolled2["connector"]["connectorId"], conn_id);
    assert_eq!(enrolled2["conversationId"], conv_id);

    // 4. Connector-bound POST /connectors/:id/models refreshes & persists models to encrypted vault
    let mut cm = client
        .post(format!("{}/api/hub/v1/connectors/{}/models", base, conn_id))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        cm = cm.header(k, v);
    }
    let cm_res: Value = cm.json(&json!({})).send().await.unwrap().json().await.unwrap();
    assert_eq!(cm_res["ok"], true);
    assert_eq!(cm_res["connectorId"], conn_id);
    assert_eq!(cm_res["models"].as_array().unwrap().len(), 2);

    // Verify vault file on disk is still encrypted and contains ZERO plaintext key
    let vault_disk = fs::read_to_string(dir.path().join("connectors-vault.json")).unwrap();
    assert!(vault_disk.contains("botark-hub-enc-v1"));
    assert!(!vault_disk.contains(synth_key));

    // 5. PATCH /connectors/:id/config preserves sealed key while updating all non-secret fields
    let mut pc = client
        .patch(format!("{}/api/hub/v1/connectors/{}/config", base, conn_id))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        pc = pc.header(k, v);
    }
    let patched: Value = pc
        .json(&json!({
            "displayName": "Gemini Architect",
            "config": {
                "model": "gemini-2.5-pro",
                "systemInstruction": "Always reply concisely.",
                "enableSearchGrounding": true,
                "showThinking": true,
                "thinkingLevel": "high"
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(patched["ok"], true);
    assert_eq!(patched["connector"]["alias"], "Gemini Architect");
    assert_eq!(patched["connector"]["keyVersion"], 1);
    assert_eq!(patched["connector"]["keyFingerprint"], orig_fp);
    assert_eq!(patched["connector"]["config"]["model"], "gemini-2.5-pro");
    assert_eq!(patched["connector"]["config"]["systemInstruction"], "Always reply concisely.");
    assert_eq!(patched["connector"]["config"]["enableSearchGrounding"], true);
    assert_eq!(patched["connector"]["config"]["showThinking"], true);
    assert_eq!(patched["connector"]["config"]["thinkingLevel"], "high");

    // 6. Execute chat run and verify full RHEA-665 §3 injection (systemInstruction, google_search, thinkingConfig, history)
    let mut pm = client
        .post(format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        pm = pm.header(k, v);
    }
    let _ = pm.json(&json!({ "text": "Earlier user context message" })).send().await.unwrap();

    let mut run_req = client
        .post(format!("{}/api/hub/v1/connector-runs", base))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        run_req = run_req.header(k, v);
    }
    let run_res: Value = run_req
        .json(&json!({
            "conversationId": conv_id,
            "providerId": "gemini",
            "connectorId": conn_id,
            "prompt": "Explain Rust async"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run_res["ok"], true);
    assert_eq!(run_res["model"], "gemini-2.5-pro");
    assert_eq!(run_res["thought"], "step-by-step reasoning");
    assert_eq!(run_res["usage"]["totalTokenCount"], 60);
    assert!(run_res["contextMetrics"]["cursorSeqAfter"].as_u64().unwrap() >= 1);
    assert!(!run_res.to_string().contains(synth_key));
    {
        let g = rec.lock().unwrap();
        let sent = g.last_chat_body.as_ref().unwrap();
        assert!(sent["systemInstruction"]["parts"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Always reply concisely."));
        assert_eq!(sent["tools"][0]["google_search"], json!({}));
        assert_eq!(sent["generationConfig"]["thinkingConfig"]["includeThoughts"], true);
        assert_eq!(sent["generationConfig"]["thinkingConfig"]["thinkingLevel"], "HIGH");
        assert!(sent["contents"].as_array().unwrap().len() >= 2);
        assert!(!g.saw_query_key);
    }

    // Clear systemInstruction via ""
    let mut clear_si = client
        .patch(format!("{}/api/hub/v1/connectors/{}/config", base, conn_id))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        clear_si = clear_si.header(k, v);
    }
    let cleared: Value = clear_si
        .json(&json!({ "config": { "systemInstruction": "" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(cleared["connector"]["config"].get("systemInstruction").is_none());

    // 7. MANDATORY SECURITY NEGATIVES (RHEA-665 §4)
    // 7a. Base URL swap guard (no new key -> 400 INVALID_INPUT + ZERO outbound HTTP call!)
    let calls_before = rec.lock().unwrap().models_calls;
    let mut swap_m = client
        .post(format!("{}/api/hub/v1/connectors/{}/models", base, conn_id))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        swap_m = swap_m.header(k, v);
    }
    let swap_m_resp = swap_m
        .json(&json!({ "config": { "baseUrl": "https://generativelanguage.googleapis.com" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(swap_m_resp.status(), 400);
    let swap_m_body: Value = swap_m_resp.json().await.unwrap();
    assert_eq!(swap_m_body["code"], "INVALID_INPUT");
    assert_eq!(rec.lock().unwrap().models_calls, calls_before);

    let mut swap_c = client
        .patch(format!("{}/api/hub/v1/connectors/{}/config", base, conn_id))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        swap_c = swap_c.header(k, v);
    }
    let swap_c_resp = swap_c
        .json(&json!({ "config": { "baseUrl": "https://generativelanguage.googleapis.com" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(swap_c_resp.status(), 400);
    assert_eq!(swap_c_resp.json::<Value>().await.unwrap()["code"], "INVALID_INPUT");

    // 7b. Secret-in-config guard (`400 INVALID_INPUT`)
    let mut sic = client
        .post(format!("{}/api/hub/v1/connectors/gemini/models", base))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        sic = sic.header(k, v);
    }
    let sic_resp = sic
        .json(&json!({ "config": { "apiKey": synth_key } }))
        .send()
        .await
        .unwrap();
    assert_eq!(sic_resp.status(), 400);
    let sic_txt = sic_resp.text().await.unwrap();
    assert!(sic_txt.contains("INVALID_INPUT"));
    assert!(!sic_txt.contains(synth_key));

    // 7c. SSRF guard (metadata IP, RFC1918, non-loopback HTTP -> 400 UNSAFE_ENDPOINT)
    for bad_url in [
        "http://169.254.169.254",
        "https://10.0.0.1",
        "http://generativelanguage.googleapis.com",
    ] {
        let mut sr = client
            .post(format!("{}/api/hub/v1/connectors/gemini/models", base))
            .bearer_auth(&tok_alice);
        for (k, v) in replay_headers() {
            sr = sr.header(k, v);
        }
        let s_resp = sr
            .json(&json!({ "secret": { "apiKey": synth_key }, "config": { "baseUrl": bad_url } }))
            .send()
            .await
            .unwrap();
        assert_eq!(s_resp.status(), 400, "SSRF URL {} must fail 400", bad_url);
        let stxt = s_resp.text().await.unwrap();
        assert!(stxt.contains("UNSAFE_ENDPOINT"));
        assert!(!stxt.contains(synth_key));
    }

    // 7d. Zero secret echo on upstream 401/403/429/502 (even though stub echoes key in body!)
    for (up_st, exp_st, exp_code) in [
        (401u16, 401u16, "UPSTREAM_HTTP_401"),
        (403, 403, "UPSTREAM_HTTP_403"),
        (429, 429, "UPSTREAM_HTTP_429"),
        (500, 502, "UPSTREAM_HTTP_5XX"),
    ] {
        rec.lock().unwrap().force_status = Some(up_st);
        let mut ur = client
            .post(format!("{}/api/hub/v1/connectors/{}/models", base, conn_id))
            .bearer_auth(&tok_alice);
        for (k, v) in replay_headers() {
            ur = ur.header(k, v);
        }
        let u_resp = ur.json(&json!({})).send().await.unwrap();
        assert_eq!(u_resp.status().as_u16(), exp_st);
        let utxt = u_resp.text().await.unwrap();
        assert!(utxt.contains(exp_code), "expected {}, got {}", exp_code, utxt);
        assert!(!utxt.contains(synth_key), "MUST NEVER echo API key in error response");
    }
    rec.lock().unwrap().force_status = None;

    // 7e. Cross-account (403 FORBIDDEN) & cross-tenant (404 NOT_FOUND) ACL
    let mut ca = client
        .patch(format!("{}/api/hub/v1/connectors/{}/config", base, conn_id))
        .bearer_auth(&tok_bob);
    for (k, v) in replay_headers() {
        ca = ca.header(k, v);
    }
    assert_eq!(
        ca.json(&json!({ "displayName": "Hijacked" })).send().await.unwrap().status(),
        403
    );

    let mut ct = client
        .post(format!("{}/api/hub/v1/connectors/{}/models", base, conn_id))
        .bearer_auth(&tok_carol);
    for (k, v) in replay_headers() {
        ct = ct.header(k, v);
    }
    assert_eq!(ct.json(&json!({})).send().await.unwrap().status(), 404);

    // 7f. Revoked connector guard (`403 REVOKED`)
    let mut rev = client
        .delete(format!("{}/api/hub/v1/connectors/{}", base, conn_id))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        rev = rev.header(k, v);
    }
    assert_eq!(rev.send().await.unwrap().status(), 200);

    let mut after_rev = client
        .patch(format!("{}/api/hub/v1/connectors/{}/config", base, conn_id))
        .bearer_auth(&tok_alice);
    for (k, v) in replay_headers() {
        after_rev = after_rev.header(k, v);
    }
    let ar_resp = after_rev
        .json(&json!({ "displayName": "Ghost" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ar_resp.status(), 403);
    assert_eq!(ar_resp.json::<Value>().await.unwrap()["code"], "REVOKED");

    hub_handle.abort();
    stub_handle.abort();
}
