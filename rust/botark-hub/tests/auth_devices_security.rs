use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::security::{
    assert_safe_bind_policy, create_initial_replay_window, verify_and_advance_replay_window,
};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::InMemoryStorageBackend;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;

async fn spawn_test_hub() -> (String, Arc<HubEngine>, tokio::task::JoinHandle<()>) {
    let storage = Arc::new(InMemoryStorageBackend::new());
    let cfg = HubConfig {
        hub_id: "hub-auth-test".into(),
        bootstrap_token: "bootstrap-secret-token-test-12345".into(),
        master_key_base64url: generate_master_key_base64url(),
        build_commit: "testsha1".into(),
        require_replay_headers: true,
        pre_auth_max_requests: 5000,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, storage).unwrap();
    hub.seed_synthetic_lab_fixtures(
        "lab_tester",
        "SynthPass!Lab1234",
        "default",
        "usr_lab_tester",
        "acct_lab_main",
        "Lab Tester",
    )
    .unwrap();
    hub.create_user(
        "other_user",
        "SynthPass!Other1234",
        Some("Other User"),
        Some("default"),
        Some("acct_other"),
        Some("usr_other"),
        Some("user"),
    )
    .unwrap();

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

fn replay_headers(ts_offset_ms: i64) -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", (now_ms() + ts_offset_ms).to_string()),
        ("X-Hub-Nonce", format!("nonce_{}", random_hex(8))),
    ]
}

