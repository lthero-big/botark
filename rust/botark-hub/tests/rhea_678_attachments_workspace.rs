//! Integration, multimodal byte-assertion, fail-closed security, workspace boundary,
//! and real run cancellation tests for `RHEA-678` (Rust-First Hub backend).

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::EncryptedFileStorageBackend;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;

// Deterministic valid 1x1 PNG (67 bytes)
const SYN_PNG_1X1_B64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// Deterministic valid minimal JPEG magic + EOI
const SYN_JPEG_BYTES: &[u8] = &[
    0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01, 0x01, 0x00, 0x00,
    0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xDB, 0x00, 0x04, 0x00, 0x01, 0xFF, 0xD9,
];

// Minimal valid PDF bytes
const SYN_PDF_BYTES: &[u8] = b"%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n";

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r678_{}", random_hex(8))),
    ]
}

#[derive(Default)]
struct MultimodalStubRecorder {
    gemini_bodies: Vec<Value>,
    openai_bodies: Vec<Value>,
    saw_query_key: bool,
    last_gemini_key_header: Option<String>,
    delay_ms: u64,
}

async fn spawn_multimodal_upstream_stub(
    rec: Arc<Mutex<MultimodalStubRecorder>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/v1beta/models/{model_action}",
            post(
                |State(r): State<Arc<Mutex<MultimodalStubRecorder>>>,
                 headers: HeaderMap,
                 Query(q): Query<HashMap<String, String>>,
                 Json(body): Json<Value>| async move {
                    let delay_ms = {
                        let mut g = r.lock().unwrap();
                        if q.contains_key("key") {
                            g.saw_query_key = true;
                        }
                        g.last_gemini_key_header = headers
                            .get("x-goog-api-key")
                            .and_then(|v| v.to_str().ok())
                            .map(String::from);
                        g.gemini_bodies.push(body.clone());
                        g.delay_ms
                    };
                    if delay_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                    }
                    let contents = body
                        .get("contents")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let mut inline_count = 0usize;
                    for turn in &contents {
                        if let Some(parts) = turn.get("parts").and_then(|p| p.as_array()) {
                            for p in parts {
                                if p.get("inlineData").is_some() {
                                    inline_count += 1;
                                }
                            }
                        }
                    }
                    let reply = format!("Gemini saw {} inlineData part(s)", inline_count);
                    let sse = format!(
                        "data: {}\n\ndata: {}\n\n",
                        json!({
                            "candidates": [{
                                "content": { "parts": [{ "text": reply }] },
                                "finishReason": "STOP"
                            }]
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
        .route(
            "/openai/chat/completions",
            post(
                |State(r): State<Arc<Mutex<MultimodalStubRecorder>>>,
                 Json(body): Json<Value>| async move {
                    {
                        let mut g = r.lock().unwrap();
                        g.openai_bodies.push(body.clone());
                    }
                    let mut img_count = 0usize;
                    if let Some(msgs) = body.get("messages").and_then(|v| v.as_array()) {
                        for m in msgs {
                            if let Some(parts) = m.get("content").and_then(|c| c.as_array()) {
                                for p in parts {
                                    if p.get("type").and_then(|t| t.as_str()) == Some("image_url") {
                                        img_count += 1;
                                    }
                                }
                            }
                        }
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "choices": [{
                                "message": {
                                    "content": format!("OpenAI-compat saw {} image_url part(s)", img_count)
                                }
                            }]
                        })),
                    )
                },
            ),
        )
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
        .with_state(rec);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), handle)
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

async fn start_hub() -> (
    String,
    Arc<HubEngine>,
    tempfile_dir::TempDir,
    tokio::task::JoinHandle<()>,
) {
    let dir = tempfile_dir::TempDir::new("rhea678");
    let master = generate_master_key_base64url();
    let storage = Arc::new(
        EncryptedFileStorageBackend::new(dir.path(), &master, "hub-rhea678-test").unwrap(),
    );
    let hub = HubEngine::new(
        HubConfig {
            hub_id: "hub-rhea678-test".into(),
            bootstrap_token: "bootstrap_rhea678_secret_123456".into(),
            master_key_base64url: master,
            allow_loopback_connectors: true,
            allow_synthetic_relay: true,
            require_replay_headers: true,
            ..HubConfig::default()
        },
        storage,
    )
    .unwrap();
    let _ = hub.ensure_user(
        "alice",
        "Alice#Pass123",
        Some("Alice"),
        Some("default"),
        Some("acct_alice"),
        Some("usr_alice"),
        Some("owner"),
    );
    let _ = hub.ensure_user(
        "bob",
        "Bob#Pass123",
        Some("Bob"),
        Some("default"),
        Some("acct_bob"),
        Some("usr_bob"),
        Some("member"),
    );
    let _ = hub.ensure_user(
        "carol",
        "Carol#Pass123",
        Some("Carol"),
        Some("tenant_other"),
        Some("acct_carol"),
        Some("usr_carol"),
        Some("owner"),
    );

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
    (format!("http://{}", addr), hub, dir, handle)
}

