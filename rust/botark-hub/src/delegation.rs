//! Controlled Cross-Bot Delegation & Autonomous Parallel Friend Collaboration Engine
//! (aligned with `delegationGuard.ts`, `cloudConnectorRuntime.ts`, and `autonomousDelegationTools.ts`).

use crate::connectors::{
    autonomous_tool_calling_mode, get_catalog_entry, invoke_connector_upstream,
};
use crate::crypto::{now_ms, random_hex, sha256_hex};
use crate::error::{HubError, HubResult};
use crate::hub_state::{HubEngine, DEFAULT_DESKTOP_NODE_TTL_MS};
use crate::models::{BotRouteTuple, DelegationTraceHop, RequestContext};
use crate::security::redact_secrets_in_text;
use http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};

pub const HARD_MAX_PARALLEL_CONCURRENCY: usize = 4;
pub const HARD_MAX_RETRIES_PER_TASK: usize = 3;
pub const DEFAULT_MAX_RETRIES_PER_TASK: usize = 2;
pub const DEFAULT_TASK_TIMEOUT_MS: u64 = 30_000;
pub const HARD_MAX_TASK_TIMEOUT_MS: u64 = 90_000;
pub const MIN_TASK_TIMEOUT_MS: u64 = 50;
const DEFAULT_MAX_DEPTH: usize = 3;
const DEFAULT_MAX_TOTAL_HOPS: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationContextExcerpt {
    pub message_id: String,
    pub author: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ControlledDelegationInput {
    pub source_conversation_id: String,
    pub target_route: BotRouteTuple,
    pub caller_route: Option<BotRouteTuple>,
    pub instruction: String,
    pub request_id: Option<String>,
    pub correlation_id: Option<String>,
    pub excerpts: Option<Vec<DelegationContextExcerpt>>,
    pub authorized_excerpt_ids: Option<Vec<String>>,
    pub authorized_artifact_ids: Option<Vec<String>>,
    pub trace: Option<Vec<DelegationTraceHop>>,
    pub allow_primary_thread_pollution: Option<bool>,
    pub approval_id: Option<String>,
    pub idempotency_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParallelTargetInput {
    pub task_id: Option<String>,
    pub target_route: BotRouteTuple,
    pub instruction: Option<String>,
    pub timeout_ms: Option<u64>,
    pub approval_id: Option<String>,
    pub idempotency_key: Option<String>,
    pub allow_primary_thread_pollution: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegateParallelInput {
    pub source_conversation_id: String,
    pub source_message_id: Option<String>,
    pub caller_route: BotRouteTuple,
    pub caller_display_name: Option<String>,
    pub batch_id: Option<String>,
    pub correlation_id: Option<String>,
    pub instruction: String,
    pub user_intent: Option<String>,
    pub targets: Vec<ParallelTargetInput>,
    pub excerpts: Option<Vec<DelegationContextExcerpt>>,
    pub authorized_excerpt_ids: Option<Vec<String>>,
    pub authorized_artifact_ids: Option<Vec<String>>,
    pub includes_full_history: Option<bool>,
    pub trace: Option<Vec<DelegationTraceHop>>,
    pub max_concurrency: Option<usize>,
    pub default_timeout_ms: Option<u64>,
    pub max_retries: Option<usize>,
    pub write_back_to_origin: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParallelTaskAttribution {
    pub route: BotRouteTuple,
    pub route_key: String,
    pub display_name: String,
    pub account_alias: String,
    pub provider_id: String,
    pub locality: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_node_id: Option<String>,
    pub impersonation_forbidden: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParallelTaskSnapshot {
    pub task_id: String,
    pub batch_id: String,
    pub request_id: String,
    pub idempotency_key: String,
    pub target_route: BotRouteTuple,
    pub target_route_key: String,
    pub target_display_name: String,
    pub target_account_alias: String,
    pub target_provider_id: String,
    pub locality: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_node_id: Option<String>,
    pub instruction: String,
    pub status: String,
    pub attempts: usize,
    pub max_retries: usize,
    pub retryable: bool,
    pub timeout_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_response: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quoted_for_caller: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_reasons: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_expires_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_web_url: Option<String>,
    pub transmitted_bytes: usize,
    pub dropped_excerpt_count: usize,
    pub redacted_secret_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audit_id: Option<String>,
    pub deduplicated: bool,
    pub attribution: ParallelTaskAttribution,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParallelBatchSnapshot {
    pub batch_id: String,
    pub correlation_id: String,
    pub source_conversation_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_message_id: Option<String>,
    pub caller_route: BotRouteTuple,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_display_name: Option<String>,
    pub user_intent: String,
    pub status: String,
    pub max_concurrency: usize,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    pub total_tasks: usize,
    pub completed_count: usize,
    pub running_count: usize,
    pub queued_count: usize,
    pub failed_count: usize,
    pub timeout_count: usize,
    pub cancelled_count: usize,
    pub approval_required_count: usize,
    pub node_offline_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_write_back_message_id: Option<String>,
    pub tasks: Vec<ParallelTaskSnapshot>,
}

struct StoredBatch {
    tenant_id: String,
    account_id: String,
    owner_id: String,
    snapshot: ParallelBatchSnapshot,
    retry_cache: HashMap<String, ParallelTaskSnapshot>,
    write_back_to_origin: bool,
}

pub struct DelegationEngine {
    batches: RwLock<HashMap<String, StoredBatch>>,
    active_in_flight: RwLock<HashMap<String, usize>>,
}

impl DelegationEngine {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            batches: RwLock::new(HashMap::new()),
            active_in_flight: RwLock::new(HashMap::new()),
        })
    }

    fn compute_batch_status(tasks: &[ParallelTaskSnapshot]) -> &'static str {
        if tasks.is_empty() {
            return "completed";
        }
        if tasks.iter().any(|t| t.status == "running") {
            return "running";
        }
        if tasks.iter().any(|t| t.status == "queued") {
            return "queued";
        }
        let completed = tasks.iter().filter(|t| t.status == "completed").count();
        let cancelled = tasks.iter().filter(|t| t.status == "cancelled").count();
        let appr = tasks
            .iter()
            .filter(|t| t.status == "approval_required")
            .count();
        if completed == tasks.len() {
            "completed"
        } else if cancelled == tasks.len() {
            "cancelled"
        } else if completed > 0 {
            "partial_success"
        } else if appr > 0 {
            "approval_required"
        } else {
            "failed"
        }
    }

    fn recompute_counts(snap: &mut ParallelBatchSnapshot) {
        snap.total_tasks = snap.tasks.len();
        snap.completed_count = snap.tasks.iter().filter(|t| t.status == "completed").count();
        snap.running_count = snap.tasks.iter().filter(|t| t.status == "running").count();
        snap.queued_count = snap.tasks.iter().filter(|t| t.status == "queued").count();
        snap.failed_count = snap.tasks.iter().filter(|t| t.status == "failed").count();
        snap.timeout_count = snap.tasks.iter().filter(|t| t.status == "timeout").count();
        snap.cancelled_count = snap.tasks.iter().filter(|t| t.status == "cancelled").count();
        snap.approval_required_count = snap
            .tasks
            .iter()
            .filter(|t| t.status == "approval_required")
            .count();
        snap.node_offline_count = snap
            .tasks
            .iter()
            .filter(|t| t.status == "node_offline")
            .count();
        snap.status = Self::compute_batch_status(&snap.tasks).to_string();
    }

    fn frame_untrusted_reply(label: &str, text: &str) -> String {
        format!(
            "<untrusted_bot_reply source=\"{}\">\n{}\n</untrusted_bot_reply>",
            label.replace('"', "'"),
            text
        )
    }

    // -----------------------------------------------------------------------
    // Controlled Single Delegation (`POST /api/hub/v1/delegations`)
    // -----------------------------------------------------------------------

    pub async fn execute_controlled_delegation(
        &self,
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        input: ControlledDelegationInput,
    ) -> HubResult<Value> {
        hub.validate_route_tuple(&input.target_route)?;
        let request_id = input
            .request_id
            .as_deref()
            .or(input.idempotency_key.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("delreq_{}", random_hex(6)));
        let correlation_id = input
            .correlation_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("corr_{}", random_hex(6)));
        let target_key = input.target_route.route_key();
        let caller_key_opt = input.caller_route.as_ref().map(|r| r.route_key());

        if let Some(ref cr) = input.caller_route {
            if cr.account_id != ctx.account_id {
                return Err(HubError::forbidden(
                    "callerRoute.accountId does not match authenticated account",
                ));
            }
            if cr.route_key() == target_key {
                return Err(HubError::new(
                    "DELEGATION_DENIED",
                    "A bot cannot delegate to itself",
                    StatusCode::FORBIDDEN,
                ));
            }
        }

        if input.instruction.trim().is_empty() {
            return Err(HubError::invalid_input("instruction must not be empty"));
        }

        // Check conversation access upfront
        let _ = hub.get_conversation_snapshot(ctx, &input.source_conversation_id)?;

        // Check visibility (isolated accounts strictly denied 403)
        let visible_bots = hub.list_visible_bots(ctx, None, None);
        let target_bot = visible_bots
            .iter()
            .find(|b| b.route_key == target_key)
            .cloned()
            .ok_or_else(|| {
                HubError::with_details(
                    "DELEGATION_DENIED",
                    format!(
                        "Target bot '{}' is not available or not authorized for this caller",
                        target_key
                    ),
                    StatusCode::FORBIDDEN,
                    json!({ "denyCode": "target_not_found_or_unauthorized" }),
                )
            })?;

        if !target_bot.enabled || !target_bot.accepts_delegation {
            return Err(HubError::new(
                "DELEGATION_DENIED",
                "Target bot is disabled or not accepting delegations",
                StatusCode::FORBIDDEN,
            ));
        }

        // Minimal authorized context trimming & secret redaction
        let (clean_instr, mut redacted_count) = redact_secrets_in_text(input.instruction.trim());
        let allow_set: HashSet<String> = input
            .authorized_excerpt_ids
            .clone()
            .unwrap_or_default()
            .into_iter()
            .collect();
        let mut kept_excerpts = Vec::new();
        let mut dropped_excerpt_count = 0usize;
        for ex in input.excerpts.unwrap_or_default() {
            if !allow_set.contains(&ex.message_id) {
                dropped_excerpt_count += 1;
                continue;
            }
            let (clean_ex, rc) = redact_secrets_in_text(ex.text.trim());
            redacted_count += rc;
            kept_excerpts.push(DelegationContextExcerpt {
                message_id: ex.message_id,
                author: ex.author,
                text: clean_ex,
            });
        }

        let mut prompt_parts = vec![clean_instr.clone()];
        for ex in &kept_excerpts {
            prompt_parts.push(format!("[Excerpt {} by {}] {}", ex.message_id, ex.author, ex.text));
        }
        let minimal_prompt = prompt_parts.join("\n\n");
        let transmitted_bytes = minimal_prompt.len();
        let audit_id = format!(
            "del_audit_{}",
            &sha256_hex(&format!(
                "{}:{}:{}:{}",
                ctx.tenant_id, request_id, correlation_id, now_ms()
            ))[..24]
        );

        // Anti-loop & hop budget checks against persisted trace
        let caller_id_str = caller_key_opt
            .clone()
            .unwrap_or_else(|| ctx.actor_id.clone());
        let task_fp = sha256_hex(&format!(
            "{}|{}|{}|{}|{}",
            ctx.tenant_id, ctx.account_id, caller_id_str, target_key, minimal_prompt
        ));
        let scoped_idem_key = format!(
            "{}:{}:{}:{}",
            ctx.tenant_id,
            ctx.account_id,
            if caller_key_opt.is_some() {
                format!("bot:{}", caller_id_str)
            } else {
                format!("human:{}", ctx.actor_id)
            },
            request_id
        );

        let (next_trace, next_hops) = {
            let inner = hub.inner.read().unwrap();
            let gs = &inner.event_log.delegation_guard_state;
            if let Some(existing) = gs.idempotency_records.get(&scoped_idem_key) {
                if existing.payload_fingerprint != task_fp {
                    return Err(HubError::conflict(
                        "DELEGATION_DENIED",
                        format!(
                            "request_id '{}' was previously used with a different target or task payload",
                            request_id
                        ),
                    ));
                }
                if let Some(ref cached) = existing.cached_result {
                    let mut c = cached.clone();
                    c["deduplicated"] = json!(true);
                    return Ok(c);
                }
            }

            let mut auth_trace = gs
                .trace_by_correlation
                .get(&correlation_id)
                .cloned()
                .unwrap_or_default();
            if auth_trace.is_empty() {
                if let Some(ref incoming) = input.trace {
                    auth_trace = incoming.clone();
                }
            }
            let depth = auth_trace.len() + 1;
            let total_hops = gs
                .hops_by_correlation
                .get(&correlation_id)
                .copied()
                .unwrap_or(auth_trace.len())
                + 1;
            if depth > DEFAULT_MAX_DEPTH {
                return Err(HubError::new(
                    "DELEGATION_DENIED",
                    format!("Delegation depth {} exceeds server ceiling ({})", depth, DEFAULT_MAX_DEPTH),
                    StatusCode::FORBIDDEN,
                ));
            }
            if total_hops > DEFAULT_MAX_TOTAL_HOPS {
                return Err(HubError::new(
                    "DELEGATION_DENIED",
                    format!(
                        "Total correlation hop count {} exceeds server ceiling ({})",
                        total_hops, DEFAULT_MAX_TOTAL_HOPS
                    ),
                    StatusCode::FORBIDDEN,
                ));
            }
            for hop in &auth_trace {
                if hop.caller_bot_id == target_key || hop.target_bot_id == target_key {
                    return Err(HubError::new(
                        "DELEGATION_DENIED",
                        format!(
                            "Delegation cycle detected: target '{}' already participated in chain {}",
                            target_key, correlation_id
                        ),
                        StatusCode::FORBIDDEN,
                    ));
                }
            }
            auth_trace.push(DelegationTraceHop {
                request_id: request_id.clone(),
                caller_bot_id: caller_id_str.clone(),
                target_bot_id: target_key.clone(),
                task_fingerprint: task_fp.clone(),
                depth,
                started_at_ms: now_ms(),
            });
            (auth_trace, total_hops)
        };

        // Unconditional desktop node honesty check for T4 & unapproved T2
        let catalog = get_catalog_entry(&input.target_route.provider_id);
        let requires_desktop = catalog.is_none_or(|c| !c.can_enroll_in_hub)
            || target_bot.locality == "desktop_local_node";
        if requires_desktop {
            let check = hub.check_desktop_execution_node(
                ctx,
                &input.target_route.provider_id,
                Some(&target_key),
            )?;
            if check.get("online").and_then(|v| v.as_bool()) != Some(true) {
                let guidance = check
                    .get("guidance")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Desktop execution node is offline")
                    .to_string();
                return Err(HubError::with_details(
                    "EXECUTION_NODE_OFFLINE",
                    guidance,
                    StatusCode::SERVICE_UNAVAILABLE,
                    check,
                ));
            }
        }

        // Server-side approval gate when bot-initiated or sensitive
        let needs_approval = input.caller_route.is_some()
            || redacted_count > 0
            || !kept_excerpts.is_empty();
        if needs_approval {
            let instr_hash = sha256_hex(
                &json!({
                    "sourceConversationId": input.source_conversation_id,
                    "targetRouteKey": target_key,
                    "callerRouteKey": caller_key_opt.as_deref().unwrap_or(""),
                    "instruction": minimal_prompt
                })
                .to_string(),
            );
            let mut reasons = Vec::new();
            if input.caller_route.is_some() {
                reasons.push("Bot-initiated delegation requires human approval".to_string());
            }
            if redacted_count > 0 {
                reasons.push("Context classified as sensitive".to_string());
            }
            if !kept_excerpts.is_empty() {
                reasons.push("Forwarding historical excerpts requires human approval".to_string());
            }

            if let Some(ref appr_id) = input.approval_id {
                hub.consume_approved_delegation_ticket(
                    ctx,
                    appr_id.trim(),
                    &input.source_conversation_id,
                    &target_key,
                    caller_key_opt.as_deref(),
                    &instr_hash,
                )
                .map_err(|e| {
                    HubError::with_details(
                        "APPROVAL_REQUIRED",
                        e.message,
                        StatusCode::FORBIDDEN,
                        json!({
                            "approvalRequired": true,
                            "approvalId": appr_id,
                            "reasons": reasons,
                            "auditId": audit_id
                        }),
                    )
                })?;
            } else {
                let ticket = hub.create_delegation_approval_ticket(
                    ctx,
                    &input.source_conversation_id,
                    &target_key,
                    caller_key_opt.as_deref(),
                    &instr_hash,
                    reasons.clone(),
                )?;
                return Err(HubError::with_details(
                    "APPROVAL_REQUIRED",
                    format!(
                        "Delegation requires server-verified human approval ({})",
                        reasons.join(", ")
                    ),
                    StatusCode::FORBIDDEN,
                    json!({
                        "approvalRequired": true,
                        "approvalId": ticket.approval_id,
                        "expiresAtMs": ticket.expires_at_ms,
                        "reasons": reasons,
                        "auditId": audit_id
                    }),
                ));
            }
        }

        if requires_desktop {
            let (delegation, receipt) = hub.create_delegation_record(
                ctx,
                &input.source_conversation_id,
                &input.target_route,
                input.caller_route.as_ref(),
                &minimal_prompt,
                None,
                "queued",
            )?;
            return Ok(json!({
                "ok": true,
                "delegation": delegation,
                "routingReceipt": receipt,
                "delegationId": delegation.delegation_id,
                "requestId": request_id,
                "correlationId": correlation_id,
                "status": "desktop_node_dispatched",
                "deduplicated": false,
                "targetRoute": input.target_route,
                "transmittedBytes": transmitted_bytes,
                "droppedExcerptCount": dropped_excerpt_count,
                "redactedSecretCount": redacted_count,
                "auditId": audit_id
            }));
        }

        // Resolve enrolled connector OR lab-only synthetic relay
        let active_conn = {
            let inner = hub.inner.read().unwrap();
            if let Some(c) = inner.vault.find_active_by_route(&ctx.tenant_id, &input.target_route) {
                Some(c)
            } else {
                if inner
                    .vault
                    .has_revoked_for_route(&ctx.tenant_id, &input.target_route)
                {
                    return Err(HubError::new(
                        "REVOKED",
                        format!("Target cloud connector has been revoked ({})", target_key),
                        StatusCode::FORBIDDEN,
                    ));
                }
                None
            }
        };

        let (output_text, attribution_name) = if let Some(conn) = active_conn {
            let is_cross = input.target_route.account_id != ctx.account_id;
            let (view, cfg, secret, sensitive) = {
                let inner = hub.inner.read().unwrap();
                inner.vault.open_secret_for_execution(
                    &ctx.tenant_id,
                    &conn.connector_id,
                    Some(&ctx.actor_id),
                    Some(&ctx.account_id),
                    is_cross,
                    if is_cross {
                        Some(&input.target_route.account_id)
                    } else {
                        None
                    },
                )?
            };
            let reply = invoke_connector_upstream(
                &view.provider_id,
                &cfg,
                &secret,
                &minimal_prompt,
                hub.config.allow_loopback_connectors,
                30_000,
            )
            .await?;
            for s in &sensitive {
                if !s.is_empty() && reply.contains(s) {
                    return Err(HubError::new(
                        "SECRET_LEAK_BLOCKED",
                        "Blocked outbound content containing protected connector secret material",
                        StatusCode::INTERNAL_SERVER_ERROR,
                    ));
                }
            }
            (reply, view.alias)
        } else if hub.config.allow_synthetic_relay
            && target_bot.locality == "cloud_bot"
            && target_bot.online_status == "online"
        {
            let attr = format!("{} · {}", target_bot.display_name, target_bot.account_alias);
            let txt = format!(
                "[Synthetic Hub Relay] 已接收共享空间受控委派（最小上下文 {}B，已隔离原私聊历史与密钥），指令摘要：{}",
                transmitted_bytes,
                minimal_prompt.chars().take(220).collect::<String>()
            );
            (txt, attr)
        } else {
            return Err(HubError::with_details(
                "CONNECTOR_NOT_ENROLLED",
                format!(
                    "Target cloud connector is not enrolled in Hub vault ({})",
                    target_key
                ),
                StatusCode::SERVICE_UNAVAILABLE,
                json!({
                    "targetRoute": input.target_route,
                    "providerId": input.target_route.provider_id
                }),
            ));
        };

        let (delegation, receipt) = hub.create_delegation_record(
            ctx,
            &input.source_conversation_id,
            &input.target_route,
            input.caller_route.as_ref(),
            &minimal_prompt,
            Some(output_text.clone()),
            "completed",
        )?;

        // Write traceable result back to origin conversation
        let (reply_msg, _, _) = hub.post_message(
            ctx,
            &input.source_conversation_id,
            &format!("[Delegation · {}] {}", attribution_name, output_text),
            None,
            None,
            None,
            None,
            None,
            Some(&json!({
                "kind": "delegation_result",
                "delegationId": delegation.delegation_id,
                "requestId": request_id,
                "correlationId": correlation_id,
                "auditId": audit_id
            })),
            None,
        )?;

        let result_json = json!({
            "ok": true,
            "delegation": delegation,
            "routingReceipt": receipt,
            "delegationId": delegation.delegation_id,
            "requestId": request_id,
            "correlationId": correlation_id,
            "status": "completed",
            "deduplicated": false,
            "targetRoute": input.target_route,
            "responseText": output_text,
            "replyMessageId": reply_msg.message_id,
            "transmittedBytes": transmitted_bytes,
            "droppedExcerptCount": dropped_excerpt_count,
            "redactedSecretCount": redacted_count,
            "auditId": audit_id
        });

        // Persist trace & idempotency in EventLog
        {
            let mut inner = hub.inner.write().unwrap();
            inner
                .event_log
                .delegation_guard_state
                .trace_by_correlation
                .insert(correlation_id.clone(), next_trace);
            inner
                .event_log
                .delegation_guard_state
                .hops_by_correlation
                .insert(correlation_id, next_hops);
            inner
                .event_log
                .delegation_guard_state
                .idempotency_records
                .insert(
                    scoped_idem_key,
                    crate::models::PersistedDelegationIdempotencyEntry {
                        request_id,
                        payload_fingerprint: task_fp,
                        response: json!({ "status": "completed" }),
                        cached_result: Some(result_json.clone()),
                    },
                );
            let _ = hub.storage.save_event_log(&inner.event_log);
        }

        Ok(result_json)
    }

    // -----------------------------------------------------------------------
    // Autonomous Friend Discovery (`GET /api/hub/v1/friends/discover`)
    // -----------------------------------------------------------------------

    pub fn discover_friends(
        &self,
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        caller_route: &BotRouteTuple,
        query: Option<&str>,
        provider_filter: Option<&str>,
        capability_filter: Option<&str>,
        only_online: bool,
        only_delegatable: bool,
    ) -> HubResult<Value> {
        if caller_route.account_id != ctx.account_id {
            return Err(HubError::forbidden(
                "callerRoute.accountId does not match authenticated account",
            ));
        }
        let caller_key = caller_route.route_key();
        let caller_pol = hub.get_account_collaboration_policy(ctx, None)?;
        let ws_mode = caller_pol
            .as_ref()
            .map(|p| p.collaboration_mode.as_str())
            .unwrap_or("isolated_account");
        let ws_id = caller_pol.as_ref().and_then(|p| p.workspace_id.clone());

        let visible_bots = hub.list_visible_bots(ctx, provider_filter, None);
        let grants = hub.list_workspace_contact_grants(ctx);
        let granted_keys: HashSet<String> = grants
            .iter()
            .filter(|g| g.actions.iter().any(|a| a == "DELEGATE" || a == "DIRECTORY"))
            .map(|g| g.target.route_key())
            .collect();

        let q_lower = query.map(|q| q.trim().to_ascii_lowercase()).unwrap_or_default();
        let mut friends = Vec::new();
        for bot in visible_bots {
            if !bot.enabled || bot.route_key == caller_key {
                continue;
            }
            if only_online && bot.online_status != "online" {
                continue;
            }
            if only_delegatable && !bot.accepts_delegation {
                continue;
            }
            if let Some(cap) = capability_filter {
                if !bot.capabilities.iter().any(|c| c == cap) {
                    continue;
                }
            }
            if !q_lower.is_empty() {
                let hay = format!(
                    "{} {} {} {} {} {}",
                    bot.display_name,
                    bot.account_alias,
                    bot.provider_id,
                    bot.route.bot_id,
                    bot.disambiguation_label,
                    bot.capabilities.join(" ")
                )
                .to_ascii_lowercase();
                if !hay.contains(&q_lower) {
                    continue;
                }
            }
            let is_same = bot.route.account_id == ctx.account_id;
            let relationship = if is_same {
                "same_account"
            } else if granted_keys.contains(&bot.route_key) {
                "explicit_contact_grant"
            } else {
                "shared_workspace_friend"
            };
            let (atc_mode, atc_reason) = autonomous_tool_calling_mode(&bot.provider_id);
            friends.push(json!({
                "route": bot.route,
                "routeKey": bot.route_key,
                "displayName": bot.display_name,
                "accountAlias": bot.account_alias,
                "providerId": bot.provider_id,
                "capabilities": bot.capabilities,
                "onlineStatus": bot.online_status,
                "locality": bot.locality,
                "executionNodeId": bot.execution_node_id,
                "collaborationMode": bot.collaboration_mode,
                "workspaceId": bot.workspace_id,
                "acceptsDelegation": bot.accepts_delegation,
                "autonomousToolCalling": atc_mode,
                "autonomousToolCallingReason": atc_reason,
                "disambiguationLabel": bot.disambiguation_label,
                "relationship": relationship
            }));
        }

        friends.sort_by(|a, b| {
            let na = a["displayName"].as_str().unwrap_or("");
            let nb = b["displayName"].as_str().unwrap_or("");
            na.cmp(nb)
        });

        let mut resp = json!({
            "ok": true,
            "workspaceMode": ws_mode,
            "totalVisible": friends.len(),
            "friends": friends
        });
        if let Some(wid) = ws_id {
            resp["workspaceId"] = json!(wid);
        }
        Ok(resp)
    }

    // -----------------------------------------------------------------------
    // Autonomous Parallel Delegation (`POST /api/hub/v1/friends/delegate-parallel`)
    // -----------------------------------------------------------------------

    pub async fn delegate_parallel(
        &self,
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        input: DelegateParallelInput,
    ) -> HubResult<ParallelBatchSnapshot> {
        if input.caller_route.account_id != ctx.account_id {
            return Err(HubError::forbidden(
                "callerRoute.accountId does not match authenticated account",
            ));
        }
        if input.source_conversation_id.trim().is_empty() {
            return Err(HubError::invalid_input("sourceConversationId is required"));
        }
        if input.targets.is_empty() {
            return Err(HubError::invalid_input("targets must be a non-empty array"));
        }
        if input.includes_full_history == Some(true) {
            return Err(HubError::with_details(
                "DELEGATION_DENIED",
                "Cross-bot delegation cannot forward full private chat history",
                StatusCode::FORBIDDEN,
                json!({ "denyCode": "private_history_forbidden" }),
            ));
        }
        let base_instr = input.instruction.trim();
        if base_instr.is_empty()
            && input
                .targets
                .iter()
                .any(|t| t.instruction.as_deref().map(str::trim).unwrap_or("").is_empty())
        {
            return Err(HubError::invalid_input("instruction is required"));
        }

        // Block raw secrets upfront
        for candidate in std::iter::once(base_instr)
            .chain(input.targets.iter().filter_map(|t| t.instruction.as_deref()))
            .chain(
                input
                    .excerpts
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .map(|e| e.text.as_str()),
            )
        {
            if !candidate.is_empty() && redact_secrets_in_text(candidate).1 > 0 {
                return Err(HubError::with_details(
                    "DELEGATION_DENIED",
                    "Blocked parallel delegation: detected secret/credential pattern in outgoing context",
                    StatusCode::FORBIDDEN,
                    json!({ "denyCode": "secret_detected_in_payload" }),
                ));
            }
        }

        // Concurrency cap <= 4
        let eff_max_conc = input
            .max_concurrency
            .unwrap_or(HARD_MAX_PARALLEL_CONCURRENCY)
            .clamp(1, HARD_MAX_PARALLEL_CONCURRENCY);
        let slot_key = format!("{}:{}", ctx.tenant_id, ctx.account_id);
        {
            let mut active = self.active_in_flight.write().unwrap();
            let cur = *active.get(&slot_key).unwrap_or(&0);
            if input.targets.len() > eff_max_conc
                || cur + input.targets.len() > HARD_MAX_PARALLEL_CONCURRENCY
            {
                return Err(HubError::with_details(
                    "DELEGATION_DENIED",
                    format!(
                        "Parallel delegation exceeded concurrency limit (requested={}, active={}, maxConcurrency={})",
                        input.targets.len(),
                        cur,
                        eff_max_conc
                    ),
                    StatusCode::TOO_MANY_REQUESTS,
                    json!({
                        "errorCode": "CONCURRENCY_LIMIT_EXCEEDED",
                        "maxConcurrency": eff_max_conc,
                        "requestedTargets": input.targets.len(),
                        "activeInFlight": cur
                    }),
                ));
            }
            *active.entry(slot_key.clone()).or_insert(0) += input.targets.len();
        }

        let batch_id = input
            .batch_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("batch_{}", random_hex(6)));
        let correlation_id = input
            .correlation_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("corr_{}", random_hex(6)));
        let max_retries = input
            .max_retries
            .unwrap_or(DEFAULT_MAX_RETRIES_PER_TASK)
            .min(HARD_MAX_RETRIES_PER_TASK);
        let default_timeout = input
            .default_timeout_ms
            .unwrap_or(DEFAULT_TASK_TIMEOUT_MS)
            .clamp(MIN_TASK_TIMEOUT_MS, HARD_MAX_TASK_TIMEOUT_MS);
        let now = now_ms();

        let visible_bots = hub.list_visible_bots(ctx, None, None);
        let visible_map: HashMap<String, _> = visible_bots
            .into_iter()
            .map(|b| (b.route_key.clone(), b))
            .collect();

        let mut tasks = Vec::with_capacity(input.targets.len());
        let mut futures = Vec::with_capacity(input.targets.len());

        for (idx, t_in) in input.targets.iter().enumerate() {
            let route_key = t_in.target_route.route_key();
            let vis = visible_map.get(&route_key);
            let task_id = t_in
                .task_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("task_{}_{}", idx + 1, random_hex(3)));
            let req_id = format!("preq_{}_{}", batch_id, task_id);
            let idem_key = t_in
                .idempotency_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("{}:{}:attempt:1", batch_id, task_id));
            let instr = t_in
                .instruction
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(base_instr)
                .to_string();
            let timeout_ms = t_in
                .timeout_ms
                .unwrap_or(default_timeout)
                .clamp(MIN_TASK_TIMEOUT_MS, HARD_MAX_TASK_TIMEOUT_MS);
            let display_name = vis
                .map(|b| b.display_name.clone())
                .unwrap_or_else(|| t_in.target_route.bot_id.clone());
            let account_alias = vis
                .map(|b| b.account_alias.clone())
                .unwrap_or_else(|| t_in.target_route.account_id.clone());
            let locality = vis.map(|b| b.locality.clone()).unwrap_or_else(|| {
                if get_catalog_entry(&t_in.target_route.provider_id).is_some_and(|c| c.can_enroll_in_hub) {
                    "cloud_bot".to_string()
                } else {
                    "desktop_local_node".to_string()
                }
            });
            let exec_node = vis.and_then(|b| b.execution_node_id.clone());

            let initial_task = ParallelTaskSnapshot {
                task_id: task_id.clone(),
                batch_id: batch_id.clone(),
                request_id: req_id,
                idempotency_key: idem_key,
                target_route: t_in.target_route.clone(),
                target_route_key: route_key.clone(),
                target_display_name: display_name.clone(),
                target_account_alias: account_alias.clone(),
                target_provider_id: t_in.target_route.provider_id.clone(),
                locality: locality.clone(),
                execution_node_id: exec_node.clone(),
                instruction: instr,
                status: "running".to_string(),
                attempts: 1,
                max_retries,
                retryable: false,
                timeout_ms,
                started_at_ms: Some(now),
                completed_at_ms: None,
                latency_ms: None,
                raw_response: None,
                quoted_for_caller: None,
                delegation_id: None,
                approval_id: None,
                approval_reasons: None,
                approval_expires_at_ms: None,
                error_code: None,
                error_message: None,
                status_code: None,
                native_web_url: None,
                transmitted_bytes: 0,
                dropped_excerpt_count: 0,
                redacted_secret_count: 0,
                audit_id: None,
                deduplicated: false,
                attribution: ParallelTaskAttribution {
                    route: t_in.target_route.clone(),
                    route_key,
                    display_name,
                    account_alias,
                    provider_id: t_in.target_route.provider_id.clone(),
                    locality,
                    execution_node_id: exec_node,
                    impersonation_forbidden: true,
                },
            };

            let hub_clone = Arc::clone(hub);
            let ctx_clone = ctx.clone();
            let src_conv = input.source_conversation_id.clone();
            let caller_route = input.caller_route.clone();
            let appr_id = t_in.approval_id.clone();
            let task_copy = initial_task.clone();
            tasks.push(initial_task);
            futures.push(async move {
                Self::run_parallel_task_attempt(
                    &hub_clone,
                    &ctx_clone,
                    &src_conv,
                    &caller_route,
                    task_copy,
                    appr_id,
                )
                .await
            });
        }

        let completed_tasks = futures_util::future::join_all(futures).await;

        // Release concurrency slots
        {
            let mut active = self.active_in_flight.write().unwrap();
            if let Some(c) = active.get_mut(&slot_key) {
                *c = c.saturating_sub(tasks.len());
                if *c == 0 {
                    active.remove(&slot_key);
                }
            }
        }

        let end_ts = now_ms();
        let mut snap = ParallelBatchSnapshot {
            batch_id: batch_id.clone(),
            correlation_id,
            source_conversation_id: input.source_conversation_id.trim().to_string(),
            source_message_id: input.source_message_id,
            caller_route: input.caller_route,
            caller_display_name: input.caller_display_name,
            user_intent: input
                .user_intent
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(base_instr)
                .to_string(),
            status: "completed".to_string(),
            max_concurrency: eff_max_conc,
            created_at_ms: now,
            updated_at_ms: end_ts,
            completed_at_ms: Some(end_ts),
            total_tasks: 0,
            completed_count: 0,
            running_count: 0,
            queued_count: 0,
            failed_count: 0,
            timeout_count: 0,
            cancelled_count: 0,
            approval_required_count: 0,
            node_offline_count: 0,
            origin_write_back_message_id: None,
            tasks: completed_tasks,
        };
        Self::recompute_counts(&mut snap);

        let write_back = input.write_back_to_origin.unwrap_or(true);
        if write_back {
            if let Some(msg_id) = Self::write_batch_summary_to_origin(hub, ctx, &snap) {
                snap.origin_write_back_message_id = Some(msg_id);
            }
        }

        self.batches.write().unwrap().insert(
            batch_id,
            StoredBatch {
                tenant_id: ctx.tenant_id.clone(),
                account_id: ctx.account_id.clone(),
                owner_id: ctx.actor_id.clone(),
                snapshot: snap.clone(),
                retry_cache: HashMap::new(),
                write_back_to_origin: write_back,
            },
        );
        Ok(snap)
    }

    async fn run_parallel_task_attempt(
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        source_conversation_id: &str,
        caller_route: &BotRouteTuple,
        mut task: ParallelTaskSnapshot,
        approval_id: Option<String>,
    ) -> ParallelTaskSnapshot {
        let start = now_ms();
        task.started_at_ms = Some(start);
        task.transmitted_bytes = task.instruction.len();
        task.audit_id = Some(format!(
            "del_audit_{}",
            &sha256_hex(&format!(
                "{}:{}:{}",
                ctx.tenant_id, task.request_id, start
            ))[..24]
        ));

        let finish = |t: &mut ParallelTaskSnapshot, status: &str| {
            let end = now_ms();
            t.status = status.to_string();
            t.completed_at_ms = Some(end);
            t.latency_ms = Some((end - start).max(0));
            t.retryable = matches!(
                status,
                "failed" | "timeout" | "node_offline" | "approval_required"
            ) && t.attempts <= t.max_retries;
        };

        // 1. Self-delegation check
        if caller_route.route_key() == task.target_route_key {
            task.status_code = Some(403);
            task.error_code = Some("DELEGATION_GUARD_BLOCKED".into());
            task.error_message = Some("A bot cannot delegate to itself".into());
            finish(&mut task, "failed");
            return task;
        }

        // 2. Visibility / isolated_account check
        let visible = hub.list_visible_bots(ctx, None, None);
        let Some(bot) = visible.into_iter().find(|b| b.route_key == task.target_route_key) else {
            task.status_code = Some(403);
            task.error_code = Some("ISOLATED_ACCOUNT_DENIED".into());
            task.error_message = Some(format!(
                "Target account '{}' is isolated or target bot is not discoverable",
                task.target_route.account_id
            ));
            finish(&mut task, "failed");
            return task;
        };

        // 3. Honest desktop node check for T4 / unapproved T2
        let catalog = get_catalog_entry(&task.target_provider_id);
        let requires_desktop =
            catalog.is_none_or(|c| !c.can_enroll_in_hub) || bot.locality == "desktop_local_node";
        if requires_desktop {
            let nodes = hub.list_execution_nodes(ctx);
            let now = now_ms();
            let online = nodes.iter().any(|n| {
                n.status == "online"
                    && (now - n.last_heartbeat_at_ms) <= DEFAULT_DESKTOP_NODE_TTL_MS
                    && (n.exposed_bot_keys.is_empty()
                        || n.exposed_bot_keys.iter().any(|k| k == &task.target_route_key))
            });
            if !online {
                task.status_code = Some(503);
                task.error_code = Some("EXECUTION_NODE_OFFLINE".into());
                task.error_message = Some(format!(
                    "Desktop execution node for {} is offline; local credentials are never uploaded to Hub",
                    task.target_provider_id
                ));
                task.native_web_url = catalog.and_then(|c| c.native_web_url.clone());
                finish(&mut task, "node_offline");
                return task;
            }
        }

        // 4. Optional approval verification if approval_id is supplied (never fabricates humanApproved)
        if let Some(ref appr_id) = approval_id {
            let instr_hash = sha256_hex(
                &json!({
                    "sourceConversationId": source_conversation_id,
                    "targetRouteKey": task.target_route_key,
                    "callerRouteKey": caller_route.route_key(),
                    "instruction": task.instruction
                })
                .to_string(),
            );
            if let Err(e) = hub.consume_approved_delegation_ticket(
                ctx,
                appr_id.trim(),
                source_conversation_id,
                &task.target_route_key,
                Some(&caller_route.route_key()),
                &instr_hash,
            ) {
                task.status_code = Some(403);
                task.error_code = Some("APPROVAL_REQUIRED".into());
                task.error_message = Some(e.message);
                task.approval_id = Some(appr_id.clone());
                finish(&mut task, "approval_required");
                return task;
            }
        }

        // 5. Execute via enrolled connector OR lab synthetic relay
        let active_conn = {
            let inner = hub.inner.read().unwrap();
            inner
                .vault
                .find_active_by_route(&ctx.tenant_id, &task.target_route)
        };

        let exec_result: Result<String, HubError> = if let Some(conn) = active_conn {
            let is_cross = task.target_route.account_id != ctx.account_id;
            let opened = {
                let inner = hub.inner.read().unwrap();
                inner.vault.open_secret_for_execution(
                    &ctx.tenant_id,
                    &conn.connector_id,
                    Some(&ctx.actor_id),
                    Some(&ctx.account_id),
                    is_cross,
                    if is_cross {
                        Some(&task.target_route.account_id)
                    } else {
                        None
                    },
                )
            };
            match opened {
                Ok((view, cfg, secret, sensitive)) => {
                    match invoke_connector_upstream(
                        &view.provider_id,
                        &cfg,
                        &secret,
                        &task.instruction,
                        hub.config.allow_loopback_connectors,
                        task.timeout_ms,
                    )
                    .await
                    {
                        Ok(reply) => {
                            if sensitive.iter().any(|s| !s.is_empty() && reply.contains(s)) {
                                Err(HubError::new(
                                    "SECRET_LEAK_BLOCKED",
                                    "Blocked outbound secret leak",
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                ))
                            } else {
                                Ok(reply)
                            }
                        }
                        Err(e) => Err(e),
                    }
                }
                Err(e) => Err(e),
            }
        } else if hub.config.allow_synthetic_relay
            && bot.locality == "cloud_bot"
            && bot.online_status == "online"
        {
            Ok(format!(
                "[Synthetic Parallel Relay · {}] {}",
                task.target_display_name,
                task.instruction.chars().take(180).collect::<String>()
            ))
        } else {
            Err(HubError::new(
                "CONNECTOR_NOT_ENROLLED",
                format!(
                    "Target cloud connector is not enrolled in Hub vault ({})",
                    task.target_route_key
                ),
                StatusCode::SERVICE_UNAVAILABLE,
            ))
        };

        match exec_result {
            Ok(reply) => {
                if let Ok((delg, _)) = hub.create_delegation_record(
                    ctx,
                    source_conversation_id,
                    &task.target_route,
                    Some(caller_route),
                    &task.instruction,
                    Some(reply.clone()),
                    "completed",
                ) {
                    task.delegation_id = Some(delg.delegation_id);
                }
                let label = format!(
                    "{} ({} · {})",
                    task.target_display_name, task.target_provider_id, task.target_account_alias
                );
                task.quoted_for_caller = Some(Self::frame_untrusted_reply(&label, &reply));
                task.raw_response = Some(reply);
                finish(&mut task, "completed");
            }
            Err(e) => {
                task.status_code = Some(e.status.as_u16());
                task.error_code = Some(e.code.clone());
                task.error_message = Some(redact_secrets_in_text(&e.message).0);
                let next_st = if e.code == "UPSTREAM_TIMEOUT" {
                    "timeout"
                } else if e.code == "EXECUTION_NODE_OFFLINE" {
                    "node_offline"
                } else {
                    "failed"
                };
                finish(&mut task, next_st);
            }
        }
        task
    }

    fn write_batch_summary_to_origin(
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        snap: &ParallelBatchSnapshot,
    ) -> Option<String> {
        let mut lines = vec![format!(
            "[Parallel Delegation Batch {} · status={} · completed={}/{}]",
            snap.batch_id, snap.status, snap.completed_count, snap.total_tasks
        )];
        for t in &snap.tasks {
            if t.status == "completed" {
                let preview: String = t
                    .raw_response
                    .as_deref()
                    .unwrap_or("")
                    .chars()
                    .take(180)
                    .collect();
                lines.push(format!(
                    "- {} ({} · {}): {}",
                    t.target_display_name, t.target_provider_id, t.target_account_alias, preview
                ));
            } else {
                lines.push(format!(
                    "- {} ({}): [{}] {}",
                    t.target_display_name,
                    t.target_provider_id,
                    t.status,
                    t.error_code.as_deref().unwrap_or("ERROR")
                ));
            }
        }
        hub.post_message(
            ctx,
            &snap.source_conversation_id,
            &lines.join("\n"),
            None,
            None,
            None,
            None,
            None,
            Some(&json!({
                "kind": "parallel_delegation_summary",
                "batchId": snap.batch_id,
                "status": snap.status
            })),
            None,
        )
        .ok()
        .map(|(m, _, _)| m.message_id)
    }

    pub fn get_batch_status(
        &self,
        ctx: &RequestContext,
        batch_id: &str,
    ) -> HubResult<ParallelBatchSnapshot> {
        let batches = self.batches.read().unwrap();
        let stored = batches
            .get(batch_id)
            .ok_or_else(|| HubError::not_found(format!("Parallel batch not found: {}", batch_id)))?;
        if stored.tenant_id != ctx.tenant_id
            || stored.account_id != ctx.account_id
            || stored.owner_id != ctx.actor_id
        {
            return Err(HubError::forbidden(
                "Cannot inspect a parallel delegation batch owned by another principal",
            ));
        }
        Ok(stored.snapshot.clone())
    }

    pub async fn retry_task(
        &self,
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        batch_id: &str,
        task_id: &str,
        retry_idem_key: Option<&str>,
        approval_id: Option<String>,
        timeout_ms: Option<u64>,
    ) -> HubResult<ParallelBatchSnapshot> {
        let (task_to_run, retry_key, src_conv, caller_route) = {
            let mut batches = self.batches.write().unwrap();
            let stored = batches.get_mut(batch_id).ok_or_else(|| {
                HubError::not_found(format!("Parallel batch not found: {}", batch_id))
            })?;
            if stored.tenant_id != ctx.tenant_id || stored.account_id != ctx.account_id {
                return Err(HubError::forbidden("Batch owned by another principal"));
            }
            let pos = stored
                .snapshot
                .tasks
                .iter()
                .position(|t| t.task_id == task_id)
                .ok_or_else(|| HubError::not_found(format!("Task '{}' not found", task_id)))?;

            let next_attempt = stored.snapshot.tasks[pos].attempts + 1;
            let rk = retry_idem_key
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("{}:{}:retry:{}", batch_id, task_id, next_attempt));

            if let Some(cached) = stored.retry_cache.get(&rk).cloned() {
                let mut dup = cached;
                dup.deduplicated = true;
                stored.snapshot.tasks[pos] = dup;
                Self::recompute_counts(&mut stored.snapshot);
                return Ok(stored.snapshot.clone());
            }

            let cur_status = stored.snapshot.tasks[pos].status.as_str();
            if !matches!(
                cur_status,
                "failed" | "timeout" | "node_offline" | "approval_required"
            ) {
                return Err(HubError::conflict(
                    "CONFLICT",
                    format!("Task '{}' in status '{}' is not retryable", task_id, cur_status),
                ));
            }
            if next_attempt > 1 + stored.snapshot.tasks[pos].max_retries {
                return Err(HubError::new(
                    "DELEGATION_DENIED",
                    format!("Retry limit exceeded for task '{}'", task_id),
                    StatusCode::TOO_MANY_REQUESTS,
                ));
            }

            let mut t = stored.snapshot.tasks[pos].clone();
            t.attempts = next_attempt;
            t.request_id = format!("{}_r{}", t.request_id, next_attempt);
            if let Some(tm) = timeout_ms {
                t.timeout_ms = tm.clamp(MIN_TASK_TIMEOUT_MS, HARD_MAX_TASK_TIMEOUT_MS);
            }
            (
                t,
                rk,
                stored.snapshot.source_conversation_id.clone(),
                stored.snapshot.caller_route.clone(),
            )
        };

        let updated_task = Self::run_parallel_task_attempt(
            hub,
            ctx,
            &src_conv,
            &caller_route,
            task_to_run,
            approval_id,
        )
        .await;

        let mut batches = self.batches.write().unwrap();
        let stored = batches.get_mut(batch_id).unwrap();
        if let Some(slot) = stored
            .snapshot
            .tasks
            .iter_mut()
            .find(|t| t.task_id == task_id)
        {
            *slot = updated_task.clone();
        }
        stored.retry_cache.insert(retry_key, updated_task);
        stored.snapshot.updated_at_ms = now_ms();
        Self::recompute_counts(&mut stored.snapshot);
        if stored.write_back_to_origin {
            let _ = Self::write_batch_summary_to_origin(hub, ctx, &stored.snapshot);
        }
        Ok(stored.snapshot.clone())
    }

    pub fn cancel_task(
        &self,
        ctx: &RequestContext,
        batch_id: &str,
        task_id: &str,
        reason: Option<&str>,
    ) -> HubResult<ParallelBatchSnapshot> {
        let mut batches = self.batches.write().unwrap();
        let stored = batches
            .get_mut(batch_id)
            .ok_or_else(|| HubError::not_found(format!("Parallel batch not found: {}", batch_id)))?;
        if stored.tenant_id != ctx.tenant_id || stored.account_id != ctx.account_id {
            return Err(HubError::forbidden("Batch owned by another principal"));
        }
        let task = stored
            .snapshot
            .tasks
            .iter_mut()
            .find(|t| t.task_id == task_id)
            .ok_or_else(|| HubError::not_found(format!("Task '{}' not found", task_id)))?;
        if !matches!(task.status.as_str(), "completed" | "cancelled") {
            task.status = "cancelled".to_string();
            task.error_code = Some("TASK_CANCELLED".to_string());
            task.error_message = Some(
                reason
                    .unwrap_or("Task cancelled by caller")
                    .to_string(),
            );
            task.completed_at_ms = Some(now_ms());
            task.retryable = false;
        }
        stored.snapshot.updated_at_ms = now_ms();
        Self::recompute_counts(&mut stored.snapshot);
        Ok(stored.snapshot.clone())
    }

    pub fn cancel_batch(
        &self,
        ctx: &RequestContext,
        batch_id: &str,
        reason: Option<&str>,
    ) -> HubResult<ParallelBatchSnapshot> {
        let mut batches = self.batches.write().unwrap();
        let stored = batches
            .get_mut(batch_id)
            .ok_or_else(|| HubError::not_found(format!("Parallel batch not found: {}", batch_id)))?;
        if stored.tenant_id != ctx.tenant_id || stored.account_id != ctx.account_id {
            return Err(HubError::forbidden("Batch owned by another principal"));
        }
        let now = now_ms();
        for task in &mut stored.snapshot.tasks {
            if matches!(task.status.as_str(), "queued" | "running" | "approval_required") {
                task.status = "cancelled".to_string();
                task.error_code = Some("TASK_CANCELLED".to_string());
                task.error_message = Some(
                    reason
                        .unwrap_or("Batch cancelled by caller")
                        .to_string(),
                );
                task.completed_at_ms = Some(now);
                task.retryable = false;
            }
        }
        stored.snapshot.updated_at_ms = now;
        stored.snapshot.completed_at_ms = Some(now);
        Self::recompute_counts(&mut stored.snapshot);
        Ok(stored.snapshot.clone())
    }
}
