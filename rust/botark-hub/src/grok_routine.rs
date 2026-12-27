//! Grok Official Routine Triggers Webhook POST & Official MCP Callback Bridge
//! (`RHEA-669`, strictly aligned with `docs/architecture/rhea-662-grok-routine-mcp-contract.md`
//! and `src/main/hubPrototype/grokRoutineBridge.ts`).
//!
//! Honest boundaries & security invariants:
//! - HTTP `200` / `202` on Routine Trigger Webhook `POST` strictly models `accepted`
//!   (`awaiting_mcp_callback = true`) and NEVER fabricates completion.
//! - Default `allow_live_external_requests = false` prevents accidental outbound calls to
//!   real Grok domains without explicit user authorization.
//! - Standard Webhooks HMAC-SHA256 (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<b64>`)
//!   with `whsec_` key derivation, multi-signature key rotation, constant-time comparison
//!   (`subtle::ConstantTimeEq`), ±300s replay window, and post-auth nonce consumption.
//! - Streamable HTTP MCP callback server (`botark_grok_routine_callback`) binds loopback ONLY
//!   (`127.0.0.1` / `::1`; non-loopback rejected with `403 TLS_REQUIRED`), enforces 5-tuple
//!   binding (`requestId`, `tenantId`, `accountId`, `targetRoutineId`, `correlationId`),
//!   idempotency dedup / conflict `409`, timeout/cancellation anti-fabrication `409`, rate limits
//!   `429`, secret rejection `422`, and zero-plaintext audit logging.

use crate::crypto::{generate_uuid_v7, now_ms, sha256_hex};
use crate::error::{HubError, HubResult};
use crate::security::{
    assert_no_secrets, assert_no_url_query_token, classify_ip_address, is_loopback_host,
    is_valid_idempotency_key, redact_secrets_in_text, IpClass, RateLimiter, ReplayGuard,
};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use base64::engine::general_purpose::{STANDARD as BASE64_STD, URL_SAFE_NO_PAD};
use base64::Engine;
use hmac::{Hmac, Mac};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use url::Url;

type HmacSha256 = Hmac<Sha256>;

pub const GROK_ROUTINE_TRIGGER_SCHEMA_VERSION: &str = "grok-routine-trigger/v1";
pub const GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME: &str = "botark_grok_routine_callback";
pub const GROK_ROUTINE_MAX_WEBHOOK_BODY_BYTES: usize = 1_048_576; // 1 MiB
pub const GROK_ROUTINE_DEFAULT_MAX_DEPTH: u32 = 3;
pub const GROK_ROUTINE_DEFAULT_TIMEOUT_MS: i64 = 60_000;
pub const GROK_ROUTINE_DEFAULT_REPLAY_WINDOW_SEC: i64 = 300; // ±5 minutes
pub const GROK_ROUTINE_DEFAULT_OFFICIAL_HOSTS: &[&str] =
    &["api.grok.com", "grok.com", "hooks.grok.com"];

const EXTRA_FORBIDDEN_QUERY_PARAMS: &[&str] = &[
    "whsec",
    "webhook_secret",
    "signing_secret",
    "signature",
    "key",
    "apikey",
    "password",
    "passwd",
];

// ---------------------------------------------------------------------------
// Wire Types & Contract Enums (1:1 with RHEA-669 §7)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrokRoutineRunStatus {
    Accepted,
    Completed,
    Failed,
    TimedOut,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrokRoutineCallbackOutcome {
    Completed,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrokRoutineCancellationMode {
    LocalWaitAborted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum GrokRoutineBridgeReasonCode {
    Ok,
    InvalidInput,
    InvalidWebhookUrl,
    UrlUserinfoForbidden,
    UrlTokenForbidden,
    Unauthorized,
    WebhookAuthRejected,
    SignatureInvalid,
    ReplayDetected,
    HttpsRequired,
    SsrfBlocked,
    UnofficialWebhookHost,
    RedirectBlocked,
    LiveExternalCallDisabled,
    LoopDetected,
    MaxDepthExceeded,
    CrossTenantForbidden,
    AccountScopeForbidden,
    AccountMismatch,
    RoutineMismatch,
    CorrelationMismatch,
    RequestNotFound,
    TriggerIdempotencyConflict,
    CallbackPayloadConflict,
    RunTimedOut,
    RunCancelled,
    RunAlreadyTerminal,
    PayloadTooLarge,
    SecretRejected,
    RateLimited,
    UpstreamRateLimited,
    WebhookRejected,
}

impl GrokRoutineBridgeReasonCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Ok => "OK",
            Self::InvalidInput => "INVALID_INPUT",
            Self::InvalidWebhookUrl => "INVALID_WEBHOOK_URL",
            Self::UrlUserinfoForbidden => "URL_USERINFO_FORBIDDEN",
            Self::UrlTokenForbidden => "URL_TOKEN_FORBIDDEN",
            Self::Unauthorized => "UNAUTHORIZED",
            Self::WebhookAuthRejected => "WEBHOOK_AUTH_REJECTED",
            Self::SignatureInvalid => "SIGNATURE_INVALID",
            Self::ReplayDetected => "REPLAY_DETECTED",
            Self::HttpsRequired => "HTTPS_REQUIRED",
            Self::SsrfBlocked => "SSRF_BLOCKED",
            Self::UnofficialWebhookHost => "UNOFFICIAL_WEBHOOK_HOST",
            Self::RedirectBlocked => "REDIRECT_BLOCKED",
            Self::LiveExternalCallDisabled => "LIVE_EXTERNAL_CALL_DISABLED",
            Self::LoopDetected => "LOOP_DETECTED",
            Self::MaxDepthExceeded => "MAX_DEPTH_EXCEEDED",
            Self::CrossTenantForbidden => "CROSS_TENANT_FORBIDDEN",
            Self::AccountScopeForbidden => "ACCOUNT_SCOPE_FORBIDDEN",
            Self::AccountMismatch => "ACCOUNT_MISMATCH",
            Self::RoutineMismatch => "ROUTINE_MISMATCH",
            Self::CorrelationMismatch => "CORRELATION_MISMATCH",
            Self::RequestNotFound => "REQUEST_NOT_FOUND",
            Self::TriggerIdempotencyConflict => "TRIGGER_IDEMPOTENCY_CONFLICT",
            Self::CallbackPayloadConflict => "CALLBACK_PAYLOAD_CONFLICT",
            Self::RunTimedOut => "RUN_TIMED_OUT",
            Self::RunCancelled => "RUN_CANCELLED",
            Self::RunAlreadyTerminal => "RUN_ALREADY_TERMINAL",
            Self::PayloadTooLarge => "PAYLOAD_TOO_LARGE",
            Self::SecretRejected => "SECRET_REJECTED",
            Self::RateLimited => "RATE_LIMITED",
            Self::UpstreamRateLimited => "UPSTREAM_RATE_LIMITED",
            Self::WebhookRejected => "WEBHOOK_REJECTED",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrokRoutineResultPayload {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub structured: Option<BTreeMap<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub citations: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_run_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrokRoutineErrorPayload {
    pub code: String,
    pub message: String,
    #[serde(default)]
    pub retryable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrokRoutineMcpCallbackInput {
    pub request_id: String,
    pub correlation_id: String,
    pub account_id: String,
    pub target_routine_id: String,
    pub callback_idempotency_key: String,
    pub outcome: GrokRoutineCallbackOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<GrokRoutineResultPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<GrokRoutineErrorPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokRoutineWebhookWirePayload {
    pub schema_version: String,
    pub request_id: String,
    pub correlation_id: String,
    pub idempotency_key: String,
    pub routine_id: String,
    pub account_id: String,
    pub correlation_chain: Vec<String>,
    pub depth: u32,
    pub max_depth: u32,
    pub callback_tool: String,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<BTreeMap<String, Value>>,
    pub sent_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokRoutineRunView {
    pub request_id: String,
    pub correlation_id: String,
    pub idempotency_key: String,
    pub tenant_id: String,
    pub account_id: String,
    pub actor_id: String,
    pub target_account_id: String,
    pub target_routine_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_bot_id: Option<String>,
    pub status: GrokRoutineRunStatus,
    pub awaiting_mcp_callback: bool,
    pub webhook_http_status: u16,
    pub correlation_chain: Vec<String>,
    pub depth: u32,
    pub max_depth: u32,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancellation_mode: Option<GrokRoutineCancellationMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<GrokRoutineResultPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<GrokRoutineErrorPayload>,
    pub callback_applied_count: usize,
    pub late_callback_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokRoutineAuditEntry {
    pub audit_id: String,
    pub at_ms: i64,
    pub action: String,
    pub outcome: String,
    pub reason_code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_routine_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct TriggerGrokRoutineAuth {
    pub bearer_token: Option<String>,
    pub signing_secret: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TriggerGrokRoutineInput {
    pub tenant_id: String,
    pub account_id: String,
    pub actor_id: String,
    pub target_routine_id: String,
    pub target_account_id: Option<String>,
    pub source_bot_id: Option<String>,
    pub webhook_url: String,
    pub idempotency_key: String,
    pub correlation_id: Option<String>,
    pub correlation_chain: Option<Vec<String>>,
    pub prompt: String,
    pub context_summary: Option<String>,
    pub metadata: Option<BTreeMap<String, Value>>,
    pub timeout_ms: Option<i64>,
    pub auth: Option<TriggerGrokRoutineAuth>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerGrokRoutineResult {
    pub run: GrokRoutineRunView,
    pub deduplicated: bool,
    pub webhook_http_status: u16,
}

#[derive(Debug, Clone, Default)]
pub struct McpCallbackAuthContext {
    pub authorization_header: Option<String>,
    pub url_query: Option<String>,
    pub webhook_id: Option<String>,
    pub webhook_timestamp: Option<String>,
    pub webhook_signature: Option<String>,
    pub raw_body: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandleMcpCallbackResult {
    pub run: GrokRoutineRunView,
    pub deduplicated: bool,
}

#[derive(Debug, Clone)]
pub struct McpCallbackCredentialInput {
    pub token_id: String,
    pub tenant_id: String,
    pub bearer_token: String,
    pub allowed_account_ids: Option<Vec<String>>,
    pub allowed_routine_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
pub struct WebhookUrlPolicy {
    pub allow_loopback_stub: bool,
    pub allowed_official_hosts: Vec<String>,
}

impl Default for WebhookUrlPolicy {
    fn default() -> Self {
        Self {
            allow_loopback_stub: false,
            allowed_official_hosts: GROK_ROUTINE_DEFAULT_OFFICIAL_HOSTS
                .iter()
                .map(|s| s.to_string())
                .collect(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ValidatedWebhookUrl {
    pub normalized_url: String,
    pub hostname: String,
    pub is_loopback_stub: bool,
}

#[derive(Debug, Clone)]
pub struct StandardWebhookHeaders {
    pub webhook_id: String,
    pub webhook_timestamp: String,
    pub webhook_signature: String,
}

#[derive(Debug, Clone)]
pub struct GrokRoutineBridgeConfig {
    pub allow_loopback_stub: bool,
    pub allow_live_external_requests: bool,
    pub allowed_official_hosts: Vec<String>,
    pub max_depth: u32,
    pub default_timeout_ms: i64,
    pub max_webhook_body_bytes: usize,
    pub replay_window_sec: i64,
    pub require_callback_signature: bool,
    pub account_rate_limit_max: usize,
    pub account_rate_limit_window_ms: i64,
    pub target_rate_limit_max: usize,
    pub target_rate_limit_window_ms: i64,
    pub callback_rate_limit_max: usize,
    pub callback_rate_limit_window_ms: i64,
}

impl Default for GrokRoutineBridgeConfig {
    fn default() -> Self {
        Self {
            allow_loopback_stub: false,
            allow_live_external_requests: false,
            allowed_official_hosts: GROK_ROUTINE_DEFAULT_OFFICIAL_HOSTS
                .iter()
                .map(|s| s.to_string())
                .collect(),
            max_depth: GROK_ROUTINE_DEFAULT_MAX_DEPTH,
            default_timeout_ms: GROK_ROUTINE_DEFAULT_TIMEOUT_MS,
            max_webhook_body_bytes: GROK_ROUTINE_MAX_WEBHOOK_BODY_BYTES,
            replay_window_sec: GROK_ROUTINE_DEFAULT_REPLAY_WINDOW_SEC,
            require_callback_signature: false,
            account_rate_limit_max: 20,
            account_rate_limit_window_ms: 60_000,
            target_rate_limit_max: 10,
            target_rate_limit_window_ms: 60_000,
            callback_rate_limit_max: 60,
            callback_rate_limit_window_ms: 60_000,
        }
    }
}

// ---------------------------------------------------------------------------
// Standard Webhooks Signing, Verification & Constant-Time Helpers
// ---------------------------------------------------------------------------

fn webhook_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._:-]{8,128}$").expect("valid webhook_id regex"))
}

fn safe_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._:/-]{1,160}$").expect("valid safe_id regex"))
}

fn extra_secret_patterns() -> &'static [(&'static str, Regex)] {
    static PATS: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    PATS.get_or_init(|| {
        vec![
            (
                "whsec-signing-secret",
                Regex::new(r"\bwhsec_[A-Za-z0-9+/=_-]{12,}\b").unwrap(),
            ),
            (
                "xai-api-key",
                Regex::new(r"\bxai-[A-Za-z0-9_-]{12,}\b").unwrap(),
            ),
            (
                "bearer-token",
                Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{12,}").unwrap(),
            ),
            (
                "google-api-key",
                Regex::new(r"\bAIza[0-9A-Za-z_-]{20,}\b").unwrap(),
            ),
        ]
    })
}

fn constant_time_eq_str(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    bool::from(ab.ct_eq(bb))
}

pub fn constant_time_token_equal(presented_token: &str, expected_sha256_hex: &str) -> bool {
    let presented_hash = sha256_hex(presented_token);
    constant_time_eq_str(&presented_hash, expected_sha256_hex)
}

pub fn extract_bearer_token(authorization_header: Option<&str>) -> Option<String> {
    let trimmed = authorization_header?.trim();
    let rest = trimmed
        .strip_prefix("Bearer ")
        .or_else(|| trimmed.strip_prefix("bearer "))
        .or_else(|| {
            if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
                Some(&trimmed[7..])
            } else {
                None
            }
        })?;
    let tok = rest.trim();
    if tok.is_empty() || tok.contains(char::is_whitespace) {
        return None;
    }
    Some(tok.to_string())
}

/// Derives the raw HMAC key bytes per Standard Webhooks specification.
/// Supports `whsec_<base64>` (standard or url-safe) as well as raw >=16-byte UTF-8 secrets.
pub fn derive_standard_webhook_secret_key(secret: &str) -> HubResult<Vec<u8>> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return Err(HubError::with_details(
            "INVALID_INPUT",
            "Webhook signing secret must not be empty",
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "INVALID_INPUT" }),
        ));
    }
    if let Some(b64) = trimmed.strip_prefix("whsec_") {
        if b64.is_empty()
            || !b64
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'_' | b'-'))
        {
            return Err(HubError::with_details(
                "INVALID_INPUT",
                "Malformed whsec_ signing secret encoding",
                StatusCode::BAD_REQUEST,
                json!({ "bridgeCode": "INVALID_INPUT" }),
            ));
        }
        let decoded = BASE64_STD
            .decode(b64)
            .or_else(|_| URL_SAFE_NO_PAD.decode(b64.trim_end_matches('=')))
            .map_err(|_| {
                HubError::with_details(
                    "INVALID_INPUT",
                    "Malformed whsec_ base64 signing secret",
                    StatusCode::BAD_REQUEST,
                    json!({ "bridgeCode": "INVALID_INPUT" }),
                )
            })?;
        if decoded.len() < 16 {
            return Err(HubError::with_details(
                "INVALID_INPUT",
                "Derived whsec_ key must be at least 16 bytes",
                StatusCode::BAD_REQUEST,
                json!({ "bridgeCode": "INVALID_INPUT" }),
            ));
        }
        return Ok(decoded);
    }
    let raw = trimmed.as_bytes().to_vec();
    if raw.len() < 16 {
        return Err(HubError::with_details(
            "INVALID_INPUT",
            "Webhook signing secret must be at least 16 bytes",
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "INVALID_INPUT" }),
        ));
    }
    Ok(raw)
}

/// Signs a raw payload using Standard Webhooks HMAC-SHA256:
/// `{webhook-id}.{webhook-timestamp}.{rawBody}` -> `v1,<base64(hmac)>`.
pub fn sign_standard_webhook(
    webhook_id: &str,
    timestamp_sec: i64,
    raw_body: &str,
    secret: &str,
) -> HubResult<StandardWebhookHeaders> {
    if !webhook_id_re().is_match(webhook_id) {
        return Err(HubError::with_details(
            "INVALID_INPUT",
            "Invalid webhook-id format",
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "INVALID_INPUT" }),
        ));
    }
    if timestamp_sec <= 0 {
        return Err(HubError::with_details(
            "INVALID_INPUT",
            "Invalid webhook-timestamp",
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "INVALID_INPUT" }),
        ));
    }
    let key = derive_standard_webhook_secret_key(secret)?;
    let ts_str = timestamp_sec.to_string();
    let signing_input = format!("{}.{}.{}", webhook_id, ts_str, raw_body);
    let mut mac = HmacSha256::new_from_slice(&key)
        .map_err(|_| HubError::internal("HMAC initialization failed"))?;
    mac.update(signing_input.as_bytes());
    let sig_b64 = BASE64_STD.encode(mac.finalize().into_bytes());
    Ok(StandardWebhookHeaders {
        webhook_id: webhook_id.to_string(),
        webhook_timestamp: ts_str,
        webhook_signature: format!("v1,{}", sig_b64),
    })
}

