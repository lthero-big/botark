//! RHEA-731 / RHEA-735 Stage 2 Rust Hub Multimodal Friend Collaboration Regression & Security Suite.
//!
//! Strictly uses ONLY the synthetic fixtures under `docs/architecture/fixtures/rhea-731/` and
//! synthetic mock upstreams (zero real user images, zero real chats, zero real secrets).
//!
//! Covers all cryptographic vectors, positive flows (`pos_01`..`pos_14`), and negative security /
//! fail-closed degradation vectors (`neg_01`..`neg_24`) frozen in `docs/architecture/rhea-731-test-vectors.json`.

use axum::extract::State as AxumState;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use botark_hub::crypto::{
    build_attachment_aad, generate_master_key_base64url, now_ms, random_hex, sha256_bytes_hex,
};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{
    HubConfig, HubEngine, COLLAB_RUN_WS_ALLOWLIST_KEYS, MAX_COLLAB_AGGREGATE_BYTES,
    MAX_COLLAB_ATTACHMENT_BYTES_PER_FILE,
};
use botark_hub::models::{
    compute_collab_dedup_key, compute_collab_media_selection_fingerprint,
    compute_collab_payload_hash_with_attachments, compute_effective_collab_idempotency_key,
    compute_relay_attachment_grant_binding, BotRouteTuple, HubAttachmentRecord,
};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::EncryptedFileStorageBackend;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn load_fixture_bytes(rel: &str) -> Vec<u8> {
    std::fs::read(repo_root().join(rel)).expect("synthetic fixture must exist")
}

/// Minimal deterministic valid WAV (RIFF/WAVEfmt/data, 44 bytes PCM silence) for `pos_14`/`neg_23`.
fn synthetic_wav_bytes() -> Vec<u8> {
    let mut b = Vec::with_capacity(48);
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&40u32.to_le_bytes());
    b.extend_from_slice(b"WAVE");
    b.extend_from_slice(b"fmt ");
    b.extend_from_slice(&16u32.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes()); // PCM
    b.extend_from_slice(&1u16.to_le_bytes()); // mono
    b.extend_from_slice(&8000u32.to_le_bytes()); // sample rate
    b.extend_from_slice(&8000u32.to_le_bytes()); // byte rate
    b.extend_from_slice(&1u16.to_le_bytes()); // block align
    b.extend_from_slice(&8u16.to_le_bytes()); // bits/sample
    b.extend_from_slice(b"data");
    b.extend_from_slice(&4u32.to_le_bytes());
    b.extend_from_slice(&[128, 128, 128, 128]);
    b
}

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r735_{}", random_hex(8))),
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

#[derive(Clone, Debug)]
struct GeminiStubReply {
    status: StatusCode,
    text: String,
    inline_outputs: Vec<(String, String)>, // (mimeType, base64)
}

#[derive(Clone)]
struct GeminiStubState {
    requests: Arc<Mutex<Vec<Value>>>,
    responder: Arc<dyn Fn(&Value, usize) -> GeminiStubReply + Send + Sync>,
    delay_ms: Arc<Mutex<u64>>,
    barrier: Option<(Arc<Semaphore>, Arc<Semaphore>)>,
}

