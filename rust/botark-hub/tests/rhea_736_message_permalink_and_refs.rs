//! RHEA-736 / RHEA-738 Stage 2 Rust Hub Regression & Security Suite:
//! Message Canonical Permalinks, Controlled `publicOrigin`, Hardened SPA Fallback,
//! Long-History Context Window & Cursor Pagination, and Anti-Enumeration Cross-Conversation
//! References (aligned with `RHEA-731` / `RHEA-735` zero-copy encrypted attachment ACL).
//!
//! Covers all positive (`POS-01`..`POS-08`) and negative (`NEG-01`..`NEG-18`) vectors frozen in
//! `docs/architecture/rhea-736-test-vectors.json` using 100% synthetic fixtures.

use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::error::{MESSAGE_UNAVAILABLE_CODE, MESSAGE_UNAVAILABLE_MESSAGE};
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{HubMessageRecord, MessageReference};
use botark_hub::security::{
    build_canonical_permalink, is_valid_authenticated_attachment_fetch_path,
    is_valid_canonical_permalink_path, is_valid_permalink_entity_id,
    normalize_and_validate_public_origin, sanitize_post_login_redirect,
    validate_canonical_permalink_url,
};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::{EncryptedFileStorageBackend, InMemoryStorageBackend, StorageBackend};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::net::TcpListener;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn load_vectors_json() -> Value {
    let raw = std::fs::read_to_string(
        repo_root().join("docs/architecture/rhea-736-test-vectors.json"),
    )
    .expect("rhea-736-test-vectors.json must exist");
    serde_json::from_str(&raw).expect("rhea-736-test-vectors.json must be valid JSON")
}

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r736_{}", random_hex(8))),
    ]
}

fn synthetic_png_bytes() -> Vec<u8> {
    // Minimal 1x1 valid PNG (89 50 4E 47 ...)
    BASE64_STD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        .unwrap()
}