/// Verifies Standard Webhooks HMAC-SHA256 signature, timestamp window, and replay nonce.
/// Consumes `webhook-id` in `replay_guard` ONLY after cryptographic verification succeeds.
#[allow(clippy::too_many_arguments)]
pub fn verify_standard_webhook_signature(
    webhook_id: Option<&str>,
    webhook_timestamp: Option<&str>,
    webhook_signature: Option<&str>,
    raw_body: &str,
    secrets: &[String],
    replay_guard: Option<&mut ReplayGuard>,
    replay_scope: &str,
    max_clock_skew_sec: i64,
    now_millis: i64,
) -> HubResult<()> {
    let wid = webhook_id.map(str::trim).unwrap_or("");
    let ts_raw = webhook_timestamp.map(str::trim).unwrap_or("");
    let sig_header = webhook_signature.map(str::trim).unwrap_or("");

    if !webhook_id_re().is_match(wid) {
        return Err(HubError::with_details(
            "REPLAY_DETECTED",
            "Missing or malformed webhook-id header",
            StatusCode::UNAUTHORIZED,
            json!({ "bridgeCode": "REPLAY_DETECTED" }),
        ));
    }
    if ts_raw.len() < 9 || ts_raw.len() > 12 || !ts_raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(HubError::with_details(
            "REPLAY_DETECTED",
            "Missing or malformed webhook-timestamp header",
            StatusCode::UNAUTHORIZED,
            json!({ "bridgeCode": "REPLAY_DETECTED" }),
        ));
    }
    let ts_sec: i64 = ts_raw.parse().map_err(|_| {
        HubError::with_details(
            "REPLAY_DETECTED",
            "Malformed webhook-timestamp integer",
            StatusCode::UNAUTHORIZED,
            json!({ "bridgeCode": "REPLAY_DETECTED" }),
        )
    })?;
    let now_sec = now_millis / 1000;
    if (now_sec - ts_sec).abs() > max_clock_skew_sec {
        return Err(HubError::with_details(
            "REPLAY_DETECTED",
            "Webhook timestamp is outside allowed ±5 minute window",
            StatusCode::UNAUTHORIZED,
            json!({ "bridgeCode": "REPLAY_DETECTED" }),
        ));
    }

    if sig_header.is_empty() {
        return Err(HubError::with_details(
            "SIGNATURE_INVALID",
            "Missing webhook-signature header",
            StatusCode::UNAUTHORIZED,
            json!({ "bridgeCode": "SIGNATURE_INVALID" }),
        ));
    }

    let candidates: Vec<&str> = sig_header
        .split_whitespace()
        .filter_map(|p| p.strip_prefix("v1,"))
        .filter(|b| b.len() >= 16)
        .collect();
    if candidates.is_empty() {
        return Err(HubError::with_details(
            "SIGNATURE_INVALID",
            "No valid v1 signature present in webhook-signature header",
            StatusCode::UNAUTHORIZED,
            json!({ "bridgeCode": "SIGNATURE_INVALID" }),
        ));
    }

    let signing_input = format!("{}.{}.{}", wid, ts_raw, raw_body);
    let mut matched = false;
    for secret in secrets {
        let key = derive_standard_webhook_secret_key(secret)?;
        let mut mac = HmacSha256::new_from_slice(&key)
            .map_err(|_| HubError::internal("HMAC initialization failed"))?;
        mac.update(signing_input.as_bytes());
        let expected_b64 = BASE64_STD.encode(mac.finalize().into_bytes());
        for cand in &candidates {
            if constant_time_eq_str(cand, &expected_b64) {
                matched = true;
                break;
            }
        }
        if matched {
            break;
        }
    }

    if !matched {
        return Err(HubError::with_details(
            "SIGNATURE_INVALID",
            "Webhook HMAC-SHA256 signature verification failed",
            StatusCode::UNAUTHORIZED,
            json!({ "bridgeCode": "SIGNATURE_INVALID" }),
        ));
    }

    if let Some(guard) = replay_guard {
        guard
            .verify_and_consume(replay_scope, ts_sec * 1000, wid, now_millis)
            .map_err(|e| {
                HubError::with_details(
                    "REPLAY_DETECTED",
                    e.message,
                    StatusCode::UNAUTHORIZED,
                    json!({ "bridgeCode": "REPLAY_DETECTED" }),
                )
            })?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// SSRF & Official Webhook URL Validator
// ---------------------------------------------------------------------------

fn check_forbidden_query_secrets(query: Option<&str>) -> HubResult<()> {
    assert_no_url_query_token(query).map_err(|e| {
        HubError::with_details(
            "URL_TOKEN_FORBIDDEN",
            e.message,
            StatusCode::UNAUTHORIZED,
            json!({ "bridgeCode": "URL_TOKEN_FORBIDDEN" }),
        )
    })?;
    if let Some(q) = query {
        for (k, _) in url::form_urlencoded::parse(q.as_bytes()) {
            let lower = k.trim().to_ascii_lowercase();
            if EXTRA_FORBIDDEN_QUERY_PARAMS.contains(&lower.as_str()) {
                return Err(HubError::with_details(
                    "URL_TOKEN_FORBIDDEN",
                    format!(
                        "Credentials in URL query parameter \"?{}=\" are forbidden; use Authorization header",
                        k
                    ),
                    StatusCode::UNAUTHORIZED,
                    json!({ "bridgeCode": "URL_TOKEN_FORBIDDEN" }),
                ));
            }
        }
    }
    Ok(())
}

pub fn validate_grok_webhook_url(
    raw_url: &str,
    policy: &WebhookUrlPolicy,
) -> HubResult<ValidatedWebhookUrl> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| {
        HubError::with_details(
            "INVALID_INPUT",
            "Webhook URL is malformed",
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "INVALID_WEBHOOK_URL" }),
        )
    })?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(HubError::with_details(
            "INVALID_INPUT",
            "Webhook URL must not contain userinfo credentials",
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "URL_USERINFO_FORBIDDEN" }),
        ));
    }
    if parsed.fragment().is_some() {
        return Err(HubError::with_details(
            "INVALID_INPUT",
            "Webhook URL must not contain URL fragments",
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "INVALID_WEBHOOK_URL" }),
        ));
    }

    check_forbidden_query_secrets(parsed.query())?;

    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err(HubError::with_details(
            "INVALID_INPUT",
            "Webhook URL must use HTTPS",
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "HTTPS_REQUIRED" }),
        ));
    }

    let raw_host = parsed.host_str().unwrap_or("").trim().to_ascii_lowercase();
    let host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    if host.is_empty() {
        return Err(HubError::with_details(
            "INVALID_INPUT",
            "Webhook URL is missing a valid hostname",
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "INVALID_WEBHOOK_URL" }),
        ));
    }

    // Block special internal / cloud-metadata hostnames regardless of mode
    if matches!(
        host,
        "localhost"
            | "metadata"
            | "metadata.goog"
            | "metadata.google.internal"
            | "instance-data"
            | "instance-data.ec2.internal"
    ) || host.ends_with(".internal")
        || host.ends_with(".local")
        || host.ends_with(".localhost")
    {
        return Err(HubError::with_details(
            "FORBIDDEN",
            "Webhook URL targeting internal, localhost, or cloud metadata hostnames is blocked",
            StatusCode::FORBIDDEN,
            json!({ "bridgeCode": "SSRF_BLOCKED" }),
        ));
    }

    let ip_part = host.split('%').next().unwrap_or("");
    if let Ok(ip) = ip_part.parse::<IpAddr>() {
        // Strict: IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1) is ALWAYS blocked
        if let IpAddr::V6(v6) = ip {
            let segs = v6.segments();
            if segs[0..5] == [0, 0, 0, 0, 0] && segs[5] == 0xffff {
                return Err(HubError::with_details(
                    "FORBIDDEN",
                    "Webhook URL targeting mapped IPv6 address is blocked",
                    StatusCode::FORBIDDEN,
                    json!({ "bridgeCode": "SSRF_BLOCKED" }),
                ));
            }
        }
        let is_exact_loopback = ip_part == "127.0.0.1" || ip_part == "::1" || ip_part == "0:0:0:0:0:0:0:1";
        if is_exact_loopback {
            if !policy.allow_loopback_stub {
                return Err(HubError::with_details(
                    "FORBIDDEN",
                    "Loopback webhook URL is blocked outside explicit synthetic test mode",
                    StatusCode::FORBIDDEN,
                    json!({ "bridgeCode": "SSRF_BLOCKED" }),
                ));
            }
            return Ok(ValidatedWebhookUrl {
                normalized_url: parsed.to_string(),
                hostname: host.to_string(),
                is_loopback_stub: true,
            });
        }
        let cls = classify_ip_address(ip_part);
        let bridge_code = if cls == IpClass::Public {
            "UNOFFICIAL_WEBHOOK_HOST"
        } else {
            "SSRF_BLOCKED"
        };
        return Err(HubError::with_details(
            "FORBIDDEN",
            if cls == IpClass::Public {
                "Webhook URL must use an official allowlisted hostname, not a raw IP address"
            } else {
                "Webhook URL targeting private, link-local, loopback, or cloud metadata IP is blocked"
            },
            StatusCode::FORBIDDEN,
            json!({ "bridgeCode": bridge_code }),
        ));
    }

    if parsed.scheme() != "https" {
        return Err(HubError::with_details(
            "FORBIDDEN",
            "Official Grok routine webhook URLs strictly require HTTPS",
            StatusCode::FORBIDDEN,
            json!({ "bridgeCode": "HTTPS_REQUIRED" }),
        ));
    }

    let allowed: HashSet<String> = policy
        .allowed_official_hosts
        .iter()
        .map(|h| h.trim().to_ascii_lowercase().trim_end_matches('.').to_string())
        .collect();
    if !allowed.contains(host) {
        return Err(HubError::with_details(
            "FORBIDDEN",
            "Webhook URL hostname is not in the official Grok domain allowlist",
            StatusCode::FORBIDDEN,
            json!({ "bridgeCode": "UNOFFICIAL_WEBHOOK_HOST" }),
        ));
    }

    Ok(ValidatedWebhookUrl {
        normalized_url: parsed.to_string(),
        hostname: host.to_string(),
        is_loopback_stub: false,
    })
}