async fn login(client: &reqwest::Client, base: &str, u: &str, p: &str, tenant: &str) -> String {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let res: Value = req
        .json(&json!({
            "username": u,
            "password": p,
            "tenantId": tenant,
            "deviceName": format!("{}-dev", u),
            "platform": "mac"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    res["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

async fn authed_post(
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

async fn authed_get(client: &reqwest::Client, url: &str, token: &str) -> reqwest::Response {
    let mut req = client.get(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    req.send().await.unwrap()
}

#[allow(clippy::too_many_arguments)]
async fn create_dm_conversation(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    title: &str,
    owner_id: &str,
    account_id: &str,
    provider_id: &str,
    bot_id: &str,
) -> String {
    let res = authed_post(
        client,
        &format!("{}/api/hub/v1/conversations", base),
        token,
        json!({
            "kind": "dm",
            "title": title,
            "participants": [
                { "participantId": owner_id, "kind": "human", "role": "owner", "displayName": owner_id },
                {
                    "participantId": format!("hub-rhea678-test::{}::{}::{}", provider_id, account_id, bot_id),
                    "kind": "bot",
                    "role": "member",
                    "displayName": title,
                    "platformId": provider_id,
                    "accountId": account_id,
                    "route": {
                        "hubId": "hub-rhea678-test",
                        "providerId": provider_id,
                        "accountId": account_id,
                        "botId": bot_id
                    }
                }
            ]
        }),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CREATED);
    let body: Value = res.json().await.unwrap();
    body["data"]["conversationId"]
        .as_str()
        .or_else(|| body["conversationId"].as_str())
        .expect("conversationId")
        .to_string()
}

#[tokio::test]
async fn t_att_01_multimodal_gemini_and_doubao_ep_forwarding_with_role_alternation() {
    let (base, _hub, _dir, _h1) = start_hub().await;
    let rec = Arc::new(Mutex::new(MultimodalStubRecorder::default()));
    let (stub_url, _h2) = spawn_multimodal_upstream_stub(Arc::clone(&rec)).await;
    let client = reqwest::Client::new();
    let alice_token = login(&client, &base, "alice", "Alice#Pass123", "default").await;

    // 1. Configure Gemini connector pointing at synthetic stub
    let conn_res = authed_post(
        &client,
        &format!("{}/api/hub/v1/connectors", base),
        &alice_token,
        json!({
            "providerId": "gemini",
            "alias": "Gemini Vision",
            "botId": "bot_gem_vis",
            "secret": { "apiKey": "TEST_SYNTHETIC_GEMINI_KEY_678" },
            "config": { "baseUrl": stub_url, "model": "gemini-2.5-flash" }
        }),
    )
    .await;
    assert!(conn_res.status().is_success());
    let conn_json: Value = conn_res.json().await.unwrap();
    let gemini_connector_id = conn_json["connector"]["connectorId"]
        .as_str()
        .or_else(|| conn_json["connectorId"].as_str())
        .expect("connectorId")
        .to_string();
    let conv_id = conn_json["conversationId"]
        .as_str()
        .or_else(|| conn_json["conversation"]["conversationId"].as_str())
        .expect("conversationId")
        .to_string();

    // 2. Upload PNG with idempotency key & verify deduplication
    let png_bytes = STANDARD.decode(SYN_PNG_1X1_B64).unwrap();
    let png_sha = sha256_hex(&png_bytes);
    let up1 = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_id),
        &alice_token,
        json!({
            "name": "chart-shot.png",
            "mimeType": "image/png",
            "dataBase64": SYN_PNG_1X1_B64,
            "idempotencyKey": "idem_png_01"
        }),
    )
    .await;
    assert_eq!(up1.status(), StatusCode::CREATED);
    let up1_json: Value = up1.json().await.unwrap();
    let att_png_id = up1_json["attachment"]["attachmentId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(up1_json["deduplicated"], false);
    assert_eq!(up1_json["attachment"]["sha256"], png_sha);

    let up1_dup = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_id),
        &alice_token,
        json!({
            "name": "chart-shot.png",
            "mimeType": "image/png",
            "dataBase64": SYN_PNG_1X1_B64,
            "idempotencyKey": "idem_png_01"
        }),
    )
    .await;
    assert_eq!(up1_dup.status(), StatusCode::OK);
    let up1_dup_json: Value = up1_dup.json().await.unwrap();
    assert_eq!(up1_dup_json["deduplicated"], true);
    assert_eq!(up1_dup_json["attachment"]["attachmentId"], att_png_id);

    // 3. Upload JPEG
    let jpeg_b64 = STANDARD.encode(SYN_JPEG_BYTES);
    let jpeg_sha = sha256_hex(SYN_JPEG_BYTES);
    let up2 = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_id),
        &alice_token,
        json!({
            "name": "photo.jpg",
            "mimeType": "image/jpeg",
            "dataBase64": jpeg_b64
        }),
    )
    .await;
    assert_eq!(up2.status(), StatusCode::CREATED);
    let att_jpg_id = up2.json::<Value>().await.unwrap()["attachment"]["attachmentId"]
        .as_str()
        .unwrap()
        .to_string();

    // 4. First turn: text + 2 images -> forward to Gemini stub
    let msg1 = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id),
        &alice_token,
        json!({
            "text": "请对比这两张图",
            "attachmentIds": [&att_png_id, &att_jpg_id]
        }),
    )
    .await;
    assert_eq!(msg1.status(), StatusCode::CREATED);
    let msg1_json: Value = msg1.json().await.unwrap();
    assert_eq!(
        msg1_json["data"]["attachments"].as_array().unwrap().len(),
        2
    );

    let run1 = authed_post(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &alice_token,
        json!({
            "providerId": "gemini",
            "connectorId": &gemini_connector_id,
            "conversationId": &conv_id,
            "prompt": "请对比这两张图",
            "attachmentIds": [&att_png_id, &att_jpg_id]
        }),
    )
    .await;
    assert_eq!(run1.status(), StatusCode::ACCEPTED);
    let run1_json: Value = run1.json().await.unwrap();
    assert!(run1_json["finalText"]
        .as_str()
        .unwrap()
        .contains("Gemini saw 2 inlineData part(s)"));

    // Assert exact decoded bytes + x-goog-api-key + zero ?key=
    {
        let g = rec.lock().unwrap();
        assert!(!g.saw_query_key, "API key MUST NEVER appear in query string");
        assert_eq!(
            g.last_gemini_key_header.as_deref(),
            Some("TEST_SYNTHETIC_GEMINI_KEY_678")
        );
        let body = g.gemini_bodies.last().unwrap();
        let last_turn = body["contents"].as_array().unwrap().last().unwrap();
        assert_eq!(last_turn["role"], "user");
        let parts = last_turn["parts"].as_array().unwrap();
        let inline_parts: Vec<&Value> = parts
            .iter()
            .filter(|p| p.get("inlineData").is_some())
            .collect();
        assert_eq!(inline_parts.len(), 2);
        let got_png = STANDARD
            .decode(inline_parts[0]["inlineData"]["data"].as_str().unwrap())
            .unwrap();
        let got_jpg = STANDARD
            .decode(inline_parts[1]["inlineData"]["data"].as_str().unwrap())
            .unwrap();
        assert_eq!(sha256_hex(&got_png), png_sha);
        assert_eq!(sha256_hex(&got_jpg), jpeg_sha);
    }

    // 5. Second turn: pure attachment-only message (empty text) AFTER prior history
    let up3 = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_id),
        &alice_token,
        json!({
            "name": "pure-image.png",
            "mimeType": "image/png",
            "dataBase64": SYN_PNG_1X1_B64
        }),
    )
    .await;
    assert_eq!(up3.status(), StatusCode::CREATED);
    let att_pure_id = up3.json::<Value>().await.unwrap()["attachment"]["attachmentId"]
        .as_str()
        .unwrap()
        .to_string();

    let msg2 = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id),
        &alice_token,
        json!({
            "text": "",
            "attachmentIds": [&att_pure_id]
        }),
    )
    .await;
    assert_eq!(msg2.status(), StatusCode::CREATED);

    let run2 = authed_post(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &alice_token,
        json!({
            "providerId": "gemini",
            "connectorId": &gemini_connector_id,
            "conversationId": &conv_id,
            "prompt": "",
            "attachmentIds": [&att_pure_id]
        }),
    )
    .await;
    assert_eq!(run2.status(), StatusCode::ACCEPTED);
    {
        let g = rec.lock().unwrap();
        let body = g.gemini_bodies.last().unwrap();
        let contents = body["contents"].as_array().unwrap();
        assert!(!contents.is_empty());
        for pair in contents.windows(2) {
            assert_ne!(
                pair[0]["role"], pair[1]["role"],
                "Gemini contents must never have consecutive same-role turns: {:?}",
                contents
            );
        }
        let last_parts = contents.last().unwrap()["parts"].as_array().unwrap();
        assert!(last_parts.iter().any(|p| p.get("inlineData").is_some()));
        assert!(!last_parts
            .iter()
            .any(|p| p.get("text").and_then(|t| t.as_str()) == Some("")));
    }

    // 6. Doubao custom endpoint (`ep-20260401-vision`) MUST NOT be false-positive blocked
    let doubao_conn = authed_post(
        &client,
        &format!("{}/api/hub/v1/connectors", base),
        &alice_token,
        json!({
            "providerId": "doubao",
            "alias": "Doubao Vision EP",
            "botId": "bot_doubao_ep",
            "secret": { "apiKey": "TEST_DOUBAO_KEY_678" },
            "config": {
                "loopbackEndpointOverride": format!("{}/openai/chat/completions", stub_url),
                "model": "ep-20260401-vision"
            }
        }),
    )
    .await;
    assert!(doubao_conn.status().is_success());
    let doubao_json: Value = doubao_conn.json().await.unwrap();
    let doubao_conn_id = doubao_json["connector"]["connectorId"]
        .as_str()
        .or_else(|| doubao_json["connectorId"].as_str())
        .unwrap()
        .to_string();
    let doubao_conv_id = doubao_json["conversationId"].as_str().unwrap().to_string();

    let up_d = authed_post(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/attachments",
            base, doubao_conv_id
        ),
        &alice_token,
        json!({
            "name": "ep-img.png",
            "mimeType": "image/png",
            "dataBase64": SYN_PNG_1X1_B64
        }),
    )
    .await;
    assert_eq!(up_d.status(), StatusCode::CREATED);
    let att_d_id = up_d.json::<Value>().await.unwrap()["attachment"]["attachmentId"]
        .as_str()
        .unwrap()
        .to_string();

    let run_d = authed_post(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &alice_token,
        json!({
            "providerId": "doubao",
            "connectorId": &doubao_conn_id,
            "conversationId": &doubao_conv_id,
            "prompt": "描述这张图",
            "attachmentIds": [&att_d_id]
        }),
    )
    .await;
    assert_eq!(run_d.status(), StatusCode::ACCEPTED);
    let run_d_json: Value = run_d.json().await.unwrap();
    assert!(run_d_json["finalText"]
        .as_str()
        .unwrap()
        .contains("OpenAI-compat saw 1 image_url part(s)"));
    {
        let g = rec.lock().unwrap();
        let body = g.openai_bodies.last().unwrap();
        let last_msg = body["messages"].as_array().unwrap().last().unwrap();
        let content_arr = last_msg["content"].as_array().unwrap();
        let url_str = content_arr
            .iter()
            .find_map(|p| {
                p.get("image_url")
                    .and_then(|u| u.get("url"))
                    .and_then(|s| s.as_str())
            })
            .expect("image_url data URL");
        assert!(url_str.starts_with("data:image/png;base64,"));
        let decoded = STANDARD
            .decode(url_str.trim_start_matches("data:image/png;base64,"))
            .unwrap();
        assert_eq!(sha256_hex(&decoded), png_sha);
    }

    // 7. PDF sent to OpenAI-compat Doubao -> 415 PROVIDER_UNSUPPORTED_ATTACHMENT
    let up_pdf = authed_post(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/attachments",
            base, doubao_conv_id
        ),
        &alice_token,
        json!({
            "name": "spec.pdf",
            "mimeType": "application/pdf",
            "dataBase64": STANDARD.encode(SYN_PDF_BYTES)
        }),
    )
    .await;
    assert_eq!(up_pdf.status(), StatusCode::CREATED);
    let att_pdf_id = up_pdf.json::<Value>().await.unwrap()["attachment"]["attachmentId"]
        .as_str()
        .unwrap()
        .to_string();
    let run_pdf = authed_post(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &alice_token,
        json!({
            "providerId": "doubao",
            "connectorId": &doubao_conn_id,
            "conversationId": &doubao_conv_id,
            "prompt": "read pdf",
            "attachmentIds": [&att_pdf_id]
        }),
    )
    .await;
    assert_eq!(run_pdf.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    let err_pdf: Value = run_pdf.json().await.unwrap();
    assert_eq!(err_pdf["code"], "PROVIDER_UNSUPPORTED_ATTACHMENT");

    // 8. isolatedRun + attachments -> 403 ISOLATED_RUN_ATTACHMENT_FORBIDDEN
    let run_iso = authed_post(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &alice_token,
        json!({
            "providerId": "gemini",
            "connectorId": &gemini_connector_id,
            "conversationId": &conv_id,
            "prompt": "isolated with image",
            "isolatedRun": true,
            "attachmentIds": [&att_png_id]
        }),
    )
    .await;
    assert_eq!(run_iso.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        run_iso.json::<Value>().await.unwrap()["code"],
        "ISOLATED_RUN_ATTACHMENT_FORBIDDEN"
    );
}

