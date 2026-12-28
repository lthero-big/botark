//! Rust-First Native External Streamable HTTP MCP Server (`RHEA-700` / `RHEA-689` Phase C).
//!
//! Exposes standard `botark.friends.*` tools over Streamable HTTP JSON-RPC 2.0 at `/mcp/friends`,
//! reusing `HubEngine` authentication/revocation/replay, `DelegationEngine` + `RHEA-680`
//! `FriendCollabRun` / `FriendCollabThread` state machine, `RHEA-693` `LocalNodeCollabRelay`,
//! and the shared `delegation_guard_state` cross-channel anti-loop ledger.
//!
//! Security invariants (fail-closed):
//! - Protected endpoint: every request requires valid Bearer auth (scoped OAuth/Bearer token or
//!   active Hub device token) and inherits `BindPolicy`, pre-auth rate limit, and URL query token ban.
//! - Backing device revocation immediately revokes MCP access (`403 DEVICE_REVOKED`).
//! - Callers can NEVER spoof `callerRoute`, `tenantId`, `accountId`, or `humanApproved: true`.
//! - Outbound and inbound payloads pass `assert_no_secrets` (`403 SECRET_REJECTED`).
//! - Scope minimization via `allowedTools` and optional `allowedTargetRouteKeys`.

use crate::crypto::{now_ms, random_base64url, random_hex, sha256_hex};
use crate::delegation::{
    DelegateParallelInput, DelegationContextExcerpt, DelegationEngine, ParallelTargetInput,
    HARD_MAX_PARALLEL_CONCURRENCY,
};
use crate::error::{HubError, HubResult};
use crate::hub_state::HubEngine;
use crate::models::{BotRouteTuple, DelegationTraceHop, FriendCollabRun, RequestContext};
use crate::security::{assert_no_secrets, redact_secrets_in_text};
use axum::body::Bytes;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};
use subtle::ConstantTimeEq;

pub const FRIEND_MCP_MAX_BODY_BYTES: usize = 256 * 1024;
pub const FRIEND_MCP_PROTOCOL_VERSION: &str = "2025-03-26";
pub const FRIEND_MCP_SERVER_NAME: &str = "botark-friend-network";
pub const FRIEND_MCP_SERVER_VERSION: &str = "1.0.0";

pub const TOOL_DISCOVER: &str = "botark.friends.discover";
pub const TOOL_DELEGATE_PARALLEL: &str = "botark.friends.delegate_parallel";
pub const TOOL_GET_STATUS: &str = "botark.friends.get_status";
pub const TOOL_GET_BATCH_STATUS: &str = "botark.friends.get_batch_status";
pub const TOOL_CANCEL: &str = "botark.friends.cancel";
pub const TOOL_CANCEL_BATCH: &str = "botark.friends.cancel_batch";
pub const TOOL_CANCEL_TASK: &str = "botark.friends.cancel_task";

const SPOOF_FORBIDDEN_KEYS: &[&str] = &[
    "callerRoute",
    "caller_route",
    "tenantId",
    "tenant_id",
    "accountId",
    "account_id",
    "humanApproved",
    "human_approved",
    "verifiedHumanTurnTrigger",
    "verified_human_turn_trigger",
];

// ---------------------------------------------------------------------------
// Scoped OAuth / Bearer Principal & Token Registry
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct FriendMcpPrincipal {
    pub token_id: String,
    pub ctx: RequestContext,
    pub caller_route: BotRouteTuple,
    pub caller_display_name: Option<String>,
    pub default_source_conversation_id: Option<String>,
    pub allowed_tools: Option<HashSet<String>>,
    pub allowed_target_route_keys: Option<HashSet<String>>,
    pub expires_at_ms: Option<i64>,
    pub strict_bound_caller: bool,
}

#[derive(Debug, Clone)]
struct StoredFriendMcpToken {
    token_id: String,
    token_sha256_hex: String,
    principal: FriendMcpPrincipal,
    revoked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedFriendMcpTokenView {
    pub token_id: String,
    pub access_token: String,
    pub caller_route: BotRouteTuple,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_source_conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_target_route_keys: Option<Vec<String>>,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
}

#[derive(Default)]
pub struct FriendMcpTokenRegistry {
    tokens: RwLock<HashMap<String, StoredFriendMcpToken>>,
}

fn ct_eq_hex(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    ab.len() == bb.len() && bool::from(ab.ct_eq(bb))
}

impl FriendMcpTokenRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_token(
        &self,
        raw_bearer_token: &str,
        principal: FriendMcpPrincipal,
    ) -> HubResult<()> {
        let tok = raw_bearer_token.trim();
        if tok.len() < 12 {
            return Err(HubError::invalid_input(
                "MCP bearer token must be at least 12 characters",
            ));
        }
        if principal.caller_route.account_id != principal.ctx.account_id {
            return Err(HubError::forbidden(
                "callerRoute.accountId must match principal accountId",
            ));
        }
        let stored = StoredFriendMcpToken {
            token_id: principal.token_id.clone(),
            token_sha256_hex: sha256_hex(tok),
            principal,
            revoked: false,
        };
        self.tokens
            .write()
            .unwrap()
            .insert(stored.token_id.clone(), stored);
        Ok(())
    }