// ---------------------------------------------------------------------------
// Canonical JSON, Secret Sanitization & RFC 3339 Formatting
// ---------------------------------------------------------------------------

fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
        }
        Value::Array(arr) => {
            let items: Vec<String> = arr.iter().map(canonical_json).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let pairs: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    let ks = serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string());
                    format!("{}:{}", ks, canonical_json(&map[k]))
                })
                .collect();
            format!("{{{}}}", pairs.join(","))
        }
    }
}

fn assert_no_extra_secrets(text: &str, known_secrets: &[String]) -> HubResult<()> {
    for (rule, re) in extra_secret_patterns() {
        if re.is_match(text) {
            return Err(HubError::with_details(
                "SECRET_REJECTED",
                format!("Blocked secret material ({})", rule),
                StatusCode::UNPROCESSABLE_ENTITY,
                json!({ "bridgeCode": "SECRET_REJECTED", "rule": rule }),
            ));
        }
    }
    for s in known_secrets {
        if s.len() >= 8 && text.contains(s.as_str()) {
            return Err(HubError::with_details(
                "SECRET_REJECTED",
                "Blocked bridge credential material from payload",
                StatusCode::UNPROCESSABLE_ENTITY,
                json!({ "bridgeCode": "SECRET_REJECTED", "rule": "known-bridge-secret" }),
            ));
        }
    }
    Ok(())
}

fn sanitize_safe_error_text(raw: &str, known_secrets: &[String]) -> String {
    let mut clean = redact_secrets_in_text(raw).0;
    for (rule, re) in extra_secret_patterns() {
        clean = re
            .replace_all(&clean, format!("[REDACTED:{}]", rule).as_str())
            .into_owned();
    }
    for s in known_secrets {
        if s.len() >= 8 && clean.contains(s.as_str()) {
            clean = clean.replace(s.as_str(), "[REDACTED:credential]");
        }
    }
    clean.chars().take(512).collect()
}

fn assert_safe_identifier(value: &str, field: &str) -> HubResult<String> {
    let trimmed = value.trim();
    if !safe_id_re().is_match(trimmed) {
        return Err(HubError::with_details(
            "INVALID_INPUT",
            format!("Invalid or missing {}", field),
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "INVALID_INPUT", "field": field }),
        ));
    }
    Ok(trimmed.to_string())
}

fn format_rfc3339_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    // Civil date from days since 1970-01-01 (Howard Hinnant algorithm)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, minute, second, millis
    )
}

// ---------------------------------------------------------------------------
// GrokRoutineBridge Core
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct InternalCredential {
    token_id: String,
    tenant_id: String,
    owner_account_id: Option<String>,
    token_sha256_hex: String,
    allowed_account_ids: Option<HashSet<String>>,
    allowed_routine_ids: Option<HashSet<String>>,
    signing_secrets: Vec<String>,
    revoked: bool,
}

#[derive(Debug, Clone)]
struct InternalRunRecord {
    view: GrokRoutineRunView,
    callback_idempotency_key: Option<String>,
    callback_payload_digest: Option<String>,
}

#[derive(Debug, Clone)]
struct TriggerIdempotencyRecord {
    fingerprint: String,
    request_id: String,
}

struct BridgeInner {
    account_limiter: RateLimiter,
    target_limiter: RateLimiter,
    callback_limiter: RateLimiter,
    replay_guard: ReplayGuard,
    credentials: Vec<InternalCredential>,
    callback_signing_secrets: Vec<String>,
    scoped_signing_secrets: HashMap<(String, String), Vec<String>>,
    known_secrets_for_redaction: Vec<String>,
    runs: HashMap<String, InternalRunRecord>,
    trigger_idempotency: HashMap<String, TriggerIdempotencyRecord>,
    audit_log: Vec<GrokRoutineAuditEntry>,
    clock_offset_ms: i64,
}

pub struct GrokRoutineBridge {
    pub(crate) hub: std::sync::OnceLock<std::sync::Weak<crate::hub_state::HubEngine>>,
    config: GrokRoutineBridgeConfig,
    inner: RwLock<BridgeInner>,
    http_client: reqwest::Client,
}

impl GrokRoutineBridge {
    pub fn new(config: GrokRoutineBridgeConfig) -> Arc<Self> {
        let http_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .expect("reqwest client build");

        let inner = BridgeInner {
            account_limiter: RateLimiter::new(
                config.account_rate_limit_max,
                config.account_rate_limit_window_ms,
            ),
            target_limiter: RateLimiter::new(
                config.target_rate_limit_max,
                config.target_rate_limit_window_ms,
            ),
            callback_limiter: RateLimiter::new(
                config.callback_rate_limit_max,
                config.callback_rate_limit_window_ms,
            ),
            replay_guard: ReplayGuard::new(config.replay_window_sec * 1000, 4096, &[]),
            credentials: Vec::new(),
            callback_signing_secrets: Vec::new(),
            scoped_signing_secrets: HashMap::new(),
            known_secrets_for_redaction: Vec::new(),
            runs: HashMap::new(),
            trigger_idempotency: HashMap::new(),
            audit_log: Vec::new(),
            clock_offset_ms: 0,
        };

        Arc::new(Self {
            config,
            hub: Default::default(),
            inner: RwLock::new(inner),
            http_client,
        })
    }

    fn current_ms(&self, inner: &BridgeInner) -> i64 {
        now_ms() + inner.clock_offset_ms
    }

    /// Test helper: advances logical clock by `delta_ms` without sleeping.
    pub fn advance_clock_ms(&self, delta_ms: i64) {
        self.inner.write().unwrap().clock_offset_ms += delta_ms;
    }

    pub fn register_callback_credential(&self, cred: McpCallbackCredentialInput) -> HubResult<()> {
        let token_id = assert_safe_identifier(&cred.token_id, "tokenId")?;
        let tenant_id = assert_safe_identifier(&cred.tenant_id, "tenantId")?;
        let tok = cred.bearer_token.trim();
        if tok.len() < 12 {
            return Err(HubError::with_details(
                "INVALID_INPUT",
                "Callback bearer token must be at least 12 characters",
                StatusCode::BAD_REQUEST,
                json!({ "bridgeCode": "INVALID_INPUT" }),
            ));
        }
        let tok_hash = sha256_hex(tok);
        let mut inner = self.inner.write().unwrap();
        if inner
            .credentials
            .iter()
            .any(|c| c.token_id == token_id || constant_time_eq_str(&c.token_sha256_hex, &tok_hash))
        {
            return Err(HubError::with_details(
                "FORBIDDEN",
                "Callback credential identifier or token is unavailable",
                StatusCode::FORBIDDEN,
                json!({ "bridgeCode": "FORBIDDEN" }),
            ));
        }
        if !inner
            .known_secrets_for_redaction
            .iter()
            .any(|s| s == tok)
        {
            inner.known_secrets_for_redaction.push(tok.to_string());
        }
        inner.credentials.push(InternalCredential {
            token_id,
            tenant_id,
            owner_account_id: None,
            token_sha256_hex: tok_hash,
            allowed_account_ids: cred
                .allowed_account_ids
                .map(|v| v.into_iter().collect()),
            allowed_routine_ids: cred
                .allowed_routine_ids
                .map(|v| v.into_iter().collect()),
            signing_secrets: Vec::new(),
            revoked: false,
        });
        Ok(())
    }