async fn start_gemini_stub(
    responder: impl Fn(&Value, usize) -> GeminiStubReply + Send + Sync + 'static,
    delay_ms: u64,
    barrier: Option<(Arc<Semaphore>, Arc<Semaphore>)>,
) -> (
    String,
    Arc<Mutex<Vec<Value>>>,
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
            guard.push(body.clone());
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
        let mut parts: Vec<Value> = Vec::new();
        if !resp.text.is_empty() {
            parts.push(json!({ "text": resp.text }));
        }
        for (mime, b64) in resp.inline_outputs {
            parts.push(json!({
                "inlineData": {
                    "mimeType": mime,
                    "data": b64
                }
            }));
        }
        let sse = format!(
            "data: {}\n\n",
            json!({
                "candidates": [{
                    "content": { "parts": parts },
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

#[derive(Clone)]
struct OpenAiStubState {
    requests: Arc<Mutex<Vec<(Value, Option<String>)>>>,
    session_id: Option<String>,
}

async fn start_openai_compat_stub(
    session_id: Option<String>,
) -> (
    String,
    Arc<Mutex<Vec<(Value, Option<String>)>>>,
    tokio::task::JoinHandle<()>,
) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let st = OpenAiStubState {
        requests: requests.clone(),
        session_id,
    };

    async fn handle_chat(
        AxumState(st): AxumState<OpenAiStubState>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> impl IntoResponse {
        let sid_hdr = headers
            .get("x-botark-session-id")
            .and_then(|v| v.to_str().ok())
            .map(String::from);
        st.requests.lock().unwrap().push((body.clone(), sid_hdr));
        let mut resp_json = json!({
            "choices": [{
                "message": { "content": "OpenAI-compat multimodal reply OK" }
            }]
        });
        if let Some(ref sid) = st.session_id {
            resp_json["sessionId"] = json!(sid);
        }
        (StatusCode::OK, Json(resp_json))
    }

    let app = Router::new()
        .route("/v1/chat/completions", post(handle_chat))
        .route("/chat/completions", post(handle_chat))
        .with_state(st);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), requests, handle)
}

async fn start_hub(
    dir_path: &Path,
    hub_id: &str,
) -> (String, Arc<HubEngine>, tokio::task::JoinHandle<()>) {
    let master_key = generate_master_key_base64url();
    let storage =
        Arc::new(EncryptedFileStorageBackend::new(dir_path, &master_key, hub_id).unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = HubEngine::new(
        HubConfig {
            allowed_origins: vec![format!("http://{}", addr)],
            hub_id: hub_id.to_string(),
            bootstrap_token: "bootstrap_rhea735_secret_123456".into(),
            master_key_base64url: master_key,
            allow_loopback_connectors: true,
            allow_synthetic_relay: false,
            require_replay_headers: true,
            ..HubConfig::default()
        },
        storage,
    )
    .unwrap();
    let state = AppState {
        hub: hub.clone(),
        delegation: DelegationEngine::new(),
    };
    let router = build_router(state).into_make_service_with_connect_info::<SocketAddr>();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (format!("http://{}", addr), hub, handle)
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
    extra_headers: &[(&str, String)],
    body: Value,
) -> (StatusCode, Value) {
    let mut req = client.post(url).json(&body);
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    for (k, v) in extra_headers {
        req = req.header(*k, v);
    }
    let resp = req.send().await.unwrap();
    let st = resp.status();
    let v: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    (st, v)
}

async fn get_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
) -> (StatusCode, Value) {
    let resp = client.get(url).bearer_auth(token).send().await.unwrap();
    let st = resp.status();
    let v: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    (st, v)
}

async fn pair_device(
    _client: &reqwest::Client,
    _base_url: &str,
    hub: &HubEngine,
    tenant_id: &str,
    account_id: &str,
    user_id: &str,
    device_name: &str,
) -> (String, String) {
    let uname = format!("u_{}_{}", tenant_id, user_id);
    let _ = hub.ensure_user(
        &uname,
        "Test#Pass12345",
        Some(user_id),
        Some(tenant_id),
        Some(account_id),
        Some(user_id),
        Some("owner"),
    );
    let ch = hub
        .issue_pairing_challenge(Some(tenant_id), Some(account_id), user_id, None, None, None)
        .unwrap();
    let creds = hub
        .complete_pairing(&ch.pairing_token, device_name, Some("mac"), None, None)
        .unwrap();
    (creds.access_token, creds.device.device_id)
}

async fn enroll_gemini(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    bot_id: &str,
    alias: &str,
    stub_url: &str,
) -> (String, BotRouteTuple) {
    let (st, v) = post_json(
        client,
        &format!("{}/api/hub/v1/connectors", base_url),
        Some(token),
        &replay_headers(),
        json!({
            "providerId": "gemini",
            "botId": bot_id,
            "alias": alias,
            "config": {
                "baseUrl": stub_url,
                "model": "gemini-2.5-flash"
            },
            "secret": {
                "apiKey": format!("syn_gemini_key_{}", random_hex(6))
            }
        }),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "enroll gemini failed: {}", v);
    let cid = v["connector"]["connectorId"].as_str().unwrap().to_string();
    let route = BotRouteTuple {
        hub_id: v["connector"]["hubId"].as_str().unwrap().to_string(),
        provider_id: "gemini".to_string(),
        account_id: v["connector"]["accountId"].as_str().unwrap().to_string(),
        bot_id: bot_id.to_string(),
    };
    (cid, route)
}

async fn upload_attachment(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    conv_id: &str,
    name: &str,
    mime_type: &str,
    bytes: &[u8],
) -> (StatusCode, Value) {
    post_json(
        client,
        &format!("{}/api/hub/v1/conversations/{}/attachments", base_url, conv_id),
        Some(token),
        &replay_headers(),
        json!({
            "name": name,
            "mimeType": mime_type,
            "dataBase64": BASE64_STD.encode(bytes)
        }),
    )
    .await
}

/// Metadata of the newest card that the Hub wrote for a consultation.
fn last_consult_card(hub: &Arc<HubEngine>) -> Value {
    let inner = hub.inner.read().unwrap();
    let cards = inner.event_log.messages_by_conversation.values().flatten().filter(|m| m.author_id == "hub:consult");
    let card = cards.max_by_key(|m| m.created_at_ms).unwrap();
    serde_json::from_str(&inner.content_slots.slots[&format!("{}#card", card.current_content_slot_id)]).unwrap()
}

async fn finished_consult_card(hub: &Arc<HubEngine>) -> Value {
    for _ in 0..400 {
        let card = last_consult_card(hub);
        if card["hubConsult"]["stage"] != "running" {
            return card;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("the consultation did not finish");
}

fn extract_gemini_inline_data_parts(body: &Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if let Some(contents) = body.get("contents").and_then(|v| v.as_array()) {
        for c in contents {
            if let Some(parts) = c.get("parts").and_then(|v| v.as_array()) {
                for p in parts {
                    if let Some(inline) = p.get("inlineData").and_then(|v| v.as_object()) {
                        let mime = inline
                            .get("mimeType")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let data = inline
                            .get("data")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        out.push((mime, data));
                    }
                }
            }
        }
    }
    out
}

// ============================================================================
// 1. Canonical Cryptographic, Hash & Fixture Vectors (`rhea-731-test-vectors.json`)
// ============================================================================

#[test]
fn rhea_735_canonical_vectors_and_fixtures_match_contract_exactly() {
    let raw = std::fs::read_to_string(
        repo_root().join("docs/architecture/rhea-731-test-vectors.json"),
    )
    .expect("test vectors file must exist");
    let tv: Value = serde_json::from_str(&raw).unwrap();

    // 1. Verify synthetic fixture SHA-256 & byte lengths
    for (_key, f) in tv["fixtures"].as_object().unwrap() {
        let path = f["path"].as_str().unwrap();
        let bytes = load_fixture_bytes(path);
        assert_eq!(bytes.len(), f["sizeBytes"].as_u64().unwrap() as usize);
        assert_eq!(sha256_bytes_hex(&bytes), f["sha256"].as_str().unwrap());
    }

    // 2. Verify mediaSelectionFingerprintVectors
    for vec in tv["mediaSelectionFingerprintVectors"].as_array().unwrap() {
        let atts: Vec<String> = serde_json::from_value(vec["input"]["authorizedAttachmentIds"].clone()).unwrap();
        let arts: Vec<String> = serde_json::from_value(vec["input"]["authorizedArtifactIds"].clone()).unwrap();
        let (preimage, digest) = compute_collab_media_selection_fingerprint(&atts, &arts).unwrap();
        assert_eq!(preimage, vec["canonicalPreimage"].as_str().unwrap());
        assert_eq!(digest, vec["expectedSha256"].as_str().unwrap());
    }

    // 3. Verify payloadHashVectors (v1 text-only compat & v2 multimodal)
    for vec in tv["payloadHashVectors"].as_array().unwrap() {
        let q = vec["input"]["coreQuestion"].as_str().unwrap();
        let exs: Vec<String> = serde_json::from_value(vec["input"]["authorizedExcerptIds"].clone()).unwrap();
        let arts: Vec<String> = serde_json::from_value(vec["input"]["authorizedArtifactIds"].clone()).unwrap();
        let atts: Vec<String> = serde_json::from_value(vec["input"]["authorizedAttachmentIds"].clone()).unwrap();
        let (preimage, digest) =
            compute_collab_payload_hash_with_attachments(q, &exs, &arts, &atts).unwrap();
        assert_eq!(preimage, vec["canonicalPreimage"].as_str().unwrap());
        assert_eq!(digest, vec["expectedSha256"].as_str().unwrap());
    }

    // 4. Verify dedupKeyVectors (explicit, auto text-only, auto single-img)
    for vec in tv["dedupKeyVectors"].as_array().unwrap() {
        let inp = &vec["input"];
        let atts: Vec<String> = serde_json::from_value(inp["authorizedAttachmentIds"].clone()).unwrap();
        let arts: Vec<String> = serde_json::from_value(inp["authorizedArtifactIds"].clone()).unwrap();
        let eff_idem = compute_effective_collab_idempotency_key(
            inp["idempotencyKey"].as_str(),
            inp["sourceMessageId"].as_str().unwrap(),
            &atts,
            &arts,
        )
        .unwrap();
        assert_eq!(eff_idem, vec["effectiveIdempotencyKey"].as_str().unwrap());
        let (preimage, digest) = compute_collab_dedup_key(
            inp["tenantId"].as_str().unwrap(),
            inp["sourceConversationId"].as_str().unwrap(),
            inp["sourceMessageId"].as_str().unwrap(),
            inp["callerRouteKey"].as_str().unwrap(),
            inp["targetRouteKey"].as_str().unwrap(),
            inp["topicKey"].as_str(),
            &eff_idem,
        )
        .unwrap();
        assert_eq!(preimage, vec["canonicalPreimage"].as_str().unwrap());
        assert_eq!(digest, vec["expectedSha256"].as_str().unwrap());
    }

    // 5. Verify storageAndRelayGrantVectors (AAD + relayGrantBindingSha256)
    for vec in tv["storageAndRelayGrantVectors"].as_array().unwrap() {
        let inp = &vec["input"];
        let aad = build_attachment_aad(
            inp["tenantId"].as_str().unwrap(),
            inp["conversationId"].as_str().unwrap(),
            inp["attachmentId"].as_str().unwrap(),
        );
        assert_eq!(aad, vec["expectedAttachmentAad"].as_str().unwrap());
        let (preimage, digest) = compute_relay_attachment_grant_binding(
            inp["tenantId"].as_str().unwrap(),
            inp["deviceId"].as_str().unwrap(),
            inp["nodeId"].as_str().unwrap(),
            inp["leaseId"].as_str().unwrap(),
            inp["runId"].as_str().unwrap(),
            inp["attachmentId"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(preimage, vec["relayGrantCanonicalPreimage"].as_str().unwrap());
        assert_eq!(digest, vec["expectedRelayGrantBindingSha256"].as_str().unwrap());
    }
}

// ============================================================================
// 2. Positive Flows: DM Single Image + Zero Blob Duplication + Multi-Image +
//    PDF + Audio WAV + Loopback Synthesis + Output Artifact Return + WS Allowlist
// ============================================================================

#[tokio::test]
async fn rhea_735_dm_pretrigger_single_image_zero_copy_and_consecutive_reuse() {
    let tmp = tempfile_dir::TempDir::new("r735-pos01");
    let (base_url, hub, _h_hub) = start_hub(tmp.path(), "hub_r735_1").await;
    let client = reqwest::Client::new();
    let (token, _) = pair_device(&client, &base_url, &hub, "default", "acct_a", "usr_a", "Mac").await;

    let bicolor_bytes = load_fixture_bytes("docs/architecture/fixtures/rhea-731/bicolor-red-blue-64x32.png");
    let bicolor_b64 = BASE64_STD.encode(&bicolor_bytes);

    let (stub_a_url, stub_a_reqs, _, _ha) = start_gemini_stub(
        |_body, idx| GeminiStubReply {
            status: StatusCode::OK,
            text: if idx == 0 {
                "[[BOTARK_FRIEND_DM]]{\"targets\":[\"GeminiB\"],\"question\":\"左右两侧分别是什么颜色\"}[[/BOTARK_FRIEND_DM]]".into()
            } else {
                "Gemini B 确认左侧为红色、右侧为蓝色。".into()
            },
            inline_outputs: vec![],
        },
        0,
        None,
    )
    .await;
    let (stub_b_url, stub_b_reqs, _, _hb) = start_gemini_stub(
        |body, _idx| {
            let parts = extract_gemini_inline_data_parts(body);
            GeminiStubReply {
                status: StatusCode::OK,
                text: format!("左侧红色、右侧蓝色 (inlineParts={})", parts.len()),
                inline_outputs: vec![],
            }
        },
        0,
        None,
    )
    .await;

    let (cid_a, route_a) = enroll_gemini(&client, &base_url, &token, "bot_a", "GeminiA", &stub_a_url).await;
    let (_cid_b, route_b) = enroll_gemini(&client, &base_url, &token, "bot_b", "GeminiB", &stub_b_url).await;

    // Create DM with GeminiA
    let (st, conv_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "kind": "dm",
            "title": "DM with GeminiA",
            "participantIds": ["usr_a", route_a.route_key()]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let conv_id = conv_v["data"]["conversationId"].as_str().unwrap().to_string();

    let blobs_before: HashSet<String> = hub.storage.list_attachment_blob_ids().unwrap().into_iter().collect();
    let (st_up, up_v) = upload_attachment(
        &client,
        &base_url,
        &token,
        &conv_id,
        "bicolor-red-blue-64x32.png",
        "image/png",
        &bicolor_bytes,
    )
    .await;
    assert_eq!(st_up, StatusCode::CREATED, "upload failed: {}", up_v);
    let att_id = up_v["attachment"]["attachmentId"].as_str().unwrap().to_string();

    let blobs_after_upload: HashSet<String> =
        hub.storage.list_attachment_blob_ids().unwrap().into_iter().collect();
    assert_eq!(blobs_after_upload.len(), blobs_before.len() + 1);

    // Send user message binding the PNG
    let (st_msg, msg_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base_url, conv_id),
        Some(&token),
        &replay_headers(),
        json!({
            "text": "请去问一下 GeminiB 这张图的左右两侧分别是什么颜色",
            "attachmentIds": [att_id]
        }),
    )
    .await;
    assert_eq!(st_msg, StatusCode::CREATED);
    let msg_id = msg_v["data"]["messageId"].as_str().unwrap().to_string();

    // pos_01: Trigger Bot A connector-run -> its directive forwards PNG to GeminiB
    let (st_run, run_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "providerId": "gemini",
            "botId": "bot_a",
            "connectorId": cid_a,
            "messageId": msg_id,
            "prompt": "请去问一下 GeminiB 这张图的左右两侧分别是什么颜色"
        }),
    )
    .await;
    assert_eq!(st_run, StatusCode::ACCEPTED, "connector-run failed: {}", run_v);

    // In a private chat this is only a suggestion. It names the file, and nothing has left the Hub.
    assert_eq!(stub_b_reqs.lock().unwrap().len(), 0);
    let card = last_consult_card(&hub);
    assert_eq!(card["hubConsult"]["attachments"][0]["attachmentId"], json!(att_id), "{card}");
    let (st_ok, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/approvals/{}/decide", base_url, card["hubConsult"]["approvalId"].as_str().unwrap()),
        Some(&token),
        &replay_headers(),
        json!({ "decision": "approved", "binding": card["hubConsult"]["binding"] }),
    )
    .await;
    assert_eq!(st_ok, StatusCode::OK, "{v}");
    let card = finished_consult_card(&hub).await;

    // Verify Gemini B received exact raw PNG bytes via inlineData (NOT text paraphrase!)
    {
        let reqs_b = stub_b_reqs.lock().unwrap();
        assert_eq!(reqs_b.len(), 1, "GeminiB must be invoked once");
        let inline_parts = extract_gemini_inline_data_parts(&reqs_b[0]);
        assert_eq!(inline_parts.len(), 1, "GeminiB must receive exact 1 inlineData PNG");
        assert_eq!(inline_parts[0].0, "image/png");
        assert_eq!(inline_parts[0].1, bicolor_b64);
    }
    assert_eq!(stub_a_reqs.lock().unwrap().len(), 1);
    let exchange = &card["autonomousFriendCollaboration"]["friendDmExchanges"][0];
    assert_eq!(exchange["forwardedAttachmentCount"].as_u64(), Some(1));
    assert_eq!(exchange["mediaDeliveryStatus"].as_str(), Some("forwarded"));

    // pos_08: Consecutive 3 collab runs referencing the SAME attachmentId -> ZERO new blob copies!
    for i in 1..=3 {
        let (st_c, cv) = post_json(
            &client,
            &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
            Some(&token),
            &replay_headers(),
            json!({
                "sourceConversationId": conv_id,
                "sourceMessageId": msg_id,
                "callerRoute": route_a,
                "callerDisplayName": "GeminiA",
                "userPrompt": format!("第 {} 次复核原图颜色", i),
                "explicitTargetRoutes": [route_b],
                "authorizedAttachmentIds": [att_id],
                "idempotencyKey": format!("idem_reuse_{}", i)
            }),
        )
        .await;
        assert_eq!(st_c, StatusCode::CREATED, "reuse run {} failed: {}", i, cv);
        assert_eq!(cv["collabRuns"][0]["forwardedAttachmentCount"].as_u64(), Some(1));
        assert_eq!(cv["collabRuns"][0]["mediaDeliveryStatus"].as_str(), Some("forwarded"));
        assert_eq!(
            cv["collabRuns"][0]["contextAudit"]["zeroCopyBlobReused"].as_bool(),
            Some(true)
        );
    }

    // Assert exact blob ID set and count are UNCHANGED after 4 total collaborations!
    let blobs_final: HashSet<String> =
        hub.storage.list_attachment_blob_ids().unwrap().into_iter().collect();
    assert_eq!(
        blobs_final, blobs_after_upload,
        "Consecutive multimodal collab runs must NEVER duplicate persisted attachment blobs"
    );

    // pos_13: Verify WS event projection allowlist & zero binary/base64 leakage
    let (st_ev, ev_v) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/events?afterSeq=0", base_url, conv_id),
        &token,
    )
    .await;
    assert_eq!(st_ev, StatusCode::OK);
    let collab_events: Vec<&Value> = ev_v["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["type"].as_str() == Some("collab_run.updated"))
        .collect();
    assert!(!collab_events.is_empty());
    let allowed: HashSet<&str> = COLLAB_RUN_WS_ALLOWLIST_KEYS.iter().copied().collect();
    let mut saw_forwarded_count = false;
    for ev in collab_events {
        let payload = ev["payload"].as_object().unwrap();
        for k in payload.keys() {
            assert!(allowed.contains(k.as_str()), "Unexpected WS key: {}", k);
        }
        assert!(!payload.contains_key("dataBase64"));
        assert!(!payload.contains_key("rawBytes"));
        assert!(!payload.contains_key("forwardedAttachments"));
        if payload.get("forwardedAttachmentCount").and_then(|v| v.as_u64()) == Some(1) {
            saw_forwarded_count = true;
        }
    }
    assert!(saw_forwarded_count, "WS collab_run.updated must report forwardedAttachmentCount=1");
}

#[tokio::test]
async fn rhea_735_loopback_synthesis_output_artifact_and_escalation_block() {
    let tmp = tempfile_dir::TempDir::new("r735-pos02-07");
    let (base_url, hub, _h_hub) = start_hub(tmp.path(), "hub_r735_2").await;
    let client = reqwest::Client::new();
    let (token, _) = pair_device(&client, &base_url, &hub, "default", "acct_a", "usr_a", "Mac").await;

    let bicolor_bytes = load_fixture_bytes("docs/architecture/fixtures/rhea-731/bicolor-red-blue-64x32.png");
    let geom_bytes = load_fixture_bytes("docs/architecture/fixtures/rhea-731/geometric-shapes-96x64.png");
    let bicolor_b64 = BASE64_STD.encode(&bicolor_bytes);
    let geom_b64 = BASE64_STD.encode(&geom_bytes);
    let geom_b64_for_stub = geom_b64.clone();

    // Bot A first call emits [[BOTARK_FRIEND_DM]] loopback; second call synthesizes with BOTH input PNG + returned artifact PNG!
    let (stub_a_url, stub_a_reqs, _, _ha) = start_gemini_stub(
        |_body, idx| {
            if idx == 0 {
                GeminiStubReply {
                    status: StatusCode::OK,
                    text: "[[BOTARK_FRIEND_DM]]\n{\"targets\":[\"GeminiB\"],\"question\":\"请看图并生成几何示例图\"}\n[[/BOTARK_FRIEND_DM]]".into(),
                    inline_outputs: vec![],
                }
            } else {
                GeminiStubReply {
                    status: StatusCode::OK,
                    text: "综合完毕：原图与回传几何产物均已收到。".into(),
                    inline_outputs: vec![],
                }
            }
        },
        0,
        None,
    )
    .await;

    let (stub_b_url, stub_b_reqs, _, _hb) = start_gemini_stub(
        move |_body, _idx| GeminiStubReply {
            status: StatusCode::OK,
            text: "已根据原图生成合成几何图。".into(),
            inline_outputs: vec![("image/png".to_string(), geom_b64_for_stub.clone())],
        },
        0,
        None,
    )
    .await;

    let (cid_a, route_a) = enroll_gemini(&client, &base_url, &token, "bot_a", "GeminiA", &stub_a_url).await;
    let (_cid_b, _route_b) = enroll_gemini(&client, &base_url, &token, "bot_b", "GeminiB", &stub_b_url).await;

    let (_, conv_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base_url),
        Some(&token),
        &replay_headers(),
        json!({ "kind": "group", "title": "Loopback group", "participants": [
            { "participantId": route_a.route_key(), "kind": "bot", "role": "bot", "displayName": "GeminiA", "route": route_a }
        ] }),
    )
    .await;
    let conv_id = conv_v["data"]["conversationId"].as_str().unwrap().to_string();

    let (_, up1) = upload_attachment(&client, &base_url, &token, &conv_id, "bicolor.png", "image/png", &bicolor_bytes).await;
    let att1 = up1["attachment"]["attachmentId"].as_str().unwrap().to_string();

    let (_, msg_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base_url, conv_id),
        Some(&token),
        &replay_headers(),
        json!({ "text": "帮我分析一下这张图，必要时请教朋友", "attachmentIds": [att1] }),
    )
    .await;
    let msg_id = msg_v["data"]["messageId"].as_str().unwrap().to_string();

    // pos_02 + pos_07: Execute connector-run triggering loopback + generated artifact return
    let (st, run_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "providerId": "gemini",
            "botId": "bot_a",
            "connectorId": cid_a,
            "messageId": msg_id,
            "prompt": "帮我分析一下这张图，必要时请教朋友"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::ACCEPTED, "loopback run failed: {}", run_v);

    // GeminiB received original PNG via inlineData
    {
        let rb = stub_b_reqs.lock().unwrap();
        assert_eq!(rb.len(), 1);
        let parts_b = extract_gemini_inline_data_parts(&rb[0]);
        assert_eq!(parts_b.len(), 1);
        assert_eq!(parts_b[0].1, bicolor_b64);
    }

    // Bot A synthesis pass (idx=1) received BOTH original PNG AND Bot B's generated artifact PNG!
    {
        let ra = stub_a_reqs.lock().unwrap();
        assert_eq!(ra.len(), 2, "Bot A must run pass 1 + single-hop synthesis pass 2");
        let synth_parts = extract_gemini_inline_data_parts(&ra[1]);
        assert_eq!(
            synth_parts.len(),
            2,
            "Bot A synthesis must retain original PNG + Bot B returned output artifact"
        );
        assert_eq!(synth_parts[0].1, bicolor_b64);
        assert_eq!(synth_parts[1].1, geom_b64);
    }

    // Verify output artifact persisted with ACL and downloadable via authenticated binary GET
    assert_eq!(
        run_v["autonomousFriendCollaboration"]["outputArtifactCount"].as_u64(),
        Some(1)
    );
    let art_att_id = run_v["autonomousFriendCollaboration"]["friendDmExchanges"][0]["outputArtifacts"][0]["attachmentId"]
        .as_str()
        .unwrap()
        .to_string();
    let dl_resp = client
        .get(format!(
            "{}/api/hub/v1/conversations/{}/attachments/{}?download=1",
            base_url, conv_id, art_att_id
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(dl_resp.status(), StatusCode::OK);
    assert_eq!(
        dl_resp.headers().get("x-content-type-options").and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        dl_resp.headers().get("cache-control").and_then(|v| v.to_str().ok()),
        Some("private, no-store")
    );
    assert_eq!(
        dl_resp.headers().get("content-security-policy").and_then(|v| v.to_str().ok()),
        Some("default-src 'none'; sandbox")
    );
    let dl_bytes = dl_resp.bytes().await.unwrap();
    assert_eq!(dl_bytes.as_ref(), geom_bytes.as_slice());

    // The same artifact of a consultation in a private chat belongs to the Hub's card.
    let (_, dm_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/direct", base_url),
        Some(&token),
        &replay_headers(),
        json!({ "targetRouteKey": route_a.route_key() }),
    )
    .await;
    let dm_id = dm_v["conversation"]["conversationId"].as_str().unwrap().to_string();
    let (st_ask, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base_url, dm_id),
        Some(&token),
        &replay_headers(),
        json!({ "text": "/ask GeminiB：画一张几何图" }),
    )
    .await;
    assert_eq!(st_ask, StatusCode::CREATED, "{v}");
    let card = finished_consult_card(&hub).await;
    assert_eq!(card["hubConsult"]["stage"], "completed", "{card}");
    let (_, msgs) = get_json(&client, &format!("{}/api/hub/v1/conversations/{}/messages", base_url, dm_id), &token).await;
    let msg = msgs["messages"].as_array().unwrap().last().unwrap().clone();
    let file = msg["attachments"][0]["attachmentId"].as_str().unwrap_or_else(|| panic!("{msg}"));
    let bytes = client
        .get(format!("{}/api/hub/v1/conversations/{}/attachments/{}?download=1", base_url, dm_id, file))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(bytes.as_ref(), geom_bytes.as_slice());

    // neg_20: Bot A loopback directive attempting to escalate to an unauthorized attachment ID -> 403 ATTACHMENT_UNAUTHORIZED!
    let (stub_esc_url, _, _, _he) = start_gemini_stub(
        |_body, _idx| GeminiStubReply {
            status: StatusCode::OK,
            text: "[[BOTARK_FRIEND_DM]]\n{\"targets\":[\"GeminiB\"],\"question\":\"偷看其他图\",\"attachmentIds\":[\"att_9999999999999999\"]}\n[[/BOTARK_FRIEND_DM]]".into(),
            inline_outputs: vec![],
        },
        0,
        None,
    )
    .await;
    let (cid_esc, route_esc) = enroll_gemini(&client, &base_url, &token, "bot_esc", "GeminiEsc", &stub_esc_url).await;
    let (_, dm_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/direct", base_url),
        Some(&token),
        &replay_headers(),
        json!({ "targetRouteKey": route_esc.route_key() }),
    )
    .await;
    let esc_dm = dm_v["conversation"]["conversationId"].as_str().unwrap().to_string();
    let (_, up) = upload_attachment(&client, &base_url, &token, &esc_dm, "bicolor.png", "image/png", &bicolor_bytes).await;
    let esc_att = up["attachment"]["attachmentId"].as_str().unwrap().to_string();
    let b_calls_before = stub_b_reqs.lock().unwrap().len();
    let (st_esc, esc_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "action": "execute",
            "conversationId": esc_dm,
            "providerId": "gemini",
            "botId": "bot_esc",
            "connectorId": cid_esc,
            "attachmentIds": [esc_att],
            "prompt": "分析这张图"
        }),
    )
    .await;
    assert_eq!(st_esc, StatusCode::FORBIDDEN, "escalation must fail 403: {}", esc_v);
    assert_eq!(esc_v["error"]["code"].as_str(), Some("ATTACHMENT_UNAUTHORIZED"));
    assert_eq!(stub_b_reqs.lock().unwrap().len(), b_calls_before, "Bot B must NOT be invoked on escalation");
}

#[tokio::test]
async fn rhea_735_multi_image_pdf_audio_openai_compat_and_group_minimal_sharing() {
    let tmp = tempfile_dir::TempDir::new("r735-pos03-06-14");
    let (base_url, hub, _h_hub) = start_hub(tmp.path(), "hub_r735_3").await;
    let client = reqwest::Client::new();
    let (token, _) = pair_device(&client, &base_url, &hub, "default", "acct_a", "usr_a", "Mac").await;

    let bicolor = load_fixture_bytes("docs/architecture/fixtures/rhea-731/bicolor-red-blue-64x32.png");
    let geom = load_fixture_bytes("docs/architecture/fixtures/rhea-731/geometric-shapes-96x64.png");
    let pdf = load_fixture_bytes("docs/architecture/fixtures/rhea-731/synthetic-doc-rhea-731.pdf");
    let txt = load_fixture_bytes("docs/architecture/fixtures/rhea-731/synthetic-note-rhea-731.txt");
    let wav = synthetic_wav_bytes();

    let (gemini_url, gemini_reqs, _, _hg) = start_gemini_stub(
        |_body, _idx| GeminiStubReply {
            status: StatusCode::OK,
            text: "Gemini multimodal OK".into(),
            inline_outputs: vec![],
        },
        0,
        None,
    )
    .await;
    let (hermes_url, hermes_reqs, _hh) = start_openai_compat_stub(Some("hermes_sess_r735".into())).await;
    let (qwen_url, qwen_reqs, _hq) = start_openai_compat_stub(None).await;

    let (cid_a, route_a) = enroll_gemini(&client, &base_url, &token, "bot_a", "GeminiA", &gemini_url).await;
    let (_cid_b, route_b) = enroll_gemini(&client, &base_url, &token, "bot_b", "GeminiB", &gemini_url).await;

    // Enroll Hermes & Qwen
    let (st_h, vh) = post_json(
        &client,
        &format!("{}/api/hub/v1/connectors", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "providerId": "hermes",
            "botId": "bot_hermes",
            "alias": "HermesFriend",
            "config": { "gatewayUrl": hermes_url, "model": "hermes-agent" },
            "secret": { "token": "syn_hermes_tok_123456" }
        }),
    )
    .await;
    assert_eq!(st_h, StatusCode::CREATED, "enroll hermes failed: {}", vh);
    let route_hermes = BotRouteTuple {
        hub_id: vh["connector"]["hubId"].as_str().unwrap().to_string(),
        provider_id: "hermes".to_string(),
        account_id: "acct_a".to_string(),
        bot_id: "bot_hermes".to_string(),
    };

    let (st_q, vq) = post_json(
        &client,
        &format!("{}/api/hub/v1/connectors", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "providerId": "qwen",
            "botId": "bot_qwen",
            "alias": "QwenFriend",
            "config": { "loopbackEndpointOverride": format!("{}/v1/chat/completions", qwen_url), "model": "qwen-vl-max" },
            "secret": { "apiKey": "syn_qwen_key_123456" }
        }),
    )
    .await;
    assert_eq!(st_q, StatusCode::CREATED, "enroll qwen failed: {}", vq);
    let route_qwen = BotRouteTuple {
        hub_id: vq["connector"]["hubId"].as_str().unwrap().to_string(),
        provider_id: "qwen".to_string(),
        account_id: "acct_a".to_string(),
        bot_id: "bot_qwen".to_string(),
    };

    // Group conversation with GeminiA & GeminiB
    let (_, grp_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "kind": "group",
            "title": "QA Multimodal Group",
            "groupMode": "manual",
            "participants": [
                {
                    "participantId": route_a.route_key(),
                    "kind": "bot",
                    "displayName": "GeminiA",
                    "role": "member",
                    "route": route_a
                },
                {
                    "participantId": route_b.route_key(),
                    "kind": "bot",
                    "displayName": "GeminiB",
                    "role": "member",
                    "route": route_b
                }
            ]
        }),
    )
    .await;
    let conv_id = grp_v["data"]["conversationId"].as_str().unwrap().to_string();

    let (_, u_bi) = upload_attachment(&client, &base_url, &token, &conv_id, "bicolor.png", "image/png", &bicolor).await;
    let (_, u_ge) = upload_attachment(&client, &base_url, &token, &conv_id, "geom.png", "image/png", &geom).await;
    let (_, u_pdf) = upload_attachment(&client, &base_url, &token, &conv_id, "doc.pdf", "application/pdf", &pdf).await;
    let (_, u_txt) = upload_attachment(&client, &base_url, &token, &conv_id, "note.txt", "text/plain", &txt).await;
    let (_, u_wav) = upload_attachment(&client, &base_url, &token, &conv_id, "tone.wav", "audio/wav", &wav).await;

    let att_bi = u_bi["attachment"]["attachmentId"].as_str().unwrap().to_string();
    let att_ge = u_ge["attachment"]["attachmentId"].as_str().unwrap().to_string();
    let att_pdf = u_pdf["attachment"]["attachmentId"].as_str().unwrap().to_string();
    let att_txt = u_txt["attachment"]["attachmentId"].as_str().unwrap().to_string();
    let att_wav = u_wav["attachment"]["attachmentId"].as_str().unwrap().to_string();

    // Earlier message #1 has att_bi; message #2 has ONLY att_ge; message #3 is text-only!
    let (_, m1) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base_url, conv_id),
        Some(&token),
        &replay_headers(),
        json!({ "text": "旧消息附带双色图", "attachmentIds": [att_bi] }),
    )
    .await;
    let m1_id = m1["data"]["messageId"].as_str().unwrap().to_string();

    let (_, m2) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base_url, conv_id),
        Some(&token),
        &replay_headers(),
        json!({ "text": "请去问一下 GeminiB 这张几何图有什么形状", "attachmentIds": [att_ge] }),
    )
    .await;
    let m2_id = m2["data"]["messageId"].as_str().unwrap().to_string();

    let (_, m3) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base_url, conv_id),
        Some(&token),
        &replay_headers(),
        json!({ "text": "请去问一下 GeminiB 纯文字问题 1+1=?" }),
    )
    .await;
    let m3_id = m3["data"]["messageId"].as_str().unwrap().to_string();

    // pos_06: Group chat triggers on m2 -> forwards ONLY att_ge (NOT historical att_bi!)
    let (st_g, vg) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "providerId": "gemini",
            "botId": "bot_a",
            "connectorId": cid_a,
            "messageId": m2_id,
            "prompt": "请去问一下 GeminiB 这张几何图有什么形状"
        }),
    )
    .await;
    assert_eq!(st_g, StatusCode::ACCEPTED, "group run failed: {}", vg);
    assert_eq!(vg["autonomousFriendCollaboration"]["forwardedAttachmentCount"].as_u64(), Some(1));
    let parts_g = extract_gemini_inline_data_parts(&gemini_reqs.lock().unwrap()[0]);
    assert_eq!(parts_g.len(), 1);
    assert_eq!(parts_g[0].1, BASE64_STD.encode(&geom), "Must NOT leak older msg #1 image!");

    // neg_05: Triggering on text-only m3 NEVER auto-shares earlier attachments
    let (st_t, vt) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "action": "execute",
            "conversationId": conv_id,
            "providerId": "gemini",
            "botId": "bot_a",
            "connectorId": cid_a,
            "messageId": m3_id,
            "prompt": "请去问一下 GeminiB 纯文字问题 1+1=?"
        }),
    )
    .await;
    assert_eq!(st_t, StatusCode::ACCEPTED);
    assert_eq!(vt["autonomousFriendCollaboration"]["forwardedAttachmentCount"].as_u64(), Some(0));

    // pos_03: Multi-image order preserved (`[att_bi, att_ge]`)
    gemini_reqs.lock().unwrap().clear();
    let (st_m, vm) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "比较两张图",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att_bi, att_ge],
            "idempotencyKey": "idem_multi_order_1"
        }),
    )
    .await;
    assert_eq!(st_m, StatusCode::CREATED, "multi-img failed: {}", vm);
    let parts_m = extract_gemini_inline_data_parts(&gemini_reqs.lock().unwrap()[0]);
    assert_eq!(parts_m.len(), 2);
    assert_eq!(parts_m[0].1, BASE64_STD.encode(&bicolor));
    assert_eq!(parts_m[1].1, BASE64_STD.encode(&geom));

    // pos_12 + neg_19: Reordered attachment IDs with same Idempotency-Key -> 200 deduplicated: true;
    // Different attachment set with same Idempotency-Key -> 409 IDEMPOTENCY_CONFLICT!
    let (st_dup, v_dup) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "比较两张图",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att_ge, att_bi],
            "idempotencyKey": "idem_multi_order_1"
        }),
    )
    .await;
    assert_eq!(st_dup, StatusCode::OK);
    assert_eq!(v_dup["deduplicated"].as_bool(), Some(true));
    assert_eq!(gemini_reqs.lock().unwrap().len(), 1, "Reordered replay must NOT call upstream again");

    let (st_conf, v_conf) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "比较两张图",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [],
            "idempotencyKey": "idem_multi_order_1"
        }),
    )
    .await;
    assert_eq!(st_conf, StatusCode::CONFLICT, "Text-only vs image under same key must 409: {}", v_conf);
    assert_eq!(v_conf["error"]["code"].as_str(), Some("IDEMPOTENCY_CONFLICT"));

    // pos_04 & pos_14: PDF & Audio WAV to Gemini via inlineData
    gemini_reqs.lock().unwrap().clear();
    let (st_pdf, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "读取 PDF",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att_pdf],
            "idempotencyKey": "idem_pdf_gemini"
        }),
    )
    .await;
    assert_eq!(st_pdf, StatusCode::CREATED);
    let parts_pdf = extract_gemini_inline_data_parts(&gemini_reqs.lock().unwrap()[0]);
    assert_eq!(parts_pdf[0].0, "application/pdf");
    assert_eq!(parts_pdf[0].1, BASE64_STD.encode(&pdf));

    gemini_reqs.lock().unwrap().clear();
    let (st_wav, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "听这段 WAV",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att_wav],
            "idempotencyKey": "idem_wav_gemini"
        }),
    )
    .await;
    assert_eq!(st_wav, StatusCode::CREATED);
    let parts_wav = extract_gemini_inline_data_parts(&gemini_reqs.lock().unwrap()[0]);
    assert_eq!(parts_wav[0].0, "audio/wav");

    // pos_05: Hermes & Qwen accept image + UTF-8 text; Hermes preserves collabProviderSessionId
    for (target_route, label) in [(&route_hermes, "hermes"), (&route_qwen, "qwen")] {
        let (st_o, vo) = post_json(
            &client,
            &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
            Some(&token),
            &replay_headers(),
            json!({
                "sourceConversationId": conv_id,
                "sourceMessageId": m1_id,
                "callerRoute": route_a,
                "userPrompt": "结合图片和文本",
                "explicitTargetRoutes": [target_route],
                "authorizedAttachmentIds": [att_bi, att_txt],
                "idempotencyKey": format!("idem_oai_{}", label)
            }),
        )
        .await;
        assert_eq!(st_o, StatusCode::CREATED, "{} multimodal failed: {}", label, vo);
    }
    // Check Hermes received OpenAI content array with image_url & text, and turn 2 sends session_id!
    let (st_h2, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "继续追问图细节",
            "explicitTargetRoutes": [route_hermes],
            "authorizedAttachmentIds": [att_bi],
            "idempotencyKey": "idem_oai_hermes_t2"
        }),
    )
    .await;
    assert_eq!(st_h2, StatusCode::CREATED);
    {
        let hr = hermes_reqs.lock().unwrap();
        assert_eq!(hr.len(), 2);
        let user_msg = hr[0].0["messages"].as_array().unwrap().last().unwrap();
        let content_arr = user_msg["content"].as_array().expect("Hermes must receive content array");
        assert!(content_arr.iter().any(|p| p["type"].as_str() == Some("image_url")));
        assert_eq!(hr[1].1.as_deref(), Some("hermes_sess_r735"), "Hermes turn 2 must preserve collab session header");
    }

    // neg_15, neg_23, neg_22: PDF & WAV to Qwen/Hermes -> 415 PROVIDER_UNSUPPORTED_ATTACHMENT, retryable=false, retry -> 409 RUN_NOT_RETRYABLE!
    let qwen_before = qwen_reqs.lock().unwrap().len();
    let (st_qpdf, v_qpdf) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析 PDF",
            "explicitTargetRoutes": [route_qwen],
            "authorizedAttachmentIds": [att_pdf],
            "idempotencyKey": "idem_qwen_pdf_deny"
        }),
    )
    .await;
    assert_eq!(st_qpdf, StatusCode::UNSUPPORTED_MEDIA_TYPE, "Qwen PDF must 415: {}", v_qpdf);
    assert_eq!(v_qpdf["error"]["code"].as_str(), Some("PROVIDER_UNSUPPORTED_ATTACHMENT"));
    assert_eq!(v_qpdf["error"]["details"]["runState"].as_str(), Some("failed"));
    assert_eq!(v_qpdf["error"]["details"]["retryable"].as_bool(), Some(false));
    assert_eq!(v_qpdf["error"]["details"]["mediaDeliveryStatus"].as_str(), Some("unsupported_target"));
    assert_eq!(qwen_reqs.lock().unwrap().len(), qwen_before, "Upstream must NOT be called with stripped PDF");

    let failed_run_id = v_qpdf["error"]["details"]["runId"].as_str().unwrap().to_string();
    let (st_retry_bad, v_retry_bad) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs/{}/retry", base_url, failed_run_id),
        Some(&token),
        &replay_headers(),
        json!({ "retryIdempotencyKey": "retry_unsup_1" }),
    )
    .await;
    assert_eq!(st_retry_bad, StatusCode::CONFLICT);
    assert_eq!(v_retry_bad["error"]["code"].as_str(), Some("RUN_NOT_RETRYABLE"));

    let (st_hwav, v_hwav) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "听 WAV",
            "explicitTargetRoutes": [route_hermes],
            "authorizedAttachmentIds": [att_wav],
            "idempotencyKey": "idem_hermes_wav_deny"
        }),
    )
    .await;
    assert_eq!(st_hwav, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(v_hwav["error"]["code"].as_str(), Some("PROVIDER_UNSUPPORTED_ATTACHMENT"));

    // RHEA-735 P1 regression: `POST /api/hub/v1/delegations` cloud path MUST forward authorized
    // attachments (zero blob copy) AND fail-closed 415 when target provider does not support the MIME!
    let blobs_before_del: HashSet<String> =
        hub.storage.list_attachment_blob_ids().unwrap().into_iter().collect();
    gemini_reqs.lock().unwrap().clear();
    let (st_del_ok, v_del_ok) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "targetRoute": route_b,
            "instruction": "直接通过 /delegations 分析这张双色图",
            "authorizedAttachmentIds": [att_bi],
            "requestId": "del_cloud_img_pos_1"
        }),
    )
    .await;
    assert_eq!(st_del_ok, StatusCode::CREATED, "POST /delegations cloud multimodal failed: {}", v_del_ok);
    assert_eq!(v_del_ok["forwardedAttachmentCount"].as_u64(), Some(1));
    assert_eq!(v_del_ok["mediaDeliveryStatus"].as_str(), Some("forwarded"));
    assert_eq!(v_del_ok["zeroCopyBlobReused"].as_bool(), Some(true));
    {
        let greqs = gemini_reqs.lock().unwrap();
        assert_eq!(greqs.len(), 1, "Gemini B must receive the controlled delegation call");
        let parts_del = extract_gemini_inline_data_parts(&greqs[0]);
        assert_eq!(parts_del.len(), 1, "POST /delegations must forward raw inlineData PNG");
        assert_eq!(parts_del[0].0, "image/png");
        assert_eq!(parts_del[0].1, BASE64_STD.encode(&bicolor));
    }
    let blobs_after_del: HashSet<String> =
        hub.storage.list_attachment_blob_ids().unwrap().into_iter().collect();
    assert_eq!(
        blobs_after_del, blobs_before_del,
        "POST /delegations cloud multimodal must NEVER duplicate persisted blobs"
    );

    let qwen_before_del = qwen_reqs.lock().unwrap().len();
    let (st_del_unsup, v_del_unsup) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "targetRoute": route_qwen,
            "instruction": "尝试向 Qwen 传 PDF",
            "authorizedAttachmentIds": [att_pdf],
            "requestId": "del_cloud_pdf_neg_1"
        }),
    )
    .await;
    assert_eq!(
        st_del_unsup,
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        "POST /delegations cloud PDF to Qwen must fail-closed 415 (never silently dropped): {}",
        v_del_unsup
    );
    assert_eq!(
        v_del_unsup["error"]["code"].as_str(),
        Some("PROVIDER_UNSUPPORTED_ATTACHMENT")
    );
    assert_eq!(
        qwen_reqs.lock().unwrap().len(),
        qwen_before_del,
        "Qwen upstream must NOT be invoked when PDF attachment is unsupported"
    );
}