#[tokio::test]
async fn t_att_02_03_04_06_acl_shredding_headers_and_negative_security() {
    let (base, hub, dir, _h1) = start_hub().await;
    let client = reqwest::Client::new();
    let alice_token = login(&client, &base, "alice", "Alice#Pass123", "default").await;
    let bob_token = login(&client, &base, "bob", "Bob#Pass123", "default").await;
    let carol_token = login(&client, &base, "carol", "Carol#Pass123", "tenant_other").await;

    let conv_a = create_dm_conversation(
        &client,
        &base,
        &alice_token,
        "Alice A",
        "usr_alice",
        "acct_alice",
        "gemini",
        "bot_a",
    )
    .await;
    let conv_b = create_dm_conversation(
        &client,
        &base,
        &alice_token,
        "Alice B",
        "usr_alice",
        "acct_alice",
        "gemini",
        "bot_b",
    )
    .await;

    // Upload valid PNG in conv_a (with path traversal name -> sanitized)
    let up = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_a),
        &alice_token,
        json!({
            "name": "../../etc/evil\"name.png",
            "mimeType": "image/png",
            "dataBase64": SYN_PNG_1X1_B64
        }),
    )
    .await;
    assert_eq!(up.status(), StatusCode::CREATED);
    let up_json: Value = up.json().await.unwrap();
    let att_id = up_json["attachment"]["attachmentId"]
        .as_str()
        .unwrap()
        .to_string();
    let sanitized_name = up_json["attachment"]["name"].as_str().unwrap();
    assert!(!sanitized_name.contains(".."));
    assert!(!sanitized_name.contains('/'));

    // Verify encrypted blob exists on disk at attachments/<att_id>.bin.enc
    let blob_path = dir
        .path()
        .join("attachments")
        .join(format!("{}.bin.enc", att_id));
    assert!(
        blob_path.exists(),
        "encrypted attachment blob must be stored on disk"
    );
    let raw_disk = fs::read_to_string(&blob_path).unwrap();
    assert!(raw_disk.contains("botark-hub-att-v1"));
    assert!(!raw_disk.contains(SYN_PNG_1X1_B64));

    // Binary download security headers (?download=1)
    let dl = authed_get(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/attachments/{}?download=1",
            base, conv_a, att_id
        ),
        &alice_token,
    )
    .await;
    assert_eq!(dl.status(), StatusCode::OK);
    assert_eq!(dl.headers().get("content-type").unwrap(), "image/png");
    assert_eq!(
        dl.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );
    assert_eq!(
        dl.headers().get("cache-control").unwrap(),
        "private, no-store"
    );
    assert_eq!(
        dl.headers().get("content-security-policy").unwrap(),
        "default-src 'none'; sandbox"
    );
    let cd = dl
        .headers()
        .get("content-disposition")
        .unwrap()
        .to_str()
        .unwrap();
    assert!(cd.starts_with("attachment;"));
    assert!(cd.contains("filename*="));
    let dl_bytes = dl.bytes().await.unwrap();
    assert_eq!(
        dl_bytes.as_ref(),
        STANDARD.decode(SYN_PNG_1X1_B64).unwrap().as_slice()
    );

    // Cross-account read (bob) -> 403
    let bob_read = authed_get(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/attachments/{}",
            base, conv_a, att_id
        ),
        &bob_token,
    )
    .await;
    assert_eq!(bob_read.status(), StatusCode::FORBIDDEN);

    // Cross-tenant read (carol) -> 403
    let carol_read = authed_get(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/attachments/{}",
            base, conv_a, att_id
        ),
        &carol_token,
    )
    .await;
    assert!(matches!(
        carol_read.status(),
        StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
    ));

    // Cross-conversation read (alice via conv_b) -> 403/404
    let cross_conv_read = authed_get(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/attachments/{}",
            base, conv_b, att_id
        ),
        &alice_token,
    )
    .await;
    assert!(matches!(
        cross_conv_read.status(),
        StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
    ));

    // Cross-conversation bind (alice tries to attach conv_a's staged att to conv_b) -> 403
    let cross_conv_bind = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_b),
        &alice_token,
        json!({ "text": "steal", "attachmentIds": [&att_id] }),
    )
    .await;
    assert!(matches!(
        cross_conv_bind.status(),
        StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
    ));

    // Missing `attachment:read` scope (paired device with only sync:read/write) -> 403
    let pairing = hub
        .issue_pairing_challenge(
            Some("default"),
            Some("acct_alice"),
            "usr_alice",
            None,
            Some(vec!["sync:read".into(), "sync:write".into()]),
            Some(60_000),
        )
        .unwrap();
    let paired = hub
        .complete_pairing(
            &pairing.pairing_token,
            "Narrow Scope Device",
            Some("ios"),
            None,
            Some(vec!["sync:read".into(), "sync:write".into()]),
        )
        .unwrap();
    let narrow_read = authed_get(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/attachments/{}",
            base, conv_a, att_id
        ),
        &paired.access_token,
    )
    .await;
    assert_eq!(narrow_read.status(), StatusCode::FORBIDDEN);
    assert!(matches!(
        narrow_read.json::<Value>().await.unwrap()["code"].as_str(),
        Some("FORBIDDEN" | "SCOPE_FORBIDDEN")
    ));

    // Spoofed PNG (JPEG magic declared as image/png) -> 415 MIME_MISMATCH
    let spoof = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_a),
        &alice_token,
        json!({
            "name": "fake.png",
            "mimeType": "image/png",
            "dataBase64": STANDARD.encode(SYN_JPEG_BYTES)
        }),
    )
    .await;
    assert_eq!(spoof.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(spoof.json::<Value>().await.unwrap()["code"], "MIME_MISMATCH");

    // SVG XSS -> 415
    let svg = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_a),
        &alice_token,
        json!({
            "name": "xss.svg",
            "mimeType": "image/svg+xml",
            "dataBase64": STANDARD.encode(b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")
        }),
    )
    .await;
    assert_eq!(svg.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // Secret in text attachment -> 422 SECRET_DETECTED
    let secret_txt = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_a),
        &alice_token,
        json!({
            "name": "notes.txt",
            "mimeType": "text/plain",
            "dataBase64": STANDARD.encode(b"OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456")
        }),
    )
    .await;
    assert!(matches!(
        secret_txt.status(),
        StatusCode::UNPROCESSABLE_ENTITY | StatusCode::BAD_REQUEST
    ));

    // Empty attachment -> 400
    let empty = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_a),
        &alice_token,
        json!({
            "name": "empty.txt",
            "mimeType": "text/plain",
            "dataBase64": ""
        }),
    )
    .await;
    assert_eq!(empty.status(), StatusCode::BAD_REQUEST);

    // AAD tamper test: upload second attachment, swap encrypted files on disk -> decrypt fails!
    let up2 = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_a),
        &alice_token,
        json!({
            "name": "second.png",
            "mimeType": "image/png",
            "dataBase64": SYN_PNG_1X1_B64
        }),
    )
    .await;
    assert_eq!(up2.status(), StatusCode::CREATED);
    let att2_id = up2.json::<Value>().await.unwrap()["attachment"]["attachmentId"]
        .as_str()
        .unwrap()
        .to_string();
    let blob2_path = dir
        .path()
        .join("attachments")
        .join(format!("{}.bin.enc", att2_id));
    fs::copy(&blob_path, &blob2_path).unwrap();
    let tampered = authed_get(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/attachments/{}?download=1",
            base, conv_a, att2_id
        ),
        &alice_token,
    )
    .await;
    assert!(
        tampered.status().is_server_error() || tampered.status() == StatusCode::FORBIDDEN,
        "AAD-bound blob swap MUST fail decryption, got {}",
        tampered.status()
    );

    // Bind att_id to a message, then delete message -> physical blob shredded + subsequent GET fails!
    let posted = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, conv_a),
        &alice_token,
        json!({ "text": "with pic", "attachmentIds": [&att_id] }),
    )
    .await;
    assert_eq!(posted.status(), StatusCode::CREATED);
    let msg_id = posted.json::<Value>().await.unwrap()["data"]["messageId"]
        .as_str()
        .unwrap()
        .to_string();

    let mut del_req = client
        .delete(format!(
            "{}/api/hub/v1/conversations/{}/messages/{}",
            base, conv_a, msg_id
        ))
        .bearer_auth(&alice_token);
    for (k, v) in replay_headers() {
        del_req = del_req.header(k, v);
    }
    let del_res = del_req.send().await.unwrap();
    assert_eq!(del_res.status(), StatusCode::OK);
    assert!(
        !blob_path.exists(),
        "deleted message must shred encrypted attachment blob"
    );

    let after_del = authed_get(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/attachments/{}",
            base, conv_a, att_id
        ),
        &alice_token,
    )
    .await;
    assert!(matches!(
        after_del.status(),
        StatusCode::GONE | StatusCode::NOT_FOUND
    ));
}