    /// Registers an account-owned callback credential with optional scoped HMAC signing secret.
    /// Rejects duplicate `tokenId` or bearer tokens with an opaque `403 FORBIDDEN` (no existence oracle)
    /// and binds `signing_secret` strictly to this credential + `(tenant_id, owner_account_id)` scope.
    pub fn register_callback_credential_owned(
        &self,
        cred: McpCallbackCredentialInput,
        owner_account_id: &str,
        signing_secret: Option<&str>,
    ) -> HubResult<()> {
        let token_id = assert_safe_identifier(&cred.token_id, "tokenId")?;
        let tenant_id = assert_safe_identifier(&cred.tenant_id, "tenantId")?;
        let owner_account = assert_safe_identifier(owner_account_id, "accountId")?;
        let tok = cred.bearer_token.trim();
        if tok.len() < 12 {
            return Err(HubError::with_details(
                "INVALID_INPUT",
                "Callback bearer token must be at least 12 characters",
                StatusCode::BAD_REQUEST,
                json!({ "bridgeCode": "INVALID_INPUT" }),
            ));
        }
        let validated_secret = match signing_secret.map(str::trim).filter(|s| !s.is_empty()) {
            Some(sec) => {
                let _ = derive_standard_webhook_secret_key(sec)?;
                Some(sec.to_string())
            }
            None => None,
        };

        let tok_hash = sha256_hex(tok);
        let mut inner = self.inner.write().unwrap();
        // Opaque 403 on any tokenId or bearer collision across/within accounts (no existence leak)
        if inner
            .credentials
            .iter()
            .any(|c| c.token_id == token_id || constant_time_eq_str(&c.token_sha256_hex, &tok_hash))
        {
            return Err(HubError::with_details(
                "FORBIDDEN",
                "Callback credential is unavailable or forbidden",
                StatusCode::FORBIDDEN,
                json!({ "bridgeCode": "FORBIDDEN" }),
            ));
        }
        if !inner
            .known_secrets_for_redaction
            .iter()
            .any(|s| s == tok)
        {
            inner.known_secrets_for_redaction.push(tok.to_string());
        }
        let mut cred_secrets = Vec::new();
        if let Some(sec) = validated_secret {
            if !inner
                .known_secrets_for_redaction
                .iter()
                .any(|s| s == &sec)
            {
                inner.known_secrets_for_redaction.push(sec.clone());
            }
            let scoped_entry = inner
                .scoped_signing_secrets
                .entry((tenant_id.clone(), owner_account.clone()))
                .or_default();
            if !scoped_entry.iter().any(|s| s == &sec) {
                scoped_entry.push(sec.clone());
            }
            cred_secrets.push(sec);
        }
        inner.credentials.push(InternalCredential {
            token_id,
            tenant_id,
            owner_account_id: Some(owner_account),
            token_sha256_hex: tok_hash,
            allowed_account_ids: cred
                .allowed_account_ids
                .map(|v| v.into_iter().collect()),
            allowed_routine_ids: cred
                .allowed_routine_ids
                .map(|v| v.into_iter().collect()),
            signing_secrets: cred_secrets,
            revoked: false,
        });
        Ok(())
    }

    pub(crate) fn revoke_account(&self, t: &str, account: &str) {
        let mut i = self.inner.write().unwrap();
        for c in &mut i.credentials {
            if c.tenant_id == t {
                if c.owner_account_id.as_deref() == Some(account) {
                    c.revoked = true;
                }
                if let Some(ids) = &mut c.allowed_account_ids {
                    ids.remove(account);
                }
            }
        }
        i.scoped_signing_secrets
            .retain(|(tenant, a), _| tenant != t || a != account);
        let now = self.current_ms(&i);
        for r in i.runs.values_mut().filter(|r| {
            r.view.tenant_id == t
                && r.view.account_id == account
                && r.view.status == GrokRoutineRunStatus::Accepted
        }) {
            Self::cancel_revoked_run(r, now);
        }
    }

    pub fn revoke_callback_credential(&self, token_id: &str) -> bool {
        let mut inner = self.inner.write().unwrap();
        let mut changed = false;
        for c in &mut inner.credentials {
            if c.token_id == token_id && !c.revoked {
                c.revoked = true;
                changed = true;
            }
        }
        changed
    }

    /// Revokes a callback credential ONLY if owned by `(tenant_id, account_id)`.
    /// Returns uniform opaque `403 FORBIDDEN` when missing or owned by another principal
    /// so callers cannot probe whether a `tokenId` exists in another account.
    pub fn revoke_callback_credential_owned(
        &self,
        tenant_id: &str,
        account_id: &str,
        token_id: &str,
    ) -> HubResult<bool> {
        let mut inner = self.inner.write().unwrap();
        let mut found_owned = false;
        for c in &mut inner.credentials {
            if c.token_id == token_id
                && c.tenant_id == tenant_id
                && c.owner_account_id.as_deref() == Some(account_id)
            {
                c.revoked = true;
                found_owned = true;
            }
        }
        if !found_owned {
            return Err(HubError::with_details(
                "FORBIDDEN",
                "Callback credential not found or not owned by this account",
                StatusCode::FORBIDDEN,
                json!({ "bridgeCode": "FORBIDDEN" }),
            ));
        }
        Ok(true)
    }

    /// Marks an accepted or concurrently committed run as revoked/cancelled and clears any cached
    /// completion payload so subsequent duplicate callbacks can never observe a fabricated completion.
    pub fn mark_run_revoked(&self, request_id: &str) {
        let mut inner = self.inner.write().unwrap();
        let now_millis = self.current_ms(&inner);
        if let Some(rec) = inner.runs.get_mut(request_id) {
            Self::cancel_revoked_run(rec, now_millis);
        }
    }

    fn cancel_revoked_run(rec: &mut InternalRunRecord, now_millis: i64) {
        rec.view.status = GrokRoutineRunStatus::Cancelled;
        rec.view.awaiting_mcp_callback = false;
        rec.view.completed_at_ms = None;
        rec.view.cancelled_at_ms = Some(now_millis);
        rec.view.updated_at_ms = now_millis;
        rec.view.cancellation_mode = Some(GrokRoutineCancellationMode::LocalWaitAborted);
        rec.view.cancel_reason = Some("COLLAB_PERMISSION_REVOKED".to_string());
        rec.view.result = None;
        rec.callback_idempotency_key = None;
        rec.callback_payload_digest = None;
    }