    pub fn issue_token(
        &self,
        ctx: RequestContext,
        caller_route: BotRouteTuple,
        caller_display_name: Option<String>,
        default_source_conversation_id: Option<String>,
        allowed_tools: Option<Vec<String>>,
        allowed_target_route_keys: Option<Vec<String>>,
        ttl_ms: Option<i64>,
    ) -> HubResult<IssuedFriendMcpTokenView> {
        if caller_route.account_id != ctx.account_id {
            return Err(HubError::forbidden(
                "callerRoute.accountId must match authenticated account",
            ));
        }
        let now = now_ms();
        let token_id = format!("fmcp_{}", random_hex(8));
        let raw_token = format!("bfmcp_{}", random_base64url(32));
        let expires_at_ms = ttl_ms.map(|ttl| now + ttl.clamp(60_000, 30 * 24 * 3600 * 1000));
        let principal = FriendMcpPrincipal {
            token_id: token_id.clone(),
            ctx,
            caller_route: caller_route.clone(),
            caller_display_name,
            default_source_conversation_id: default_source_conversation_id.clone(),
            allowed_tools: allowed_tools
                .as_ref()
                .map(|v| v.iter().cloned().collect()),
            allowed_target_route_keys: allowed_target_route_keys
                .as_ref()
                .map(|v| v.iter().cloned().collect()),
            expires_at_ms,
            strict_bound_caller: true,
        };
        self.register_token(&raw_token, principal)?;
        Ok(IssuedFriendMcpTokenView {
            token_id,
            access_token: raw_token,
            caller_route,
            default_source_conversation_id,
            allowed_tools,
            allowed_target_route_keys,
            created_at_ms: now,
            expires_at_ms,
        })
    }

    pub fn revoke_token(&self, token_id: &str) -> bool {
        let mut map = self.tokens.write().unwrap();
        if let Some(entry) = map.get_mut(token_id) {
            entry.revoked = true;
            return true;
        }
        false
    }

    pub(crate) fn revoke_actor(&self, t: &str, id: &str) {
        for entry in self.tokens.write().unwrap().values_mut() {
            let c = &entry.principal.ctx;
            if c.tenant_id == t && c.actor_id == id {
                entry.revoked = true;
            }
        }
    }

    pub fn revoke_token_owned(&self, ctx: &RequestContext, token_id: &str) -> HubResult<bool> {
        let mut map = self.tokens.write().unwrap();
        let Some(entry) = map.get_mut(token_id) else {
            return Err(HubError::not_found(format!(
                "MCP token not found: {}",
                token_id
            )));
        };
        if entry.principal.ctx.tenant_id != ctx.tenant_id
            || entry.principal.ctx.account_id != ctx.account_id
            || entry.principal.ctx.actor_id != ctx.actor_id
        {
            return Err(HubError::forbidden(
                "Cannot revoke an MCP token owned by another principal",
            ));
        }
        entry.revoked = true;
        Ok(true)
    }

    /// Attempts to authenticate a raw bearer token against registered scoped MCP tokens.
    /// Returns `Ok(None)` if no registered MCP token matched (allowing fallback to Hub device auth).
    pub fn authenticate_scoped_token(
        &self,
        raw_bearer: &str,
        now_millis: i64,
    ) -> HubResult<Option<FriendMcpPrincipal>> {
        let candidate_hash = sha256_hex(raw_bearer);
        let map = self.tokens.read().unwrap();
        let mut matched: Option<&StoredFriendMcpToken> = None;
        for entry in map.values() {
            if ct_eq_hex(&candidate_hash, &entry.token_sha256_hex) {
                matched = Some(entry);
            }
        }
        let Some(entry) = matched else {
            return Ok(None);
        };
        if entry.revoked {
            return Err(HubError::with_details(
                "TOKEN_REVOKED",
                format!("MCP token '{}' has been revoked", entry.token_id),
                StatusCode::FORBIDDEN,
                json!({ "tokenId": entry.token_id }),
            ));
        }
        if entry
            .principal
            .expires_at_ms
            .is_some_and(|exp| now_millis >= exp)
        {
            return Err(HubError::unauthorized("MCP bearer token expired"));
        }
        Ok(Some(entry.principal.clone()))
    }
}

// ---------------------------------------------------------------------------
// MCP Tool Schemas (`camelCase`, `additionalProperties: false`)
// ---------------------------------------------------------------------------