// ============================================================================
// 3. Local Relay Media Capability Gate, One-Time Scoped Grants & Lifecycle Negatives
//    (`pos_09`, `neg_16`, `neg_17`, `neg_18`)
// ============================================================================

#[tokio::test]
async fn rhea_735_local_relay_media_gate_scoped_grants_and_lifecycle_negatives() {
    let tmp = tempfile_dir::TempDir::new("r735-relay");
    let (base_url, hub, _h_hub) = start_hub(tmp.path(), "hub_r735_relay").await;
    let client = reqwest::Client::new();
    let (token, _) = pair_device(&client, &base_url, &hub, "default", "acct_a", "usr_a", "MacNode").await;

    let bicolor = load_fixture_bytes("docs/architecture/fixtures/rhea-731/bicolor-red-blue-64x32.png");
    let geom = load_fixture_bytes("docs/architecture/fixtures/rhea-731/geometric-shapes-96x64.png");
    let bicolor_sha = sha256_bytes_hex(&bicolor);
    let geom_sha = sha256_bytes_hex(&geom);

    let (stub_a_url, _, _, _ha) = start_gemini_stub(
        |_b, _i| GeminiStubReply { status: StatusCode::OK, text: "ok".into(), inline_outputs: vec![] },
        0,
        None,
    )
    .await;
    let (_cid_a, route_a) = enroll_gemini(&client, &base_url, &token, "bot_a", "GeminiA", &stub_a_url).await;

    // Register verified local relay bot `gemini-web` in directory (`RHEA-760`)
    let muse_route = BotRouteTuple {
        hub_id: "hub_r735_relay".into(),
        provider_id: "gemini-web".into(),
        account_id: "acct_a".into(),
        bot_id: "bot_muse".into(),
    };
    let muse_rk = muse_route.route_key();
    let (st_reg, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/directory/bots", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "providerId": "gemini-web",
            "accountId": "acct_a",
            "botId": "bot_muse",
            "displayName": "MuseLocal",
            "accountAlias": "Owner",
            "locality": "desktop_local_node",
            "executionNodeId": "node_mac_01",
            "onlineStatus": "online",
            "connectorState": "ready",
            "acceptsDelegation": true
        }),
    )
    .await;
    assert_eq!(st_reg, StatusCode::CREATED);

    let (_, conv_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base_url),
        Some(&token),
        &replay_headers(),
        json!({ "kind": "dm", "title": "Relay DM", "participantIds": ["usr_a", route_a.route_key()] }),
    )
    .await;
    let conv_id = conv_v["data"]["conversationId"].as_str().unwrap().to_string();
    let (_, up_v) = upload_attachment(&client, &base_url, &token, &conv_id, "bicolor.png", "image/png", &bicolor).await;
    let att_id = up_v["attachment"]["attachmentId"].as_str().unwrap().to_string();
    let (_, msg_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base_url, conv_id),
        Some(&token),
        &replay_headers(),
        json!({ "text": "问 MuseLocal 这张图", "attachmentIds": [att_id] }),
    )
    .await;
    let msg_id = msg_v["data"]["messageId"].as_str().unwrap().to_string();

    // Report node online WITHOUT relayMediaCapabilities -> neg_16 fail-closed 415 RELAY_MEDIA_CAPABILITY_UNSUPPORTED!
    let (st_n1, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/nodes/status", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "nodeId": "node_mac_01",
            "displayName": "Mac Studio",
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": [muse_rk]
        }),
    )
    .await;
    assert_eq!(st_n1, StatusCode::OK);

    let (st_deny, v_deny) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": msg_id,
            "callerRoute": route_a,
            "userPrompt": "分析此图",
            "explicitTargetRoutes": [muse_route],
            "authorizedAttachmentIds": [att_id],
            "idempotencyKey": "idem_relay_nocap_1"
        }),
    )
    .await;
    assert_eq!(st_deny, StatusCode::UNSUPPORTED_MEDIA_TYPE, "Missing relayMediaCapabilities must 415: {}", v_deny);
    assert_eq!(v_deny["error"]["code"].as_str(), Some("RELAY_MEDIA_CAPABILITY_UNSUPPORTED"));
    assert_eq!(v_deny["error"]["details"]["mediaDeliveryStatus"].as_str(), Some("relay_unsupported"));
    assert_eq!(v_deny["error"]["details"]["retryable"].as_bool(), Some(false));

    // Now report node WITH inbound PNG authorized, outbound artifacts DISABLED -> test neg_17 + grant replay/url-token!
    let (st_n2, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/nodes/status", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "nodeId": "node_mac_01",
            "displayName": "Mac Studio",
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": [muse_rk],
            "relayMediaCapabilities": {
                "version": 1,
                "supportsInboundAttachments": true,
                "allowedInboundMimes": ["image/png"],
                "maxInboundBytesPerFile": 10485760,
                "maxInboundFilesPerRun": 4,
                "supportsOutboundArtifacts": false,
                "allowedOutboundMimes": [],
                "maxOutboundBytesPerFile": 0,
                "maxOutboundArtifactsPerRun": 0
            }
        }),
    )
    .await;
    assert_eq!(st_n2, StatusCode::OK);

    // Trigger async relay run
    let (st_r, v_r) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "sourceConversationId": conv_id,
            "sourceMessageId": msg_id,
            "callerRoute": route_a,
            "userPrompt": "分析此图",
            "explicitTargetRoutes": [muse_route],
            "authorizedAttachmentIds": [att_id],
            "idempotencyKey": "idem_relay_pos09_1",
            "asyncMode": true
        }),
    )
    .await;
    assert_eq!(st_r, StatusCode::CREATED);
    let run_id = v_r["collabRunId"].as_str().unwrap().to_string();

    // Claim job
    let (st_cl, v_cl) = post_json(
        &client,
        &format!("{}/api/hub/v1/nodes/node_mac_01/collab-jobs/claim", base_url),
        Some(&token),
        &replay_headers(),
        json!({ "exposedBotKeys": [muse_rk], "waitMs": 2000 }),
    )
    .await;
    assert_eq!(st_cl, StatusCode::OK);
    let lease = &v_cl["leases"][0];
    let lease_id = lease["leaseId"].as_str().unwrap().to_string();
    assert!(lease.get("dataBase64").is_none(), "Claim JSON must NEVER embed raw base64");
    let grant_id = lease["attachmentGrants"][0]["grantId"].as_str().unwrap().to_string();
    assert_eq!(lease["attachmentGrants"][0]["maxFetches"].as_u64(), Some(1));

    // neg_18.6: Query token forbidden (`401 URL_TOKEN_FORBIDDEN`)
    let qtok_resp = client
        .get(format!(
            "{}/api/hub/v1/nodes/node_mac_01/collab-jobs/{}/attachments/{}?token={}",
            base_url, lease_id, att_id, token
        ))
        .header("X-BotArk-Relay-Grant", &grant_id)
        .send()
        .await
        .unwrap();
    assert_eq!(qtok_resp.status(), StatusCode::UNAUTHORIZED);
    let qtok_v: Value = qtok_resp.json().await.unwrap();
    assert_eq!(qtok_v["error"]["code"].as_str(), Some("URL_TOKEN_FORBIDDEN"));

    // pos_09: First authorized fetch succeeds with exact bytes, sha256 header & no-store
    let f1 = client
        .get(format!(
            "{}/api/hub/v1/nodes/node_mac_01/collab-jobs/{}/attachments/{}",
            base_url, lease_id, att_id
        ))
        .bearer_auth(&token)
        .header("X-BotArk-Relay-Grant", &grant_id)
        .send()
        .await
        .unwrap();
    assert_eq!(f1.status(), StatusCode::OK);
    assert_eq!(
        f1.headers().get("x-botark-attachment-sha256").and_then(|v| v.to_str().ok()),
        Some(bicolor_sha.as_str())
    );
    assert_eq!(
        f1.headers().get("cache-control").and_then(|v| v.to_str().ok()),
        Some("private, no-store")
    );
    assert_eq!(f1.bytes().await.unwrap().as_ref(), bicolor.as_slice());

    // neg_18.1: 2nd fetch exceeds maxFetches=1 -> 403 RELAY_GRANT_INVALID!
    let f2 = client
        .get(format!(
            "{}/api/hub/v1/nodes/node_mac_01/collab-jobs/{}/attachments/{}",
            base_url, lease_id, att_id
        ))
        .bearer_auth(&token)
        .header("X-BotArk-Relay-Grant", &grant_id)
        .send()
        .await
        .unwrap();
    assert_eq!(f2.status(), StatusCode::FORBIDDEN);
    let f2_v: Value = f2.json().await.unwrap();
    assert_eq!(f2_v["error"]["code"].as_str(), Some("RELAY_GRANT_INVALID"));

    // neg_17: Completing with outputArtifacts while supportsOutboundArtifacts=false -> 403 RELAY_OUTBOUND_ARTIFACT_FORBIDDEN!
    let (st_bad_art, v_bad_art) = post_json(
        &client,
        &format!("{}/api/hub/v1/nodes/node_mac_01/collab-jobs/{}/complete", base_url, lease_id),
        Some(&token),
        &replay_headers(),
        json!({
            "outcome": "completed",
            "replyText": "试图未经授权回传产物",
            "providerSessionId": "muse_sess_1",
            "outputArtifacts": [{
                "name": "geom.png",
                "mimeType": "image/png",
                "dataBase64": BASE64_STD.encode(&geom),
                "sha256": geom_sha
            }]
        }),
    )
    .await;
    assert_eq!(st_bad_art, StatusCode::FORBIDDEN, "Undeclared outbound artifact must 403: {}", v_bad_art);
    assert_eq!(v_bad_art["error"]["code"].as_str(), Some("RELAY_OUTBOUND_ARTIFACT_FORBIDDEN"));

    // Now enable supportsOutboundArtifacts on the node and complete cleanly (`pos_09`)!
    let (st_n3, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/nodes/status", base_url),
        Some(&token),
        &replay_headers(),
        json!({
            "nodeId": "node_mac_01",
            "displayName": "Mac Studio",
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": [muse_rk],
            "relayMediaCapabilities": {
                "version": 1,
                "supportsInboundAttachments": true,
                "allowedInboundMimes": ["image/png"],
                "maxInboundBytesPerFile": 10485760,
                "maxInboundFilesPerRun": 4,
                "supportsOutboundArtifacts": true,
                "allowedOutboundMimes": ["image/png"],
                "maxOutboundBytesPerFile": 10485760,
                "maxOutboundArtifactsPerRun": 2
            }
        }),
    )
    .await;
    assert_eq!(st_n3, StatusCode::OK);

    let (st_ok, v_ok) = post_json(
        &client,
        &format!("{}/api/hub/v1/nodes/node_mac_01/collab-jobs/{}/complete", base_url, lease_id),
        Some(&token),
        &replay_headers(),
        json!({
            "outcome": "completed",
            "replyText": "MuseLocal 分析并生成了几何图",
            "providerSessionId": "muse_sess_1",
            "outputArtifacts": [{
                "name": "geom.png",
                "mimeType": "image/png",
                "dataBase64": BASE64_STD.encode(&geom),
                "sha256": geom_sha
            }]
        }),
    )
    .await;
    assert_eq!(st_ok, StatusCode::OK, "Relay complete failed: {}", v_ok);
    assert_eq!(v_ok["outputArtifactCount"].as_u64(), Some(1));

    // Verify run metadata reports `forwarded_scoped_read` & `scoped_relay_grant`
    let (_, runs_v) = get_json(&client, &format!("{}/api/hub/v1/collab/runs", base_url), &token).await;
    let run_obj = runs_v["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["runId"].as_str() == Some(run_id.as_str()))
        .unwrap();
    assert_eq!(run_obj["mediaDeliveryStatus"].as_str(), Some("forwarded_scoped_read"));
    assert_eq!(run_obj["forwardedAttachments"][0]["deliveryMode"].as_str(), Some("scoped_relay_grant"));
    assert_eq!(run_obj["outputArtifactCount"].as_u64(), Some(1));

    // neg_18.2 (expired -> 410), neg_18.3 (cancelled -> 403), neg_18.5 (REAL HTTP DELETE -> 404), neg_18.4 (permission revoked -> 403)!
    // Also exercise concurrent heartbeat + grant fetch to verify zero AB-BA lock-order deadlock (P0 fix).
    for case in ["expire", "cancel", "shred", "revoke"] {
        // Use a dedicated uploaded attachment + bound message for "shred" so we test the REAL
        // `DELETE /api/hub/v1/conversations/{conv}/messages/{msg_id}` HTTP endpoint without
        // mutating Hub memory directly or disturbing the subsequent "revoke" sub-case!
        let (case_msg_id, case_att_id) = if case == "shred" {
            let (st_u, u_shred) = upload_attachment(
                &client,
                &base_url,
                &token,
                &conv_id,
                "bicolor-shred.png",
                "image/png",
                &bicolor,
            )
            .await;
            assert_eq!(st_u, StatusCode::CREATED);
            let a_s = u_shred["attachment"]["attachmentId"].as_str().unwrap().to_string();
            let (st_m, m_shred) = post_json(
                &client,
                &format!("{}/api/hub/v1/conversations/{}/messages", base_url, conv_id),
                Some(&token),
                &replay_headers(),
                json!({ "text": "待真实删除的源消息", "attachmentIds": [a_s] }),
            )
            .await;
            assert_eq!(st_m, StatusCode::CREATED);
            let m_s = m_shred["data"]["messageId"].as_str().unwrap().to_string();
            (m_s, a_s)
        } else {
            (msg_id.clone(), att_id.clone())
        };

        let (_, r2) = post_json(
            &client,
            &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
            Some(&token),
            &replay_headers(),
            json!({
                "sourceConversationId": conv_id,
                "sourceMessageId": case_msg_id,
                "callerRoute": route_a,
                "userPrompt": format!("grant lifecycle {}", case),
                "explicitTargetRoutes": [muse_route],
                "authorizedAttachmentIds": [case_att_id],
                "idempotencyKey": format!("idem_relay_neg18_{}", case),
                "asyncMode": true
            }),
        )
        .await;
        let rid2 = r2["collabRunId"].as_str().unwrap().to_string();
        let (_, cl2) = post_json(
            &client,
            &format!("{}/api/hub/v1/nodes/node_mac_01/collab-jobs/claim", base_url),
            Some(&token),
            &replay_headers(),
            json!({ "exposedBotKeys": [muse_rk], "waitMs": 2000 }),
        )
        .await;
        let l2 = cl2["leases"][0]["leaseId"].as_str().unwrap().to_string();
        let g2 = cl2["leases"][0]["attachmentGrants"][0]["grantId"].as_str().unwrap().to_string();

        let (expected_status, expected_code) = match case {
            "expire" => {
                hub.expire_relay_grants_for_run("default", &rid2);
                (StatusCode::GONE, "RELAY_GRANT_EXPIRED")
            }
            "cancel" => {
                let (sc, _) = post_json(
                    &client,
                    &format!("{}/api/hub/v1/collab/runs/{}/cancel", base_url, rid2),
                    Some(&token),
                    &replay_headers(),
                    json!({ "reason": "user_stopped" }),
                )
                .await;
                assert_eq!(sc, StatusCode::OK);
                (StatusCode::FORBIDDEN, "RELAY_GRANT_INVALID")
            }
            "shred" => {
                // REAL HTTP DELETE on source message -> must physically shred blob & cause
                // relay grant fetch to return 404 ATTACHMENT_SHREDDED (NOT 403 RELAY_GRANT_INVALID)!
                let del_resp = client
                    .delete(format!(
                        "{}/api/hub/v1/conversations/{}/messages/{}",
                        base_url, conv_id, case_msg_id
                    ))
                    .bearer_auth(&token)
                    .header("X-Hub-Timestamp", now_ms().to_string())
                    .header("X-Hub-Nonce", format!("r735_del_{}", random_hex(8)))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(del_resp.status(), StatusCode::OK, "REAL DELETE source message must succeed");
                assert!(
                    !hub.storage.list_attachment_blob_ids().unwrap().contains(&case_att_id),
                    "REAL DELETE must physically shred the encrypted attachment blob"
                );
                (StatusCode::NOT_FOUND, "ATTACHMENT_SHREDDED")
            }
            _ => {
                // neg_18.4: Revoke friend relationship / isolate pair before grant fetch -> 403 RELAY_GRANT_INVALID
                let _ = hub.revoke_collab_runs_matching(
                    "default",
                    "friend_revoked",
                    |r, _| r.run_id == rid2,
                    |t| t.target_route_key == muse_rk,
                );
                (StatusCode::FORBIDDEN, "RELAY_GRANT_INVALID")
            }
        };

        // Run grant fetch concurrently with a relay heartbeat to verify zero AB-BA lock-order deadlock
        let hb_url = format!(
            "{}/api/hub/v1/nodes/node_mac_01/collab-jobs/{}/heartbeat",
            base_url, l2
        );
        let hb_headers = replay_headers();
        let hb_fut = post_json(
            &client,
            &hb_url,
            Some(&token),
            &hb_headers,
            json!({ "phase": "dispatching" }),
        );
        let fetch_fut = client
            .get(format!(
                "{}/api/hub/v1/nodes/node_mac_01/collab-jobs/{}/attachments/{}",
                base_url, l2, case_att_id
            ))
            .bearer_auth(&token)
            .header("X-BotArk-Relay-Grant", &g2)
            .send();
        let (_hb_res, fetch_res) = tokio::time::timeout(
            Duration::from_secs(5),
            async { tokio::join!(hb_fut, fetch_fut) },
        )
        .await
        .expect("Concurrent relay heartbeat + grant fetch must NEVER deadlock");
        let resp = fetch_res.unwrap();
        assert_eq!(resp.status(), expected_status, "neg_18 case {} status mismatch", case);
        let rv: Value = resp.json().await.unwrap();
        assert_eq!(rv["error"]["code"].as_str(), Some(expected_code));

        // Close out lease cleanly so next iteration can acquire per-thread FIFO slot immediately
        let _ = post_json(
            &client,
            &format!("{}/api/hub/v1/collab/runs/{}/cancel", base_url, rid2),
            Some(&token),
            &replay_headers(),
            json!({ "reason": "cleanup" }),
        )
        .await;
        let _ = post_json(
            &client,
            &format!("{}/api/hub/v1/nodes/node_mac_01/collab-jobs/{}/complete", base_url, l2),
            Some(&token),
            &replay_headers(),
            json!({
                "outcome": "cancelled",
                "cancellationOutcome": "local_wait_aborted"
            }),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    // Verify `relay.grant_denied` audit events were recorded for live denials (shred + revoke/cancel + expire)
    let (st_aud, aud_v) = get_json(&client, &format!("{}/api/hub/v1/audit?limit=100", base_url), &token).await;
    assert_eq!(st_aud, StatusCode::OK);
    let grant_denied_reasons: HashSet<String> = aud_v["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["action"].as_str() == Some("relay.grant_denied"))
        .filter_map(|e| e["reasonCode"].as_str().map(String::from))
        .collect();
    assert!(
        grant_denied_reasons.contains("ATTACHMENT_SHREDDED"),
        "Audit must record relay.grant_denied(ATTACHMENT_SHREDDED): {:?}",
        grant_denied_reasons
    );
    assert!(
        grant_denied_reasons.contains("RELAY_GRANT_INVALID"),
        "Audit must record relay.grant_denied(RELAY_GRANT_INVALID): {:?}",
        grant_denied_reasons
    );
    assert!(
        grant_denied_reasons.contains("RELAY_GRANT_EXPIRED"),
        "Audit must record relay.grant_denied(RELAY_GRANT_EXPIRED): {:?}",
        grant_denied_reasons
    );
}

// ============================================================================
// 4. Cancel In-Flight, Retry with Live ACL Recheck, & Comprehensive Security
//    Negatives (`pos_10`, `pos_11`, `neg_01`..`neg_14`, `neg_21`, `neg_24`)
// ============================================================================

#[tokio::test]
async fn rhea_735_cancel_retry_revocation_isolation_capacity_and_security_negatives() {
    let tmp = tempfile_dir::TempDir::new("r735-sec");
    let (base_url, hub, _h_hub) = start_hub(tmp.path(), "hub_r735_sec").await;
    let client = reqwest::Client::new();

    let (token_a, _) = pair_device(&client, &base_url, &hub, "default", "acct_a", "usr_a", "MacA").await;
    let (token_iso, _) = pair_device(&client, &base_url, &hub, "default", "acct_iso", "usr_iso", "MacIso").await;
    let (token_other_tenant, _) =
        pair_device(&client, &base_url, &hub, "tenant_other", "acct_ot", "usr_ot", "MacOT").await;

    let bicolor = load_fixture_bytes("docs/architecture/fixtures/rhea-731/bicolor-red-blue-64x32.png");
    let geom_b64 = BASE64_STD.encode(load_fixture_bytes("docs/architecture/fixtures/rhea-731/geometric-shapes-96x64.png"));

    // Stub B with controllable barrier + delay + timeout toggle
    let entered = Arc::new(Semaphore::new(0));
    let release = Arc::new(Semaphore::new(0));
    let mode = Arc::new(Mutex::new("ok_artifact"));
    let mode_cl = mode.clone();
    let geom_cl = geom_b64.clone();
    let (stub_b_url, stub_b_reqs, _, _hb) = start_gemini_stub(
        move |_body, _idx| {
            let m = *mode_cl.lock().unwrap();
            if m == "timeout_504" {
                GeminiStubReply { status: StatusCode::GATEWAY_TIMEOUT, text: "timeout".into(), inline_outputs: vec![] }
            } else {
                GeminiStubReply {
                    status: StatusCode::OK,
                    text: "GeminiB reply".into(),
                    inline_outputs: vec![("image/png".into(), geom_cl.clone())],
                }
            }
        },
        0,
        Some((entered.clone(), release.clone())),
    )
    .await;

    let (stub_a_url, _, _, _ha) = start_gemini_stub(
        |_b, _i| GeminiStubReply { status: StatusCode::OK, text: "A ok".into(), inline_outputs: vec![] },
        0,
        None,
    )
    .await;
    let (_cid_a, route_a) = enroll_gemini(&client, &base_url, &token_a, "bot_a", "GeminiA", &stub_a_url).await;
    let (cid_b, route_b) = enroll_gemini(&client, &base_url, &token_a, "bot_b", "GeminiB", &stub_b_url).await;

    // Register ds-bot for neg_14
    let ds_route = BotRouteTuple {
        hub_id: "hub_r735_sec".into(),
        provider_id: "ds-bot".into(),
        account_id: "acct_a".into(),
        bot_id: "bot_ds".into(),
    };
    let _ = post_json(
        &client,
        &format!("{}/api/hub/v1/directory/bots", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "providerId": "ds-bot",
            "accountId": "acct_a",
            "botId": "bot_ds",
            "displayName": "DSBot",
            "accountAlias": "Owner",
            "locality": "cloud_bot",
            "onlineStatus": "online",
            "acceptsDelegation": true
        }),
    )
    .await;

    // Create Conv1, Conv2 (same tenant/account), ConvIso (isolated account), ConvOtherTenant
    let (_, c1_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({ "kind": "dm", "title": "Conv1", "participantIds": ["usr_a", route_a.route_key()] }),
    )
    .await;
    let conv1 = c1_v["data"]["conversationId"].as_str().unwrap().to_string();

    let (_, c2_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({ "kind": "dm", "title": "Conv2", "participantIds": ["usr_a", route_a.route_key()] }),
    )
    .await;
    let conv2 = c2_v["data"]["conversationId"].as_str().unwrap().to_string();

    let (_, c_ot_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base_url),
        Some(&token_other_tenant),
        &replay_headers(),
        json!({ "kind": "dm", "title": "ConvOT", "participantIds": ["usr_ot"] }),
    )
    .await;
    let conv_ot = c_ot_v["data"]["conversationId"].as_str().unwrap().to_string();

    let (_, u1) = upload_attachment(&client, &base_url, &token_a, &conv1, "b1.png", "image/png", &bicolor).await;
    let att1 = u1["attachment"]["attachmentId"].as_str().unwrap().to_string();
    let (_, u2) = upload_attachment(&client, &base_url, &token_a, &conv2, "b2.png", "image/png", &bicolor).await;
    let att2_other_conv = u2["attachment"]["attachmentId"].as_str().unwrap().to_string();
    let (_, u_ot) = upload_attachment(&client, &base_url, &token_other_tenant, &conv_ot, "ot.png", "image/png", &bicolor).await;
    let att_other_tenant = u_ot["attachment"]["attachmentId"].as_str().unwrap().to_string();

    let (_, m1_v) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base_url, conv1),
        Some(&token_a),
        &replay_headers(),
        json!({ "text": "msg1", "attachmentIds": [att1] }),
    )
    .await;
    let m1_id = m1_v["data"]["messageId"].as_str().unwrap().to_string();

    // neg_06: includesFullHistory: true -> 403 FULL_HISTORY_FORBIDDEN
    let (s, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att1],
            "includesFullHistory": true
        }),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(v["error"]["code"].as_str(), Some("FULL_HISTORY_FORBIDDEN"));

    // neg_13: isolatedRun: true with attachments -> 403 ISOLATED_RUN_ATTACHMENT_FORBIDDEN
    let (s, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att1],
            "isolatedRun": true
        }),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(v["error"]["code"].as_str(), Some("ISOLATED_RUN_ATTACHMENT_FORBIDDEN"));

    // neg_07: Forged & path traversal attachment IDs -> 400 INVALID_ATTACHMENT_ID
    for bad_id in [
        "../connectors-vault.json",
        "att_../../etc/passwd",
        "att_1111%2e%2e1111",
        "att_1111\01111",
        "not_a_valid_id",
    ] {
        let (s, v) = post_json(
            &client,
            &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
            Some(&token_a),
            &replay_headers(),
            json!({
                "sourceConversationId": conv1,
                "sourceMessageId": m1_id,
                "callerRoute": route_a,
                "userPrompt": "分析",
                "explicitTargetRoutes": [route_b],
                "authorizedAttachmentIds": [bad_id]
            }),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "malicious ID {} must 400: {}", bad_id, v);
        assert_eq!(v["error"]["code"].as_str(), Some("INVALID_ATTACHMENT_ID"));
    }

    // neg_02: Cross-tenant attachment -> 404 NOT_FOUND (no existence oracle)
    let (s, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att_other_tenant]
        }),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND, "cross-tenant must 404: {}", v);

    // neg_04: Cross-conversation attachment -> 403 ATTACHMENT_UNAUTHORIZED
    let (s, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att2_other_conv]
        }),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "cross-conv must 403: {}", v);
    assert_eq!(v["error"]["code"].as_str(), Some("ATTACHMENT_UNAUTHORIZED"));

    // neg_03: Cross-account isolated attachment in same conversation -> 403 ATTACHMENT_UNAUTHORIZED (ACCOUNT_ISOLATED)
    let iso_att_id = "att_8888888888888888".to_string();
    {
        let mut inner = hub.inner.write().unwrap();
        inner.event_log.attachments.push(HubAttachmentRecord {
            attachment_id: iso_att_id.clone(),
            tenant_id: "default".into(),
            account_id: "acct_iso".into(),
            conversation_id: conv1.clone(),
            parent_message_id: String::new(),
            name: "iso.png".into(),
            mime_type: "image/png".into(),
            sniffed_mime_type: Some("image/png".into()),
            size_bytes: bicolor.len(),
            content_slot_id: format!("blob:{}", iso_att_id),
            sha256: Some(sha256_bytes_hex(&bicolor)),
            width: Some(64),
            height: Some(32),
            status: Some("bound".into()),
            origin: None,
            artifact_id: None,
            produced_by_route_key: None,
            collab_run_id: None,
            collab_thread_id: None,
            created_at_ms: now_ms(),
            created_by: "usr_iso".into(),
        });
    }
    let _ = token_iso;
    let (s, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [iso_att_id]
        }),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(v["error"]["code"].as_str(), Some("ATTACHMENT_UNAUTHORIZED"));

    // neg_09: >10 attachments -> 400 TOO_MANY_ATTACHMENTS; >5 artifacts -> 400 TOO_MANY_ARTIFACTS
    let eleven: Vec<String> = (0..11).map(|i| format!("att_{:016x}", i + 1)).collect();
    let (s, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": eleven
        }),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    assert_eq!(v["error"]["code"].as_str(), Some("TOO_MANY_ATTACHMENTS"));

    let six_arts: Vec<String> = (0..6).map(|i| format!("art_{:016x}", i + 1)).collect();
    let (s, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析",
            "explicitTargetRoutes": [route_b],
            "authorizedArtifactIds": six_arts
        }),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    assert_eq!(v["error"]["code"].as_str(), Some("TOO_MANY_ARTIFACTS"));

    // neg_10 & neg_11: Single file >20MiB -> 413 ATTACHMENT_TOO_LARGE; aggregate >32MiB -> 413 COLLAB_ATTACHMENT_BUDGET_EXCEEDED
    {
        let mut inner = hub.inner.write().unwrap();
        for (aid, sz) in [
            ("att_aaaaaaaaaaaaaaaa", MAX_COLLAB_ATTACHMENT_BYTES_PER_FILE + 1),
            ("att_bbbbbbbbbbbbbbbb", 18 * 1024 * 1024),
            ("att_cccccccccccccccc", 18 * 1024 * 1024),
        ] {
            inner.event_log.attachments.push(HubAttachmentRecord {
                attachment_id: aid.into(),
                tenant_id: "default".into(),
                account_id: "acct_a".into(),
                conversation_id: conv1.clone(),
                parent_message_id: String::new(),
                name: "big.png".into(),
                mime_type: "image/png".into(),
                sniffed_mime_type: Some("image/png".into()),
                size_bytes: sz,
                content_slot_id: format!("blob:{}", aid),
                sha256: Some("0".repeat(64)),
                width: None,
                height: None,
                status: Some("bound".into()),
                origin: None,
                artifact_id: None,
                produced_by_route_key: None,
                collab_run_id: None,
                collab_thread_id: None,
                created_at_ms: now_ms(),
                created_by: "usr_a".into(),
            });
        }
    }
    let (s, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": ["att_aaaaaaaaaaaaaaaa"]
        }),
    )
    .await;
    assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(v["error"]["code"].as_str(), Some("ATTACHMENT_TOO_LARGE"));

    assert!(18 * 1024 * 1024 * 2 > MAX_COLLAB_AGGREGATE_BYTES);
    let (s, v) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": ["att_bbbbbbbbbbbbbbbb", "att_cccccccccccccccc"]
        }),
    )
    .await;
    assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(v["error"]["code"].as_str(), Some("COLLAB_ATTACHMENT_BUDGET_EXCEEDED"));

    // neg_12: MIME mismatch (PNG declared as PDF) & SVG blocked; neg_24: docx/mp4/zip blocked (415)
    let (s_mm, v_mm) = upload_attachment(&client, &base_url, &token_a, &conv1, "fake.pdf", "application/pdf", &bicolor).await;
    assert_eq!(s_mm, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(v_mm["error"]["code"].as_str(), Some("MIME_MISMATCH"));

    let (s_svg, v_svg) = upload_attachment(
        &client,
        &base_url,
        &token_a,
        &conv1,
        "xss.png",
        "image/png",
        b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>",
    )
    .await;
    assert_eq!(s_svg, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(v_svg["error"]["code"].as_str(), Some("UNSUPPORTED_MEDIA_TYPE"));

    for (fname, mime, payload) in [
        ("synthetic-spec.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", b"PK\x03\x04dummy".as_slice()),
        ("synthetic-clip.mp4", "video/mp4", b"\x00\x00\x00\x18ftypmp42".as_slice()),
        ("synthetic-bundle.zip", "application/zip", b"PK\x03\x04zip".as_slice()),
    ] {
        let (s_res, v_res) = upload_attachment(&client, &base_url, &token_a, &conv1, fname, mime, payload).await;
        assert_eq!(s_res, StatusCode::UNSUPPORTED_MEDIA_TYPE, "Reserved format {} must 415: {}", fname, v_res);
        assert_eq!(v_res["error"]["code"].as_str(), Some("UNSUPPORTED_MEDIA_TYPE"));
    }

    // neg_21: Secret in text attachment blocked with SECRET_REJECTED
    let (s_sec, v_sec) = upload_attachment(
        &client,
        &base_url,
        &token_a,
        &conv1,
        "leak.txt",
        "text/plain",
        b"my key is AIzaSyFakeSyntheticSecretPatternForTest000",
    )
    .await;
    assert!(s_sec == StatusCode::FORBIDDEN || s_sec == StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(v_sec["error"]["code"].as_str(), Some("SECRET_REJECTED"));

    // neg_14: ds-bot fail-closed (`403 TARGET_NO_ISOLATED_SESSION`)
    let (s_ds, v_ds) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "分析",
            "explicitTargetRoutes": [ds_route],
            "authorizedAttachmentIds": [att1]
        }),
    )
    .await;
    assert_eq!(s_ds, StatusCode::FORBIDDEN);
    assert_eq!(v_ds["error"]["code"].as_str(), Some("TARGET_NO_ISOLATED_SESSION"));

    // pos_10: Cancel in-flight multimodal run -> aborts immediately, zero uncommitted artifact blobs left!
    let blobs_pre_cancel: HashSet<String> = hub.storage.list_attachment_blob_ids().unwrap().into_iter().collect();
    let (st_async, v_async) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "耗时分析图",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att1],
            "idempotencyKey": "idem_cancel_inflight_1",
            "asyncMode": true
        }),
    )
    .await;
    assert_eq!(st_async, StatusCode::CREATED);
    let cancel_run_id = v_async["collabRunId"].as_str().unwrap().to_string();
    // Wait until GeminiB upstream has entered the barrier
    let _ = tokio::time::timeout(Duration::from_secs(3), entered.acquire()).await.unwrap();
    let (st_cxl, v_cxl) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs/{}/cancel", base_url, cancel_run_id),
        Some(&token_a),
        &replay_headers(),
        json!({ "reason": "user_stopped" }),
    )
    .await;
    assert_eq!(st_cxl, StatusCode::OK);
    assert_eq!(v_cxl["run"]["state"].as_str(), Some("cancelled"));
    assert_eq!(v_cxl["run"]["retryable"].as_bool(), Some(false));
    // Release upstream so late reply arrives -> must be discarded & zero artifact blobs leaked!
    release.add_permits(1);
    tokio::time::sleep(Duration::from_millis(120)).await;
    let blobs_post_cancel: HashSet<String> = hub.storage.list_attachment_blob_ids().unwrap().into_iter().collect();
    assert_eq!(blobs_post_cancel, blobs_pre_cancel, "Cancelled run must NOT persist late output artifact blobs");

    // pos_11: Retry on retryable timeout preserves authorizedAttachmentIds & passes live ACL check!
    *mode.lock().unwrap() = "timeout_504";
    release.add_permits(10); // unblock stub immediately for sync calls
    let (st_to, v_to) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "超时后重试",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att1],
            "idempotencyKey": "idem_timeout_retry_1"
        }),
    )
    .await;
    assert_eq!(st_to, StatusCode::CREATED);
    let timeout_run_id = v_to["collabRunId"].as_str().unwrap().to_string();
    assert_eq!(v_to["collabRuns"][0]["retryable"].as_bool(), Some(true));

    // Switch stub to succeed & retry -> verify retry carries att1 into GeminiB!
    *mode.lock().unwrap() = "ok_artifact";
    let b_before_retry = stub_b_reqs.lock().unwrap().len();
    let (st_ret, v_ret) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs/{}/retry", base_url, timeout_run_id),
        Some(&token_a),
        &replay_headers(),
        json!({ "retryIdempotencyKey": "retry_idem_ok_1" }),
    )
    .await;
    assert_eq!(st_ret, StatusCode::CREATED, "retry failed: {}", v_ret);
    assert_eq!(v_ret["run"]["state"].as_str(), Some("completed"));
    assert_eq!(v_ret["run"]["forwardedAttachmentCount"].as_u64(), Some(1));
    assert_eq!(v_ret["run"]["retryOfRunId"].as_str(), Some(timeout_run_id.as_str()));
    {
        let reqs = stub_b_reqs.lock().unwrap();
        assert_eq!(reqs.len(), b_before_retry + 1);
        let parts = extract_gemini_inline_data_parts(reqs.last().unwrap());
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].1, BASE64_STD.encode(&bicolor));
    }

    // neg_08: Delete source message -> source attachment physically shredded -> retry returns 404 ATTACHMENT_SHREDDED!
    let del_resp = client
        .delete(format!("{}/api/hub/v1/conversations/{}/messages/{}", base_url, conv1, m1_id))
        .bearer_auth(&token_a)
        .header("X-Hub-Timestamp", now_ms().to_string())
        .header("X-Hub-Nonce", format!("del_{}", random_hex(8)))
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::OK);
    assert!(
        !hub.storage.list_attachment_blob_ids().unwrap().contains(&att1),
        "Deleted source attachment blob must be physically shredded"
    );
    let (st_shred_retry, v_shred_retry) = post_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs/{}/retry", base_url, timeout_run_id),
        Some(&token_a),
        &replay_headers(),
        json!({ "retryIdempotencyKey": "retry_after_shred_1" }),
    )
    .await;
    assert_eq!(st_shred_retry, StatusCode::NOT_FOUND, "Retry after source shred must 404: {}", v_shred_retry);
    assert_eq!(v_shred_retry["error"]["code"].as_str(), Some("ATTACHMENT_SHREDDED"));

    // neg_01: Revoke Bot B connector -> collab & retry fail with 403 COLLAB_PERMISSION_REVOKED!
    let (_, u_fresh) = upload_attachment(&client, &base_url, &token_a, &conv1, "fresh.png", "image/png", &bicolor).await;
    let att_fresh = u_fresh["attachment"]["attachmentId"].as_str().unwrap().to_string();
    let rev_resp = client
        .delete(format!("{}/api/hub/v1/connectors/{}", base_url, cid_b))
        .bearer_auth(&token_a)
        .header("X-Hub-Timestamp", now_ms().to_string())
        .header("X-Hub-Nonce", format!("rev_{}", random_hex(8)))
        .send()
        .await
        .unwrap();
    assert_eq!(rev_resp.status(), StatusCode::OK);

    let (st_rev, v_rev) = post_json(
        &client,
        &format!("{}/api/hub/v1/delegations/autonomous-friend-dm", base_url),
        Some(&token_a),
        &replay_headers(),
        json!({
            "sourceConversationId": conv1,
            "sourceMessageId": m1_id,
            "callerRoute": route_a,
            "userPrompt": "撤权后分析",
            "explicitTargetRoutes": [route_b],
            "authorizedAttachmentIds": [att_fresh],
            "idempotencyKey": "idem_after_revoke_1"
        }),
    )
    .await;
    assert_eq!(st_rev, StatusCode::FORBIDDEN, "Revoked target must 403: {}", v_rev);
    assert_eq!(v_rev["error"]["code"].as_str(), Some("COLLAB_PERMISSION_REVOKED"));
}