async fn login_device(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    device_name: &str,
    platform: &str,
) -> Value {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers(0) {
        req = req.header(k, v);
    }
    let resp = req
        .json(&json!({
            "username": username,
            "password": password,
            "deviceName": device_name,
            "platform": platform
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    resp.json().await.unwrap()
}

#[test]
fn sliding_window_64_bitmap_and_non_loopback_fail_closed() {
    // Non-loopback host rejected fail-closed
    assert!(assert_safe_bind_policy("0.0.0.0", false).is_err());
    assert!(assert_safe_bind_policy("192.168.1.10", false).is_err());
    assert!(assert_safe_bind_policy("127.0.0.1", false).is_ok());
    assert!(assert_safe_bind_policy("::1", false).is_ok());

    // 64-wide sliding window allows concurrent out-of-order HTTP/2 requests
    let mut w = create_initial_replay_window();
    w = verify_and_advance_replay_window(&w, 12).unwrap();
    w = verify_and_advance_replay_window(&w, 10).unwrap();
    w = verify_and_advance_replay_window(&w, 11).unwrap();
    // Duplicate rejected
    assert!(verify_and_advance_replay_window(&w, 11).is_err());
    // Jump ahead past 64 -> old seq=12 rejected as outside window
    w = verify_and_advance_replay_window(&w, 100).unwrap();
    assert!(verify_and_advance_replay_window(&w, 36).is_err());
    assert!(verify_and_advance_replay_window(&w, 37).is_ok());
}

#[tokio::test]
async fn devices_25_pagination_search_filter_revoke_archive_and_security_negatives() {
    let (base, _hub, server_handle) = spawn_test_hub().await;
    let client = reqwest::Client::new();

    // 1. Login 25 devices for lab_tester (exceeding 22+ requirement)
    let mut sessions = Vec::new();
    let platforms = ["web", "ios", "android", "mac", "cli"];
    for i in 0..25 {
        let sess = login_device(
            &client,
            &base,
            "lab_tester",
            "SynthPass!Lab1234",
            &format!("Fleet Device {:02}", i + 1),
            platforms[i % platforms.len()],
        )
        .await;
        sessions.push(sess);
    }

    let current_token = sessions[0]["accessToken"].as_str().unwrap().to_string();
    let current_dev_id = sessions[0]["device"]["deviceId"].as_str().unwrap().to_string();
    let victim_token = sessions[1]["accessToken"].as_str().unwrap().to_string();
    let victim_refresh = sessions[1]["refreshToken"].as_str().unwrap().to_string();
    let victim_dev_id = sessions[1]["device"]["deviceId"].as_str().unwrap().to_string();

    // 2. Paginate through all 25 devices (limit=10, offsets 0, 10, 20)
    let p1: Value = client
        .get(format!("{}/api/hub/v1/auth/devices?limit=10&offset=0", base))
        .bearer_auth(&current_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(p1["totalCount"], 25);
    assert_eq!(p1["devices"].as_array().unwrap().len(), 10);
    assert_eq!(p1["hasMore"], true);
    assert_eq!(p1["counts"]["current"], 1);
    assert_eq!(p1["counts"]["online"], 24);

    let p3: Value = client
        .get(format!("{}/api/hub/v1/auth/devices?limit=10&offset=20", base))
        .bearer_auth(&current_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(p3["devices"].as_array().unwrap().len(), 5);
    assert_eq!(p3["hasMore"], false);

    // Search filter `q=Fleet Device 17`
    let search: Value = client
        .get(format!(
            "{}/api/hub/v1/auth/devices?q=Fleet%20Device%2017",
            base
        ))
        .bearer_auth(&current_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(search["filteredCount"], 1);
    assert_eq!(search["devices"][0]["deviceName"], "Fleet Device 17");

    // 3. Anti-self-revoke protection -> 400 CANNOT_REVOKE_CURRENT_DEVICE
    let mut self_req = client
        .post(format!(
            "{}/api/hub/v1/auth/devices/{}/revoke",
            base, current_dev_id
        ))
        .bearer_auth(&current_token);
    for (k, v) in replay_headers(0) {
        self_req = self_req.header(k, v);
    }
    let self_resp = self_req.json(&json!({})).send().await.unwrap();
    assert_eq!(self_resp.status(), 400);
    let self_json: Value = self_resp.json().await.unwrap();
    assert_eq!(self_json["code"], "CANNOT_REVOKE_CURRENT_DEVICE");

    // 4. Remote revoke device #2 -> BOTH access AND refresh return 401!
    let mut rev_req = client
        .post(format!(
            "{}/api/hub/v1/auth/devices/{}/revoke",
            base, victim_dev_id
        ))
        .bearer_auth(&current_token);
    for (k, v) in replay_headers(0) {
        rev_req = rev_req.header(k, v);
    }
    assert_eq!(rev_req.json(&json!({})).send().await.unwrap().status(), 200);

    let victim_me = client
        .get(format!("{}/api/hub/v1/auth/me", base))
        .bearer_auth(&victim_token)
        .send()
        .await
        .unwrap();
    assert_eq!(victim_me.status(), 401);

    let mut victim_ref_req = client.post(format!("{}/api/hub/v1/auth/refresh", base));
    for (k, v) in replay_headers(0) {
        victim_ref_req = victim_ref_req.header(k, v);
    }
    let victim_ref_resp = victim_ref_req
        .json(&json!({ "refreshToken": victim_refresh, "deviceId": victim_dev_id }))
        .send()
        .await
        .unwrap();
    assert_eq!(victim_ref_resp.status(), 401);

    // 5. Archive revoked device -> hidden by default, shown with includeArchived=true, audit preserved!
    let audit_before = p1["auditEntryCount"].as_u64().unwrap();
    let mut arch_req = client
        .post(format!("{}/api/hub/v1/auth/devices/archive-revoked", base))
        .bearer_auth(&current_token);
    for (k, v) in replay_headers(0) {
        arch_req = arch_req.header(k, v);
    }
    let arch_resp: Value = arch_req.json(&json!({})).send().await.unwrap().json().await.unwrap();
    assert_eq!(arch_resp["archivedCount"], 1);
    assert!(arch_resp["auditEntryCount"].as_u64().unwrap() >= audit_before);

    let after_arch: Value = client
        .get(format!("{}/api/hub/v1/auth/devices", base))
        .bearer_auth(&current_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_arch["totalCount"], 24);
    assert_eq!(after_arch["counts"]["archived"], 1);

    let with_arch: Value = client
        .get(format!(
            "{}/api/hub/v1/auth/devices?includeArchived=true",
            base
        ))
        .bearer_auth(&current_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(with_arch["totalCount"], 25);

    // 6. Security negatives:
    // (a) URL query token ban -> 401 URL_TOKEN_FORBIDDEN
    let url_tok = client
        .get(format!("{}/api/hub/v1/auth/me?token=leaked", base))
        .send()
        .await
        .unwrap();
    assert_eq!(url_tok.status(), 401);
    assert_eq!(url_tok.json::<Value>().await.unwrap()["code"], "URL_TOKEN_FORBIDDEN");

    // (b) Replay attack (reusing same nonce) & stale timestamp (> 60s skew) -> 401 REPLAY_DETECTED
    let fixed_ts = now_ms().to_string();
    let fixed_nonce = format!("fixed_{}", random_hex(8));
    let r1 = client
        .post(format!("{}/api/hub/v1/ws/tickets", base))
        .bearer_auth(&current_token)
        .header("X-Hub-Timestamp", &fixed_ts)
        .header("X-Hub-Nonce", &fixed_nonce)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 201);
    let r2 = client
        .post(format!("{}/api/hub/v1/ws/tickets", base))
        .bearer_auth(&current_token)
        .header("X-Hub-Timestamp", &fixed_ts)
        .header("X-Hub-Nonce", &fixed_nonce)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 401);
    assert_eq!(r2.json::<Value>().await.unwrap()["code"], "REPLAY_DETECTED");

    let stale = client
        .post(format!("{}/api/hub/v1/ws/tickets", base))
        .bearer_auth(&current_token)
        .header("X-Hub-Timestamp", (now_ms() - 120_000).to_string())
        .header("X-Hub-Nonce", format!("stale_{}", random_hex(8)))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), 401);

    // (c) Secret guard rejects OpenAI key in message text -> 422 SECRET_REJECTED
    let mut sec_req = client
        .post(format!(
            "{}/api/hub/v1/conversations/conv_lab_welcome_dm/messages",
            base
        ))
        .bearer_auth(&current_token);
    for (k, v) in replay_headers(0) {
        sec_req = sec_req.header(k, v);
    }
    let sec_resp = sec_req
        .json(&json!({ "text": "leak sk-1234567890abcdefghij1234" }))
        .send()
        .await
        .unwrap();
    assert_eq!(sec_resp.status(), 422);
    assert_eq!(sec_resp.json::<Value>().await.unwrap()["code"], "SECRET_REJECTED");

    // (d) Cross-user isolation: other_user CANNOT read lab_tester's DM or revoke lab_tester's device (403)
    let other_sess = login_device(
        &client,
        &base,
        "other_user",
        "SynthPass!Other1234",
        "Other Laptop",
        "mac",
    )
    .await;
    let other_token = other_sess["accessToken"].as_str().unwrap();

    let cross_snap = client
        .get(format!(
            "{}/api/hub/v1/conversations/conv_lab_welcome_dm/snapshot",
            base
        ))
        .bearer_auth(other_token)
        .send()
        .await
        .unwrap();
    assert_eq!(cross_snap.status(), 403);

    let mut cross_rev = client
        .post(format!(
            "{}/api/hub/v1/auth/devices/{}/revoke",
            base, current_dev_id
        ))
        .bearer_auth(other_token);
    for (k, v) in replay_headers(0) {
        cross_rev = cross_rev.header(k, v);
    }
    assert_eq!(cross_rev.json(&json!({})).send().await.unwrap().status(), 403);

    // (e) Refresh token reuse triggers auto-revocation
    let dev3_ref = sessions[2]["refreshToken"].as_str().unwrap().to_string();
    let dev3_id = sessions[2]["device"]["deviceId"].as_str().unwrap().to_string();
    let mut rf1 = client.post(format!("{}/api/hub/v1/auth/refresh", base));
    for (k, v) in replay_headers(0) {
        rf1 = rf1.header(k, v);
    }
    let rf1_res: Value = rf1
        .json(&json!({ "refreshToken": dev3_ref, "deviceId": dev3_id }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rotated_access = rf1_res["accessToken"].as_str().unwrap().to_string();

    // Reusing old refreshToken revokes the entire device!
    let mut rf_reuse = client.post(format!("{}/api/hub/v1/auth/refresh", base));
    for (k, v) in replay_headers(0) {
        rf_reuse = rf_reuse.header(k, v);
    }
    let rf_reuse_resp = rf_reuse
        .json(&json!({ "refreshToken": dev3_ref, "deviceId": dev3_id }))
        .send()
        .await
        .unwrap();
    assert_eq!(rf_reuse_resp.status(), 401);

    // Even the newly rotated access token is now revoked (401)!
    let after_reuse = client
        .get(format!("{}/api/hub/v1/auth/me", base))
        .bearer_auth(&rotated_access)
        .send()
        .await
        .unwrap();
    assert_eq!(after_reuse.status(), 401);

    // (f) Untrusted CORS preflight rejected with 403
    let bad_cors = client
        .request(reqwest::Method::OPTIONS, format!("{}/health", base))
        .header("Origin", "https://evil.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_cors.status(), 403);

    // (g) SignedSyncEnvelope HMAC + 64-wide bitmap verification & tamper/replay rejection
    {
        let mut env = botark_hub::models::SignedSyncEnvelope {
            envelope_id: "env_1".into(),
            tenant_id: "default".into(),
            account_id: "acct_lab_main".into(),
            device_id: current_dev_id.clone(),
            device_key_fingerprint: sessions[0]["device"]["deviceKeyFingerprint"]
                .as_str()
                .unwrap()
                .to_string(),
            session_id: sessions[0]["device"]["sessionId"].as_str().unwrap().to_string(),
            nonce: format!("envn_{}", random_hex(8)),
            client_seq: 5,
            sent_at_ms: now_ms(),
            resource_type: "room".into(),
            resource_id: "conv_lab_welcome_dm".into(),
            action: "read".into(),
            payload_hash: "abc123".into(),
            hmac_signature: String::new(),
        };
        let sk = sessions[0]["signingKeyBase64Url"].as_str().unwrap();
        botark_hub::crypto::sign_sync_envelope(&mut env, sk).unwrap();
        assert!(_hub.verify_signed_envelope(&env, None).is_ok());

        // Out-of-order seq=4 within 64 window succeeds with new nonce
        let mut env2 = env.clone();
        env2.envelope_id = "env_2".into();
        env2.nonce = format!("envn_{}", random_hex(8));
        env2.client_seq = 4;
        botark_hub::crypto::sign_sync_envelope(&mut env2, sk).unwrap();
        assert!(_hub.verify_signed_envelope(&env2, None).is_ok());

        // Duplicate seq=4 fails even with new nonce
        let mut env3 = env2.clone();
        env3.envelope_id = "env_3".into();
        env3.nonce = format!("envn_{}", random_hex(8));
        botark_hub::crypto::sign_sync_envelope(&mut env3, sk).unwrap();
        assert!(_hub.verify_signed_envelope(&env3, None).is_err());
    }

    // (h) Cross-account approval decision rejected with 403 FORBIDDEN
    {
        let lab_ctx = botark_hub::models::RequestContext {
            tenant_id: "default".into(),
            account_id: "acct_lab_main".into(),
            actor_id: "usr_lab_tester".into(),
            device_id: current_dev_id.clone(),
            peer_id: None,
        };
        let ticket = _hub
            .create_delegation_approval_ticket(
                &lab_ctx,
                "conv_lab_welcome_dm",
                "hub-auth-test::gemini::acct_lab_partner::synth-gemini-partner",
                None,
                "hash123",
                vec!["sensitive".into()],
            )
            .unwrap();
        let mut cross_appr = client
            .post(format!(
                "{}/api/hub/v1/approvals/{}/decide",
                base, ticket.approval_id
            ))
            .bearer_auth(other_token);
        for (k, v) in replay_headers(0) {
            cross_appr = cross_appr.header(k, v);
        }
        assert_eq!(
            cross_appr
                .json(&json!({ "decision": "approved" }))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }

    server_handle.abort();
}

#[tokio::test]
async fn origin_and_signing_key_opt_in() {
    let (base, _, handle) = spawn_test_hub().await;
    let client = reqwest::Client::new();
    for method in [reqwest::Method::OPTIONS, reqwest::Method::GET] {
        let resp = client.request(method, format!("{base}/health"))
            .header("Origin", "http://localhost:1").send().await.unwrap();
        assert_eq!(resp.status(), 403);
    }
    for (opt_in, write) in [(false, false), (true, false), (true, true)] {
        let mut req = client.post(format!("{base}/api/hub/v1/auth/login"));
        for (k, v) in replay_headers(0) {
            req = req.header(k, v);
        }
        if opt_in {
            req = req.header("x-hub-capabilities", "omit-unused-signing-key-v1");
        }
        let mut scopes = vec!["sync:read"];
        if write {
            scopes.push("sync:write");
        }
        let resp = req.json(&json!({
            "username":"lab_tester","password":"SynthPass!Lab1234",
            "deviceName":"web test","platform":"web","requestedScopes":scopes
        })).send().await.unwrap();
        assert_eq!(resp.status(), 200);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body.get("signingKeyBase64Url").is_some(), !opt_in || write);
        let mut refresh = client.post(format!("{base}/api/hub/v1/auth/refresh"));
        for (k, v) in replay_headers(0) {
            refresh = refresh.header(k, v);
        }
        if opt_in {
            refresh = refresh.header("x-hub-capabilities", "omit-unused-signing-key-v1");
        }
        let rotated: Value = refresh.json(&json!({
            "refreshToken": body["refreshToken"], "deviceId": body["device"]["deviceId"]
        })).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(rotated.get("signingKeyBase64Url").is_some(), !opt_in || write);
        assert!(rotated["refreshToken"].is_string());
    }
    handle.abort();
}