fn route_tuple_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "hubId": { "type": "string", "minLength": 1 },
            "providerId": { "type": "string", "minLength": 1 },
            "accountId": { "type": "string", "minLength": 1 },
            "botId": { "type": "string", "minLength": 1 }
        },
        "required": ["providerId", "accountId", "botId"],
        "additionalProperties": false
    })
}

pub fn friend_mcp_tools_catalog() -> Vec<Value> {
    vec![
        json!({
            "name": TOOL_DISCOVER,
            "description": "Discover authorized BotArk friend bots visible to this caller in shared_workspace mode. Returns canonical 4-tuple, closedPlatformCollabCapability 3-state gate, and live availability. Never enumerates isolated_account or unauthorized accounts.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "providerId": { "type": "string" },
                    "capability": { "type": "string" },
                    "onlyOnline": { "type": "boolean" },
                    "onlyDelegatable": { "type": "boolean" }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": TOOL_DELEGATE_PARALLEL,
            "description": "Dispatch one inquiry concurrently to multiple authorized friend bots under a single batchId (server hard cap 4), spawning standard FriendCollabRun (fcr_<uuidv7>) records across T1 cloud direct and T4 Local Node Relay with partial-success support and cross-channel anti-loop protection.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sourceConversationId": { "type": "string", "minLength": 1 },
                    "sourceMessageId": { "type": "string" },
                    "batchId": { "type": "string" },
                    "correlationId": { "type": "string" },
                    "instruction": { "type": "string", "minLength": 1 },
                    "userIntent": { "type": "string" },
                    "maxConcurrency": { "type": "integer", "minimum": 1, "maximum": HARD_MAX_PARALLEL_CONCURRENCY },
                    "defaultTimeoutMs": { "type": "integer", "minimum": 50, "maximum": 90000 },
                    "maxRetries": { "type": "integer", "minimum": 0, "maximum": 3 },
                    "writeBackToOrigin": { "type": "boolean" },
                    "targets": {
                        "type": "array",
                        "minItems": 1,
                        "items": {
                            "type": "object",
                            "properties": {
                                "taskId": { "type": "string" },
                                "targetRoute": route_tuple_schema(),
                                "instruction": { "type": "string" },
                                "timeoutMs": { "type": "integer", "minimum": 50, "maximum": 90000 },
                                "approvalId": { "type": "string" },
                                "idempotencyKey": { "type": "string" },
                                "allowPrimaryThreadPollution": { "type": "boolean" }
                            },
                            "required": ["targetRoute"],
                            "additionalProperties": false
                        }
                    },
                    "excerpts": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "messageId": { "type": "string" },
                                "author": { "type": "string" },
                                "text": { "type": "string" }
                            },
                            "required": ["messageId", "author", "text"],
                            "additionalProperties": false
                        }
                    },
                    "authorizedExcerptIds": { "type": "array", "items": { "type": "string" } },
                    "authorizedArtifactIds": { "type": "array", "items": { "type": "string" } },
                    "authorizedAttachmentIds": { "type": "array", "items": { "type": "string" } },
                    "includesFullHistory": { "type": "boolean" }
                },
                "required": ["instruction", "targets"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": TOOL_GET_STATUS,
            "description": "Retrieve real-time status, source attribution, and redacted summary for an authorized parallel batch (batchId) or individual FriendCollabRun (runId). Compatible with botark.friends.get_batch_status.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "batchId": { "type": "string", "minLength": 1 },
                    "runId": { "type": "string", "minLength": 1 }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": TOOL_CANCEL,
            "description": "Honestly cancel an active FriendCollabRun (runId) or parallel batch (batchId / optional taskId) and propagate cancellationOutcome.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "runId": { "type": "string", "minLength": 1 },
                    "batchId": { "type": "string", "minLength": 1 },
                    "taskId": { "type": "string", "minLength": 1 },
                    "reason": { "type": "string" }
                },
                "additionalProperties": false
            }
        }),
    ]
}

// ---------------------------------------------------------------------------
// Authentication, Anti-Spoofing & Tool Execution
// ---------------------------------------------------------------------------