fn synthetic_pdf_bytes() -> Vec<u8> {
    b"%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n".to_vec()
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

struct TestHubHarness {
    hub: Arc<HubEngine>,
    storage: Arc<dyn StorageBackend>,
    base_url: String,
    client: reqwest::Client,
    _server_handle: tokio::task::JoinHandle<()>,
    _temp_dir: Option<tempfile_dir::TempDir>,
}

impl TestHubHarness {
    async fn start(
        hub_id: &str,
        public_origin: Option<&str>,
        allowed_origins: Vec<String>,
        web_dist_dir: Option<PathBuf>,
        use_encrypted_files: bool,
    ) -> Self {
        let master_key = generate_master_key_base64url();
        let (storage, temp_dir): (Arc<dyn StorageBackend>, Option<tempfile_dir::TempDir>) =
            if use_encrypted_files {
                let td = tempfile_dir::TempDir::new("rhea736-storage");
                let backend = EncryptedFileStorageBackend::new(td.path(), &master_key, hub_id)
                    .expect("encrypted file storage init");
                (Arc::new(backend), Some(td))
            } else {
                (Arc::new(InMemoryStorageBackend::new()), None)
            };

        let config = HubConfig {
            hub_id: hub_id.to_string(),
            master_key_base64url: master_key,
            public_origin: public_origin.map(String::from),
            allowed_origins,
            web_dist_dir,
            allow_self_registration: true,
            ..HubConfig::default()
        };
        let hub = HubEngine::new(config, Arc::clone(&storage)).expect("HubEngine::new must succeed");
        let app = build_router(AppState {
            hub: Arc::clone(&hub),
            delegation: DelegationEngine::new(),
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

        Self {
            hub,
            storage,
            base_url: format!("http://{}", addr),
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
            _server_handle: handle,
            _temp_dir: temp_dir,
        }
    }

    fn issue_token(
        &self,
        tenant_id: &str,
        account_id: &str,
        actor_id: &str,
        _device_id: &str,
        display_name: &str,
    ) -> String {
        let uname = format!("u_{}", random_hex(6));
        self.hub
            .ensure_user(
                &uname,
                "Synth#Pass12345",
                Some(display_name),
                Some(tenant_id),
                Some(account_id),
                Some(actor_id),
                Some("member"),
            )
            .expect("ensure_user");
        let challenge = self
            .hub
            .issue_pairing_challenge(
                Some(tenant_id),
                Some(account_id),
                actor_id,
                None,
                None,
                None,
            )
            .expect("issue_pairing_challenge");
        let issued = self
            .hub
            .complete_pairing(
                &challenge.pairing_token,
                &format!("{}-device", display_name),
                Some("web"),
                None,
                None,
            )
            .expect("complete_pairing");
        issued.access_token
    }

    async fn post_json(&self, path: &str, token: &str, body: Value) -> (u16, reqwest::header::HeaderMap, String) {
        let mut req = self
            .client
            .post(format!("{}{}", self.base_url, path))
            .bearer_auth(token)
            .json(&body);
        for (k, v) in replay_headers() {
            req = req.header(k, v);
        }
        let resp = req.send().await.unwrap();
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let text = resp.text().await.unwrap();
        (status, headers, text)
    }

    async fn get_raw(&self, path: &str, token: Option<&str>) -> (u16, reqwest::header::HeaderMap, String) {
        let mut req = self.client.get(format!("{}{}", self.base_url, path));
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        let resp = req.send().await.unwrap();
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let text = resp.text().await.unwrap();
        (status, headers, text)
    }

    async fn delete_json(&self, path: &str, token: &str, body: Value) -> (u16, String) {
        let mut req = self
            .client
            .delete(format!("{}{}", self.base_url, path))
            .bearer_auth(token)
            .json(&body);
        for (k, v) in replay_headers() {
            req = req.header(k, v);
        }
        let resp = req.send().await.unwrap();
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap();
        (status, text)
    }

    async fn create_shared_workspace(&self, owner_token: &str, name: &str, alias: &str) -> String {
        let (st, _, txt) = self
            .post_json(
                "/api/hub/v1/workspaces",
                owner_token,
                json!({
                    "name": name,
                    "activate": true,
                    "accountAlias": alias
                }),
            )
            .await;
        assert_eq!(st, 201, "create_shared_workspace failed: {}", txt);
        let v: Value = serde_json::from_str(&txt).unwrap();
        v["workspace"]["workspaceId"]
            .as_str()
            .unwrap()
            .to_string()
    }

    async fn invite_and_join_shared_workspace(
        &self,
        owner_token: &str,
        member_token: &str,
        workspace_id: &str,
        alias: &str,
    ) {
        let (st_i, _, txt_i) = self
            .post_json(
                &format!("/api/hub/v1/workspaces/{}/invites", workspace_id),
                owner_token,
                json!({ "singleUseCode": true }),
            )
            .await;
        assert_eq!(st_i, 201, "workspace invite failed: {}", txt_i);
        let inv_v: Value = serde_json::from_str(&txt_i).unwrap();
        let inv_id = inv_v["invite"]["inviteId"].as_str().unwrap();
        let inv_code = inv_v["inviteCode"].as_str().unwrap();
        let (st_a, _, txt_a) = self
            .post_json(
                &format!("/api/hub/v1/workspaces/invites/{}/accept", inv_id),
                member_token,
                json!({
                    "inviteCode": inv_code,
                    "activate": true,
                    "accountAlias": alias
                }),
            )
            .await;
        assert_eq!(st_a, 200, "workspace invite accept failed: {}", txt_a);
    }

    async fn upload_attachment(
        &self,
        token: &str,
        conversation_id: &str,
        name: &str,
        mime_type: &str,
        bytes: &[u8],
    ) -> String {
        let (status, _, text) = self
            .post_json(
                &format!("/api/hub/v1/conversations/{}/attachments", conversation_id),
                token,
                json!({
                    "name": name,
                    "mimeType": mime_type,
                    "data": BASE64_STD.encode(bytes),
                }),
            )
            .await;
        assert_eq!(status, 201, "upload attachment failed: {}", text);
        let parsed: Value = serde_json::from_str(&text).unwrap();
        parsed["attachment"]["attachmentId"]
            .as_str()
            .unwrap()
            .to_string()
    }
}

fn canonical_unavailable_envelope() -> Value {
    json!({
        "ok": false,
        "code": MESSAGE_UNAVAILABLE_CODE,
        "message": MESSAGE_UNAVAILABLE_MESSAGE,
        "error": {
            "code": MESSAGE_UNAVAILABLE_CODE,
            "message": MESSAGE_UNAVAILABLE_MESSAGE
        }
    })
}

fn assert_unavailable_resolve_item_clean(item: &Value, forbidden_fields: &[&str]) {
    assert_eq!(item["status"], "unavailable");
    assert_eq!(item["reasonCode"], "MESSAGE_UNAVAILABLE");
    let obj = item.as_object().unwrap();
    for forbidden in forbidden_fields {
        assert!(
            !obj.contains_key(*forbidden),
            "unavailable resolve item leaked forbidden field '{}': {}",
            forbidden,
            item
        );
    }
    assert!(obj.get("preview").is_none());
}

/// Covers pure contract rules & vectors from `docs/architecture/rhea-736-test-vectors.json`:
/// `NEG-11` (Open Redirect), `NEG-12` (URL secrets/content), `NEG-15` (IDs),
/// `NEG-16` (publicOrigin startup rejection), `NEG-18` (authenticated fetchPath), `POS-08` (dotted IDs).
#[test]
fn rhea_736_vector_file_pure_validators_and_startup_public_origin_fail_closed() {
    let vectors = load_vectors_json();

    // NEG-11: Open Redirect defense — every payload MUST sanitize to "/"
    let neg11 = vectors["negativeVectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == "NEG-11")
        .expect("NEG-11 present");
    let payloads = neg11["input"]["maliciousRedirectPayloads"].as_array().unwrap();
    assert!(payloads.len() >= 12);
    for p in payloads {
        let raw = p.as_str().unwrap();
        assert_eq!(
            sanitize_post_login_redirect(raw),
            "/",
            "NEG-11 payload MUST sanitize to '/': {:?}",
            raw
        );
    }
    assert_eq!(
        sanitize_post_login_redirect("/c/conv_synth_group_long/m/msg_synth_0042"),
        "/c/conv_synth_group_long/m/msg_synth_0042"
    );
    assert_eq!(
        sanitize_post_login_redirect("/c/conv.v1.synth.dot/m/msg.2026.001?hub=hub-beta"),
        "/c/conv.v1.synth.dot/m/msg.2026.001?hub=hub-beta"
    );
    assert_eq!(sanitize_post_login_redirect("/"), "/");

    // NEG-12: URLs carrying secrets/tokens/cookies/text/fragments MUST be rejected
    let neg12 = vectors["negativeVectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == "NEG-12")
        .expect("NEG-12 present");
    for u in neg12["input"]["forbiddenUrls"].as_array().unwrap() {
        let raw = u.as_str().unwrap();
        assert!(
            validate_canonical_permalink_url(raw).is_err(),
            "NEG-12 forbidden URL MUST be rejected: {}",
            raw
        );
    }
    let valid_link = build_canonical_permalink(
        "https://bots.example.test",
        "conv_synth_group_long",
        "msg_synth_0042",
        None,
    )
    .expect("canonical permalink build");
    assert_eq!(
        valid_link,
        "https://bots.example.test/c/conv_synth_group_long/m/msg_synth_0042"
    );
    let valid_multi_hub = build_canonical_permalink(
        "https://beta.example.test",
        "conv_synth_beta_01",
        "msg_synth_beta_0007",
        Some("hub-beta"),
    )
    .expect("multi-hub canonical permalink build");
    assert_eq!(
        valid_multi_hub,
        "https://beta.example.test/c/conv_synth_beta_01/m/msg_synth_beta_0007?hub=hub-beta"
    );

    // NEG-15 + POS-08: entity ID & canonical path validation
    let neg15 = vectors["negativeVectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == "NEG-15")
        .expect("NEG-15 present");
    for sample in neg15["input"]["maliciousIdSamples"].as_array().unwrap() {
        let s = sample.as_str().unwrap();
        assert!(
            !is_valid_permalink_entity_id(s),
            "NEG-15 malicious ID MUST be rejected: {:?}",
            s
        );
        assert!(
            !is_valid_canonical_permalink_path(&format!("/c/{}/m/msg_ok", s)),
            "NEG-15 malicious conv path MUST be rejected: {:?}",
            s
        );
    }
    assert!(is_valid_permalink_entity_id("conv.v1.synth.dot"));
    assert!(is_valid_permalink_entity_id("msg.2026.001"));
    assert!(is_valid_canonical_permalink_path(
        "/c/conv.v1.synth.dot/m/msg.2026.001"
    ));
    assert!(!is_valid_permalink_entity_id("conv..double.dot"));

    // NEG-16: invalid publicOrigin configs MUST fail closed at HubEngine::new startup
    let neg16 = vectors["negativeVectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == "NEG-16")
        .expect("NEG-16 present");
    let allowed: Vec<String> = neg16["input"]["configuredAllowedOrigins"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    for bad in neg16["input"]["invalidPublicOrigins"].as_array().unwrap() {
        let raw = bad.as_str().unwrap();
        assert!(
            normalize_and_validate_public_origin(raw, &allowed).is_err(),
            "NEG-16 invalid publicOrigin MUST fail validation: {}",
            raw
        );
        let cfg = HubConfig {
            hub_id: "hub-alpha".to_string(),
            public_origin: Some(raw.to_string()),
            allowed_origins: allowed.clone(),
            ..HubConfig::default()
        };
        assert!(
            HubEngine::new(cfg, Arc::new(InMemoryStorageBackend::new())).is_err(),
            "NEG-16 HubEngine::new MUST reject invalid publicOrigin at startup: {}",
            raw
        );
    }
    // Normalization + loopback http allowance
    assert_eq!(
        normalize_and_validate_public_origin("https://BOTS.EXAMPLE.TEST:443/", &allowed).unwrap(),
        "https://bots.example.test"
    );
    assert_eq!(
        normalize_and_validate_public_origin("http://127.0.0.1:18851/", &[]).unwrap(),
        "http://127.0.0.1:18851"
    );
    assert_eq!(
        normalize_and_validate_public_origin("http://localhost:80", &[]).unwrap(),
        "http://localhost"
    );

    // NEG-18: relative authenticated fetchPath only; reject anonymous/token/signed URLs
    let neg18 = vectors["negativeVectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == "NEG-18")
        .expect("NEG-18 present");
    let good_fetch = neg18["input"]["resolvedAttachmentFetchPath"]
        .as_str()
        .unwrap();
    assert!(is_valid_authenticated_attachment_fetch_path(good_fetch));
    for bad_url in neg18["input"]["forbiddenAttachmentUrls"].as_array().unwrap() {
        assert!(
            !is_valid_authenticated_attachment_fetch_path(bad_url.as_str().unwrap()),
            "NEG-18 forbidden attachment URL MUST fail: {}",
            bad_url
        );
    }
}

/// Covers `POS-03`, `POS-08`, `NEG-02`, `NEG-15` (SPA layer), and `NEG-16` (health/handshake
/// `publicOrigin` + Host / X-Forwarded-Host non-reflection).
#[tokio::test]
async fn rhea_736_health_handshake_public_origin_and_hardened_spa_fallback() {
    let web_parent = tempfile_dir::TempDir::new("rhea736-web-parent");
    let dist_dir = web_parent.path().join("dist");
    std::fs::create_dir_all(&dist_dir).unwrap();
    let index_html =
        "<!doctype html><html><head><title>BotArk Synthetic Shell</title></head><body><div id=\"root\"></div></body></html>";
    std::fs::write(dist_dir.join("index.html"), index_html).unwrap();
    // Secret file OUTSIDE web_dist to confirm traversal can never read it
    std::fs::write(web_parent.path().join("secret_outside.txt"), "TOP_SECRET_OUTSIDE").unwrap();

    let h = TestHubHarness::start(
        "hub-alpha",
        Some("https://BOTS.EXAMPLE.TEST:443/"),
        vec!["https://bots.example.test".to_string()],
        Some(dist_dir.clone()),
        false,
    )
    .await;

    // 1. NEG-16: /health & /handshake expose canonical publicOrigin & capabilities and NEVER
    //    reflect spoofed Host or X-Forwarded-Host headers.
    for ep in ["/api/hub/v1/health", "/api/hub/v1/handshake"] {
        let resp = h
            .client
            .get(format!("{}{}", h.base_url, ep))
            .header("Host", "evil.example.test")
            .header("X-Forwarded-Host", "evil.example.test")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        let raw_body = resp.text().await.unwrap();
        assert!(
            !raw_body.contains("evil.example.test"),
            "spoofed Host/X-Forwarded-Host leaked into {}: {}",
            ep,
            raw_body
        );
        let body: Value = serde_json::from_str(&raw_body).unwrap();
        assert_eq!(body["hubId"], "hub-alpha");
        assert_eq!(body["publicOrigin"], "https://bots.example.test");
        assert_eq!(body["handshake"]["publicOrigin"], "https://bots.example.test");
        let caps: Vec<&str> = body["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(caps.contains(&"message_permalink_v1"));
        assert!(caps.contains(&"cross_conversation_references_v1"));
    }

    // 2. When public_origin is NOT configured, /health exposes `"publicOrigin": null`
    let h_no_origin = TestHubHarness::start("hub-no-origin", None, vec![], None, false).await;
    let (st_no, _, txt_no) = h_no_origin.get_raw("/api/hub/v1/health", None).await;
    assert_eq!(st_no, 200);
    let body_no: Value = serde_json::from_str(&txt_no).unwrap();
    assert!(body_no.get("publicOrigin").is_some());
    assert!(body_no["publicOrigin"].is_null());
    assert!(body_no["handshake"]["publicOrigin"].is_null());

    // 3. Seed a real conversation & message to prove SPA fallback doesn't leak existence
    let alice_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_alice",
        "user_synth_alice",
        "dev_synth_alice_01",
        "Alice Synthetic",
    );
    let (st_c, _, _) = h
        .post_json(
            "/api/hub/v1/conversations",
            &alice_tok,
            json!({
                "conversationId": "conv_synth_group_long",
                "kind": "group",
                "title": "Synthetic Secret Title Never In SPA"
            }),
        )
        .await;
    assert_eq!(st_c, 201);
    let (st_m, _, _) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_group_long/messages",
            &alice_tok,
            json!({
                "messageId": "msg_synth_0042",
                "text": "Synthetic private body never exposed in SPA HTML"
            }),
        )
        .await;
    assert_eq!(st_m, 201);

    // 4. POS-03, POS-08, NEG-02: Existing, non-existent, and dotted-ID permalinks ALL return
    //    byte-identical 200 HTML with full SPA security headers and zero state leakage.
    let (st_exist, hdr_exist, body_exist) = h
        .get_raw("/c/conv_synth_group_long/m/msg_synth_0042", None)
        .await;
    let (st_missing, hdr_missing, body_missing) = h
        .get_raw("/c/conv_does_not_exist_999/m/msg_does_not_exist_999", None)
        .await;
    let (st_dotted, hdr_dotted, body_dotted) =
        h.get_raw("/c/conv.v1.synth.dot/m/msg.2026.001", None).await;

    assert_eq!(st_exist, 200);
    assert_eq!(st_missing, 200);
    assert_eq!(st_dotted, 200);
    assert_eq!(body_exist, index_html);
    assert_eq!(body_exist, body_missing);
    assert_eq!(body_exist, body_dotted);
    assert!(!body_exist.contains("Synthetic Secret Title"));
    assert!(!body_exist.contains("Synthetic private body"));

    for hdrs in [&hdr_exist, &hdr_missing, &hdr_dotted] {
        assert!(hdrs
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("text/html"));
        assert_eq!(hdrs.get("cache-control").unwrap(), "no-store");
        assert_eq!(hdrs.get("referrer-policy").unwrap(), "no-referrer");
        assert_eq!(hdrs.get("x-frame-options").unwrap(), "DENY");
        assert_eq!(hdrs.get("x-content-type-options").unwrap(), "nosniff");
        assert_eq!(
            hdrs.get("content-security-policy").unwrap(),
            "frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
        );
    }

    // HEAD on dotted permalink also succeeds with 200 + empty body + security headers
    let head_resp = h
        .client
        .head(format!("{}/c/conv.v1.synth.dot/m/msg.2026.001", h.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(head_resp.status().as_u16(), 200);
    assert_eq!(head_resp.headers().get("cache-control").unwrap(), "no-store");
    assert_eq!(head_resp.headers().get("x-frame-options").unwrap(), "DENY");
    assert!(head_resp.text().await.unwrap().is_empty());

    // 5. NEG-15: Path traversal & invalid IDs at SPA layer MUST NOT read outside web_dist or leak paths
    for bad_path in [
        "/../secret_outside.txt",
        "/..%2fsecret_outside.txt",
        "/c/..%2f..%2fsecrets/m/msg_1",
        "/c/.hidden_file/m/msg_1",
        "/c/conv%20with%20spaces/m/msg_1",
    ] {
        let (st_bad, _, txt_bad) = h.get_raw(bad_path, None).await;
        assert_eq!(st_bad, 404, "bad SPA path {} should return 404, got {}", bad_path, txt_bad);
        assert!(!txt_bad.contains("TOP_SECRET_OUTSIDE"));
        assert!(!txt_bad.contains(web_parent.path().to_str().unwrap()));
    }
}

/// Covers `POS-01` (240+ long history context jump & bidirectional pagination) and
/// `NEG-08` (`MessageVisibility::Restricted` anti-enumeration & window/page filtering).
#[tokio::test]
async fn rhea_736_long_history_240_context_pagination_and_restricted_visibility() {
    let h = TestHubHarness::start(
        "hub-alpha",
        Some("https://bots.example.test"),
        vec!["https://bots.example.test".to_string()],
        None,
        false,
    )
    .await;

    let alice_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_alice",
        "user_synth_alice",
        "dev_synth_alice_01",
        "Alice Synthetic",
    );
    let bob_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_bob",
        "user_synth_bob",
        "dev_synth_bob_01",
        "Bob Synthetic",
    );
    let ws_alpha = h
        .create_shared_workspace(&alice_tok, "Synth Alpha", "alice")
        .await;
    h.invite_and_join_shared_workspace(&alice_tok, &bob_tok, &ws_alpha, "bob")
        .await;

    let (st_c, _, txt_c) = h
        .post_json(
            "/api/hub/v1/conversations",
            &alice_tok,
            json!({
                "conversationId": "conv_synth_group_long",
                "kind": "group",
                "title": "Synthetic Architecture Room",
                "participants": [
                    { "participantId": "user_synth_bob", "kind": "human", "displayName": "Bob Synthetic", "role": "member" }
                ]
            }),
        )
        .await;
    assert_eq!(st_c, 201, "create conv failed: {}", txt_c);

    // Seed 240 messages (seq 1..=240); seq 99 is restricted to Alice only!
    for i in 1..=240u64 {
        let msg_id = if i == 99 {
            "msg_synth_restricted_0099".to_string()
        } else {
            format!("msg_synth_{:04}", i)
        };
        let mut body = json!({
            "messageId": msg_id,
            "text": if i == 99 {
                "Synthetic restricted note visible only to Alice."
            } else {
                "Synthetic historical decision message."
            }
        });
        if i == 99 {
            body["visibility"] = json!({
                "mode": "restricted",
                "allowedParticipantIds": ["user_synth_alice"]
            });
        }
        let (st, _, txt) = h
            .post_json(
                "/api/hub/v1/conversations/conv_synth_group_long/messages",
                &alice_tok,
                body,
            )
            .await;
        assert_eq!(st, 201, "seed message {} failed: {}", i, txt);
    }

    // POS-01: Context jump to seq 42 with before=25, after=25
    let (st_ctx, _, txt_ctx) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_0042/context?before=25&after=25",
            Some(&alice_tok),
        )
        .await;
    assert_eq!(st_ctx, 200, "context failed: {}", txt_ctx);
    let ctx_json: Value = serde_json::from_str(&txt_ctx).unwrap();
    assert_eq!(ctx_json["ok"], true);
    assert_eq!(ctx_json["hubId"], "hub-alpha");
    assert_eq!(ctx_json["conversationId"], "conv_synth_group_long");
    assert_eq!(ctx_json["conversationTitle"], "Synthetic Architecture Room");
    assert_eq!(ctx_json["conversationKind"], "group");
    assert_eq!(ctx_json["targetMessageId"], "msg_synth_0042");
    // conversation.created consumes seq 1, so message #1 is seq 2, message #42 is seq 43, message #240 is seq 241
    let target_seq = ctx_json["targetSeq"].as_u64().unwrap();
    assert_eq!(target_seq, 43);
    assert_eq!(ctx_json["targetDeleted"], false);
    assert_eq!(ctx_json["window"]["beforeRequested"], 25);
    assert_eq!(ctx_json["window"]["afterRequested"], 25);
    assert_eq!(ctx_json["window"]["firstSeq"], 18);
    assert_eq!(ctx_json["window"]["lastSeq"], 68);
    assert_eq!(ctx_json["window"]["hasBefore"], true);
    assert_eq!(ctx_json["window"]["hasAfter"], true);
    let before_cursor = ctx_json["window"]["beforeCursor"].as_str().unwrap().to_string();
    let after_cursor = ctx_json["window"]["afterCursor"].as_str().unwrap().to_string();
    assert_eq!(before_cursor, "18");
    assert_eq!(after_cursor, "68");
    assert_eq!(ctx_json["window"]["latestVisibleSeq"], 241);

    let ctx_msgs = ctx_json["messages"].as_array().unwrap();
    assert_eq!(ctx_msgs.len(), 51);
    let seqs: Vec<u64> = ctx_msgs.iter().map(|m| m["seq"].as_u64().unwrap()).collect();
    assert!(seqs.windows(2).all(|w| w[0] < w[1]), "messages must be ascending by seq");
    assert_eq!(seqs[0], 18);
    assert_eq!(*seqs.last().unwrap(), 68);

    // POS-01 follow-up older page using returned beforeCursor -> seq 2..=17 (16 messages)
    let (st_old, _, txt_old) = h
        .get_raw(
            &format!(
                "/api/hub/v1/conversations/conv_synth_group_long/messages?beforeSeq={}&limit=50",
                before_cursor
            ),
            Some(&alice_tok),
        )
        .await;
    assert_eq!(st_old, 200);
    let old_json: Value = serde_json::from_str(&txt_old).unwrap();
    let old_msgs = old_json["messages"].as_array().unwrap();
    assert_eq!(old_msgs.len(), 16);
    assert_eq!(old_json["pagination"]["firstSeq"], 2);
    assert_eq!(old_json["pagination"]["lastSeq"], 17);
    assert_eq!(old_json["pagination"]["hasBefore"], false);
    assert_eq!(old_json["pagination"]["hasAfter"], true);
    assert_eq!(old_json["pagination"]["latestVisibleSeq"], 241);

    // POS-01 follow-up newer page using returned afterCursor -> seq 69..=118 (50 messages)
    let (st_new, _, txt_new) = h
        .get_raw(
            &format!(
                "/api/hub/v1/conversations/conv_synth_group_long/messages?afterSeq={}&limit=50",
                after_cursor
            ),
            Some(&alice_tok),
        )
        .await;
    assert_eq!(st_new, 200);
    let new_json: Value = serde_json::from_str(&txt_new).unwrap();
    let new_msgs = new_json["messages"].as_array().unwrap();
    assert_eq!(new_msgs.len(), 50);
    assert_eq!(new_json["pagination"]["firstSeq"], 69);
    assert_eq!(new_json["pagination"]["lastSeq"], 118);
    assert_eq!(new_json["pagination"]["hasBefore"], true);
    assert_eq!(new_json["pagination"]["hasAfter"], true);

    // Default latest page (no cursor): seq 192..=241, hasAfter=false
    let (st_lat, _, txt_lat) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages?limit=50",
            Some(&alice_tok),
        )
        .await;
    assert_eq!(st_lat, 200);
    let lat_json: Value = serde_json::from_str(&txt_lat).unwrap();
    assert_eq!(lat_json["pagination"]["firstSeq"], 192);
    assert_eq!(lat_json["pagination"]["lastSeq"], 241);
    assert_eq!(lat_json["pagination"]["hasBefore"], true);
    assert_eq!(lat_json["pagination"]["hasAfter"], false);

    // Query parameter bounds validation
    for bad_q in [
        "/api/hub/v1/conversations/conv_synth_group_long/messages?beforeSeq=10&afterSeq=20",
        "/api/hub/v1/conversations/conv_synth_group_long/messages?limit=0",
        "/api/hub/v1/conversations/conv_synth_group_long/messages?limit=101",
        "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_0042/context?before=101",
        "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_0042/context?after=-1",
    ] {
        let (st_q, _, txt_q) = h.get_raw(bad_q, Some(&alice_tok)).await;
        assert_eq!(st_q, 400, "bad query {} must return 400: {}", bad_q, txt_q);
        let parsed: Value = serde_json::from_str(&txt_q).unwrap();
        assert_eq!(parsed["code"], "INVALID_INPUT");
    }

    // NEG-08: MessageVisibility::Restricted anti-enumeration for Bob vs nonexistent message
    let (st_res, _, body_res) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_restricted_0099/context",
            Some(&bob_tok),
        )
        .await;
    let (st_mis, _, body_mis) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_missing_9999/context",
            Some(&bob_tok),
        )
        .await;
    assert_eq!(st_res, 404);
    assert_eq!(st_mis, 404);
    assert_eq!(
        body_res, body_mis,
        "NEG-08 restricted vs nonexistent context responses MUST be byte-identical"
    );
    assert_eq!(
        serde_json::from_str::<Value>(&body_res).unwrap(),
        canonical_unavailable_envelope()
    );

    // NEG-08: Bob's surrounding context & history pagination MUST omit msg_synth_restricted_0099
    let (st_bob_ctx, _, txt_bob_ctx) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_0042/context?before=10&after=80",
            Some(&bob_tok),
        )
        .await;
    assert_eq!(st_bob_ctx, 200);
    assert!(!txt_bob_ctx.contains("msg_synth_restricted_0099"));
    assert!(!txt_bob_ctx.contains("Synthetic restricted note"));

    let (st_bob_pg, _, txt_bob_pg) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages?afterSeq=90&limit=20",
            Some(&bob_tok),
        )
        .await;
    assert_eq!(st_bob_pg, 200);
    assert!(!txt_bob_pg.contains("msg_synth_restricted_0099"));

    // NEG-08: Resolve on restricted vs nonexistent both return identical unavailable item
    let (st_bob_r, _, txt_bob_r) = h
        .post_json(
            "/api/hub/v1/messages/references/resolve",
            &bob_tok,
            json!({
                "references": [
                    {
                        "sourceHubId": "hub-alpha",
                        "sourceConversationId": "conv_synth_group_long",
                        "sourceMessageId": "msg_synth_restricted_0099"
                    },
                    {
                        "sourceHubId": "hub-alpha",
                        "sourceConversationId": "conv_synth_group_long",
                        "sourceMessageId": "msg_synth_missing_9999"
                    }
                ]
            }),
        )
        .await;
    assert_eq!(st_bob_r, 200);
    let r_json: Value = serde_json::from_str(&txt_bob_r).unwrap();
    assert_eq!(r_json["results"][0]["status"], "unavailable");
    assert_eq!(r_json["results"][0]["reasonCode"], "MESSAGE_UNAVAILABLE");
    assert_eq!(r_json["results"][1]["status"], "unavailable");
    assert_eq!(r_json["results"][1]["reasonCode"], "MESSAGE_UNAVAILABLE");
    assert!(!txt_bob_r.contains("Synthetic restricted note"));
}

/// Covers `POS-04` (zero-copy cross-conversation references with authorized PNG & PDF attachments),
/// `POS-06` (authorized viewer honest tombstone on deleted source), `POS-07` (backward compat
/// legacy record deserialization + `replyToMessageId` coexistence), `NEG-07` (source delete shreds
/// blobs & unauthorized viewer still sees `MESSAGE_UNAVAILABLE`), `NEG-17` (group viewer isolation
/// when referencing Alice's private DM), and `NEG-18` (relative auth `fetchPath` requires Bearer).
#[tokio::test]
async fn rhea_736_cross_refs_zero_copy_attachments_deletion_and_viewer_isolation() {
    let vectors = load_vectors_json();
    let forbidden_fields: Vec<&str> = vectors["canonicalRules"]["antiEnumerationUniformError"]
        ["forbiddenResponseFieldsOnUnavailable"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();

    let h = TestHubHarness::start(
        "hub-alpha",
        Some("https://bots.example.test"),
        vec!["https://bots.example.test".to_string()],
        None,
        true, // Real EncryptedFileStorageBackend for true AES-256-GCM blob zero-copy & shred checks!
    )
    .await;

    let alice_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_alice",
        "user_synth_alice",
        "dev_synth_alice_01",
        "Alice Synthetic",
    );
    let bob_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_bob",
        "user_synth_bob",
        "dev_synth_bob_01",
        "Bob Synthetic",
    );
    let ws_alpha = h
        .create_shared_workspace(&alice_tok, "Synth Alpha", "alice")
        .await;
    h.invite_and_join_shared_workspace(&alice_tok, &bob_tok, &ws_alpha, "bob")
        .await;
    let carol_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_carol_isolated",
        "user_synth_carol",
        "dev_synth_carol_01",
        "Carol Isolated",
    );

    // Create Group (Alice + Bob) and Alice's Private DM
    let (st_g, _, _) = h
        .post_json(
            "/api/hub/v1/conversations",
            &alice_tok,
            json!({
                "conversationId": "conv_synth_group_long",
                "kind": "group",
                "title": "Synthetic Architecture Room",
                "participants": [
                    { "participantId": "user_synth_bob", "kind": "human", "displayName": "Bob Synthetic", "role": "member" }
                ]
            }),
        )
        .await;
    assert_eq!(st_g, 201);

    let (st_dm, _, _) = h
        .post_json(
            "/api/hub/v1/conversations",
            &alice_tok,
            json!({
                "conversationId": "conv_synth_dm_alice",
                "kind": "dm",
                "title": "Synthetic Private DM"
            }),
        )
        .await;
    assert_eq!(st_dm, 201);

    // Upload real synthetic PNG + PDF into group, bind to msg_synth_0042
    let png_id = h
        .upload_attachment(
            &alice_tok,
            "conv_synth_group_long",
            "synthetic-grid.png",
            "image/png",
            &synthetic_png_bytes(),
        )
        .await;
    let pdf_id = h
        .upload_attachment(
            &alice_tok,
            "conv_synth_group_long",
            "synthetic-spec.pdf",
            "application/pdf",
            &synthetic_pdf_bytes(),
        )
        .await;
    let (st_m42, _, txt_m42) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_group_long/messages",
            &alice_tok,
            json!({
                "messageId": "msg_synth_0042",
                "text": "Synthetic historical decision at seq 42 for long-jump verification.",
                "attachmentIds": [png_id, pdf_id]
            }),
        )
        .await;
    assert_eq!(st_m42, 201, "post msg_synth_0042 failed: {}", txt_m42);

    // Upload private DM attachment and bind to msg_synth_dm_0010
    let dm_att_id = h
        .upload_attachment(
            &alice_tok,
            "conv_synth_dm_alice",
            "private-synthetic-notes.txt",
            "text/plain",
            b"Synthetic private DM notes",
        )
        .await;
    let (st_dm10, _, _) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_dm_alice/messages",
            &alice_tok,
            json!({
                "messageId": "msg_synth_dm_0010",
                "text": "Synthetic private DM message belonging only to Alice.",
                "attachmentIds": [dm_att_id]
            }),
        )
        .await;
    assert_eq!(st_dm10, 201);

    // Upload attachment for msg_synth_deleted_0150 (will be deleted via real HTTP DELETE)
    let shred_att_id = h
        .upload_attachment(
            &alice_tok,
            "conv_synth_group_long",
            "to-be-shredded.pdf",
            "application/pdf",
            &synthetic_pdf_bytes(),
        )
        .await;
    let (st_m150, _, _) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_group_long/messages",
            &alice_tok,
            json!({
                "messageId": "msg_synth_deleted_0150",
                "text": "Synthetic message that will be shredded.",
                "attachmentIds": [shred_att_id]
            }),
        )
        .await;
    assert_eq!(st_m150, 201);

    // Snapshot encrypted blob IDs BEFORE posting cross-conversation references (POS-04 zero-copy invariant)
    let blobs_before: HashSet<String> = h
        .storage
        .list_attachment_blob_ids()
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(blobs_before.len(), 4);

    // POS-04: Post message in Alice's DM referencing group msg_synth_0042 + PNG & PDF attachments
    let (st_ref_post, _, txt_ref_post) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_dm_alice/messages",
            &alice_tok,
            json!({
                "text": "Reviewing decision and specs from the architecture room.",
                "references": [{
                    "sourceHubId": "hub-alpha",
                    "sourceConversationId": "conv_synth_group_long",
                    "sourceMessageId": "msg_synth_0042",
                    "sourceAttachmentIds": [png_id, pdf_id]
                }]
            }),
        )
        .await;
    assert_eq!(st_ref_post, 201, "POS-04 post failed: {}", txt_ref_post);
    let post_json: Value = serde_json::from_str(&txt_ref_post).unwrap();
    assert_eq!(post_json["data"]["references"].as_array().unwrap().len(), 1);
    let ref_post_msg_id = post_json["data"]["messageId"].as_str().unwrap().to_string();

    // Verify GET /events projected `message.created` event retains `references`
    let (st_dm_ev, _, txt_dm_ev) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_dm_alice/events?limit=50",
            Some(&alice_tok),
        )
        .await;
    assert_eq!(st_dm_ev, 200, "GET /events failed: {}", txt_dm_ev);
    let dm_ev_json: Value = serde_json::from_str(&txt_dm_ev).unwrap();
    let created_ev = dm_ev_json["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|ev| {
            ev["type"] == "message.created"
                && ev["payload"]["messageId"].as_str() == Some(ref_post_msg_id.as_str())
        })
        .expect("message.created projected event must exist for ref message");
    let ev_refs = created_ev["payload"]["references"]
        .as_array()
        .expect("projected message.created event MUST retain references");
    assert_eq!(ev_refs.len(), 1);
    assert_eq!(ev_refs[0]["sourceHubId"], "hub-alpha");
    assert_eq!(ev_refs[0]["sourceConversationId"], "conv_synth_group_long");
    assert_eq!(ev_refs[0]["sourceMessageId"], "msg_synth_0042");
    assert_eq!(ev_refs[0]["sourceAttachmentIds"], json!([png_id, pdf_id]));

    // Verify ZERO encrypted blob copies were created!
    let blobs_after: HashSet<String> = h
        .storage
        .list_attachment_blob_ids()
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(
        blobs_before, blobs_after,
        "POS-04 list_attachment_blob_ids MUST remain completely unchanged (zero blob copy)"
    );

    // POS-04: Resolve reference as Alice -> resolved with PNG & PDF summaries and relative auth fetchPath
    let (st_res, _, txt_res) = h
        .post_json(
            "/api/hub/v1/messages/references/resolve",
            &alice_tok,
            json!({
                "references": [{
                    "sourceHubId": "hub-alpha",
                    "sourceConversationId": "conv_synth_group_long",
                    "sourceMessageId": "msg_synth_0042",
                    "sourceAttachmentIds": [png_id, pdf_id]
                }],
                "maxPreviewChars": 240
            }),
        )
        .await;
    assert_eq!(st_res, 200, "POS-04 resolve failed: {}", txt_res);
    let res_json: Value = serde_json::from_str(&txt_res).unwrap();
    let item0 = &res_json["results"][0];
    assert_eq!(item0["status"], "resolved");
    assert_eq!(item0["reasonCode"], "OK");
    assert_eq!(
        item0["preview"]["permalink"],
        "https://bots.example.test/c/conv_synth_group_long/m/msg_synth_0042"
    );
    let atts = item0["preview"]["attachments"].as_array().unwrap();
    assert_eq!(atts.len(), 2);
    assert_eq!(atts[0]["attachmentId"], png_id);
    assert_eq!(atts[1]["attachmentId"], pdf_id);
    for att in atts {
        assert_eq!(att["status"], "bound");
        let fp = att["fetchPath"].as_str().unwrap();
        assert!(
            is_valid_authenticated_attachment_fetch_path(fp),
            "NEG-18 fetchPath must be relative authenticated endpoint: {}",
            fp
        );
        // NEG-18: fetchPath MUST reject unauthenticated requests (401) and succeed with Bearer auth (200)
        let (st_unauth, _, _) = h.get_raw(fp, None).await;
        assert_eq!(st_unauth, 401);
        let (st_auth, _, _) = h.get_raw(fp, Some(&alice_tok)).await;
        assert_eq!(st_auth, 200);
    }

    // POS-07: Legacy HubMessageRecord without `references` deserializes cleanly, AND
    //         replyToMessageId coexists with cross-conversation `references`.
    let legacy_record_json = json!({
        "tenantId": "tenant_synth_a",
        "messageId": "msg_legacy_0001",
        "conversationId": "conv_synth_group_long",
        "seq": 1,
        "authorId": "user_synth_alice",
        "authorKind": "human",
        "authorDeviceId": "dev_synth_alice_01",
        "currentContentSlotId": "slot_legacy_0001",
        "version": 1,
        "status": "active",
        "createdAtMs": 1766800000000i64,
        "updatedAtMs": 1766800000000i64,
        "revisions": [],
        "audit": {
            "createdEventId": "evt_1",
            "createdBy": "user_synth_alice",
            "createdDeviceId": "dev_synth_alice_01",
            "lastEventId": "evt_1",
            "contentSha256": "deadbeef"
        }
    });
    let parsed_legacy: HubMessageRecord =
        serde_json::from_value(legacy_record_json).expect("legacy HubMessageRecord deserialize");
    assert!(parsed_legacy.references.is_empty());

    let (st_both, _, txt_both) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_group_long/messages",
            &alice_tok,
            json!({
                "text": "Replying locally while citing DM context.",
                "replyToMessageId": "msg_synth_0042",
                "references": [{
                    "sourceHubId": "hub-alpha",
                    "sourceConversationId": "conv_synth_dm_alice",
                    "sourceMessageId": "msg_synth_dm_0010",
                    "sourceAttachmentIds": [dm_att_id]
                }]
            }),
        )
        .await;
    assert_eq!(st_both, 201, "POS-07 coexistence post failed: {}", txt_both);
    let both_json: Value = serde_json::from_str(&txt_both).unwrap();
    assert_eq!(both_json["data"]["replyToMessageId"], "msg_synth_0042");
    assert_eq!(both_json["data"]["references"].as_array().unwrap().len(), 1);
    let both_msg_id = both_json["data"]["messageId"].as_str().unwrap().to_string();

    // Verify `message.created` projected event in group carries `references` before deletion
    let (st_grp_ev_pre, _, txt_grp_ev_pre) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/events?limit=50",
            Some(&alice_tok),
        )
        .await;
    assert_eq!(st_grp_ev_pre, 200);
    let grp_ev_pre: Value = serde_json::from_str(&txt_grp_ev_pre).unwrap();
    let both_created_ev_pre = grp_ev_pre["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|ev| {
            ev["type"] == "message.created"
                && ev["payload"]["messageId"].as_str() == Some(both_msg_id.as_str())
        })
        .expect("group message.created event must exist before delete");
    assert_eq!(
        both_created_ev_pre["payload"]["references"]
            .as_array()
            .expect("references present in projected event before delete")
            .len(),
        1
    );

    // NEG-17: Group viewer isolation on cross-ref to Alice's private DM!
    // Writer Alice sees `resolved`, same-group non-DM-member Bob sees `unavailable / MESSAGE_UNAVAILABLE`.
    let dm_ref_req = json!({
        "references": [{
            "sourceHubId": "hub-alpha",
            "sourceConversationId": "conv_synth_dm_alice",
            "sourceMessageId": "msg_synth_dm_0010",
            "sourceAttachmentIds": [dm_att_id]
        }]
    });
    let (st_ar, _, txt_ar) = h
        .post_json("/api/hub/v1/messages/references/resolve", &alice_tok, dm_ref_req.clone())
        .await;
    assert_eq!(st_ar, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&txt_ar).unwrap()["results"][0]["status"],
        "resolved"
    );

    let (st_br, _, txt_br) = h
        .post_json("/api/hub/v1/messages/references/resolve", &bob_tok, dm_ref_req)
        .await;
    assert_eq!(st_br, 200);
    let br_json: Value = serde_json::from_str(&txt_br).unwrap();
    assert_unavailable_resolve_item_clean(&br_json["results"][0], &forbidden_fields);
    assert!(!txt_br.contains("Synthetic Private DM"));
    assert!(!txt_br.contains("Synthetic private DM message"));
    assert!(!txt_br.contains("private-synthetic-notes.txt"));

    // Delete the group message carrying cross-conversation `references` (pointing to Alice's private DM)
    // and verify /context, /messages, /snapshot, and /events ALL scrub `references` completely.
    let (st_del_both, txt_del_both) = h
        .delete_json(
            &format!(
                "/api/hub/v1/conversations/conv_synth_group_long/messages/{}",
                both_msg_id
            ),
            &alice_tok,
            json!({ "reason": "retract_cross_ref" }),
        )
        .await;
    assert_eq!(st_del_both, 200, "delete cross-ref message failed: {}", txt_del_both);
    let del_both_json: Value = serde_json::from_str(&txt_del_both).unwrap();
    assert_eq!(
        del_both_json["data"]
            .get("references")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0),
        0,
        "DELETE response hydrated message MUST not retain references"
    );

    // 1. /context must scrub references on deleted message
    let (st_del_ctx, _, txt_del_ctx) = h
        .get_raw(
            &format!(
                "/api/hub/v1/conversations/conv_synth_group_long/messages/{}/context",
                both_msg_id
            ),
            Some(&bob_tok),
        )
        .await;
    assert_eq!(st_del_ctx, 200);
    let del_ctx_json: Value = serde_json::from_str(&txt_del_ctx).unwrap();
    let ctx_deleted_ref_msg = del_ctx_json["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["messageId"].as_str() == Some(both_msg_id.as_str()))
        .expect("deleted ref message present in /context");
    assert_eq!(ctx_deleted_ref_msg["status"], "deleted");
    assert_eq!(
        ctx_deleted_ref_msg
            .get("references")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0),
        0,
        "/context MUST scrub references on deleted message"
    );

    // 2. /messages pagination must scrub references on deleted message
    let (st_del_pg, _, txt_del_pg) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages?limit=50",
            Some(&bob_tok),
        )
        .await;
    assert_eq!(st_del_pg, 200);
    let del_pg_json: Value = serde_json::from_str(&txt_del_pg).unwrap();
    let pg_deleted_ref_msg = del_pg_json["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["messageId"].as_str() == Some(both_msg_id.as_str()))
        .expect("deleted ref message present in /messages");
    assert_eq!(
        pg_deleted_ref_msg
            .get("references")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0),
        0,
        "/messages MUST scrub references on deleted message"
    );

    // 3. /snapshot must scrub references on deleted message
    let (st_del_snap, _, txt_del_snap) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/snapshot",
            Some(&bob_tok),
        )
        .await;
    assert_eq!(st_del_snap, 200);
    let del_snap_json: Value = serde_json::from_str(&txt_del_snap).unwrap();
    let snap_deleted_ref_msg = del_snap_json["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["messageId"].as_str() == Some(both_msg_id.as_str()))
        .expect("deleted ref message present in /snapshot");
    assert_eq!(
        snap_deleted_ref_msg
            .get("references")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0),
        0,
        "/snapshot MUST scrub references on deleted message"
    );

    // 4. /events must scrub `references` from the original `message.created` event payload
    let (st_del_ev, _, txt_del_ev) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/events?limit=50",
            Some(&bob_tok),
        )
        .await;
    assert_eq!(st_del_ev, 200);
    let del_ev_json: Value = serde_json::from_str(&txt_del_ev).unwrap();
    let ev_deleted_ref = del_ev_json["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|ev| {
            ev["type"] == "message.created"
                && ev["payload"]["messageId"].as_str() == Some(both_msg_id.as_str())
        })
        .expect("original message.created event still present in /events");
    assert!(
        ev_deleted_ref["payload"].get("references").is_none(),
        "/events MUST remove references from message.created payload after delete: {}",
        ev_deleted_ref
    );

    // POS-06 & NEG-07: Real HTTP DELETE of msg_synth_deleted_0150 shreds content & blob immediately!
    let (st_del, txt_del) = h
        .delete_json(
            "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_deleted_0150",
            &alice_tok,
            json!({ "reason": "user_retracted" }),
        )
        .await;
    assert_eq!(st_del, 200, "delete_message failed: {}", txt_del);

    // Confirm shredded blob is physically absent from storage
    let blobs_post_delete: HashSet<String> = h
        .storage
        .list_attachment_blob_ids()
        .unwrap()
        .into_iter()
        .collect();
    assert!(
        !blobs_post_delete.contains(&shred_att_id),
        "NEG-07 shredded attachment blob MUST be physically removed from storage"
    );

    // POS-06: Authorized Bob views deleted message via /context -> 200 honest tombstone, empty text/revisions/attachments
    let (st_bctx, _, txt_bctx) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_deleted_0150/context",
            Some(&bob_tok),
        )
        .await;
    assert_eq!(st_bctx, 200);
    let bctx: Value = serde_json::from_str(&txt_bctx).unwrap();
    assert_eq!(bctx["targetDeleted"], true);
    let target_msg = bctx["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["messageId"] == "msg_synth_deleted_0150")
        .unwrap();
    assert_eq!(target_msg["status"], "deleted");
    assert_eq!(target_msg["text"], "");
    assert!(target_msg["revisions"].as_array().unwrap().is_empty());
    assert_eq!(
        target_msg
            .get("attachments")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0),
        0
    );

    // POS-06: Authorized Bob resolves reference to deleted message -> status: deleted, SOURCE_MESSAGE_DELETED
    let (st_bdel_res, _, txt_bdel_res) = h
        .post_json(
            "/api/hub/v1/messages/references/resolve",
            &bob_tok,
            json!({
                "references": [{
                    "sourceHubId": "hub-alpha",
                    "sourceConversationId": "conv_synth_group_long",
                    "sourceMessageId": "msg_synth_deleted_0150"
                }]
            }),
        )
        .await;
    assert_eq!(st_bdel_res, 200);
    let bdel_res: Value = serde_json::from_str(&txt_bdel_res).unwrap();
    assert_eq!(bdel_res["results"][0]["status"], "deleted");
    assert_eq!(bdel_res["results"][0]["reasonCode"], "SOURCE_MESSAGE_DELETED");
    assert!(bdel_res["results"][0]["textPreview"].is_null());
    assert!(bdel_res["results"][0]["attachments"].as_array().unwrap().is_empty());
    assert!(bdel_res["results"][0]["deletedAtMs"].as_i64().is_some());

    // NEG-07: Authorized Bob attempting to download shredded attachment fails (404)
    let (st_att_shred, _, _) = h
        .get_raw(
            &format!("/api/hub/v1/conversations/conv_synth_group_long/attachments/{}", shred_att_id),
            Some(&bob_tok),
        )
        .await;
    assert_eq!(st_att_shred, 404);

    // NEG-07: Unauthorized isolated Carol MUST NOT learn the message was deleted -> uniform MESSAGE_UNAVAILABLE
    let (st_cdel_ctx, _, txt_cdel_ctx) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_deleted_0150/context",
            Some(&carol_tok),
        )
        .await;
    assert_eq!(st_cdel_ctx, 404);
    assert_eq!(
        serde_json::from_str::<Value>(&txt_cdel_ctx).unwrap(),
        canonical_unavailable_envelope()
    );
    let (st_cdel_res, _, txt_cdel_res) = h
        .post_json(
            "/api/hub/v1/messages/references/resolve",
            &carol_tok,
            json!({
                "references": [{
                    "sourceHubId": "hub-alpha",
                    "sourceConversationId": "conv_synth_group_long",
                    "sourceMessageId": "msg_synth_deleted_0150",
                    "sourceAttachmentIds": [shred_att_id]
                }]
            }),
        )
        .await;
    assert_eq!(st_cdel_res, 200);
    let cdel_res: Value = serde_json::from_str(&txt_cdel_res).unwrap();
    assert_unavailable_resolve_item_clean(&cdel_res["results"][0], &forbidden_fields);
    assert!(!txt_cdel_res.contains("SOURCE_MESSAGE_DELETED"));
}