#[tokio::test]
async fn t_run_cancel_aborts_inflight_upstream_request() {
    let (base, _hub, _dir, _h1) = start_hub().await;
    let rec = Arc::new(Mutex::new(MultimodalStubRecorder {
        delay_ms: 4_000,
        ..Default::default()
    }));
    let (stub_url, _h2) = spawn_multimodal_upstream_stub(Arc::clone(&rec)).await;
    let client = reqwest::Client::new();
    let alice_token = login(&client, &base, "alice", "Alice#Pass123", "default").await;

    let conn_res = authed_post(
        &client,
        &format!("{}/api/hub/v1/connectors", base),
        &alice_token,
        json!({
            "providerId": "gemini",
            "alias": "Slow Gemini",
            "botId": "bot_slow",
            "secret": { "apiKey": "TEST_SLOW_KEY" },
            "config": { "baseUrl": stub_url, "model": "gemini-2.5-flash" }
        }),
    )
    .await;
    let conn_json: Value = conn_res.json().await.unwrap();
    let conn_id = conn_json["connector"]["connectorId"]
        .as_str()
        .or_else(|| conn_json["connectorId"].as_str())
        .unwrap()
        .to_string();
    let conv_id = conn_json["conversationId"].as_str().unwrap().to_string();

    let run_id = format!("req_cancel_{}", random_hex(6));
    let client_bg = client.clone();
    let base_bg = base.clone();
    let tok_bg = alice_token.clone();
    let run_id_bg = run_id.clone();

    let started = std::time::Instant::now();
    let run_task = tokio::spawn(async move {
        authed_post(
            &client_bg,
            &format!("{}/api/hub/v1/connector-runs", base_bg),
            &tok_bg,
            json!({
                "providerId": "gemini",
                "requestId": run_id_bg,
                "connectorId": conn_id,
                "conversationId": conv_id,
                "prompt": "slow prompt"
            }),
        )
        .await
    });

    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    let cancel_res = authed_post(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &alice_token,
        json!({
            "action": "cancel",
            "requestId": run_id
        }),
    )
    .await;
    assert_eq!(cancel_res.status(), StatusCode::ACCEPTED);
    let cancel_json: Value = cancel_res.json().await.unwrap();
    assert_eq!(cancel_json["cancelled"], true);

    let run_res = run_task.await.unwrap();
    assert!(
        started.elapsed() < std::time::Duration::from_millis(2_500),
        "run should abort promptly instead of waiting full 4s upstream delay"
    );
    assert_eq!(run_res.status(), StatusCode::OK);
    let run_res_json: Value = run_res.json().await.unwrap();
    assert_eq!(run_res_json["cancelled"], true);
    assert_eq!(run_res_json["completed"], false);
}