    pub fn add_callback_signing_secret(&self, secret: &str) -> HubResult<()> {
        let _ = derive_standard_webhook_secret_key(secret)?;
        let trimmed = secret.trim().to_string();
        let mut inner = self.inner.write().unwrap();
        if !inner
            .known_secrets_for_redaction
            .iter()
            .any(|s| s == &trimmed)
        {
            inner.known_secrets_for_redaction.push(trimmed.clone());
        }
        inner.callback_signing_secrets.push(trimmed);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn push_audit(
        inner: &mut BridgeInner,
        at_ms: i64,
        action: &str,
        outcome: &str,
        reason_code: GrokRoutineBridgeReasonCode,
        http_status: Option<u16>,
        tenant_id: Option<&str>,
        account_id: Option<&str>,
        target_account_id: Option<&str>,
        target_routine_id: Option<&str>,
        request_id: Option<&str>,
        correlation_id: Option<&str>,
        token_id: Option<&str>,
    ) {
        let audit_id = format!("graud_{}", generate_uuid_v7(at_ms));
        inner.audit_log.push(GrokRoutineAuditEntry {
            audit_id,
            at_ms,
            action: action.to_string(),
            outcome: outcome.to_string(),
            reason_code: reason_code.as_str().to_string(),
            http_status,
            tenant_id: tenant_id.map(String::from),
            account_id: account_id.map(String::from),
            target_account_id: target_account_id.map(String::from),
            target_routine_id: target_routine_id.map(String::from),
            request_id: request_id.map(String::from),
            correlation_id: correlation_id.map(String::from),
            token_id: token_id.map(String::from),
        });
    }

    fn evaluate_timeout_if_needed(rec: &mut InternalRunRecord, now_millis: i64) -> bool {
        if rec.view.status == GrokRoutineRunStatus::Accepted && now_millis >= rec.view.expires_at_ms
        {
            rec.view.status = GrokRoutineRunStatus::TimedOut;
            rec.view.awaiting_mcp_callback = false;
            rec.view.updated_at_ms = now_millis;
            return true;
        }
        false
    }

    pub fn check_timeouts(&self) -> Vec<GrokRoutineRunView> {
        let mut inner = self.inner.write().unwrap();
        let now_millis = self.current_ms(&inner);
        let mut timed_out = Vec::new();
        let mut audit_items = Vec::new();
        for rec in inner.runs.values_mut() {
            if Self::evaluate_timeout_if_needed(rec, now_millis) {
                timed_out.push(rec.view.clone());
                audit_items.push((
                    rec.view.tenant_id.clone(),
                    rec.view.account_id.clone(),
                    rec.view.target_account_id.clone(),
                    rec.view.target_routine_id.clone(),
                    rec.view.request_id.clone(),
                    rec.view.correlation_id.clone(),
                ));
            }
        }
        for (tid, aid, taid, trid, rid, cid) in audit_items {
            Self::push_audit(
                &mut inner,
                now_millis,
                "run.timed_out",
                "deny",
                GrokRoutineBridgeReasonCode::RunTimedOut,
                Some(408),
                Some(&tid),
                Some(&aid),
                Some(&taid),
                Some(&trid),
                Some(&rid),
                Some(&cid),
                None,
            );
        }
        timed_out
    }

    pub fn get_run(&self, request_id: &str) -> Option<GrokRoutineRunView> {
        let mut inner = self.inner.write().unwrap();
        let now_millis = self.current_ms(&inner);
        let rec = inner.runs.get_mut(request_id)?;
        Self::evaluate_timeout_if_needed(rec, now_millis);
        Some(rec.view.clone())
    }

    pub fn list_audit_entries(&self) -> Vec<GrokRoutineAuditEntry> {
        self.inner.read().unwrap().audit_log.clone()
    }

    pub fn cancel_run(
        &self,
        tenant_id: &str,
        account_id: &str,
        request_id: &str,
        reason: Option<&str>,
    ) -> HubResult<GrokRoutineRunView> {
        let mut inner = self.inner.write().unwrap();
        let now_millis = self.current_ms(&inner);
        let Some(rec) = inner.runs.get_mut(request_id) else {
            return Err(HubError::with_details(
                "NOT_FOUND",
                "Unknown Grok routine requestId",
                StatusCode::NOT_FOUND,
                json!({ "bridgeCode": "REQUEST_NOT_FOUND" }),
            ));
        };
        if rec.view.tenant_id != tenant_id {
            return Err(HubError::with_details(
                "FORBIDDEN",
                "Cannot cancel a routine run belonging to another tenant",
                StatusCode::FORBIDDEN,
                json!({ "bridgeCode": "CROSS_TENANT_FORBIDDEN" }),
            ));
        }
        if rec.view.account_id != account_id {
            return Err(HubError::with_details(
                "FORBIDDEN",
                "Cannot cancel a routine run belonging to another account",
                StatusCode::FORBIDDEN,
                json!({ "bridgeCode": "ACCOUNT_MISMATCH" }),
            ));
        }
        Self::evaluate_timeout_if_needed(rec, now_millis);
        if rec.view.status != GrokRoutineRunStatus::Accepted {
            return Err(HubError::with_details(
                "CONFLICT",
                format!("Routine run is already terminal ({:?})", rec.view.status),
                StatusCode::CONFLICT,
                json!({ "bridgeCode": "RUN_ALREADY_TERMINAL" }),
            ));
        }
        rec.view.status = GrokRoutineRunStatus::Cancelled;
        rec.view.awaiting_mcp_callback = false;
        rec.view.cancelled_at_ms = Some(now_millis);
        rec.view.updated_at_ms = now_millis;
        rec.view.cancellation_mode = Some(GrokRoutineCancellationMode::LocalWaitAborted);
        rec.view.cancel_reason = Some(
            reason
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Local wait aborted by caller")
                .chars()
                .take(256)
                .collect(),
        );
        let view = rec.view.clone();
        Self::push_audit(
            &mut inner,
            now_millis,
            "run.cancelled",
            "allow",
            GrokRoutineBridgeReasonCode::Ok,
            Some(200),
            Some(&view.tenant_id),
            Some(&view.account_id),
            Some(&view.target_account_id),
            Some(&view.target_routine_id),
            Some(&view.request_id),
            Some(&view.correlation_id),
            None,
        );
        Ok(view)
    }

    /// Phase 1 — Trigger a Grok Routine via Webhook POST.
    /// HTTP 200 / 202 strictly models `accepted` (awaiting async MCP callback).
    pub async fn trigger_routine(
        &self,
        input: TriggerGrokRoutineInput,
    ) -> HubResult<TriggerGrokRoutineResult> {
        let tenant_id = assert_safe_identifier(&input.tenant_id, "tenantId")?;
        let account_id = assert_safe_identifier(&input.account_id, "accountId")?;
        let actor_id = assert_safe_identifier(&input.actor_id, "actorId")?;
        let target_routine_id = assert_safe_identifier(&input.target_routine_id, "targetRoutineId")?;
        let target_account_id = match input.target_account_id.as_deref() {
            Some(s) if !s.trim().is_empty() => assert_safe_identifier(s, "targetAccountId")?,
            _ => account_id.clone(),
        };
        let source_bot_id = match input.source_bot_id.as_deref() {
            Some(s) if !s.trim().is_empty() => Some(assert_safe_identifier(s, "sourceBotId")?),
            _ => None,
        };

        if !is_valid_idempotency_key(&input.idempotency_key) {
            return Err(HubError::with_details(
                "INVALID_INPUT",
                "Invalid or missing idempotencyKey",
                StatusCode::BAD_REQUEST,
                json!({ "bridgeCode": "INVALID_INPUT" }),
            ));
        }
        if input.prompt.trim().is_empty() {
            return Err(HubError::with_details(
                "INVALID_INPUT",
                "Trigger prompt must be a non-empty string",
                StatusCode::BAD_REQUEST,
                json!({ "bridgeCode": "INVALID_INPUT" }),
            ));
        }

        let mut call_secrets = {
            let inner = self.inner.read().unwrap();
            inner.known_secrets_for_redaction.clone()
        };
        if let Some(ref auth) = input.auth {
            if let Some(ref b) = auth.bearer_token {
                call_secrets.push(b.clone());
            }
            if let Some(ref s) = auth.signing_secret {
                call_secrets.push(s.clone());
            }
        }

        // 1. Secret leak guard
        let meta_val = input
            .metadata
            .as_ref()
            .map(|m| Value::Object(m.iter().map(|(k, v)| (k.clone(), v.clone())).collect()));
        let secret_check = (|| -> HubResult<()> {
            assert_no_secrets(&input.prompt, meta_val.as_ref()).map_err(|e| {
                HubError::with_details(
                    "SECRET_REJECTED",
                    e.message,
                    StatusCode::UNPROCESSABLE_ENTITY,
                    json!({ "bridgeCode": "SECRET_REJECTED" }),
                )
            })?;
            assert_no_extra_secrets(&input.prompt, &call_secrets)?;
            if let Some(ref cs) = input.context_summary {
                assert_no_secrets(cs, None).map_err(|e| {
                    HubError::with_details(
                        "SECRET_REJECTED",
                        e.message,
                        StatusCode::UNPROCESSABLE_ENTITY,
                        json!({ "bridgeCode": "SECRET_REJECTED" }),
                    )
                })?;
                assert_no_extra_secrets(cs, &call_secrets)?;
            }
            if let Some(ref mv) = meta_val {
                assert_no_extra_secrets(&canonical_json(mv), &call_secrets)?;
            }
            Ok(())
        })();
        if let Err(err) = secret_check {
            let mut inner = self.inner.write().unwrap();
            let ts = self.current_ms(&inner);
            Self::push_audit(
                &mut inner,
                ts,
                "trigger.secret_blocked",
                "deny",
                GrokRoutineBridgeReasonCode::SecretRejected,
                Some(422),
                Some(&tenant_id),
                Some(&account_id),
                Some(&target_account_id),
                Some(&target_routine_id),
                None,
                None,
                None,
            );
            return Err(err);
        }

        // 2. SSRF & official domain allowlist validation
        let policy = WebhookUrlPolicy {
            allow_loopback_stub: self.config.allow_loopback_stub,
            allowed_official_hosts: self.config.allowed_official_hosts.clone(),
        };
        let validated_url = match validate_grok_webhook_url(&input.webhook_url, &policy) {
            Ok(v) => v,
            Err(err) => {
                let mut inner = self.inner.write().unwrap();
                let ts = self.current_ms(&inner);
                let rc = if err.code == "URL_TOKEN_FORBIDDEN" {
                    GrokRoutineBridgeReasonCode::UrlTokenForbidden
                } else {
                    GrokRoutineBridgeReasonCode::SsrfBlocked
                };
                Self::push_audit(
                    &mut inner,
                    ts,
                    "trigger.ssrf_blocked",
                    "deny",
                    rc,
                    Some(err.status.as_u16()),
                    Some(&tenant_id),
                    Some(&account_id),
                    Some(&target_account_id),
                    Some(&target_routine_id),
                    None,
                    None,
                    None,
                );
                return Err(err);
            }
        };

        // 3. Anti-loop & maxDepth enforcement via correlationChain
        let incoming_chain: Vec<String> = match &input.correlation_chain {
            Some(chain) => {
                let mut out = Vec::with_capacity(chain.len());
                for item in chain {
                    out.push(assert_safe_identifier(item, "correlationChain entry")?);
                }
                out
            }
            None => source_bot_id.clone().into_iter().collect(),
        };
        let target_node_key = format!("{}:{}", target_account_id, target_routine_id);
        let is_loop = source_bot_id
            .as_deref()
            .is_some_and(|s| s == target_routine_id || s == target_node_key)
            || incoming_chain
                .iter()
                .any(|n| n == &target_routine_id || n == &target_node_key);
        if is_loop {
            let mut inner = self.inner.write().unwrap();
            let ts = self.current_ms(&inner);
            Self::push_audit(
                &mut inner,
                ts,
                "trigger.loop_blocked",
                "deny",
                GrokRoutineBridgeReasonCode::LoopDetected,
                Some(403),
                Some(&tenant_id),
                Some(&account_id),
                Some(&target_account_id),
                Some(&target_routine_id),
                None,
                None,
                None,
            );
            return Err(HubError::with_details(
                "FORBIDDEN",
                "Blocked cyclic or self-referential Grok routine trigger in correlationChain",
                StatusCode::FORBIDDEN,
                json!({
                    "bridgeCode": "LOOP_DETECTED",
                    "targetRoutineId": target_routine_id
                }),
            ));
        }

        let mut next_chain = incoming_chain.clone();
        next_chain.push(target_node_key);
        let next_depth = next_chain.len() as u32;
        if next_depth > self.config.max_depth {
            let mut inner = self.inner.write().unwrap();
            let ts = self.current_ms(&inner);
            Self::push_audit(
                &mut inner,
                ts,
                "trigger.loop_blocked",
                "deny",
                GrokRoutineBridgeReasonCode::MaxDepthExceeded,
                Some(403),
                Some(&tenant_id),
                Some(&account_id),
                Some(&target_account_id),
                Some(&target_routine_id),
                None,
                None,
                None,
            );
            return Err(HubError::with_details(
                "FORBIDDEN",
                format!(
                    "Grok routine trigger depth {} exceeds maximum allowed depth {}",
                    next_depth, self.config.max_depth
                ),
                StatusCode::FORBIDDEN,
                json!({
                    "bridgeCode": "MAX_DEPTH_EXCEEDED",
                    "depth": next_depth,
                    "maxDepth": self.config.max_depth
                }),
            ));
        }

        // 4. Trigger idempotency check
        let idemp_scope_key = format!("{}::{}::{}", tenant_id, account_id, input.idempotency_key);
        let fingerprint = sha256_hex(&canonical_json(&json!({
            "targetRoutineId": target_routine_id,
            "targetAccountId": target_account_id,
            "webhookUrl": validated_url.normalized_url,
            "prompt": input.prompt,
            "contextSummary": input.context_summary,
            "metadata": meta_val,
            "explicitCorrelationId": input.correlation_id,
            "correlationChain": incoming_chain
        })));

        {
            let mut inner = self.inner.write().unwrap();
            let ts = self.current_ms(&inner);
            if let Some(existing_idemp) = inner.trigger_idempotency.get(&idemp_scope_key).cloned() {
                if !constant_time_eq_str(&existing_idemp.fingerprint, &fingerprint) {
                    Self::push_audit(
                        &mut inner,
                        ts,
                        "trigger.idempotency_conflict",
                        "deny",
                        GrokRoutineBridgeReasonCode::TriggerIdempotencyConflict,
                        Some(409),
                        Some(&tenant_id),
                        Some(&account_id),
                        Some(&target_account_id),
                        Some(&target_routine_id),
                        Some(&existing_idemp.request_id),
                        None,
                        None,
                    );
                    return Err(HubError::with_details(
                        "IDEMPOTENCY_CONFLICT",
                        "Idempotency key was already used with different trigger parameters",
                        StatusCode::CONFLICT,
                        json!({
                            "bridgeCode": "TRIGGER_IDEMPOTENCY_CONFLICT",
                            "existingRequestId": existing_idemp.request_id
                        }),
                    ));
                }
                if let Some(existing_run) = inner.runs.get_mut(&existing_idemp.request_id) {
                    Self::evaluate_timeout_if_needed(existing_run, ts);
                    let view = existing_run.view.clone();
                    Self::push_audit(
                        &mut inner,
                        ts,
                        "trigger.deduplicated",
                        "allow",
                        GrokRoutineBridgeReasonCode::Ok,
                        Some(view.webhook_http_status),
                        Some(&tenant_id),
                        Some(&account_id),
                        Some(&target_account_id),
                        Some(&target_routine_id),
                        Some(&view.request_id),
                        Some(&view.correlation_id),
                        None,
                    );
                    return Ok(TriggerGrokRoutineResult {
                        webhook_http_status: view.webhook_http_status,
                        run: view,
                        deduplicated: true,
                    });
                }
            }

            // 5. Target bucket checked BEFORE account bucket so rejected target calls don't burn account quota
            let target_bucket = format!(
                "target:{}:{}:{}",
                tenant_id, target_account_id, target_routine_id
            );
            let account_bucket = format!("acct:{}:{}", tenant_id, account_id);
            let rate_res = inner
                .target_limiter
                .consume(&target_bucket, ts)
                .and_then(|_| inner.account_limiter.consume(&account_bucket, ts));
            if let Err(mut err) = rate_res {
                if let Some(Value::Object(ref mut d)) = err.details {
                    d.insert("bridgeCode".into(), json!("RATE_LIMITED"));
                }
                Self::push_audit(
                    &mut inner,
                    ts,
                    "trigger.rate_limited",
                    "deny",
                    GrokRoutineBridgeReasonCode::RateLimited,
                    Some(429),
                    Some(&tenant_id),
                    Some(&account_id),
                    Some(&target_account_id),
                    Some(&target_routine_id),
                    None,
                    None,
                    None,
                );
                return Err(err);
            }
        }

        // 6. Safety gate: default allow_live_external_requests = false forbids real live Grok calls
        if !validated_url.is_loopback_stub && !self.config.allow_live_external_requests {
            let mut inner = self.inner.write().unwrap();
            let ts = self.current_ms(&inner);
            Self::push_audit(
                &mut inner,
                ts,
                "trigger.rejected",
                "deny",
                GrokRoutineBridgeReasonCode::LiveExternalCallDisabled,
                Some(403),
                Some(&tenant_id),
                Some(&account_id),
                Some(&target_account_id),
                Some(&target_routine_id),
                None,
                None,
                None,
            );
            return Err(HubError::with_details(
                "FORBIDDEN",
                "Live external Grok routine calls are disabled without explicit real Grok authorization",
                StatusCode::FORBIDDEN,
                json!({ "bridgeCode": "LIVE_EXTERNAL_CALL_DISABLED" }),
            ));
        }

        // 7. Build Webhook wire payload & enforce <= 1 MiB body limit
        let now_millis = {
            let inner = self.inner.read().unwrap();
            self.current_ms(&inner)
        };
        let request_id = format!("grq_{}", generate_uuid_v7(now_millis));
        let correlation_id = match input.correlation_id.as_deref() {
            Some(c) if !c.trim().is_empty() => assert_safe_identifier(c, "correlationId")?,
            _ => format!("corr_{}", generate_uuid_v7(now_millis)),
        };

        let wire_payload = GrokRoutineWebhookWirePayload {
            schema_version: GROK_ROUTINE_TRIGGER_SCHEMA_VERSION.to_string(),
            request_id: request_id.clone(),
            correlation_id: correlation_id.clone(),
            idempotency_key: input.idempotency_key.clone(),
            routine_id: target_routine_id.clone(),
            account_id: target_account_id.clone(),
            correlation_chain: next_chain.clone(),
            depth: next_depth,
            max_depth: self.config.max_depth,
            callback_tool: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME.to_string(),
            prompt: input.prompt.clone(),
            context_summary: input.context_summary.clone(),
            metadata: input.metadata.clone(),
            sent_at: format_rfc3339_utc(now_millis),
        };
        let raw_body = serde_json::to_string(&wire_payload)
            .map_err(|_| HubError::internal("Failed to serialize webhook payload"))?;
        if raw_body.len() > self.config.max_webhook_body_bytes {
            let mut inner = self.inner.write().unwrap();
            let ts = self.current_ms(&inner);
            Self::push_audit(
                &mut inner,
                ts,
                "trigger.rejected",
                "deny",
                GrokRoutineBridgeReasonCode::PayloadTooLarge,
                Some(413),
                Some(&tenant_id),
                Some(&account_id),
                Some(&target_account_id),
                Some(&target_routine_id),
                Some(&request_id),
                Some(&correlation_id),
                None,
            );
            return Err(HubError::with_details(
                "INVALID_INPUT",
                format!(
                    "Webhook payload size ({} bytes) exceeds limit ({} bytes)",
                    raw_body.len(),
                    self.config.max_webhook_body_bytes
                ),
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({
                    "bridgeCode": "PAYLOAD_TOO_LARGE",
                    "bodyBytes": raw_body.len(),
                    "maxBytes": self.config.max_webhook_body_bytes
                }),
            ));
        }

        // 8. Assemble outbound headers + Standard Webhooks HMAC-SHA256
        let mut req_builder = self
            .http_client
            .post(&validated_url.normalized_url)
            .header(header::CONTENT_TYPE, "application/json")
            .header("idempotency-key", &input.idempotency_key)
            .header("x-botark-request-id", &request_id)
            .header("x-botark-correlation-id", &correlation_id);

        if let Some(ref auth) = input.auth {
            if let Some(ref bearer) = auth.bearer_token {
                req_builder = req_builder.bearer_auth(bearer);
            }
            if let Some(ref secret) = auth.signing_secret {
                let sig_headers = sign_standard_webhook(
                    &format!("msg_{}", generate_uuid_v7(now_millis)),
                    now_millis / 1000,
                    &raw_body,
                    secret,
                )?;
                req_builder = req_builder
                    .header("webhook-id", &sig_headers.webhook_id)
                    .header("webhook-timestamp", &sig_headers.webhook_timestamp)
                    .header("webhook-signature", &sig_headers.webhook_signature);
            }
        }

        // 9. Execute POST (redirect=none via client)
        let resp = req_builder.body(raw_body).send().await.map_err(|e| {
            let safe = sanitize_safe_error_text(&e.to_string(), &call_secrets);
            HubError::with_details(
                "CONFLICT",
                format!("Routine trigger webhook request failed: {}", safe),
                StatusCode::BAD_GATEWAY,
                json!({ "bridgeCode": "WEBHOOK_REJECTED" }),
            )
        })?;
        let status_u16 = resp.status().as_u16();
        let body_text = resp.text().await.unwrap_or_default();

        if (300..400).contains(&status_u16) {
            let mut inner = self.inner.write().unwrap();
            let ts = self.current_ms(&inner);
            Self::push_audit(
                &mut inner,
                ts,
                "trigger.ssrf_blocked",
                "deny",
                GrokRoutineBridgeReasonCode::RedirectBlocked,
                Some(403),
                Some(&tenant_id),
                Some(&account_id),
                Some(&target_account_id),
                Some(&target_routine_id),
                Some(&request_id),
                Some(&correlation_id),
                None,
            );
            return Err(HubError::with_details(
                "FORBIDDEN",
                "Webhook HTTP redirects are blocked for SSRF protection",
                StatusCode::FORBIDDEN,
                json!({ "bridgeCode": "REDIRECT_BLOCKED", "upstreamStatus": status_u16 }),
            ));
        }
        if status_u16 == 401 || status_u16 == 403 {
            let mut inner = self.inner.write().unwrap();
            let ts = self.current_ms(&inner);
            Self::push_audit(
                &mut inner,
                ts,
                "trigger.rejected",
                "deny",
                GrokRoutineBridgeReasonCode::WebhookAuthRejected,
                Some(401),
                Some(&tenant_id),
                Some(&account_id),
                Some(&target_account_id),
                Some(&target_routine_id),
                Some(&request_id),
                Some(&correlation_id),
                None,
            );
            return Err(HubError::with_details(
                "UNAUTHORIZED",
                format!(
                    "Routine trigger webhook rejected authorization (HTTP {})",
                    status_u16
                ),
                StatusCode::UNAUTHORIZED,
                json!({ "bridgeCode": "WEBHOOK_AUTH_REJECTED", "upstreamStatus": status_u16 }),
            ));
        }
        if status_u16 == 429 {
            let mut inner = self.inner.write().unwrap();
            let ts = self.current_ms(&inner);
            Self::push_audit(
                &mut inner,
                ts,
                "trigger.rate_limited",
                "deny",
                GrokRoutineBridgeReasonCode::UpstreamRateLimited,
                Some(429),
                Some(&tenant_id),
                Some(&account_id),
                Some(&target_account_id),
                Some(&target_routine_id),
                Some(&request_id),
                Some(&correlation_id),
                None,
            );
            return Err(HubError::with_details(
                "RATE_LIMITED",
                "Routine trigger webhook returned HTTP 429 rate limit",
                StatusCode::TOO_MANY_REQUESTS,
                json!({ "bridgeCode": "UPSTREAM_RATE_LIMITED", "upstreamStatus": 429 }),
            ));
        }
        if status_u16 != 200 && status_u16 != 202 {
            let sanitized = if body_text.is_empty() {
                String::new()
            } else {
                sanitize_safe_error_text(&body_text, &call_secrets)
            };
            let mapped = if status_u16 >= 500 {
                StatusCode::BAD_GATEWAY
            } else {
                StatusCode::from_u16(status_u16).unwrap_or(StatusCode::BAD_GATEWAY)
            };
            let mut inner = self.inner.write().unwrap();
            let ts = self.current_ms(&inner);
            Self::push_audit(
                &mut inner,
                ts,
                "trigger.rejected",
                "deny",
                GrokRoutineBridgeReasonCode::WebhookRejected,
                Some(mapped.as_u16()),
                Some(&tenant_id),
                Some(&account_id),
                Some(&target_account_id),
                Some(&target_routine_id),
                Some(&request_id),
                Some(&correlation_id),
                None,
            );
            return Err(HubError::with_details(
                "CONFLICT",
                if sanitized.is_empty() {
                    format!("Routine trigger webhook failed with HTTP {}", status_u16)
                } else {
                    format!(
                        "Routine trigger webhook failed with HTTP {}: {}",
                        status_u16, sanitized
                    )
                },
                mapped,
                json!({ "bridgeCode": "WEBHOOK_REJECTED", "upstreamStatus": status_u16 }),
            ));
        }

        // 10. HTTP 200 / 202 strictly models `accepted` (NEVER completed!)
        let timeout_ms = input
            .timeout_ms
            .unwrap_or(self.config.default_timeout_ms)
            .max(50);
        let mut inner = self.inner.write().unwrap();
        let accepted_at = self.current_ms(&inner);
        let view = GrokRoutineRunView {
            request_id: request_id.clone(),
            correlation_id: correlation_id.clone(),
            idempotency_key: input.idempotency_key.clone(),
            tenant_id: tenant_id.clone(),
            account_id: account_id.clone(),
            actor_id,
            target_account_id: target_account_id.clone(),
            target_routine_id: target_routine_id.clone(),
            source_bot_id,
            status: GrokRoutineRunStatus::Accepted,
            awaiting_mcp_callback: true,
            webhook_http_status: status_u16,
            correlation_chain: next_chain,
            depth: next_depth,
            max_depth: self.config.max_depth,
            created_at_ms: accepted_at,
            updated_at_ms: accepted_at,
            expires_at_ms: accepted_at + timeout_ms,
            completed_at_ms: None,
            cancelled_at_ms: None,
            cancellation_mode: None,
            cancel_reason: None,
            result: None,
            error: None,
            callback_applied_count: 0,
            late_callback_count: 0,
        };
        inner.runs.insert(
            request_id.clone(),
            InternalRunRecord {
                view: view.clone(),
                callback_idempotency_key: None,
                callback_payload_digest: None,
            },
        );
        inner.trigger_idempotency.insert(
            idemp_scope_key,
            TriggerIdempotencyRecord {
                fingerprint,
                request_id: request_id.clone(),
            },
        );
        Self::push_audit(
            &mut inner,
            accepted_at,
            "trigger.accepted",
            "allow",
            GrokRoutineBridgeReasonCode::Ok,
            Some(status_u16),
            Some(&tenant_id),
            Some(&account_id),
            Some(&target_account_id),
            Some(&target_routine_id),
            Some(&request_id),
            Some(&correlation_id),
            None,
        );

        Ok(TriggerGrokRoutineResult {
            run: view,
            deduplicated: false,
            webhook_http_status: status_u16,
        })
    }

    /// Phase 2 — Handle an asynchronous MCP callback (`botark_grok_routine_callback`).
    pub fn handle_mcp_callback(
        &self,
        input: GrokRoutineMcpCallbackInput,
        auth: &McpCallbackAuthContext,
    ) -> HubResult<HandleMcpCallbackResult> {
        // Acquire Hub before bridge, matching account revocation lock order.
        let hub = self
            .hub
            .get()
            .map(|weak| {
                weak.upgrade()
                    .ok_or_else(|| HubError::unauthorized("Hub unavailable"))
            })
            .transpose()?;
        let principals = hub.as_ref().map(|h| h.inner.read().unwrap());
        let mut inner = self.inner.write().unwrap();
        let now_millis = self.current_ms(&inner);

        // 1. Query credential prohibition (`401 URL_TOKEN_FORBIDDEN`)
        if let Err(err) = check_forbidden_query_secrets(auth.url_query.as_deref()) {
            Self::push_audit(
                &mut inner,
                now_millis,
                "callback.auth_failed",
                "deny",
                GrokRoutineBridgeReasonCode::UrlTokenForbidden,
                Some(401),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            );
            return Err(err);
        }

        // 2. Constant-time SHA-256 Bearer token authentication (`401 UNAUTHORIZED`)
        let Some(presented) = extract_bearer_token(auth.authorization_header.as_deref()) else {
            Self::push_audit(
                &mut inner,
                now_millis,
                "callback.auth_failed",
                "deny",
                GrokRoutineBridgeReasonCode::Unauthorized,
                Some(401),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            );
            return Err(HubError::with_details(
                "UNAUTHORIZED",
                "Missing or malformed Bearer authorization header",
                StatusCode::UNAUTHORIZED,
                json!({ "bridgeCode": "UNAUTHORIZED" }),
            ));
        };
        let mut matched_cred: Option<InternalCredential> = None;
        for c in &inner.credentials {
            if constant_time_token_equal(&presented, &c.token_sha256_hex) {
                matched_cred = Some(c.clone());
            }
        }
        let cred = match matched_cred {
            Some(c) if !c.revoked => c,
            other => {
                let tid = other.as_ref().map(|c| c.token_id.as_str());
                Self::push_audit(
                    &mut inner,
                    now_millis,
                    "callback.auth_failed",
                    "deny",
                    GrokRoutineBridgeReasonCode::Unauthorized,
                    Some(401),
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    tid,
                );
                return Err(HubError::with_details(
                    "UNAUTHORIZED",
                    "Callback Bearer token is invalid or revoked",
                    StatusCode::UNAUTHORIZED,
                    json!({ "bridgeCode": "UNAUTHORIZED" }),
                ));
            }
        };

        if let (Some(i), Some(account)) = (principals.as_ref(), cred.owner_account_id.as_ref()) {
            let user = i
                .users_state
                .users
                .iter()
                .find(|u| u.tenant_id == cred.tenant_id && &u.account_id == account)
                .ok_or_else(|| HubError::unauthorized("Unknown callback owner"))?;
            crate::hub_state::auth_governance::check_status(user, false)?;
        }
        // 3. Standard Webhooks HMAC signature & replay check (strictly scoped per credential / tenant+account)
        let scoped_secrets: Vec<String> = if !cred.signing_secrets.is_empty() {
            cred.signing_secrets.clone()
        } else if let Some(ref owner_acc) = cred.owner_account_id {
            inner
                .scoped_signing_secrets
                .get(&(cred.tenant_id.clone(), owner_acc.clone()))
                .cloned()
                .unwrap_or_default()
        } else {
            inner.callback_signing_secrets.clone()
        };
        let has_sig_headers = auth.webhook_id.is_some()
            || auth.webhook_timestamp.is_some()
            || auth.webhook_signature.is_some();
        if self.config.require_callback_signature || (has_sig_headers && !scoped_secrets.is_empty())
        {
            if scoped_secrets.is_empty() {
                Self::push_audit(
                    &mut inner,
                    now_millis,
                    "callback.signature_invalid",
                    "deny",
                    GrokRoutineBridgeReasonCode::SignatureInvalid,
                    Some(401),
                    Some(&cred.tenant_id),
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(&cred.token_id),
                );
                return Err(HubError::with_details(
                    "SIGNATURE_INVALID",
                    "Callback signing secret is not configured for this credential scope",
                    StatusCode::UNAUTHORIZED,
                    json!({ "bridgeCode": "SIGNATURE_INVALID" }),
                ));
            }
            let raw_body = auth.raw_body.clone().unwrap_or_else(|| {
                let v = serde_json::to_value(&input).unwrap_or(Value::Null);
                canonical_json(&v)
            });
            let scope = format!("mcp-cb:{}:{}", cred.tenant_id, cred.token_id);
            if let Err(err) = verify_standard_webhook_signature(
                auth.webhook_id.as_deref(),
                auth.webhook_timestamp.as_deref(),
                auth.webhook_signature.as_deref(),
                &raw_body,
                &scoped_secrets,
                Some(&mut inner.replay_guard),
                &scope,
                self.config.replay_window_sec,
                now_millis,
            ) {
                let is_replay = err.code == "REPLAY_DETECTED";
                Self::push_audit(
                    &mut inner,
                    now_millis,
                    if is_replay {
                        "callback.replay_blocked"
                    } else {
                        "callback.signature_invalid"
                    },
                    "deny",
                    if is_replay {
                        GrokRoutineBridgeReasonCode::ReplayDetected
                    } else {
                        GrokRoutineBridgeReasonCode::SignatureInvalid
                    },
                    Some(401),
                    Some(&cred.tenant_id),
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(&cred.token_id),
                );
                return Err(err);
            }
        }

        // 4. Callback rate limit
        let cb_bucket = format!("cb:{}:{}", cred.tenant_id, cred.token_id);
        if let Err(mut err) = inner.callback_limiter.consume(&cb_bucket, now_millis) {
            if let Some(Value::Object(ref mut d)) = err.details {
                d.insert("bridgeCode".into(), json!("RATE_LIMITED"));
            }
            Self::push_audit(
                &mut inner,
                now_millis,
                "callback.rate_limited",
                "deny",
                GrokRoutineBridgeReasonCode::RateLimited,
                Some(429),
                Some(&cred.tenant_id),
                None,
                None,
                None,
                None,
                None,
                Some(&cred.token_id),
            );
            return Err(err);
        }

        // 5. Field validation
        let request_id = assert_safe_identifier(&input.request_id, "requestId")?;
        let correlation_id = assert_safe_identifier(&input.correlation_id, "correlationId")?;
        let account_id = assert_safe_identifier(&input.account_id, "accountId")?;
        let target_routine_id = assert_safe_identifier(&input.target_routine_id, "targetRoutineId")?;
        if !is_valid_idempotency_key(&input.callback_idempotency_key) {
            return Err(HubError::with_details(
                "INVALID_INPUT",
                "Invalid or missing callbackIdempotencyKey",
                StatusCode::BAD_REQUEST,
                json!({ "bridgeCode": "INVALID_INPUT" }),
            ));
        }

        // 6. Secret scan on result / error payload (`422 SECRET_REJECTED`)
        let known = inner.known_secrets_for_redaction.clone();
        let scan_res = (|| -> HubResult<()> {
            if let Some(ref res) = input.result {
                let s_val = res.structured.as_ref().map(|m| {
                    Value::Object(m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                });
                assert_no_secrets(&res.text, s_val.as_ref()).map_err(|e| {
                    HubError::with_details(
                        "SECRET_REJECTED",
                        e.message,
                        StatusCode::UNPROCESSABLE_ENTITY,
                        json!({ "bridgeCode": "SECRET_REJECTED" }),
                    )
                })?;
                assert_no_extra_secrets(&res.text, &known)?;
                if let Some(ref sv) = s_val {
                    assert_no_extra_secrets(&canonical_json(sv), &known)?;
                }
            }
            if let Some(ref err_p) = input.error {
                assert_no_secrets(&err_p.message, None).map_err(|e| {
                    HubError::with_details(
                        "SECRET_REJECTED",
                        e.message,
                        StatusCode::UNPROCESSABLE_ENTITY,
                        json!({ "bridgeCode": "SECRET_REJECTED" }),
                    )
                })?;
                assert_no_extra_secrets(&err_p.message, &known)?;
            }
            Ok(())
        })();
        if let Err(err) = scan_res {
            Self::push_audit(
                &mut inner,
                now_millis,
                "callback.secret_blocked",
                "deny",
                GrokRoutineBridgeReasonCode::SecretRejected,
                Some(422),
                Some(&cred.tenant_id),
                Some(&account_id),
                None,
                Some(&target_routine_id),
                Some(&request_id),
                Some(&correlation_id),
                Some(&cred.token_id),
            );
            return Err(err);
        }

        // 7. Lookup run (`404 REQUEST_NOT_FOUND`)
        let Some(rec_snapshot) = inner.runs.get(&request_id).map(|r| r.view.clone()) else {
            Self::push_audit(
                &mut inner,
                now_millis,
                "callback.not_found",
                "deny",
                GrokRoutineBridgeReasonCode::RequestNotFound,
                Some(404),
                Some(&cred.tenant_id),
                Some(&account_id),
                None,
                Some(&target_routine_id),
                Some(&request_id),
                Some(&correlation_id),
                Some(&cred.token_id),
            );
            return Err(HubError::with_details(
                "NOT_FOUND",
                "Unknown Grok routine requestId",
                StatusCode::NOT_FOUND,
                json!({ "bridgeCode": "REQUEST_NOT_FOUND" }),
            ));
        };

        // 8. Five-tuple principal & correlation binding (`403`)
        let deny_403 = |inner: &mut BridgeInner,
                        rc: GrokRoutineBridgeReasonCode,
                        msg: &str|
         -> HubError {
            Self::push_audit(
                inner,
                now_millis,
                "callback.forbidden",
                "deny",
                rc,
                Some(403),
                Some(&cred.tenant_id),
                Some(&account_id),
                Some(&rec_snapshot.target_account_id),
                Some(&target_routine_id),
                Some(&request_id),
                Some(&correlation_id),
                Some(&cred.token_id),
            );
            HubError::with_details(
                "FORBIDDEN",
                msg,
                StatusCode::FORBIDDEN,
                json!({ "bridgeCode": rc.as_str() }),
            )
        };

        if rec_snapshot.tenant_id != cred.tenant_id {
            return Err(deny_403(
                &mut inner,
                GrokRoutineBridgeReasonCode::CrossTenantForbidden,
                "Callback token tenant does not match routine run tenant",
            ));
        }
        if let Some(ref allowed_accs) = cred.allowed_account_ids {
            if !allowed_accs.contains(&rec_snapshot.target_account_id) {
                return Err(deny_403(
                    &mut inner,
                    GrokRoutineBridgeReasonCode::AccountScopeForbidden,
                    "Callback token is not authorized for this account",
                ));
            }
        }
        if let Some(ref allowed_rts) = cred.allowed_routine_ids {
            if !allowed_rts.contains(&rec_snapshot.target_routine_id) {
                return Err(deny_403(
                    &mut inner,
                    GrokRoutineBridgeReasonCode::RoutineMismatch,
                    "Callback token is not authorized for this routine",
                ));
            }
        }
        if account_id != rec_snapshot.target_account_id {
            return Err(deny_403(
                &mut inner,
                GrokRoutineBridgeReasonCode::AccountMismatch,
                "Callback accountId does not match target routine account",
            ));
        }
        if target_routine_id != rec_snapshot.target_routine_id {
            return Err(deny_403(
                &mut inner,
                GrokRoutineBridgeReasonCode::RoutineMismatch,
                "Callback targetRoutineId does not match accepted routine",
            ));
        }
        if correlation_id != rec_snapshot.correlation_id {
            return Err(deny_403(
                &mut inner,
                GrokRoutineBridgeReasonCode::CorrelationMismatch,
                "Callback correlationId does not match accepted routine run",
            ));
        }

        // 9. Outcome payload validation
        let normalized_result = match input.outcome {
            GrokRoutineCallbackOutcome::Completed => {
                let res = input.result.ok_or_else(|| {
                    HubError::with_details(
                        "INVALID_INPUT",
                        "Completed callback requires non-empty result.text",
                        StatusCode::BAD_REQUEST,
                        json!({ "bridgeCode": "INVALID_INPUT" }),
                    )
                })?;
                if res.text.trim().is_empty() {
                    return Err(HubError::with_details(
                        "INVALID_INPUT",
                        "Completed callback requires non-empty result.text",
                        StatusCode::BAD_REQUEST,
                        json!({ "bridgeCode": "INVALID_INPUT" }),
                    ));
                }
                Some(res)
            }
            GrokRoutineCallbackOutcome::Failed => None,
        };
        let normalized_error = match input.outcome {
            GrokRoutineCallbackOutcome::Failed => {
                let err_p = input.error.ok_or_else(|| {
                    HubError::with_details(
                        "INVALID_INPUT",
                        "Failed callback requires non-empty error.code and error.message",
                        StatusCode::BAD_REQUEST,
                        json!({ "bridgeCode": "INVALID_INPUT" }),
                    )
                })?;
                if err_p.code.trim().is_empty() || err_p.message.trim().is_empty() {
                    return Err(HubError::with_details(
                        "INVALID_INPUT",
                        "Failed callback requires non-empty error.code and error.message",
                        StatusCode::BAD_REQUEST,
                        json!({ "bridgeCode": "INVALID_INPUT" }),
                    ));
                }
                Some(GrokRoutineErrorPayload {
                    code: err_p.code.trim().chars().take(80).collect(),
                    message: sanitize_safe_error_text(&err_p.message, &known),
                    retryable: err_p.retryable,
                })
            }
            GrokRoutineCallbackOutcome::Completed => None,
        };

        let callback_digest = sha256_hex(&canonical_json(&json!({
            "outcome": input.outcome,
            "result": normalized_result,
            "error": normalized_error
        })));

        // 10. Lazy timeout evaluation & state transition invariants
        let rec = inner.runs.get_mut(&request_id).unwrap();
        Self::evaluate_timeout_if_needed(rec, now_millis);

        if rec.view.status == GrokRoutineRunStatus::TimedOut {
            rec.view.late_callback_count += 1;
            rec.view.updated_at_ms = now_millis;
            let v = rec.view.clone();
            Self::push_audit(
                &mut inner,
                now_millis,
                "callback.late_rejected",
                "deny",
                GrokRoutineBridgeReasonCode::RunTimedOut,
                Some(409),
                Some(&v.tenant_id),
                Some(&v.account_id),
                Some(&v.target_account_id),
                Some(&v.target_routine_id),
                Some(&v.request_id),
                Some(&v.correlation_id),
                Some(&cred.token_id),
            );
            return Err(HubError::with_details(
                "CONFLICT",
                "Routine run already timed out; late MCP callback cannot fabricate completion",
                StatusCode::CONFLICT,
                json!({ "bridgeCode": "RUN_TIMED_OUT" }),
            ));
        }

        if rec.view.status == GrokRoutineRunStatus::Cancelled {
            rec.view.late_callback_count += 1;
            rec.view.updated_at_ms = now_millis;
            let v = rec.view.clone();
            Self::push_audit(
                &mut inner,
                now_millis,
                "callback.late_rejected",
                "deny",
                GrokRoutineBridgeReasonCode::RunCancelled,
                Some(409),
                Some(&v.tenant_id),
                Some(&v.account_id),
                Some(&v.target_account_id),
                Some(&v.target_routine_id),
                Some(&v.request_id),
                Some(&v.correlation_id),
                Some(&cred.token_id),
            );
            return Err(HubError::with_details(
                "CONFLICT",
                "Routine run was already cancelled; late MCP callback rejected",
                StatusCode::CONFLICT,
                json!({ "bridgeCode": "RUN_CANCELLED" }),
            ));
        }

        if matches!(
            rec.view.status,
            GrokRoutineRunStatus::Completed | GrokRoutineRunStatus::Failed
        ) {
            let same_digest = rec
                .callback_payload_digest
                .as_deref()
                .is_some_and(|d| constant_time_eq_str(d, &callback_digest));
            let v = rec.view.clone();
            if same_digest {
                Self::push_audit(
                    &mut inner,
                    now_millis,
                    "callback.deduplicated",
                    "allow",
                    GrokRoutineBridgeReasonCode::Ok,
                    Some(200),
                    Some(&v.tenant_id),
                    Some(&v.account_id),
                    Some(&v.target_account_id),
                    Some(&v.target_routine_id),
                    Some(&v.request_id),
                    Some(&v.correlation_id),
                    Some(&cred.token_id),
                );
                return Ok(HandleMcpCallbackResult {
                    run: v,
                    deduplicated: true,
                });
            }
            Self::push_audit(
                &mut inner,
                now_millis,
                "callback.conflict",
                "deny",
                GrokRoutineBridgeReasonCode::CallbackPayloadConflict,
                Some(409),
                Some(&v.tenant_id),
                Some(&v.account_id),
                Some(&v.target_account_id),
                Some(&v.target_routine_id),
                Some(&v.request_id),
                Some(&v.correlation_id),
                Some(&cred.token_id),
            );
            return Err(HubError::with_details(
                "IDEMPOTENCY_CONFLICT",
                "Routine run already terminated with a different callback payload",
                StatusCode::CONFLICT,
                json!({
                    "bridgeCode": "CALLBACK_PAYLOAD_CONFLICT",
                    "currentStatus": v.status
                }),
            ));
        }

        // 11. Commit terminal callback transition
        rec.view.status = match input.outcome {
            GrokRoutineCallbackOutcome::Completed => GrokRoutineRunStatus::Completed,
            GrokRoutineCallbackOutcome::Failed => GrokRoutineRunStatus::Failed,
        };
        rec.view.awaiting_mcp_callback = false;
        rec.view.completed_at_ms = Some(input.completed_at_ms.unwrap_or(now_millis));
        rec.view.updated_at_ms = now_millis;
        rec.callback_idempotency_key = Some(input.callback_idempotency_key);
        rec.callback_payload_digest = Some(callback_digest);
        rec.view.callback_applied_count += 1;
        rec.view.result = normalized_result;
        rec.view.error = normalized_error;
        let view = rec.view.clone();

        Self::push_audit(
            &mut inner,
            now_millis,
            if input.outcome == GrokRoutineCallbackOutcome::Completed {
                "callback.completed"
            } else {
                "callback.failed"
            },
            "allow",
            GrokRoutineBridgeReasonCode::Ok,
            Some(200),
            Some(&view.tenant_id),
            Some(&view.account_id),
            Some(&view.target_account_id),
            Some(&view.target_routine_id),
            Some(&view.request_id),
            Some(&view.correlation_id),
            Some(&cred.token_id),
        );

        Ok(HandleMcpCallbackResult {
            run: view,
            deduplicated: false,
        })
    }
}

// ---------------------------------------------------------------------------
// Loopback-Only Streamable HTTP MCP Callback Server (`127.0.0.1:0` / `[::1]`)
// ---------------------------------------------------------------------------

pub fn grok_routine_callback_mcp_tool_schema() -> Value {
    json!({
        "name": GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        "description": "Deliver the asynchronous completion result or structured failure for a previously accepted Grok Routine Trigger webhook request.",
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "required": [
                "requestId",
                "correlationId",
                "accountId",
                "targetRoutineId",
                "callbackIdempotencyKey",
                "outcome"
            ],
            "properties": {
                "requestId": { "type": "string", "minLength": 1, "maxLength": 160 },
                "correlationId": { "type": "string", "minLength": 1, "maxLength": 160 },
                "accountId": { "type": "string", "minLength": 1, "maxLength": 160 },
                "targetRoutineId": { "type": "string", "minLength": 1, "maxLength": 160 },
                "callbackIdempotencyKey": { "type": "string", "minLength": 1, "maxLength": 160 },
                "outcome": { "type": "string", "enum": ["completed", "failed"] },
                "result": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["text"],
                    "properties": {
                        "text": { "type": "string", "minLength": 1 },
                        "structured": { "type": "object" },
                        "citations": { "type": "array", "items": { "type": "string" } },
                        "providerRunId": { "type": "string", "maxLength": 160 }
                    }
                },
                "error": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["code", "message"],
                    "properties": {
                        "code": { "type": "string", "minLength": 1, "maxLength": 80 },
                        "message": { "type": "string", "minLength": 1, "maxLength": 1024 },
                        "retryable": { "type": "boolean" }
                    }
                },
                "completedAtMs": { "type": "number" }
            }
        }
    })
}