/// Covers `NEG-01`, `NEG-03` (cross-tenant), `NEG-04` (isolated DM), `NEG-05` (isolated group),
/// `NEG-06` (removed member), `NEG-09` (forged sourceAttachmentIds), `NEG-10` (cross-hub pointer
/// with zero outbound calls), and desensitized `message_reference_resolve` audit verification.
#[tokio::test]
async fn rhea_736_anti_enumeration_matrix_and_cross_hub_isolation() {
    let vectors = load_vectors_json();
    let forbidden_fields: Vec<&str> = vectors["canonicalRules"]["antiEnumerationUniformError"]
        ["forbiddenResponseFieldsOnUnavailable"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();

    let h = TestHubHarness::start(
        "hub-alpha",
        Some("https://bots.example.test"),
        vec!["https://bots.example.test".to_string()],
        None,
        false,
    )
    .await;

    let alice_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_alice",
        "user_synth_alice",
        "dev_synth_alice_01",
        "Alice Synthetic",
    );
    let bob_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_bob",
        "user_synth_bob",
        "dev_synth_bob_01",
        "Bob Synthetic",
    );
    let ws_alpha = h
        .create_shared_workspace(&alice_tok, "Synth Alpha", "alice")
        .await;
    h.invite_and_join_shared_workspace(&alice_tok, &bob_tok, &ws_alpha, "bob")
        .await;
    let dave_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_dave",
        "user_synth_dave_removed",
        "dev_synth_dave_01",
        "Dave Removed",
    );
    h.invite_and_join_shared_workspace(&alice_tok, &dave_tok, &ws_alpha, "dave")
        .await;
    let carol_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_carol_isolated",
        "user_synth_carol",
        "dev_synth_carol_01",
        "Carol Isolated",
    );
    let mallory_tok = h.issue_token(
        "tenant_synth_b",
        "acct_synth_mallory",
        "user_synth_mallory",
        "dev_synth_mallory_01",
        "Mallory TenantB",
    );

    // Create Group (Alice, Bob, Dave) & Alice DM
    let (st_g, _, _) = h
        .post_json(
            "/api/hub/v1/conversations",
            &alice_tok,
            json!({
                "conversationId": "conv_synth_group_long",
                "kind": "group",
                "title": "Synthetic Architecture Room",
                "participants": [
                    { "participantId": "user_synth_bob", "kind": "human", "displayName": "Bob Synthetic", "role": "member" },
                    { "participantId": "user_synth_dave_removed", "kind": "human", "displayName": "Dave Removed", "role": "member" }
                ]
            }),
        )
        .await;
    assert_eq!(st_g, 201);

    let (st_dm, _, _) = h
        .post_json(
            "/api/hub/v1/conversations",
            &alice_tok,
            json!({
                "conversationId": "conv_synth_dm_alice",
                "kind": "dm",
                "title": "Synthetic Private DM"
            }),
        )
        .await;
    assert_eq!(st_dm, 201);

    let grp_att = h
        .upload_attachment(
            &alice_tok,
            "conv_synth_group_long",
            "synthetic-grid.png",
            "image/png",
            &synthetic_png_bytes(),
        )
        .await;
    let (st_m42, _, _) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_group_long/messages",
            &alice_tok,
            json!({
                "messageId": "msg_synth_0042",
                "text": "Synthetic confidential group decision.",
                "attachmentIds": [grp_att]
            }),
        )
        .await;
    assert_eq!(st_m42, 201);

    let dm_att = h
        .upload_attachment(
            &alice_tok,
            "conv_synth_dm_alice",
            "private-synthetic-notes.txt",
            "text/plain",
            b"DM secret content",
        )
        .await;
    let (st_mdm, _, _) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_dm_alice/messages",
            &alice_tok,
            json!({
                "messageId": "msg_synth_dm_0010",
                "text": "Synthetic confidential DM content.",
                "attachmentIds": [dm_att]
            }),
        )
        .await;
    assert_eq!(st_mdm, 201);

    // Confirm Dave CAN access BEFORE removal, then remove Dave (NEG-06)
    let (st_dave_pre, _, _) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_0042/context",
            Some(&dave_tok),
        )
        .await;
    assert_eq!(st_dave_pre, 200);
    let (st_rm, txt_rm) = h
        .delete_json(
            "/api/hub/v1/conversations/conv_synth_group_long/participants/user_synth_dave_removed",
            &alice_tok,
            json!({}),
        )
        .await;
    assert_eq!(st_rm, 200, "remove participant failed: {}", txt_rm);

    // NEG-01: Unauthenticated API calls MUST all return 401 UNAUTHORIZED
    let (u1, _, b1) = h
        .get_raw(
            "/api/hub/v1/conversations/conv_synth_group_long/messages/msg_synth_0042/context",
            None,
        )
        .await;
    let (u2, _, b2) = h
        .get_raw("/api/hub/v1/conversations/conv_synth_group_long/messages?limit=20", None)
        .await;
    let u3_resp = h
        .client
        .post(format!("{}/api/hub/v1/messages/references/resolve", h.base_url))
        .json(&json!({
            "references": [{
                "sourceHubId": "hub-alpha",
                "sourceConversationId": "conv_synth_group_long",
                "sourceMessageId": "msg_synth_0042"
            }]
        }))
        .send()
        .await
        .unwrap();
    let u3 = u3_resp.status().as_u16();
    let b3 = u3_resp.text().await.unwrap();
    for (st, body) in [(u1, b1), (u2, b2), (u3, b3)] {
        assert_eq!(st, 401);
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["code"], "UNAUTHORIZED");
    }

    // NEG-03 (Mallory cross-tenant), NEG-04 (Carol isolated DM), NEG-05 (Carol isolated Group),
    // NEG-06 (Dave removed member): ALL MUST return byte-identical 404 MESSAGE_UNAVAILABLE
    // compared to non-existent conversation/message IDs!
    let baseline_envelope_str = {
        let (st, _, raw) = h
            .get_raw(
                "/api/hub/v1/conversations/conv_synth_nonexistent_zzz/messages/msg_synth_nonexistent_zzz/context",
                Some(&alice_tok),
            )
            .await;
        assert_eq!(st, 404);
        assert_eq!(
            serde_json::from_str::<Value>(&raw).unwrap(),
            canonical_unavailable_envelope()
        );
        raw
    };

    let matrix_cases: Vec<(&str, &str, &str, &str)> = vec![
        ("NEG-03 mallory group", &mallory_tok, "conv_synth_group_long", "msg_synth_0042"),
        ("NEG-03 mallory missing", &mallory_tok, "conv_synth_nonexistent_zzz", "msg_synth_nonexistent_zzz"),
        ("NEG-04 carol dm", &carol_tok, "conv_synth_dm_alice", "msg_synth_dm_0010"),
        ("NEG-04 carol dm missing", &carol_tok, "conv_synth_dm_fake_404", "msg_synth_dm_fake_404"),
        ("NEG-05 carol group", &carol_tok, "conv_synth_group_long", "msg_synth_0042"),
        ("NEG-05 carol group missing", &carol_tok, "conv_synth_group_fake_404", "msg_synth_group_fake_404"),
        ("NEG-06 dave removed", &dave_tok, "conv_synth_group_long", "msg_synth_0042"),
    ];

    for (label, tok, conv_id, msg_id) in &matrix_cases {
        // 1. /context byte-identical check
        let (st_c, _, raw_c) = h
            .get_raw(
                &format!("/api/hub/v1/conversations/{}/messages/{}/context", conv_id, msg_id),
                Some(tok),
            )
            .await;
        assert_eq!(st_c, 404, "{} /context status", label);
        assert_eq!(
            raw_c, baseline_envelope_str,
            "{} /context body MUST be byte-identical to canonical MESSAGE_UNAVAILABLE",
            label
        );

        // 2. /messages pagination byte-identical check
        let (st_p, _, raw_p) = h
            .get_raw(
                &format!("/api/hub/v1/conversations/{}/messages?limit=20", conv_id),
                Some(tok),
            )
            .await;
        assert_eq!(st_p, 404, "{} /messages status", label);
        assert_eq!(
            raw_p, baseline_envelope_str,
            "{} /messages body MUST be byte-identical to canonical MESSAGE_UNAVAILABLE",
            label
        );

        // 3. /messages/references/resolve unavailable item check
        let (st_r, _, raw_r) = h
            .post_json(
                "/api/hub/v1/messages/references/resolve",
                tok,
                json!({
                    "references": [{
                        "sourceHubId": "hub-alpha",
                        "sourceConversationId": conv_id,
                        "sourceMessageId": msg_id
                    }]
                }),
            )
            .await;
        assert_eq!(st_r, 200, "{} resolve status", label);
        let r_val: Value = serde_json::from_str(&raw_r).unwrap();
        assert_unavailable_resolve_item_clean(&r_val["results"][0], &forbidden_fields);
        assert!(!raw_r.contains("Synthetic Architecture Room"));
        assert!(!raw_r.contains("Synthetic Private DM"));
        assert!(!raw_r.contains("Synthetic confidential"));
    }

    // NEG-06: Dave removed member cannot download previously accessible attachment
    let (st_dave_att, _, _) = h
        .get_raw(
            &format!("/api/hub/v1/conversations/conv_synth_group_long/attachments/{}", grp_att),
            Some(&dave_tok),
        )
        .await;
    assert!(st_dave_att == 403 || st_dave_att == 404);

    // NEG-09: Forged cross-message sourceAttachmentIds (mixing valid group att + Alice's private DM att)
    let forged_ref = json!({
        "sourceHubId": "hub-alpha",
        "sourceConversationId": "conv_synth_group_long",
        "sourceMessageId": "msg_synth_0042",
        "sourceAttachmentIds": [grp_att, dm_att]
    });
    let (st_forged_write, _, raw_forged_write) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_group_long/messages",
            &bob_tok,
            json!({
                "text": "Attempting forged attachment injection",
                "references": [forged_ref]
            }),
        )
        .await;
    assert_eq!(st_forged_write, 404);
    assert_eq!(
        raw_forged_write, baseline_envelope_str,
        "NEG-09 forged attachment write MUST return byte-identical MESSAGE_UNAVAILABLE"
    );

    let (st_forged_res, _, raw_forged_res) = h
        .post_json(
            "/api/hub/v1/messages/references/resolve",
            &bob_tok,
            json!({ "references": [forged_ref] }),
        )
        .await;
    assert_eq!(st_forged_res, 200);
    let forged_res_json: Value = serde_json::from_str(&raw_forged_res).unwrap();
    assert_unavailable_resolve_item_clean(&forged_res_json["results"][0], &forbidden_fields);
    assert!(!raw_forged_res.contains("private-synthetic-notes.txt"));

    // NEG-10: Cross-hub reference stored as pointer without outbound calls, resolves to cross_hub
    let cross_hub_ref = json!({
        "sourceHubId": "hub-unpaired-gamma",
        "sourceConversationId": "conv_gamma_01",
        "sourceMessageId": "msg_gamma_01"
    });
    let (st_ch_post, _, _) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_group_long/messages",
            &alice_tok,
            json!({
                "text": "Cross-hub pointer stored safely.",
                "references": [cross_hub_ref]
            }),
        )
        .await;
    assert_eq!(st_ch_post, 201);

    let (st_ch_res, _, raw_ch_res) = h
        .post_json(
            "/api/hub/v1/messages/references/resolve",
            &alice_tok,
            json!({
                "references": [
                    cross_hub_ref,
                    {
                        "sourceHubId": "hub-alpha",
                        "sourceConversationId": "conv_synth_group_long",
                        "sourceMessageId": "msg_synth_0042"
                    }
                ]
            }),
        )
        .await;
    assert_eq!(st_ch_res, 200);
    let ch_json: Value = serde_json::from_str(&raw_ch_res).unwrap();
    assert_eq!(ch_json["results"][0]["status"], "cross_hub");
    assert_eq!(ch_json["results"][0]["reasonCode"], "CROSS_HUB_UNRESOLVED");
    assert_eq!(ch_json["results"][1]["status"], "resolved");

    // Verify desensitized audit log entry recorded numeric counts and ZERO unauthorized metadata
    let audits = h.hub.list_audit_entries(Some("tenant_synth_a"));
    let last_resolve_audit = audits
        .iter()
        .rev()
        .find(|e| e.action == "message_reference_resolve")
        .expect("message_reference_resolve audit entry must be recorded");
    let metrics = last_resolve_audit.metrics.as_ref().expect("audit metrics");
    assert_eq!(metrics["eventType"], "message_reference_resolve");
    assert_eq!(metrics["requestedCount"], 2);
    assert_eq!(metrics["resolvedCount"], 1);
    assert_eq!(metrics["crossHubCount"], 1);
    assert_eq!(metrics["unavailableCount"], 0);
    let audits_serialized = serde_json::to_string(&audits).unwrap();
    assert!(!audits_serialized.contains("Synthetic Architecture Room"));
    assert!(!audits_serialized.contains("Synthetic Private DM"));
    assert!(!audits_serialized.contains("private-synthetic-notes.txt"));
}

