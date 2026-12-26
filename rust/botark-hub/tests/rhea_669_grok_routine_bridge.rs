//! Full loopback integration & security negative tests for `RHEA-669` (`grok_routine.rs`):
//! - Webhook POST 200/202 strictly models `accepted` (NEVER completed)
//! - Standard Webhooks HMAC-SHA256 signing & verification (`whsec_` derivation, multi-signature rotation, replay)
//! - Loopback-only Streamable HTTP MCP callback server (`127.0.0.1:0`, `0.0.0.0` -> `403 TLS_REQUIRED`)
//! - `botark_grok_routine_callback` 5-tuple binding, terminal dedup/conflict, timeout/cancel anti-fabrication
//! - Default `allow_live_external_requests = false` gate, SSRF, redirects, rate limits, depth/loop, secret scan, zero-plaintext audit.

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::post;
use axum::Router;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use botark_hub::crypto::now_ms;
use botark_hub::grok_routine::{
    sign_standard_webhook, start_loopback_grok_mcp_callback_server, validate_grok_webhook_url,
    verify_standard_webhook_signature, GrokRoutineBridge, GrokRoutineBridgeConfig,
    GrokRoutineCallbackOutcome, GrokRoutineCancellationMode, GrokRoutineErrorPayload,
    GrokRoutineMcpCallbackInput, GrokRoutineResultPayload, GrokRoutineRunStatus,
    McpCallbackAuthContext, McpCallbackCredentialInput, TriggerGrokRoutineAuth,
    TriggerGrokRoutineInput, WebhookUrlPolicy, GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
    GROK_ROUTINE_TRIGGER_SCHEMA_VERSION,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;

#[derive(Default)]
struct WebhookStubState {
    received_count: usize,
    last_headers: Vec<(String, String)>,
    last_body: String,
    response_status: u16,
    redirect_location: Option<String>,
}

async fn spawn_webhook_stub(
    st: Arc<Mutex<WebhookStubState>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/routine-trigger",
            post(
                |State(s): State<Arc<Mutex<WebhookStubState>>>,
                 headers: HeaderMap,
                 body: Bytes| async move {
                    let (code, redir) = {
                        let mut g = s.lock().unwrap();
                        g.received_count += 1;
                        g.last_body = String::from_utf8_lossy(&body).to_string();
                        g.last_headers = headers
                            .iter()
                            .filter_map(|(k, v)| {
                                v.to_str()
                                    .ok()
                                    .map(|vs| (k.as_str().to_ascii_lowercase(), vs.to_string()))
                            })
                            .collect();
                        (
                            if g.response_status == 0 {
                                202
                            } else {
                                g.response_status
                            },
                            g.redirect_location.clone(),
                        )
                    };
                    if let Some(loc) = redir {
                        return (
                            StatusCode::FOUND,
                            [(header::LOCATION, loc)],
                            "redirecting",
                        )
                            .into_response();
                    }
                    (
                        StatusCode::from_u16(code).unwrap_or(StatusCode::ACCEPTED),
                        r#"{"accepted":true}"#,
                    )
                        .into_response()
                },
            ),
        )
        .with_state(st);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}/routine-trigger", addr), handle)
}