pub struct LoopbackMcpCallbackServerHandle {
    pub addr: SocketAddr,
    pub base_url: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl LoopbackMcpCallbackServerHandle {
    pub fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for LoopbackMcpCallbackServerHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Starts a loopback-only Streamable HTTP MCP callback server (`GET /healthz`, `POST /mcp`).
/// Rejects any non-loopback host (e.g. `0.0.0.0`) with `403 TLS_REQUIRED` (`SSRF_BLOCKED`).
pub async fn start_loopback_grok_mcp_callback_server(
    bridge: Arc<GrokRoutineBridge>,
    host: &str,
    port: u16,
) -> HubResult<LoopbackMcpCallbackServerHandle> {
    let clean_host = host.trim();
    if !is_loopback_host(clean_host) || clean_host.eq_ignore_ascii_case("localhost") {
        // Strict: only literal 127.0.0.1 or ::1 allowed
        return Err(HubError::with_details(
            "TLS_REQUIRED",
            format!(
                "Loopback MCP callback server refuses non-loopback host \"{}\"",
                clean_host
            ),
            StatusCode::FORBIDDEN,
            json!({ "bridgeCode": "SSRF_BLOCKED", "host": clean_host }),
        ));
    }

    let bind_addr = if clean_host == "::1" || clean_host == "[::1]" {
        format!("[::1]:{}", port)
    } else {
        format!("{}:{}", clean_host, port)
    };
    let listener = TcpListener::bind(&bind_addr)
        .await
        .map_err(|e| HubError::internal(format!("Failed to bind {}: {}", bind_addr, e)))?;
    let addr = listener
        .local_addr()
        .map_err(|e| HubError::internal(format!("Failed to inspect local_addr: {}", e)))?;

    let app = Router::new()
        .route("/healthz", get(handle_mcp_healthz))
        .route("/mcp", post(handle_mcp_rpc))
        .with_state(bridge);

    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
            })
            .await;
    });

    let base_url = if addr.is_ipv6() {
        format!("http://[{}]:{}", addr.ip(), addr.port())
    } else {
        format!("http://{}:{}", addr.ip(), addr.port())
    };
    Ok(LoopbackMcpCallbackServerHandle {
        addr,
        base_url,
        shutdown_tx: Some(tx),
    })
}