#[tokio::test]
async fn t_ws_01_02_03_workspace_boundary_and_catalog_capabilities() {
    let (base, _hub, _dir, _h1) = start_hub().await;
    let client = reqwest::Client::new();
    let alice_token = login(&client, &base, "alice", "Alice#Pass123", "default").await;
    let bob_token = login(&client, &base, "bob", "Bob#Pass123", "default").await;

    let conv_id = create_dm_conversation(
        &client,
        &base,
        &alice_token,
        "Alice WS",
        "usr_alice",
        "acct_alice",
        "gemini",
        "bot_ws",
    )
    .await;

    // 1. Catalog exposes attachment/parameter/workspace capabilities across all 14 platforms
    let cat_res = authed_get(
        &client,
        &format!("{}/api/hub/v1/connectors/catalog", base),
        &alice_token,
    )
    .await;
    assert_eq!(cat_res.status(), StatusCode::OK);
    let cat_json: Value = cat_res.json().await.unwrap();
    let platforms = cat_json["platforms"].as_array().unwrap();
    assert_eq!(platforms.len(), 14);
    let gemini_cap = platforms
        .iter()
        .find(|p| p["providerId"] == "gemini")
        .unwrap();
    assert_eq!(gemini_cap["attachmentCapabilities"]["supported"], true);
    assert_eq!(gemini_cap["parameterCapabilities"]["supportsTemperature"], true);
    assert_eq!(
        gemini_cap["workspaceCapabilities"]["supportsRemoteSandbox"],
        false
    );
    let orca_cap = platforms
        .iter()
        .find(|p| p["providerId"] == "orca")
        .unwrap();
    assert_eq!(orca_cap["attachmentCapabilities"]["supported"], false);
    let ag_cap = platforms
        .iter()
        .find(|p| p["providerId"] == "antigravity")
        .unwrap();
    assert_eq!(
        ag_cap["workspaceCapabilities"]["supportsLocalNodeWorkspace"],
        true
    );

    // 2. Register online local node with 1 read_only workspace & 1 expired workspace
    let now = now_ms();
    let future_ms = now + 3_600_000;
    let past_ms = now - 60_000;
    let node_res = authed_post(
        &client,
        &format!("{}/api/hub/v1/nodes/status", base),
        &alice_token,
        json!({
            "nodeId": "node_mac_alice",
            "displayName": "Alice MacBook",
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": ["hub-rhea678-test::claude-code::acct_alice::bot_cc"],
            "authorizedWorkspaces": [
                {
                    "workspaceId": "ws_proj_ro",
                    "label": "BotArk Repo",
                    "rootDisplayHint": "~/projects/botark",
                    "accessMode": "read_only",
                    "boundConversationIds": [&conv_id],
                    "authorizedAtMs": now - 10_000,
                    "expiresAtMs": future_ms
                },
                {
                    "workspaceId": "ws_expired",
                    "label": "Expired Dir",
                    "rootDisplayHint": "~/projects/expired",
                    "accessMode": "read_write",
                    "boundConversationIds": [&conv_id],
                    "authorizedAtMs": now - 120_000,
                    "expiresAtMs": past_ms
                }
            ]
        }),
    )
    .await;
    assert_eq!(node_res.status(), StatusCode::OK);

    // 3. List conversation workspaces: separates localWorkspaces vs remoteWorkspaces
    let ws_res = authed_get(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/workspaces", base, conv_id),
        &alice_token,
    )
    .await;
    assert_eq!(ws_res.status(), StatusCode::OK);
    let ws_json: Value = ws_res.json().await.unwrap();
    let locals = ws_json["localWorkspaces"].as_array().unwrap();
    let remotes = ws_json["remoteWorkspaces"].as_array().unwrap();
    assert!(locals
        .iter()
        .any(|w| w["workspaceId"] == "ws_proj_ro" && w["nodeOnline"] == true));
    assert!(remotes
        .iter()
        .any(|w| w["sourceKind"] == "remote_hub_artifact"));

    // 4. Authorize read on ws_proj_ro -> 200 OK
    let ok_read = authed_post(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/workspaces/ws_proj_ro/authorize-op",
            base, conv_id
        ),
        &alice_token,
        json!({ "op": "read", "relativePath": "src/main.rs" }),
    )
    .await;
    assert_eq!(ok_read.status(), StatusCode::OK);

    // 5. Write on read_only workspace -> 403 WORKSPACE_WRITE_FORBIDDEN
    let deny_write = authed_post(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/workspaces/ws_proj_ro/authorize-op",
            base, conv_id
        ),
        &alice_token,
        json!({ "op": "write", "relativePath": "src/main.rs" }),
    )
    .await;
    assert_eq!(deny_write.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        deny_write.json::<Value>().await.unwrap()["code"],
        "WORKSPACE_READ_ONLY"
    );

    // 6. Path escape -> 403 WORKSPACE_PATH_ESCAPE
    let deny_escape = authed_post(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/workspaces/ws_proj_ro/authorize-op",
            base, conv_id
        ),
        &alice_token,
        json!({ "op": "read", "relativePath": "../../etc/passwd" }),
    )
    .await;
    assert_eq!(deny_escape.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        deny_escape.json::<Value>().await.unwrap()["code"],
        "WORKSPACE_PATH_OUT_OF_BOUNDS"
    );

    // 7. Expired workspace -> 403 WORKSPACE_AUTH_EXPIRED
    let deny_exp = authed_post(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/workspaces/ws_expired/authorize-op",
            base, conv_id
        ),
        &alice_token,
        json!({ "op": "read", "relativePath": "README.md" }),
    )
    .await;
    assert_eq!(deny_exp.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        deny_exp.json::<Value>().await.unwrap()["code"],
        "WORKSPACE_ROOT_UNAUTHORIZED"
    );

    // 8. Forged local_authorized_node origin on upload -> rejected (fail-closed)
    let forged = authed_post(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base, conv_id),
        &alice_token,
        json!({
            "name": "spoof-origin.png",
            "mimeType": "image/png",
            "dataBase64": SYN_PNG_1X1_B64,
            "origin": {
                "sourceKind": "local_authorized_node",
                "nodeId": "node_nonexistent",
                "workspaceId": "ws_fake",
                "accessMode": "read_only",
                "relativePath": "a.png",
                "trustBoundary": "local_authorized"
            }
        }),
    )
    .await;
    assert!(matches!(
        forged.status(),
        StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN | StatusCode::SERVICE_UNAVAILABLE
    ));

    // 9. Cross-account workspace authorize-op (bob) -> 403
    let bob_ws = authed_post(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/workspaces/ws_proj_ro/authorize-op",
            base, conv_id
        ),
        &bob_token,
        json!({ "op": "read", "relativePath": "src/main.rs" }),
    )
    .await;
    assert_eq!(bob_ws.status(), StatusCode::FORBIDDEN);

    // 10. Mark node offline -> 503 EXECUTION_NODE_OFFLINE
    let off_res = authed_post(
        &client,
        &format!("{}/api/hub/v1/nodes/status", base),
        &alice_token,
        json!({
            "nodeId": "node_mac_alice",
            "displayName": "Alice MacBook",
            "platform": "mac",
            "status": "offline",
            "exposedBotKeys": ["hub-rhea678-test::claude-code::acct_alice::bot_cc"],
            "authorizedWorkspaces": [
                {
                    "workspaceId": "ws_proj_ro",
                    "label": "BotArk Repo",
                    "rootDisplayHint": "~/projects/botark",
                    "accessMode": "read_only",
                    "boundConversationIds": [&conv_id],
                    "authorizedAtMs": now - 10_000,
                    "expiresAtMs": future_ms
                }
            ]
        }),
    )
    .await;
    assert_eq!(off_res.status(), StatusCode::OK);
    let deny_off = authed_post(
        &client,
        &format!(
            "{}/api/hub/v1/conversations/{}/workspaces/ws_proj_ro/authorize-op",
            base, conv_id
        ),
        &alice_token,
        json!({ "op": "read", "relativePath": "src/main.rs" }),
    )
    .await;
    assert_eq!(deny_off.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        deny_off.json::<Value>().await.unwrap()["code"],
        "EXECUTION_NODE_OFFLINE"
    );
}