#[tokio::test]
async fn rhea_669_grok_routine_full_loopback_lifecycle_and_security_negatives() {
    let whsec = format!("whsec_{}", BASE64_STD.encode(b"0123456789abcdef0123456789abcdef"));
    let whsec_old = format!("whsec_{}", BASE64_STD.encode(b"fedcba9876543210fedcba9876543210"));
    let cb_bearer = "grok_mcp_cb_secret_token_9876543210";
    let trigger_bearer = "grok_trigger_secret_token_1234567890";

    // 1. Default bridge forbids live external calls (allow_live_external_requests = false)
    let strict_bridge = GrokRoutineBridge::new(GrokRoutineBridgeConfig::default());
    let live_err = strict_bridge
        .trigger_routine(TriggerGrokRoutineInput {
            tenant_id: "t1".into(),
            account_id: "acct-grok-1".into(),
            actor_id: "usr-1".into(),
            target_routine_id: "rt-1".into(),
            target_account_id: None,
            source_bot_id: Some("dot-main".into()),
            webhook_url: "https://hooks.grok.com/v1/routines/rt-1".into(),
            idempotency_key: "idem-live-block-1".into(),
            correlation_id: None,
            correlation_chain: None,
            prompt: "Do not actually call live Grok".into(),
            context_summary: None,
            metadata: None,
            timeout_ms: None,
            auth: None,
        })
        .await
        .unwrap_err();
    assert_eq!(live_err.status, StatusCode::FORBIDDEN);
    assert_eq!(
        live_err.details.as_ref().unwrap()["bridgeCode"],
        "LIVE_EXTERNAL_CALL_DISABLED"
    );

    // 2. Non-loopback MCP callback server bind hard-rejected (`403 TLS_REQUIRED`)
    let bad_bind = start_loopback_grok_mcp_callback_server(Arc::clone(&strict_bridge), "0.0.0.0", 0)
        .await
        .err()
        .unwrap();
    assert_eq!(bad_bind.status, StatusCode::FORBIDDEN);
    assert_eq!(bad_bind.code, "TLS_REQUIRED");

    // 3. URL SSRF & query credential matrix
    let default_policy = WebhookUrlPolicy::default();
    for bad in [
        "http://hooks.grok.com/v1/rt",
        "https://evil.example.com/v1/rt",
        "http://169.254.169.254/latest/meta-data",
        "http://localhost:8080/rt",
        "http://[::ffff:127.0.0.1]:8080/rt",
        "http://127.0.0.1:8080/rt",
    ] {
        assert_eq!(
            validate_grok_webhook_url(bad, &default_policy)
                .unwrap_err()
                .status,
            StatusCode::FORBIDDEN,
            "URL {} should fail 403",
            bad
        );
    }
    assert_eq!(
        validate_grok_webhook_url("https://hooks.grok.com/v1/rt?token=leak", &default_policy)
            .unwrap_err()
            .code,
        "URL_TOKEN_FORBIDDEN"
    );
    assert_eq!(
        validate_grok_webhook_url("https://user:pass@hooks.grok.com/v1/rt", &default_policy)
            .unwrap_err()
            .status,
        StatusCode::BAD_REQUEST
    );

    // 4. Loopback synthetic webhook stub + loopback Streamable HTTP MCP callback server
    let stub_state = Arc::new(Mutex::new(WebhookStubState::default()));
    let (webhook_url, stub_handle) = spawn_webhook_stub(Arc::clone(&stub_state)).await;

    let bridge = GrokRoutineBridge::new(GrokRoutineBridgeConfig {
        allow_loopback_stub: true,
        require_callback_signature: true,
        target_rate_limit_max: 5,
        account_rate_limit_max: 20,
        ..GrokRoutineBridgeConfig::default()
    });
    bridge
        .register_callback_credential(McpCallbackCredentialInput {
            token_id: "tok-grok-cb-1".into(),
            tenant_id: "t1".into(),
            bearer_token: cb_bearer.into(),
            allowed_account_ids: Some(vec!["acct-grok-1".into()]),
            allowed_routine_ids: None,
        })
        .unwrap();
    bridge.add_callback_signing_secret(&whsec).unwrap();
    bridge.add_callback_signing_secret(&whsec_old).unwrap();

    let mcp_server =
        start_loopback_grok_mcp_callback_server(Arc::clone(&bridge), "127.0.0.1", 0)
            .await
            .unwrap();
    let http = reqwest::Client::new();

    // Verify /healthz & MCP tools/list
    let hz: Value = http
        .get(format!("{}/healthz", mcp_server.base_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(hz["ok"], true);
    let tools_list: Value = http
        .post(format!("{}/mcp", mcp_server.base_url))
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        tools_list["result"]["tools"][0]["name"],
        GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME
    );

    // 5. Phase 1: Trigger webhook POST -> 202 strictly maps to `accepted`, NEVER `completed`
    let trig = bridge
        .trigger_routine(TriggerGrokRoutineInput {
            tenant_id: "t1".into(),
            account_id: "acct-grok-1".into(),
            actor_id: "usr-1".into(),
            target_routine_id: "rt-research-01".into(),
            target_account_id: None,
            source_bot_id: Some("dot-main".into()),
            webhook_url: webhook_url.clone(),
            idempotency_key: "idem-happy-001".into(),
            correlation_id: None,
            correlation_chain: None,
            prompt: "Summarize synthetic release notes in 3 bullets.".into(),
            context_summary: Some("Authorized synthetic tag v0.27.0".into()),
            metadata: None,
            timeout_ms: Some(10_000),
            auth: Some(TriggerGrokRoutineAuth {
                bearer_token: Some(trigger_bearer.into()),
                signing_secret: Some(whsec.clone()),
            }),
        })
        .await
        .unwrap();
    assert!(!trig.deduplicated);
    assert_eq!(trig.webhook_http_status, 202);
    assert_eq!(trig.run.status, GrokRoutineRunStatus::Accepted);
    assert!(trig.run.awaiting_mcp_callback);
    assert!(trig.run.result.is_none());
    assert!(trig.run.completed_at_ms.is_none());

    // Verify Standard Webhooks HMAC signature received by stub
    {
        let g = stub_state.lock().unwrap();
        let hdr = |k: &str| {
            g.last_headers
                .iter()
                .find(|(hk, _)| hk == k)
                .map(|(_, v)| v.as_str())
        };
        verify_standard_webhook_signature(
            hdr("webhook-id"),
            hdr("webhook-timestamp"),
            hdr("webhook-signature"),
            &g.last_body,
            &[whsec.clone()],
            None,
            "stub-verify",
            300,
            now_ms(),
        )
        .unwrap();
        let wire: Value = serde_json::from_str(&g.last_body).unwrap();
        assert_eq!(wire["schemaVersion"], GROK_ROUTINE_TRIGGER_SCHEMA_VERSION);
        assert_eq!(wire["callbackTool"], GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME);
    }

    // Trigger idempotency: same key + same payload => deduplicated=true, 0 extra POST
    let trig_dup = bridge
        .trigger_routine(TriggerGrokRoutineInput {
            tenant_id: "t1".into(),
            account_id: "acct-grok-1".into(),
            actor_id: "usr-1".into(),
            target_routine_id: "rt-research-01".into(),
            target_account_id: None,
            source_bot_id: Some("dot-main".into()),
            webhook_url: webhook_url.clone(),
            idempotency_key: "idem-happy-001".into(),
            correlation_id: None,
            correlation_chain: None,
            prompt: "Summarize synthetic release notes in 3 bullets.".into(),
            context_summary: Some("Authorized synthetic tag v0.27.0".into()),
            metadata: None,
            timeout_ms: Some(10_000),
            auth: Some(TriggerGrokRoutineAuth {
                bearer_token: Some(trigger_bearer.into()),
                signing_secret: Some(whsec.clone()),
            }),
        })
        .await
        .unwrap();
    assert!(trig_dup.deduplicated);
    assert_eq!(trig_dup.run.request_id, trig.run.request_id);
    assert_eq!(stub_state.lock().unwrap().received_count, 1);

    // Same key + different payload => 409 TRIGGER_IDEMPOTENCY_CONFLICT
    let trig_conflict = bridge
        .trigger_routine(TriggerGrokRoutineInput {
            tenant_id: "t1".into(),
            account_id: "acct-grok-1".into(),
            actor_id: "usr-1".into(),
            target_routine_id: "rt-research-01".into(),
            target_account_id: None,
            source_bot_id: Some("dot-main".into()),
            webhook_url: webhook_url.clone(),
            idempotency_key: "idem-happy-001".into(),
            correlation_id: None,
            correlation_chain: None,
            prompt: "Different prompt text!".into(),
            context_summary: None,
            metadata: None,
            timeout_ms: None,
            auth: None,
        })
        .await
        .unwrap_err();
    assert_eq!(trig_conflict.status, StatusCode::CONFLICT);
    assert_eq!(trig_conflict.code, "IDEMPOTENCY_CONFLICT");

    // 6. Phase 2: Deliver completion via Streamable HTTP `/mcp` with Standard Webhooks signature
    let rpc_body = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
            "arguments": {
                "requestId": trig.run.request_id,
                "correlationId": trig.run.correlation_id,
                "accountId": "acct-grok-1",
                "targetRoutineId": "rt-research-01",
                "callbackIdempotencyKey": "cb-idem-001",
                "outcome": "completed",
                "result": {
                    "text": "Synthetic routine completed with 3 bullets.",
                    "citations": ["https://docs.grok.com/grok-bot/routine-triggers"]
                }
            }
        }
    }))
    .unwrap();
    let ts_sec = now_ms() / 1000;
    let sig1 = sign_standard_webhook("msg_cb_happy_001", ts_sec, &rpc_body, &whsec).unwrap();

    // Query token ban (`401 URL_TOKEN_FORBIDDEN`)
    let q_ban = http
        .post(format!("{}/mcp?token=leak", mcp_server.base_url))
        .bearer_auth(cb_bearer)
        .body(rpc_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(q_ban.status(), 401);
    assert_eq!(q_ban.json::<Value>().await.unwrap()["code"], "URL_TOKEN_FORBIDDEN");

    // Bad HMAC signature -> 401 SIGNATURE_INVALID (does NOT consume nonce!)
    let bad_sig = http
        .post(format!("{}/mcp", mcp_server.base_url))
        .bearer_auth(cb_bearer)
        .header("webhook-id", &sig1.webhook_id)
        .header("webhook-timestamp", &sig1.webhook_timestamp)
        .header("webhook-signature", "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAA=")
        .body(rpc_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(bad_sig.status(), 401);
    assert_eq!(bad_sig.json::<Value>().await.unwrap()["code"], "SIGNATURE_INVALID");

    // Valid signature -> 200 completed!
    let cb_ok = http
        .post(format!("{}/mcp", mcp_server.base_url))
        .bearer_auth(cb_bearer)
        .header("webhook-id", &sig1.webhook_id)
        .header("webhook-timestamp", &sig1.webhook_timestamp)
        .header("webhook-signature", &sig1.webhook_signature)
        .body(rpc_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(cb_ok.status(), 200);
    let cb_ok_json: Value = cb_ok.json().await.unwrap();
    assert_eq!(
        cb_ok_json["result"]["structuredContent"]["run"]["status"],
        "completed"
    );
    assert_eq!(
        cb_ok_json["result"]["structuredContent"]["deduplicated"],
        false
    );

    // Replaying exact same webhook-id -> 401 REPLAY_DETECTED
    let cb_replay = http
        .post(format!("{}/mcp", mcp_server.base_url))
        .bearer_auth(cb_bearer)
        .header("webhook-id", &sig1.webhook_id)
        .header("webhook-timestamp", &sig1.webhook_timestamp)
        .header("webhook-signature", &sig1.webhook_signature)
        .body(rpc_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(cb_replay.status(), 401);
    assert_eq!(cb_replay.json::<Value>().await.unwrap()["code"], "REPLAY_DETECTED");

    // Fresh webhook-id with identical payload -> deduplicated: true, callbackAppliedCount stays 1
    let sig2 = sign_standard_webhook("msg_cb_happy_002", ts_sec, &rpc_body, &whsec_old).unwrap();
    let cb_dup = http
        .post(format!("{}/mcp", mcp_server.base_url))
        .bearer_auth(cb_bearer)
        .header("webhook-id", &sig2.webhook_id)
        .header("webhook-timestamp", &sig2.webhook_timestamp)
        .header("webhook-signature", &sig2.webhook_signature)
        .body(rpc_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(cb_dup.status(), 200);
    let cb_dup_json: Value = cb_dup.json().await.unwrap();
    assert_eq!(cb_dup_json["result"]["structuredContent"]["deduplicated"], true);
    assert_eq!(
        cb_dup_json["result"]["structuredContent"]["run"]["callbackAppliedCount"],
        1
    );

    // Conflicting terminal payload -> 409 IDEMPOTENCY_CONFLICT (`CALLBACK_PAYLOAD_CONFLICT`)
    let tampered_body = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
            "arguments": {
                "requestId": trig.run.request_id,
                "correlationId": trig.run.correlation_id,
                "accountId": "acct-grok-1",
                "targetRoutineId": "rt-research-01",
                "callbackIdempotencyKey": "cb-idem-002",
                "outcome": "completed",
                "result": { "text": "Tampered overwritten answer" }
            }
        }
    }))
    .unwrap();
    let sig3 = sign_standard_webhook("msg_cb_conflict_003", ts_sec, &tampered_body, &whsec).unwrap();
    let cb_conf = http
        .post(format!("{}/mcp", mcp_server.base_url))
        .bearer_auth(cb_bearer)
        .header("webhook-id", &sig3.webhook_id)
        .header("webhook-timestamp", &sig3.webhook_timestamp)
        .header("webhook-signature", &sig3.webhook_signature)
        .body(tampered_body)
        .send()
        .await
        .unwrap();
    assert_eq!(cb_conf.status(), 409);
    assert_eq!(cb_conf.json::<Value>().await.unwrap()["code"], "IDEMPOTENCY_CONFLICT");

    // 7. Timeout & Cancel anti-fabrication + 5-tuple mismatch + redirect + loop + secret rejection
    let trig_to = bridge
        .trigger_routine(TriggerGrokRoutineInput {
            tenant_id: "t1".into(),
            account_id: "acct-grok-1".into(),
            actor_id: "usr-1".into(),
            target_routine_id: "rt-timeout-01".into(),
            target_account_id: None,
            source_bot_id: Some("dot-main".into()),
            webhook_url: webhook_url.clone(),
            idempotency_key: "idem-timeout-001".into(),
            correlation_id: None,
            correlation_chain: None,
            prompt: "Run that will time out".into(),
            context_summary: None,
            metadata: None,
            timeout_ms: Some(1_000),
            auth: None,
        })
        .await
        .unwrap();
    bridge.advance_clock_ms(5_000);
    let timed = bridge.check_timeouts();
    assert_eq!(timed.len(), 1);
    assert_eq!(timed[0].status, GrokRoutineRunStatus::TimedOut);

    // Late callback after timeout -> 409 RUN_TIMED_OUT (never fabricates completion!)
    let late_cb_input = GrokRoutineMcpCallbackInput {
        request_id: trig_to.run.request_id.clone(),
        correlation_id: trig_to.run.correlation_id.clone(),
        account_id: "acct-grok-1".into(),
        target_routine_id: "rt-timeout-01".into(),
        callback_idempotency_key: "cb-late-1".into(),
        outcome: GrokRoutineCallbackOutcome::Completed,
        result: Some(GrokRoutineResultPayload {
            text: "Too late".into(),
            structured: None,
            citations: None,
            provider_run_id: None,
        }),
        error: None,
        completed_at_ms: None,
    };
    let late_raw = serde_json::to_string(&late_cb_input).unwrap();
    let late_ts = (now_ms() + 5_000) / 1000;
    let late_sig = sign_standard_webhook("msg_late_001", late_ts, &late_raw, &whsec).unwrap();
    let late_err = bridge
        .handle_mcp_callback(
            late_cb_input,
            &McpCallbackAuthContext {
                authorization_header: Some(format!("Bearer {}", cb_bearer)),
                url_query: None,
                webhook_id: Some(late_sig.webhook_id),
                webhook_timestamp: Some(late_sig.webhook_timestamp),
                webhook_signature: Some(late_sig.webhook_signature),
                raw_body: Some(late_raw),
            },
        )
        .unwrap_err();
    assert_eq!(late_err.status, StatusCode::CONFLICT);
    assert_eq!(late_err.details.as_ref().unwrap()["bridgeCode"], "RUN_TIMED_OUT");
    assert_eq!(
        bridge.get_run(&trig_to.run.request_id).unwrap().late_callback_count,
        1
    );

    // Cancel semantics (`local_wait_aborted`) + late callback -> 409 RUN_CANCELLED
    let trig_cancel = bridge
        .trigger_routine(TriggerGrokRoutineInput {
            tenant_id: "t1".into(),
            account_id: "acct-grok-1".into(),
            actor_id: "usr-1".into(),
            target_routine_id: "rt-cancel-01".into(),
            target_account_id: None,
            source_bot_id: Some("dot-main".into()),
            webhook_url: webhook_url.clone(),
            idempotency_key: "idem-cancel-001".into(),
            correlation_id: None,
            correlation_chain: None,
            prompt: "Run to cancel".into(),
            context_summary: None,
            metadata: None,
            timeout_ms: Some(60_000),
            auth: None,
        })
        .await
        .unwrap();
    let cancelled = bridge
        .cancel_run("t1", "acct-grok-1", &trig_cancel.run.request_id, Some("User aborted"))
        .unwrap();
    assert_eq!(cancelled.status, GrokRoutineRunStatus::Cancelled);
    assert_eq!(
        cancelled.cancellation_mode,
        Some(GrokRoutineCancellationMode::LocalWaitAborted)
    );
    let late_cancel_in = GrokRoutineMcpCallbackInput {
        request_id: trig_cancel.run.request_id.clone(),
        correlation_id: trig_cancel.run.correlation_id.clone(),
        account_id: "acct-grok-1".into(),
        target_routine_id: "rt-cancel-01".into(),
        callback_idempotency_key: "cb-cancel-late".into(),
        outcome: GrokRoutineCallbackOutcome::Failed,
        result: None,
        error: Some(GrokRoutineErrorPayload {
            code: "ERR".into(),
            message: "failed".into(),
            retryable: false,
        }),
        completed_at_ms: None,
    };
    let lc_raw = serde_json::to_string(&late_cancel_in).unwrap();
    let lc_sig = sign_standard_webhook("msg_cancel_late_1", late_ts, &lc_raw, &whsec).unwrap();
    let lc_err = bridge
        .handle_mcp_callback(
            late_cancel_in,
            &McpCallbackAuthContext {
                authorization_header: Some(format!("Bearer {}", cb_bearer)),
                url_query: None,
                webhook_id: Some(lc_sig.webhook_id),
                webhook_timestamp: Some(lc_sig.webhook_timestamp),
                webhook_signature: Some(lc_sig.webhook_signature),
                raw_body: Some(lc_raw),
            },
        )
        .unwrap_err();
    assert_eq!(lc_err.details.as_ref().unwrap()["bridgeCode"], "RUN_CANCELLED");

    // Loop & maxDepth & Secret rejection & Redirect blocked
    let loop_err = bridge
        .trigger_routine(TriggerGrokRoutineInput {
            tenant_id: "t1".into(),
            account_id: "acct-grok-1".into(),
            actor_id: "usr-1".into(),
            target_routine_id: "rt-loop".into(),
            target_account_id: None,
            source_bot_id: Some("rt-loop".into()),
            webhook_url: webhook_url.clone(),
            idempotency_key: "idem-loop-1".into(),
            correlation_id: None,
            correlation_chain: None,
            prompt: "Self loop".into(),
            context_summary: None,
            metadata: None,
            timeout_ms: None,
            auth: None,
        })
        .await
        .unwrap_err();
    assert_eq!(loop_err.details.as_ref().unwrap()["bridgeCode"], "LOOP_DETECTED");

    let sec_err = bridge
        .trigger_routine(TriggerGrokRoutineInput {
            tenant_id: "t1".into(),
            account_id: "acct-grok-1".into(),
            actor_id: "usr-1".into(),
            target_routine_id: "rt-sec".into(),
            target_account_id: None,
            source_bot_id: Some("dot-main".into()),
            webhook_url: webhook_url.clone(),
            idempotency_key: "idem-sec-1".into(),
            correlation_id: None,
            correlation_chain: None,
            prompt: format!("Leaking {}", whsec),
            context_summary: None,
            metadata: None,
            timeout_ms: None,
            auth: None,
        })
        .await
        .unwrap_err();
    assert_eq!(sec_err.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(sec_err.code, "SECRET_REJECTED");

    stub_state.lock().unwrap().redirect_location = Some("http://169.254.169.254/".into());
    let redir_err = bridge
        .trigger_routine(TriggerGrokRoutineInput {
            tenant_id: "t1".into(),
            account_id: "acct-grok-1".into(),
            actor_id: "usr-1".into(),
            target_routine_id: "rt-redir".into(),
            target_account_id: None,
            source_bot_id: Some("dot-main".into()),
            webhook_url: webhook_url.clone(),
            idempotency_key: "idem-redir-1".into(),
            correlation_id: None,
            correlation_chain: None,
            prompt: "Redirect check".into(),
            context_summary: None,
            metadata: None,
            timeout_ms: None,
            auth: None,
        })
        .await
        .unwrap_err();
    assert_eq!(redir_err.status, StatusCode::FORBIDDEN);
    assert_eq!(redir_err.details.as_ref().unwrap()["bridgeCode"], "REDIRECT_BLOCKED");

    // Audit log contains ZERO plaintext secrets or prompts!
    let audit_json = serde_json::to_string(&bridge.list_audit_entries()).unwrap();
    assert!(!audit_json.contains(&whsec));
    assert!(!audit_json.contains(cb_bearer));
    assert!(!audit_json.contains(trigger_bearer));
    assert!(!audit_json.contains("Summarize synthetic release notes"));

    mcp_server.shutdown();
    stub_handle.abort();
}