fn extract_bearer(headers: &HeaderMap) -> HubResult<String> {
    let raw = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| HubError::unauthorized("Missing Bearer token for /mcp/friends"))?;
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("Bearer ")
        .or_else(|| {
            if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
                Some(&trimmed[7..])
            } else {
                None
            }
        })
        .ok_or_else(|| HubError::unauthorized("Malformed Bearer authorization header"))?
        .trim();
    if rest.is_empty() || rest.contains(char::is_whitespace) {
        return Err(HubError::unauthorized("Empty Bearer token"));
    }
    Ok(rest.to_string())
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn authenticate_friend_mcp(
    hub: &HubEngine,
    headers: &HeaderMap,
) -> HubResult<(FriendMcpPrincipal, String)> {
    let raw_tok = extract_bearer(headers)?;
    let now = now_ms();

    // 1. Scoped external MCP OAuth / Bearer token
    if let Some(principal) = hub
        .friend_mcp_tokens
        .authenticate_scoped_token(&raw_tok, now)?
    {
        // Never bypass backing device revocation!
        hub.check_device_active(&principal.ctx.tenant_id, &principal.ctx.device_id, true)
            .map_err(|_| {
                HubError::with_details(
                    "DEVICE_REVOKED",
                    "Backing device for MCP token has been revoked",
                    StatusCode::FORBIDDEN,
                    json!({ "deviceId": principal.ctx.device_id }),
                )
            })?;
        let replay_scope = format!("mcp:{}", principal.token_id);
        return Ok((principal, replay_scope));
    }

    // 2. Fallback: standard Hub device access token (subject to full Hub scope & revocation)
    let (dev, ctx) = hub.authenticate_device_token(&raw_tok, Some("sync:read"))?;
    let mut allowed_tools: HashSet<String> = [
        TOOL_DISCOVER.to_string(),
        TOOL_GET_STATUS.to_string(),
        TOOL_GET_BATCH_STATUS.to_string(),
    ]
    .into_iter()
    .collect();
    if dev.scopes.iter().any(|s| s == "sync:write" || s == "*") {
        allowed_tools.insert(TOOL_DELEGATE_PARALLEL.to_string());
        allowed_tools.insert(TOOL_CANCEL.to_string());
        allowed_tools.insert(TOOL_CANCEL_BATCH.to_string());
        allowed_tools.insert(TOOL_CANCEL_TASK.to_string());
    }
    let caller_route = BotRouteTuple {
        hub_id: hub.config.hub_id.clone(),
        provider_id: "dot".to_string(),
        account_id: ctx.account_id.clone(),
        bot_id: ctx.actor_id.clone(),
    };
    let replay_scope = format!("dev:{}", ctx.device_id);
    Ok((
        FriendMcpPrincipal {
            token_id: format!("dev:{}", dev.device_id),
            ctx,
            caller_route,
            caller_display_name: None,
            default_source_conversation_id: None,
            allowed_tools: Some(allowed_tools),
            allowed_target_route_keys: None,
            expires_at_ms: None,
            strict_bound_caller: true,
        },
        replay_scope,
    ))
}