/// Covers `NEG-14` (batch limits: 21 resolve refs, 11 attachments/ref, 6 message refs, 60 req/60s
/// and 600 refs/60s rate limits with `Retry-After`) and `NEG-15` (all 7 malicious ID samples
/// rejected with `400 INVALID_INPUT` across `/context`, `/messages`, and `/references/resolve`).
#[tokio::test]
async fn rhea_736_batch_limits_rate_limit_and_invalid_id_rejection() {
    let vectors = load_vectors_json();
    let h = TestHubHarness::start(
        "hub-alpha",
        Some("https://bots.example.test"),
        vec!["https://bots.example.test".to_string()],
        None,
        false,
    )
    .await;

    let alice_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_alice",
        "user_synth_alice",
        "dev_synth_alice_01",
        "Alice Synthetic",
    );
    let bob_tok = h.issue_token(
        "tenant_synth_a",
        "acct_synth_bob",
        "user_synth_bob",
        "dev_synth_bob_01",
        "Bob Synthetic",
    );
    let ws_alpha = h
        .create_shared_workspace(&alice_tok, "Synth Alpha", "alice")
        .await;
    h.invite_and_join_shared_workspace(&alice_tok, &bob_tok, &ws_alpha, "bob")
        .await;

    let (st_g, _, _) = h
        .post_json(
            "/api/hub/v1/conversations",
            &alice_tok,
            json!({
                "conversationId": "conv_synth_group_long",
                "kind": "group",
                "title": "Synthetic Limits Room",
                "participants": [
                    { "participantId": "user_synth_bob", "kind": "human", "displayName": "Bob Synthetic", "role": "member" }
                ]
            }),
        )
        .await;
    assert_eq!(st_g, 201);
    let (st_m, _, _) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_group_long/messages",
            &alice_tok,
            json!({ "messageId": "msg_synth_0042", "text": "Synthetic message" }),
        )
        .await;
    assert_eq!(st_m, 201);

    let single_ref = MessageReference {
        selection: None,
        selection_status: None,
        resolved_selection: None,
        source_hub_id: "hub-alpha".to_string(),
        source_conversation_id: "conv_synth_group_long".to_string(),
        source_message_id: "msg_synth_0042".to_string(),
        source_attachment_ids: vec![],
    };

    // NEG-14.1: 21 references in resolve batch -> 400 REFERENCE_BATCH_LIMIT_EXCEEDED
    let batch_21: Vec<MessageReference> = (0..21).map(|_| single_ref.clone()).collect();
    let (st_21, _, txt_21) = h
        .post_json(
            "/api/hub/v1/messages/references/resolve",
            &alice_tok,
            json!({ "references": batch_21 }),
        )
        .await;
    assert_eq!(st_21, 400);
    assert_eq!(
        serde_json::from_str::<Value>(&txt_21).unwrap()["code"],
        "REFERENCE_BATCH_LIMIT_EXCEEDED"
    );

    // NEG-14.2: 11 sourceAttachmentIds in one reference -> 400 INVALID_INPUT
    let att_11: Vec<String> = (0..11).map(|i| format!("att_synth_{:02}", i)).collect();
    let (st_a11, _, txt_a11) = h
        .post_json(
            "/api/hub/v1/messages/references/resolve",
            &alice_tok,
            json!({
                "references": [{
                    "sourceHubId": "hub-alpha",
                    "sourceConversationId": "conv_synth_group_long",
                    "sourceMessageId": "msg_synth_0042",
                    "sourceAttachmentIds": att_11
                }]
            }),
        )
        .await;
    assert_eq!(st_a11, 400);
    assert_eq!(
        serde_json::from_str::<Value>(&txt_a11).unwrap()["code"],
        "INVALID_INPUT"
    );

    // NEG-14.3: 6 references on POST /messages -> 400 INVALID_INPUT
    let refs_6: Vec<MessageReference> = (0..6).map(|_| single_ref.clone()).collect();
    let (st_p6, _, txt_p6) = h
        .post_json(
            "/api/hub/v1/conversations/conv_synth_group_long/messages",
            &alice_tok,
            json!({ "text": "Too many refs", "references": refs_6 }),
        )
        .await;
    assert_eq!(st_p6, 400);
    assert_eq!(
        serde_json::from_str::<Value>(&txt_p6).unwrap()["code"],
        "INVALID_INPUT"
    );

    // NEG-15: Every malicious ID sample rejected with 400 INVALID_INPUT on API endpoints
    let neg15 = vectors["negativeVectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == "NEG-15")
        .expect("NEG-15 present");
    for sample in neg15["input"]["maliciousIdSamples"].as_array().unwrap() {
        let raw_id = sample.as_str().unwrap();
        // Via POST /messages/references/resolve body
        let (st_r, _, txt_r) = h
            .post_json(
                "/api/hub/v1/messages/references/resolve",
                &alice_tok,
                json!({
                    "references": [{
                        "sourceHubId": "hub-alpha",
                        "sourceConversationId": raw_id,
                        "sourceMessageId": "msg_synth_0042"
                    }]
                }),
            )
            .await;
        assert_eq!(st_r, 400, "NEG-15 resolve must reject {:?}: {}", raw_id, txt_r);
        assert_eq!(
            serde_json::from_str::<Value>(&txt_r).unwrap()["code"],
            "INVALID_INPUT"
        );

        // Via GET /context & GET /messages path segment (percent-encoded)
        let encoded =
            percent_encoding::utf8_percent_encode(raw_id, percent_encoding::NON_ALPHANUMERIC)
                .to_string();
        let (st_ctx, _, txt_ctx) = h
            .get_raw(
                &format!("/api/hub/v1/conversations/{}/messages/msg_synth_0042/context", encoded),
                Some(&alice_tok),
            )
            .await;
        assert_eq!(st_ctx, 400, "NEG-15 /context must reject {:?}: {}", raw_id, txt_ctx);
        assert_eq!(
            serde_json::from_str::<Value>(&txt_ctx).unwrap()["code"],
            "INVALID_INPUT"
        );

        let (st_pg, _, txt_pg) = h
            .get_raw(
                &format!("/api/hub/v1/conversations/{}/messages?limit=10", encoded),
                Some(&alice_tok),
            )
            .await;
        assert_eq!(st_pg, 400, "NEG-15 /messages must reject {:?}: {}", raw_id, txt_pg);
        assert_eq!(
            serde_json::from_str::<Value>(&txt_pg).unwrap()["code"],
            "INVALID_INPUT"
        );
    }

    // NEG-14.4: 60 req/60s sliding window rate limit -> 61st request returns 429 RATE_LIMITED + Retry-After
    for i in 0..60 {
        let (st, _, txt) = h
            .post_json(
                "/api/hub/v1/messages/references/resolve",
                &alice_tok,
                json!({ "references": [single_ref] }),
            )
            .await;
        assert_eq!(st, 200, "burst request {} should succeed: {}", i + 1, txt);
    }
    let (st_61, hdr_61, txt_61) = h
        .post_json(
            "/api/hub/v1/messages/references/resolve",
            &alice_tok,
            json!({ "references": [single_ref] }),
        )
        .await;
    assert_eq!(st_61, 429, "61st request must be rate limited: {}", txt_61);
    assert_eq!(
        serde_json::from_str::<Value>(&txt_61).unwrap()["code"],
        "RATE_LIMITED"
    );
    let retry_after = hdr_61
        .get("retry-after")
        .expect("429 MUST include Retry-After header")
        .to_str()
        .unwrap()
        .parse::<u64>()
        .unwrap();
    assert!(retry_after >= 1);

    // NEG-14.5: 600 refs/60s weighted budget -> 30 requests x 20 refs succeed, 31st with 1 ref returns 429 + Retry-After
    let batch_20: Vec<MessageReference> = (0..20).map(|_| single_ref.clone()).collect();
    for i in 0..30 {
        let (st, _, txt) = h
            .post_json(
                "/api/hub/v1/messages/references/resolve",
                &bob_tok,
                json!({ "references": batch_20 }),
            )
            .await;
        assert_eq!(st, 200, "weighted burst {} should succeed: {}", i + 1, txt);
    }
    let (st_w31, hdr_w31, txt_w31) = h
        .post_json(
            "/api/hub/v1/messages/references/resolve",
            &bob_tok,
            json!({ "references": [single_ref] }),
        )
        .await;
    assert_eq!(st_w31, 429, "601st ref in 60s must be rate limited: {}", txt_w31);
    assert_eq!(
        serde_json::from_str::<Value>(&txt_w31).unwrap()["code"],
        "RATE_LIMITED"
    );
    assert!(hdr_w31.get("retry-after").is_some());
}