async fn handle_mcp_healthz() -> Response {
    let mut resp = (
        StatusCode::OK,
        serde_json::to_string(&json!({
            "ok": true,
            "service": "botark-grok-routine-mcp-callback",
            "mode": "loopback_synthetic"
        }))
        .unwrap(),
    )
        .into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    resp
}

async fn handle_mcp_rpc(
    State(bridge): State<Arc<GrokRoutineBridge>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(err) = check_forbidden_query_secrets(uri.query()) {
        return err.into_response();
    }
    if body.len() > bridge.config.max_webhook_body_bytes {
        return HubError::with_details(
            "INVALID_INPUT",
            "MCP request body exceeds 1 MiB limit",
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({ "bridgeCode": "PAYLOAD_TOO_LARGE" }),
        )
        .into_response();
    }

    let raw_body = match std::str::from_utf8(&body) {
        Ok(s) => s.to_string(),
        Err(_) => {
            return HubError::with_details(
                "INVALID_INPUT",
                "MCP request body must be valid UTF-8",
                StatusCode::BAD_REQUEST,
                json!({ "bridgeCode": "INVALID_INPUT" }),
            )
            .into_response();
        }
    };

    let rpc: Value = match serde_json::from_str(&raw_body) {
        Ok(v) => v,
        Err(_) => {
            return HubError::with_details(
                "INVALID_INPUT",
                "Malformed JSON-RPC 2.0 body",
                StatusCode::BAD_REQUEST,
                json!({ "bridgeCode": "INVALID_INPUT" }),
            )
            .into_response();
        }
    };

    let rpc_id = rpc.get("id").cloned().unwrap_or(Value::Null);
    let method = rpc.get("method").and_then(|v| v.as_str()).unwrap_or("");

    let hdr = |name: &str| -> Option<String> {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(String::from)
    };

    match method {
        "initialize" => json_rpc_ok(
            rpc_id,
            json!({
                "protocolVersion": "2025-03-26",
                "serverInfo": { "name": "botark-grok-routine-mcp", "version": "1.0.0" },
                "capabilities": { "tools": {} }
            }),
        ),
        "tools/list" => json_rpc_ok(
            rpc_id,
            json!({ "tools": [grok_routine_callback_mcp_tool_schema()] }),
        ),
        "tools/call" => {
            let params = rpc.get("params").cloned().unwrap_or(Value::Null);
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if tool_name != GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME {
                return HubError::with_details(
                    "NOT_FOUND",
                    format!("Unknown MCP tool: {}", tool_name),
                    StatusCode::NOT_FOUND,
                    json!({ "bridgeCode": "REQUEST_NOT_FOUND" }),
                )
                .into_response();
            }
            let args = params.get("arguments").cloned().unwrap_or(Value::Null);
            let parsed_input: GrokRoutineMcpCallbackInput = match serde_json::from_value(args) {
                Ok(i) => i,
                Err(e) => {
                    return HubError::with_details(
                        "INVALID_INPUT",
                        format!("Invalid callback arguments: {}", e),
                        StatusCode::BAD_REQUEST,
                        json!({ "bridgeCode": "INVALID_INPUT" }),
                    )
                    .into_response();
                }
            };
            let auth = McpCallbackAuthContext {
                authorization_header: hdr("authorization"),
                url_query: uri.query().map(String::from),
                webhook_id: hdr("webhook-id"),
                webhook_timestamp: hdr("webhook-timestamp"),
                webhook_signature: hdr("webhook-signature"),
                raw_body: Some(raw_body),
            };
            match bridge.handle_mcp_callback(parsed_input, &auth) {
                Ok(res) => json_rpc_ok(
                    rpc_id,
                    json!({
                        "content": [{
                            "type": "text",
                            "text": serde_json::to_string(&res).unwrap_or_default()
                        }],
                        "structuredContent": res
                    }),
                ),
                Err(err) => err.into_response(),
            }
        }
        _ => HubError::with_details(
            "INVALID_INPUT",
            format!("Unsupported MCP method: {}", method),
            StatusCode::BAD_REQUEST,
            json!({ "bridgeCode": "INVALID_INPUT" }),
        )
        .into_response(),
    }
}

fn json_rpc_ok(id: Value, result: Value) -> Response {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    });
    let mut resp = (StatusCode::OK, serde_json::to_string(&payload).unwrap()).into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    resp
}
