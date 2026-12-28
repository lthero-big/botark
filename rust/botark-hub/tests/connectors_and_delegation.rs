use axum::extract::Json;
use axum::routing::{get, post};
use axum::Router;
use botark_hub::availability::{resolve_bot_availability, BotAvailabilityInput};
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::EncryptedFileStorageBackend;
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("cn_{}", random_hex(8))),
    ]
}

async fn spawn_gemini_loopback_stub() -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/v1beta/models",
            get(|| async {
                Json(json!({
                    "models": [
                        {
                            "name": "models/gemini-2.5-flash",
                            "displayName": "Gemini 2.5 Flash",
                            "supportedGenerationMethods": ["generateContent"]
                        }
                    ]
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
                            "content": { "parts": [{ "text": format!("Rust Loopback Gemini Verified: {}", prompt) }] },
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
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), handle)
}

#[test]
fn orthogonal_5_state_bot_availability_matrix() {
    // 1. T1 Cloud connector stays cloud_ready EVEN IF desktop node is offline!
    let t1_cloud = resolve_bot_availability(&BotAvailabilityInput {
        provider_id: "gemini".into(),
        tier: None,
        locality: Some("cloud_bot".into()),
        provider_auth_state: "authenticated".into(),
        official_oauth_verified: None,
        node_health: Some("offline".into()),
        node_id: None,
        node_display_name: None,
        node_offline_reason: None,
        last_heartbeat_at_ms: None,
        heartbeat_timeout_ms: None,
        now_ms: Some(1_000_000),
        error_code: None,
        error_message: None,
    });
    assert_eq!(t1_cloud.state, "cloud_ready");
    assert!(t1_cloud.is_available);
    assert!(t1_cloud.local_node_independent);

    // 2. T2 Grok without official OAuth MUST resolve to desktop_local_node -> waiting_local_node when offline
    let t2_grok = resolve_bot_availability(&BotAvailabilityInput {
        provider_id: "grok".into(),
        tier: None,
        locality: Some("cloud_bot".into()),
        provider_auth_state: "authenticated".into(),
        official_oauth_verified: Some(false),
        node_health: Some("offline".into()),
        node_id: Some("node_1".into()),
        node_display_name: Some("Desktop".into()),
        node_offline_reason: None,
        last_heartbeat_at_ms: None,
        heartbeat_timeout_ms: None,
        now_ms: Some(1_000_000),
        error_code: None,
        error_message: None,
    });
    assert_eq!(t2_grok.effective_locality, "desktop_local_node");
    assert_eq!(t2_grok.state, "waiting_local_node");
    assert!(!t2_grok.is_available);

    // 3. T4 local node online with fresh heartbeat -> local_online
    let t4_online = resolve_bot_availability(&BotAvailabilityInput {
        provider_id: "meta-muse".into(),
        tier: None,
        locality: Some("desktop_local_node".into()),
        provider_auth_state: "authenticated".into(),
        official_oauth_verified: None,
        node_health: Some("online".into()),
        node_id: Some("node_1".into()),
        node_display_name: Some("Mac".into()),
        node_offline_reason: None,
        last_heartbeat_at_ms: Some(995_000),
        heartbeat_timeout_ms: Some(90_000),
        now_ms: Some(1_000_000),
        error_code: None,
        error_message: None,
    });
    assert_eq!(t4_online.state, "local_online");
    assert!(t4_online.is_available);

    // 4. Unauthenticated -> unconnected; error -> degraded_error; revoked -> revoked
    let unconn = resolve_bot_availability(&BotAvailabilityInput {
        provider_id: "gemini".into(),
        tier: None,
        locality: None,
        provider_auth_state: "unauthenticated".into(),
        official_oauth_verified: None,
        node_health: None,
        node_id: None,
        node_display_name: None,
        node_offline_reason: None,
        last_heartbeat_at_ms: None,
        heartbeat_timeout_ms: None,
        now_ms: Some(1_000_000),
        error_code: None,
        error_message: None,
    });
    assert_eq!(unconn.state, "unconnected");

    let rev = resolve_bot_availability(&BotAvailabilityInput {
        provider_id: "gemini".into(),
        tier: None,
        locality: None,
        provider_auth_state: "revoked".into(),
        official_oauth_verified: None,
        node_health: None,
        node_id: None,
        node_display_name: None,
        node_offline_reason: None,
        last_heartbeat_at_ms: None,
        heartbeat_timeout_ms: None,
        now_ms: Some(1_000_000),
        error_code: None,
        error_message: None,
    });
    assert_eq!(rev.state, "revoked");
}

#[tokio::test]
async fn cloud_connectors_vault_controlled_delegation_and_parallel_friends_flow() {
    let dir = std::env::temp_dir().join(format!("botark-conn-test-{}", random_hex(6)));
    fs::create_dir_all(&dir).unwrap();
    let master = generate_master_key_base64url();
    let hub_id = "hub-conn-test";

    let (stub_url, stub_handle) = spawn_gemini_loopback_stub().await;

    let backend = Arc::new(EncryptedFileStorageBackend::new(&dir, &master, hub_id).unwrap());
    let cfg = HubConfig {
        hub_id: hub_id.into(),
        bootstrap_token: "bootstrap-conn-123456".into(),
        master_key_base64url: master,
        allow_loopback_connectors: true,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, backend).unwrap();
    hub.seed_synthetic_lab_fixtures(
        "lab_tester",
        "SynthPass!Main1234",
        "default",
        "usr_lab_tester",
        "acct_lab_main",
        "Lab Main",
    )
    .unwrap();
    hub.create_user(
        "lab_partner",
        "SynthPass!Partner1234",
        Some("Lab Partner"),
        Some("default"),
        Some("acct_lab_partner"),
        Some("usr_lab_partner"),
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
    let base = format!("http://{}", addr);
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    let client = reqwest::Client::new();
    let do_login = |u: &str, p: &str| {
        let c = client.clone();
        let b = base.clone();
        let u = u.to_string();
        let p = p.to_string();
        async move {
            let mut req = c.post(format!("{}/api/hub/v1/auth/login", b));
            for (k, v) in replay_headers() {
                req = req.header(k, v);
            }
            req.json(&json!({ "username": u, "password": p, "deviceName": "Test", "platform": "web" }))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()["accessToken"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };

    let tok_main = do_login("lab_tester", "SynthPass!Main1234").await;
    let tok_partner = do_login("lab_partner", "SynthPass!Partner1234").await;

    // 1. 14-platform catalog
    let cat: Value = client
        .get(format!("{}/api/hub/v1/connectors/catalog", base))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cat["platforms"].as_array().unwrap().len(), 14);

    // 2. Reject T4 platform enrollment with 403 LOCAL_NODE_ONLY
    let mut t4_req = client
        .post(format!("{}/api/hub/v1/connectors", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        t4_req = t4_req.header(k, v);
    }
    let t4_resp = t4_req
        .json(&json!({
            "providerId": "meta-muse",
            "secret": { "apiKey": "synth-rejected-key-1234" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(t4_resp.status(), 403);
    assert_eq!(t4_resp.json::<Value>().await.unwrap()["code"], "LOCAL_NODE_ONLY");

    // 3. Reject apiKey mistakenly put in config (400)
    let mut bad_cfg = client
        .post(format!("{}/api/hub/v1/connectors", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        bad_cfg = bad_cfg.header(k, v);
    }
    assert_eq!(
        bad_cfg
            .json(&json!({
                "providerId": "gemini",
                "config": { "apiKey": "AIzaBadPlacement123456" }
            }))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );

    // 4. Partner enrolls real T1 loopback Gemini connector & tests connectivity
    let synth_key = "AIzaSyPartnerRustLoopbackKey99999";
    let mut enroll_req = client
        .post(format!("{}/api/hub/v1/connectors", base))
        .bearer_auth(&tok_partner);
    for (k, v) in replay_headers() {
        enroll_req = enroll_req.header(k, v);
    }
    let enrolled: Value = enroll_req
        .json(&json!({
            "providerId": "gemini",
            "displayName": "Partner Gemini Live",
            "botId": "partner-gem-live",
            "secret": { "apiKey": synth_key },
            "config": { "baseUrl": stub_url, "model": "gemini-2.5-flash" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conn_id = enrolled["connector"]["connectorId"].as_str().unwrap().to_string();
    assert!(!enrolled.to_string().contains(synth_key));

    // Verify encrypted vault on disk has zero plaintext secret
    let vault_disk = fs::read_to_string(dir.join("connectors-vault.json")).unwrap();
    assert!(vault_disk.contains("botark-hub-enc-v1"));
    assert!(!vault_disk.contains(synth_key));

    let mut test_req = client
        .post(format!("{}/api/hub/v1/connectors/{}/test", base, conn_id))
        .bearer_auth(&tok_partner);
    for (k, v) in replay_headers() {
        test_req = test_req.header(k, v);
    }
    let test_res: Value = test_req.json(&json!({})).send().await.unwrap().json().await.unwrap();
    assert_eq!(test_res["ok"], true);
    assert_eq!(test_res["modelCount"], 1);
    assert!(!test_res.to_string().contains(synth_key));

    // 5. Friend discovery: Main sees Partner's bots, NEVER sees isolated control bot
    let disc: Value = client
        .get(format!("{}/api/hub/v1/friends/discover", base))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let friends = disc["friends"].as_array().unwrap();
    assert!(friends.iter().any(|f| f["route"]["botId"] == "partner-gem-live"));
    assert!(!friends.iter().any(|f| f["route"]["botId"] == "synth-isolated-bot"));

    // 6. Controlled delegation to Partner's live Gemini -> executes against loopback stub & writes back!
    let mut del_req = client
        .post(format!("{}/api/hub/v1/delegations", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        del_req = del_req.header(k, v);
    }
    let del_res: Value = del_req
        .json(&json!({
            "sourceConversationId": "conv_lab_welcome_dm",
            "targetRoute": {
                "hubId": hub_id,
                "providerId": "gemini",
                "accountId": "acct_lab_partner",
                "botId": "partner-gem-live"
            },
            "instruction": "Verify Rust Hub delegation"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_res["status"], "completed");
    assert!(del_res["responseText"]
        .as_str()
        .unwrap()
        .contains("Rust Loopback Gemini Verified"));
    assert!(del_res["replyMessageId"].as_str().is_some());

    // 7a. Honest 409 CONNECTOR_NOT_READY for seeded offline T4 meta-muse with unknown connectorState (RHEA-789)
    let mut muse_req = client
        .post(format!("{}/api/hub/v1/delegations", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        muse_req = muse_req.header(k, v);
    }
    let muse_resp = muse_req
        .json(&json!({
            "sourceConversationId": "conv_lab_welcome_dm",
            "targetRoute": {
                "hubId": hub_id,
                "providerId": "meta-muse",
                "accountId": "acct_lab_partner",
                "botId": "synth-muse-offline"
            },
            "instruction": "Verified isolated local provider without ready connector fails closed 409"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(muse_resp.status(), 409);
    assert_eq!(
        muse_resp.json::<Value>().await.unwrap()["code"],
        "CONNECTOR_NOT_READY"
    );

    // 7a2. Honest 403 CAPABILITY_RESTRICTED_MANUAL_BRIDGE for unverified local T4 hark
    let mut reg_hark = client
        .post(format!("{}/api/hub/v1/directory/bots", base))
        .bearer_auth(&tok_partner);
    for (k, v) in replay_headers() {
        reg_hark = reg_hark.header(k, v);
    }
    assert_eq!(
        reg_hark
            .json(&json!({
                "providerId": "hark",
                "botId": "synth-hark-catalog-only",
                "displayName": "Synth Hark Local",
                "locality": "desktop_local_node",
                "executionNodeId": "node-partner-mac",
                "connectorState": "ready",
                "acceptsDelegation": true
            }))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );
    let mut hark_req = client
        .post(format!("{}/api/hub/v1/delegations", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        hark_req = hark_req.header(k, v);
    }
    let hark_resp = hark_req
        .json(&json!({
            "sourceConversationId": "conv_lab_welcome_dm",
            "targetRoute": {
                "hubId": hub_id,
                "providerId": "hark",
                "accountId": "acct_lab_partner",
                "botId": "synth-hark-catalog-only"
            },
            "instruction": "Catalog-only local provider must fail closed"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(hark_resp.status(), 403);
    assert_eq!(
        hark_resp.json::<Value>().await.unwrap()["code"],
        "CAPABILITY_RESTRICTED_MANUAL_BRIDGE"
    );

    // 7b. Honest 503 EXECUTION_NODE_OFFLINE for offline verified T4 gemini-web
    let mut off_req = client
        .post(format!("{}/api/hub/v1/delegations", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        off_req = off_req.header(k, v);
    }
    let off_resp = off_req
        .json(&json!({
            "sourceConversationId": "conv_lab_welcome_dm",
            "targetRoute": {
                "hubId": hub_id,
                "providerId": "gemini-web",
                "accountId": "acct_lab_partner",
                "botId": "synth-gemini-web-offline"
            },
            "instruction": "Run on offline node"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(off_resp.status(), 503);
    assert_eq!(off_resp.json::<Value>().await.unwrap()["code"], "EXECUTION_NODE_OFFLINE");

    // 8. Autonomous parallel delegation: Partner live Gemini + Offline Gemini-Web + Isolated Bot -> partial_success
    let mut par_req = client
        .post(format!("{}/api/hub/v1/friends/delegate-parallel", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        par_req = par_req.header(k, v);
    }
    let par_resp: Value = par_req
        .json(&json!({
            "sourceConversationId": "conv_lab_welcome_dm",
            "callerRoute": {
                "hubId": hub_id,
                "providerId": "gemini",
                "accountId": "acct_lab_main",
                "botId": "synth-gemini"
            },
            "instruction": "Parallel Rust Hub check",
            "targets": [
                {
                    "taskId": "t_live",
                    "targetRoute": {
                        "hubId": hub_id,
                        "providerId": "gemini",
                        "accountId": "acct_lab_partner",
                        "botId": "partner-gem-live"
                    }
                },
                {
                    "taskId": "t_offline",
                    "targetRoute": {
                        "hubId": hub_id,
                        "providerId": "gemini-web",
                        "accountId": "acct_lab_partner",
                        "botId": "synth-gemini-web-offline"
                    }
                },
                {
                    "taskId": "t_iso",
                    "targetRoute": {
                        "hubId": hub_id,
                        "providerId": "gemini",
                        "accountId": "acct_lab_isolated",
                        "botId": "synth-isolated-bot"
                    }
                }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let batch = &par_resp["batch"];
    let batch_id = batch["batchId"].as_str().unwrap();
    assert_eq!(batch["status"], "partial_success");
    assert_eq!(batch["completedCount"], 1);
    assert_eq!(batch["nodeOfflineCount"], 1);
    assert_eq!(batch["failedCount"], 1);

    // Poll batch status & retry + cancel
    let status_res: Value = client
        .get(format!("{}/api/hub/v1/friends/batches/{}", base, batch_id))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status_res["batch"]["batchId"], batch_id);

    let mut retry_req = client
        .post(format!(
            "{}/api/hub/v1/friends/batches/{}/tasks/t_offline/retry",
            base, batch_id
        ))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        retry_req = retry_req.header(k, v);
    }
    assert_eq!(
        retry_req
            .json(&json!({ "retryIdempotencyKey": "retry-k-1" }))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    let mut cancel_req = client
        .post(format!(
            "{}/api/hub/v1/friends/batches/{}/tasks/t_offline/cancel",
            base, batch_id
        ))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        cancel_req = cancel_req.header(k, v);
    }
    let cancel_res: Value = cancel_req.json(&json!({})).send().await.unwrap().json().await.unwrap();
    assert_eq!(cancel_res["batch"]["cancelledCount"], 1);

    // 9. Reject includesFullHistory=true (403) & >4 targets (429)
    let mut hist_req = client
        .post(format!("{}/api/hub/v1/friends/delegate-parallel", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        hist_req = hist_req.header(k, v);
    }
    assert_eq!(
        hist_req
            .json(&json!({
                "sourceConversationId": "conv_lab_welcome_dm",
                "callerRoute": {
                    "hubId": hub_id,
                    "providerId": "gemini",
                    "accountId": "acct_lab_main",
                    "botId": "synth-gemini"
                },
                "instruction": "bad",
                "includesFullHistory": true,
                "targets": [{
                    "targetRoute": {
                        "hubId": hub_id,
                        "providerId": "gemini",
                        "accountId": "acct_lab_partner",
                        "botId": "partner-gem-live"
                    }
                }]
            }))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );

    // >4 parallel targets rejected with 429 CONCURRENCY_LIMIT_EXCEEDED
    let target_obj = json!({
        "targetRoute": {
            "hubId": hub_id,
            "providerId": "gemini",
            "accountId": "acct_lab_partner",
            "botId": "partner-gem-live"
        }
    });
    let mut cap_req = client
        .post(format!("{}/api/hub/v1/friends/delegate-parallel", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        cap_req = cap_req.header(k, v);
    }
    assert_eq!(
        cap_req
            .json(&json!({
                "sourceConversationId": "conv_lab_welcome_dm",
                "callerRoute": {
                    "hubId": hub_id,
                    "providerId": "gemini",
                    "accountId": "acct_lab_main",
                    "botId": "synth-gemini"
                },
                "instruction": "too many",
                "targets": [target_obj.clone(), target_obj.clone(), target_obj.clone(), target_obj.clone(), target_obj]
            }))
            .send()
            .await
            .unwrap()
            .status(),
        429
    );

    // 10. Revoke connector physically erases secret
    let mut del_conn = client
        .delete(format!("{}/api/hub/v1/connectors/{}", base, conn_id))
        .bearer_auth(&tok_partner);
    for (k, v) in replay_headers() {
        del_conn = del_conn.header(k, v);
    }
    let del_conn_res: Value = del_conn.send().await.unwrap().json().await.unwrap();
    assert_eq!(del_conn_res["revoked"], true);
    assert_eq!(del_conn_res["connector"]["hasCredential"], false);

    server_handle.abort();
    stub_handle.abort();
    let _ = fs::remove_dir_all(&dir);
}