fn check_no_spoofed_identity_fields(args: &Value) -> HubResult<()> {
    let Some(obj) = args.as_object() else {
        return Ok(());
    };
    for &key in SPOOF_FORBIDDEN_KEYS {
        if obj.contains_key(key) {
            let code = if key.to_ascii_lowercase().contains("human") {
                "HUMAN_APPROVAL_SPOOF_FORBIDDEN"
            } else {
                "IDENTITY_SPOOF_FORBIDDEN"
            };
            return Err(HubError::with_details(
                "FORBIDDEN",
                format!(
                    "Caller cannot specify or spoof server-bound field '{}'",
                    key
                ),
                StatusCode::FORBIDDEN,
                json!({ "errorCode": code, "field": key }),
            ));
        }
    }
    // Also inspect nested target items for humanApproved / tenantId / accountId spoofing
    if let Some(targets) = obj.get("targets").and_then(|v| v.as_array()) {
        for target in targets {
            if let Some(tobj) = target.as_object() {
                for &key in &[
                    "humanApproved",
                    "human_approved",
                    "callerRoute",
                    "caller_route",
                    "tenantId",
                    "tenant_id",
                ] {
                    if tobj.contains_key(key) {
                        return Err(HubError::with_details(
                            "FORBIDDEN",
                            format!("Target item cannot spoof server-bound field '{}'", key),
                            StatusCode::FORBIDDEN,
                            json!({ "errorCode": "IDENTITY_SPOOF_FORBIDDEN", "field": key }),
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

fn is_tool_allowed(principal: &FriendMcpPrincipal, tool_name: &str) -> bool {
    let Some(ref allowed) = principal.allowed_tools else {
        return true;
    };
    if allowed.contains(tool_name) {
        return true;
    }
    // Compatibility aliases
    match tool_name {
        TOOL_GET_BATCH_STATUS => allowed.contains(TOOL_GET_STATUS),
        TOOL_GET_STATUS => allowed.contains(TOOL_GET_BATCH_STATUS),
        TOOL_CANCEL_BATCH | TOOL_CANCEL_TASK => allowed.contains(TOOL_CANCEL),
        TOOL_CANCEL => {
            allowed.contains(TOOL_CANCEL_BATCH) || allowed.contains(TOOL_CANCEL_TASK)
        }
        _ => false,
    }
}

fn is_mutating_tool(tool_name: &str) -> bool {
    matches!(
        tool_name,
        TOOL_DELEGATE_PARALLEL | TOOL_CANCEL | TOOL_CANCEL_BATCH | TOOL_CANCEL_TASK
    )
}

fn check_target_route_allowed(
    principal: &FriendMcpPrincipal,
    target_route_key: &str,
) -> HubResult<()> {
    if let Some(ref allowed) = principal.allowed_target_route_keys {
        if !allowed.contains(target_route_key) {
            return Err(HubError::with_details(
                "TARGET_SCOPE_DENIED",
                format!(
                    "Token '{}' is not authorized to access target '{}'",
                    principal.token_id, target_route_key
                ),
                StatusCode::FORBIDDEN,
                json!({ "targetRouteKey": target_route_key, "tokenId": principal.token_id }),
            ));
        }
    }
    Ok(())
}

fn format_run_status_view(run: &FriendCollabRun) -> Value {
    let redacted_summary = run
        .reply_summary
        .as_deref()
        .map(|s| redact_secrets_in_text(s).0);
    json!({
        "runId": run.run_id,
        "collabThreadId": run.collab_thread_id,
        "batchId": run.batch_id,
        "correlationId": run.correlation_id,
        "sourceConversationId": run.source_conversation_id,
        "state": run.state.as_str(),
        "isActive": run.state.is_active(),
        "isTerminal": run.state.is_terminal(),
        "stageLabel": run.stage_label,
        "cancellationOutcome": run.cancellation_outcome,
        "retryable": run.retryable,
        "errorCode": run.error_code,
        "errorMessage": run.error_message,
        "nativeWebUrl": run.native_web_url,
        "replySummary": redacted_summary,
        "attribution": {
            "callerRoute": run.caller_route,
            "callerRouteKey": run.caller_route_key,
            "callerDisplayName": run.caller_display_name,
            "targetRoute": run.target_route,
            "targetRouteKey": run.target_route_key,
            "targetDisplayName": run.target_display_name,
            "targetAccountAlias": run.target_account_alias,
            "impersonationForbidden": true
        },
        "createdAtMs": run.created_at_ms,
        "startedAtMs": run.started_at_ms,
        "updatedAtMs": run.updated_at_ms,
        "completedAtMs": run.completed_at_ms
    })
}

fn sanitize_and_verify_outbound(payload: &Value) -> HubResult<()> {
    assert_no_secrets("", Some(payload)).map_err(|_| {
        HubError::with_details(
            "SECRET_REJECTED",
            "Blocked secret material in MCP tool response",
            StatusCode::FORBIDDEN,
            json!({ "denyCode": "secret_detected_in_response" }),
        )
    })
}

fn json_rpc_ok(id: Value, result: Value) -> Response {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    });
    let mut resp = (StatusCode::OK, serde_json::to_string(&payload).unwrap()).into_response();
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn json_rpc_hub_error(id: Value, err: HubError) -> Response {
    let (status, base) = err.to_wire_json();
    let code = base["code"].as_str().unwrap_or("INTERNAL_ERROR").to_string();
    let message = base["message"]
        .as_str()
        .unwrap_or("Request failed")
        .to_string();
    let details = base.get("details").cloned();
    let rpc_code = match status.as_u16() {
        400 => -32602,
        404 => -32601,
        _ => -32000,
    };
    let mut err_obj = json!({
        "code": rpc_code,
        "status": status.as_u16(),
        "errorCode": code,
        "message": message
    });
    if let Some(ref d) = details {
        err_obj["details"] = d.clone();
    }
    let mut payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "ok": false,
        "code": code,
        "errorCode": code,
        "message": message,
        "error": err_obj
    });
    if let Some(d) = details {
        payload["details"] = d;
    }
    let mut resp = (status, serde_json::to_string(&payload).unwrap()).into_response();
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

/// Main Streamable HTTP handler for `POST /mcp/friends`.
pub async fn handle_friend_mcp_http(
    hub: &Arc<HubEngine>,
    delegation: &Arc<DelegationEngine>,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    // 1. Authenticate FIRST on every request (never expose tools/list unauthenticated)
    let (principal, replay_scope) = match authenticate_friend_mcp(hub, headers) {
        Ok(p) => p,
        Err(err) => return err.into_response(),
    };

    if body.len() > FRIEND_MCP_MAX_BODY_BYTES {
        return HubError::new(
            "PAYLOAD_TOO_LARGE",
            "MCP payload exceeded 256 KiB",
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .into_response();
    }

    let raw_body = match std::str::from_utf8(&body) {
        Ok(s) => s,
        Err(_) => {
            return HubError::invalid_input("MCP request body must be valid UTF-8").into_response();
        }
    };

    let rpc: Value = match serde_json::from_str::<Value>(raw_body) {
        Ok(v) if v.is_object() => v,
        _ => {
            return HubError::invalid_input("Malformed JSON-RPC 2.0 request body").into_response();
        }
    };

    let rpc_id = rpc.get("id").cloned().unwrap_or(Value::Null);
    let method = rpc.get("method").and_then(|v| v.as_str()).unwrap_or("");

    match method {
        "initialize" => json_rpc_ok(
            rpc_id,
            json!({
                "protocolVersion": FRIEND_MCP_PROTOCOL_VERSION,
                "serverInfo": {
                    "name": FRIEND_MCP_SERVER_NAME,
                    "version": FRIEND_MCP_SERVER_VERSION
                },
                "capabilities": { "tools": {} }
            }),
        ),
        "notifications/initialized" | "ping" => json_rpc_ok(rpc_id, json!({})),
        "tools/list" => {
            let tools: Vec<Value> = friend_mcp_tools_catalog()
                .into_iter()
                .filter(|t| {
                    t.get("name")
                        .and_then(|v| v.as_str())
                        .is_some_and(|name| is_tool_allowed(&principal, name))
                })
                .collect();
            json_rpc_ok(rpc_id, json!({ "tools": tools }))
        }
        "tools/call" => {
            let params = rpc.get("params").cloned().unwrap_or(Value::Null);
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if tool_name.is_empty() {
                return json_rpc_hub_error(
                    rpc_id,
                    HubError::invalid_input("Missing params.name in tools/call"),
                );
            }
            if !is_tool_allowed(&principal, tool_name) {
                return json_rpc_hub_error(
                    rpc_id,
                    HubError::with_details(
                        "TOOL_SCOPE_DENIED",
                        format!(
                            "Token '{}' is not authorized to invoke tool '{}'",
                            principal.token_id, tool_name
                        ),
                        StatusCode::FORBIDDEN,
                        json!({ "tool": tool_name, "tokenId": principal.token_id }),
                    ),
                );
            }

            // Enforce HTTP anti-replay on mutating tool calls (and whenever replay headers are supplied)
            let ts = header_str(headers, "x-hub-timestamp");
            let nonce = header_str(headers, "x-hub-nonce");
            let seq = header_str(headers, "x-hub-client-seq");
            if is_mutating_tool(tool_name) || ts.is_some() || nonce.is_some() || seq.is_some() {
                if let Err(err) =
                    hub.verify_http_replay(&principal.ctx, &replay_scope, ts, nonce, seq)
                {
                    return json_rpc_hub_error(rpc_id, err);
                }
            }

            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            if !args.is_object() {
                return json_rpc_hub_error(
                    rpc_id,
                    HubError::invalid_input("Tool arguments must be a JSON object"),
                );
            }

            // Strict security invariants: anti-spoof + inbound secret rejection
            if let Err(err) = check_no_spoofed_identity_fields(&args) {
                return json_rpc_hub_error(rpc_id, err);
            }
            if let Err(err) = assert_no_secrets("", Some(&args)) {
                return json_rpc_hub_error(
                    rpc_id,
                    HubError {
                        code: "SECRET_REJECTED".to_string(),
                        message: err.message,
                        status: StatusCode::FORBIDDEN,
                        details: err.details,
                    },
                );
            }

            let outcome =
                execute_friend_mcp_tool(hub, delegation, &principal, tool_name, args).await;
            match outcome {
                Ok(data) => {
                    if let Err(err) = sanitize_and_verify_outbound(&data) {
                        return json_rpc_hub_error(rpc_id, err);
                    }
                    let envelope = json!({
                        "ok": true,
                        "tool": tool_name,
                        "data": data
                    });
                    json_rpc_ok(
                        rpc_id,
                        json!({
                            "content": [{
                                "type": "text",
                                "text": serde_json::to_string(&envelope).unwrap_or_default()
                            }],
                            "structuredContent": envelope
                        }),
                    )
                }
                Err(err) => json_rpc_hub_error(rpc_id, err),
            }
        }
        _ => json_rpc_hub_error(
            rpc_id,
            HubError::invalid_input(format!("Unsupported MCP method: {}", method)),
        ),
    }
}

async fn execute_friend_mcp_tool(
    hub: &Arc<HubEngine>,
    delegation: &Arc<DelegationEngine>,
    principal: &FriendMcpPrincipal,
    tool_name: &str,
    args: Value,
) -> HubResult<Value> {
    match tool_name {
        TOOL_DISCOVER => {
            let query = args.get("query").and_then(|v| v.as_str());
            let provider_filter = args.get("providerId").and_then(|v| v.as_str());
            let capability = args.get("capability").and_then(|v| v.as_str());
            let only_online = args
                .get("onlyOnline")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let only_delegatable = args
                .get("onlyDelegatable")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            let mut resp = delegation.discover_friends(
                hub,
                &principal.ctx,
                &principal.caller_route,
                query,
                provider_filter,
                capability,
                only_online,
                only_delegatable,
            )?;

            // Apply optional token-level target scope minimization & recompute summary
            // so unauthorized bots never leak through stale counts (`RHEA-789` Round 1 P1).
            if let Some(ref allowed_targets) = principal.allowed_target_route_keys {
                if let Some(friends) = resp.get_mut("friends").and_then(|v| v.as_array_mut()) {
                    friends.retain(|f| {
                        f.get("routeKey")
                            .and_then(|v| v.as_str())
                            .is_some_and(|rk| allowed_targets.contains(rk))
                    });
                    let total = friends.len();
                    let summary = crate::delegation::compute_friend_directory_summary(friends);
                    resp["totalVisible"] = json!(total);
                    resp["summary"] = summary;
                }
            }
            Ok(resp)
        }
        TOOL_DELEGATE_PARALLEL => {
            let src_conv = args
                .get("sourceConversationId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| principal.default_source_conversation_id.clone())
                .ok_or_else(|| HubError::invalid_input("sourceConversationId is required"))?;

            if args.get("includesFullHistory").and_then(|v| v.as_bool()) == Some(true) {
                return Err(HubError::with_details(
                    "FULL_HISTORY_FORBIDDEN",
                    "Cross-bot MCP delegation cannot forward full private chat history",
                    StatusCode::FORBIDDEN,
                    json!({ "denyCode": "private_history_forbidden" }),
                ));
            }

            let raw_targets = args
                .get("targets")
                .and_then(|v| v.as_array())
                .filter(|a| !a.is_empty())
                .ok_or_else(|| HubError::invalid_input("targets must be a non-empty array"))?;

            let mut targets: Vec<ParallelTargetInput> = Vec::with_capacity(raw_targets.len());
            for raw_t in raw_targets {
                let mut t: ParallelTargetInput = serde_json::from_value(raw_t.clone())
                    .map_err(|e| HubError::invalid_input(format!("Invalid target item: {}", e)))?;
                if t.target_route.hub_id.trim().is_empty() {
                    t.target_route.hub_id = hub.config.hub_id.clone();
                }
                if let Some(ref allowed_targets) = principal.allowed_target_route_keys {
                    let rk = t.target_route.route_key();
                    if !allowed_targets.contains(&rk) {
                        return Err(HubError::with_details(
                            "TARGET_SCOPE_DENIED",
                            format!("Token is not authorized to delegate to target '{}'", rk),
                            StatusCode::FORBIDDEN,
                            json!({ "targetRouteKey": rk }),
                        ));
                    }
                }
                targets.push(t);
            }

            let excerpts: Option<Vec<DelegationContextExcerpt>> = args
                .get("excerpts")
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| HubError::invalid_input(format!("Invalid excerpts: {}", e)))?;
            let authorized_excerpt_ids: Option<Vec<String>> = args
                .get("authorizedExcerptIds")
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| HubError::invalid_input(format!("Invalid authorizedExcerptIds: {}", e)))?;
            let authorized_artifact_ids: Option<Vec<String>> = args
                .get("authorizedArtifactIds")
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| {
                    HubError::invalid_input(format!("Invalid authorizedArtifactIds: {}", e))
                })?;
            let authorized_attachment_ids: Option<Vec<String>> = args
                .get("authorizedAttachmentIds")
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| {
                    HubError::new(
                        "INVALID_ATTACHMENT_ID",
                        format!("Invalid authorizedAttachmentIds: {}", e),
                        StatusCode::BAD_REQUEST,
                    )
                })?;
            let trace: Option<Vec<DelegationTraceHop>> = args
                .get("trace")
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| HubError::invalid_input(format!("Invalid trace: {}", e)))?;

            let input = DelegateParallelInput {
                source_conversation_id: src_conv,
                source_message_id: args
                    .get("sourceMessageId")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                batch_id: args
                    .get("batchId")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                correlation_id: args
                    .get("correlationId")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                caller_route: principal.caller_route.clone(),
                caller_display_name: principal.caller_display_name.clone(),
                instruction: args
                    .get("instruction")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                user_intent: args
                    .get("userIntent")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                max_concurrency: args
                    .get("maxConcurrency")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize),
                default_timeout_ms: args.get("defaultTimeoutMs").and_then(|v| v.as_u64()),
                max_retries: args
                    .get("maxRetries")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize),
                write_back_to_origin: args.get("writeBackToOrigin").and_then(|v| v.as_bool()),
                includes_full_history: args.get("includesFullHistory").and_then(|v| v.as_bool()),
                targets,
                excerpts,
                authorized_excerpt_ids,
                authorized_artifact_ids,
                authorized_attachment_ids,
                trace,
            };

            let batch = delegation
                .delegate_parallel(hub, &principal.ctx, input)
                .await?;
            Ok(json!({ "batch": batch }))
        }
        TOOL_GET_STATUS | TOOL_GET_BATCH_STATUS => {
            let run_id = args
                .get("runId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let batch_id = args
                .get("batchId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if run_id.is_none() && batch_id.is_none() {
                return Err(HubError::invalid_input(
                    "Either runId or batchId is required",
                ));
            }
            if let Some(rid) = run_id {
                let run = hub.get_collab_run_for_ctx(&principal.ctx, rid)?;
                check_target_route_allowed(principal, &run.target_route_key)?;
                return Ok(json!({ "run": format_run_status_view(&run) }));
            }
            let bid = batch_id.unwrap();
            let mut batch = delegation.get_batch_status_live(hub, &principal.ctx, bid)?;
            let mut raw_runs = hub.list_collab_runs_for_batch(&principal.ctx, bid);
            if let Some(ref allowed) = principal.allowed_target_route_keys {
                batch
                    .tasks
                    .retain(|t| allowed.contains(&t.target_route_key));
                raw_runs.retain(|r| allowed.contains(&r.target_route_key));
                if batch.tasks.is_empty() && raw_runs.is_empty() {
                    return Err(HubError::with_details(
                        "TARGET_SCOPE_DENIED",
                        format!(
                            "Token '{}' is not authorized to inspect any targets in batch '{}'",
                            principal.token_id, bid
                        ),
                        StatusCode::FORBIDDEN,
                        json!({ "batchId": bid, "tokenId": principal.token_id }),
                    ));
                }
                DelegationEngine::recompute_counts(&mut batch);
            }
            let runs: Vec<Value> = raw_runs.iter().map(format_run_status_view).collect();
            Ok(json!({ "batch": batch, "runs": runs }))
        }
        TOOL_CANCEL | TOOL_CANCEL_BATCH | TOOL_CANCEL_TASK => {
            let run_id = args
                .get("runId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let batch_id = args
                .get("batchId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let task_id = args
                .get("taskId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let reason = args.get("reason").and_then(|v| v.as_str());

            if run_id.is_none() && batch_id.is_none() {
                return Err(HubError::invalid_input(
                    "Either runId or batchId is required",
                ));
            }
            if let Some(rid) = run_id {
                let target_run = hub.get_collab_run_for_ctx(&principal.ctx, rid)?;
                check_target_route_allowed(principal, &target_run.target_route_key)?;
                let (run, already_terminal, aborted_upstream) =
                    hub.cancel_collab_run(&principal.ctx, rid, reason)?;
                return Ok(json!({
                    "runId": run.run_id,
                    "state": run.state.as_str(),
                    "cancellationOutcome": run.cancellation_outcome,
                    "alreadyTerminal": already_terminal,
                    "abortedUpstream": aborted_upstream,
                    "run": format_run_status_view(&run)
                }));
            }
            let bid = batch_id.unwrap();
            let current_batch = delegation.get_batch_status_live(hub, &principal.ctx, bid)?;
            if let Some(tid) = task_id {
                let target_task = current_batch
                    .tasks
                    .iter()
                    .find(|t| t.task_id == tid)
                    .ok_or_else(|| HubError::not_found(format!("Task '{}' not found", tid)))?;
                check_target_route_allowed(principal, &target_task.target_route_key)?;
                let mut batch =
                    delegation.cancel_task_with_hub(hub, &principal.ctx, bid, tid, reason)?;
                let outcome = batch
                    .tasks
                    .iter()
                    .find(|t| t.task_id == tid)
                    .and_then(|t| t.cancellation_outcome.clone());
                if let Some(ref allowed) = principal.allowed_target_route_keys {
                    batch
                        .tasks
                        .retain(|t| allowed.contains(&t.target_route_key));
                    DelegationEngine::recompute_counts(&mut batch);
                }
                return Ok(json!({
                    "batchId": bid,
                    "taskId": tid,
                    "cancellationOutcome": outcome,
                    "batch": batch
                }));
            }
            if principal.allowed_target_route_keys.is_some() {
                let live_runs = hub.list_collab_runs_for_batch(&principal.ctx, bid);
                if current_batch.tasks.is_empty() && live_runs.is_empty() {
                    return Err(HubError::with_details(
                        "TARGET_SCOPE_DENIED",
                        format!(
                            "Token '{}' is not authorized to cancel batch '{}'",
                            principal.token_id, bid
                        ),
                        StatusCode::FORBIDDEN,
                        json!({ "batchId": bid, "tokenId": principal.token_id }),
                    ));
                }
                // Fail-closed on mixed or unauthorized batches: EVERY target must be in scope
                // before any task/run is cancelled.
                for task in &current_batch.tasks {
                    check_target_route_allowed(principal, &task.target_route_key)?;
                }
                for run in &live_runs {
                    check_target_route_allowed(principal, &run.target_route_key)?;
                }
            }
            let batch = delegation.cancel_batch_with_hub(hub, &principal.ctx, bid, reason)?;
            let outcomes: Vec<Value> = batch
                .tasks
                .iter()
                .map(|t| {
                    json!({
                        "taskId": t.task_id,
                        "runId": t.run_id,
                        "status": t.status,
                        "cancellationOutcome": t.cancellation_outcome
                    })
                })
                .collect();
            Ok(json!({
                "batchId": bid,
                "cancellations": outcomes,
                "batch": batch
            }))
        }
        other => Err(HubError::not_found(format!("Unknown MCP tool: {}", other))),
    }
}
