//! Grok Official Routine Triggers Webhook + Signed MCP Callback bridged to `RHEA-680` `FriendCollabRun`.
//!
//! Guarantees:
//! - Default `allow_live_external_requests = false` (never calls real Grok domains without opt-in).
//! - Webhook HTTP `200`/`202` strictly maps to `FriendCollabRunState::WaitingReply`
//!   (`awaitingMcpCallback: true`) with ZERO cursor advance and ZERO fabricated completion.
//! - Signed `botark_grok_routine_callback` (Standard Webhooks HMAC-SHA256 ±300s + 5-tuple binding
//!   + live permission re-check) advances `WaitingReply -> Synthesizing -> Completed` (or `Failed`).
//! - Cancel honestly reports `cancellationOutcome = "local_wait_aborted"`.
//! - Any late callback after cancel/timeout returns `409 RUN_ALREADY_TERMINAL`; after revocation
//!   returns `403 COLLAB_PERMISSION_REVOKED`, with zero dirty writes and zero cursor advance.

use super::*;
use crate::context_governance::compile_collab_turn_context;
use crate::delegation::DelegationEngine;
use crate::grok_routine::{
    validate_grok_webhook_url, GrokRoutineCallbackOutcome, GrokRoutineMcpCallbackInput,
    GrokRoutineRunStatus, GrokRoutineRunView, McpCallbackAuthContext, TriggerGrokRoutineAuth,
    TriggerGrokRoutineInput, TriggerGrokRoutineResult, WebhookUrlPolicy,
    GROK_ROUTINE_DEFAULT_OFFICIAL_HOSTS,
};
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub(crate) struct GrokRoutineCollabLink {
    pub ctx: RequestContext,
    pub run_id: String,
    pub outbound_msg_id: String,
    pub outbound_seq: u64,
    pub mode_used: String,
    pub tenant_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerGrokRoutineCollabAuthInput {
    pub bearer_token: Option<String>,
    pub signing_secret: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerGrokRoutineCollabInput {
    pub source_conversation_id: String,
    pub source_message_id: Option<String>,
    pub caller_route: BotRouteTuple,
    pub caller_display_name: Option<String>,
    pub target_route: BotRouteTuple,
    pub target_routine_id: String,
    pub webhook_url: String,
    pub idempotency_key: Option<String>,
    pub correlation_id: Option<String>,
    pub correlation_chain: Option<Vec<String>>,
    pub topic_key: Option<String>,
    pub prompt: String,
    pub context_summary: Option<String>,
    pub metadata: Option<BTreeMap<String, Value>>,
    pub timeout_ms: Option<i64>,
    pub auth: Option<TriggerGrokRoutineCollabAuthInput>,
}

impl HubEngine {
    /// Returns an authorized `FriendCollabRun` by `runId` (evaluating any Grok Routine timeouts first).
    pub fn get_collab_run_for_ctx(
        &self,
        ctx: &RequestContext,
        run_id: &str,
    ) -> HubResult<FriendCollabRun> {
        let _ = self.sync_grok_routine_timeouts();
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
        let run = inner
            .event_log
            .collab_runs
            .iter()
            .find(|r| r.tenant_id == ctx.tenant_id && r.run_id == run_id)
            .ok_or_else(|| HubError::not_found(format!("Collab run not found: {}", run_id)))?
            .clone();
        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            &run.source_conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        Ok(run)
    }

    /// Lists all `FriendCollabRun`s associated with `batch_id` that `ctx` is authorized to see.
    pub fn list_collab_runs_for_batch(
        &self,
        ctx: &RequestContext,
        batch_id: &str,
    ) -> Vec<FriendCollabRun> {
        let _ = self.sync_grok_routine_timeouts();
        let inner = self.inner.read().unwrap();
        inner
            .event_log
            .collab_runs
            .iter()
            .filter(|r| {
                r.tenant_id == ctx.tenant_id
                    && r.batch_id.as_deref() == Some(batch_id)
                    && Self::require_active_participant(
                        &inner,
                        &ctx.tenant_id,
                        &r.source_conversation_id,
                        &ctx.actor_id,
                        &ctx.account_id,
                    )
                    .is_ok()
            })
            .cloned()
            .collect()
    }

    /// Lazily evaluates expired Grok Routine runs and converges linked `FriendCollabRun`s to `Timeout`
    /// without advancing `botCursors`.
    pub fn sync_grok_routine_timeouts(&self) -> usize {
        let timed_out = self.grok_routine.check_timeouts();
        let mut converged = 0usize;
        for rt in timed_out {
            let link = self
                .grok_routine_collab_links
                .read()
                .unwrap()
                .get(&rt.request_id)
                .cloned();
            if let Some(link) = link {
                if let Ok(Some(_)) = self.transition_collab_run_state(
                    &link.tenant_id,
                    &link.run_id,
                    &link.ctx.device_id,
                    FriendCollabRunState::Timeout,
                    "Grok Routine 回调超时",
                    Some("UPSTREAM_TIMEOUT".to_string()),
                    Some("Grok Routine asynchronous MCP callback timed out".to_string()),
                    Some(true),
                    Some("retry_turn".to_string()),
                    crate::availability::get_official_web_fallback_url("grok")
                        .map(|s| s.to_string()),
                    None,
                ) {
                    converged += 1;
                }
            }
        }
        converged
    }

    /// Triggers a Grok Routine Webhook POST and bridges its lifecycle directly onto `FriendCollabRun`.
    /// HTTP `200`/`202` strictly lands in `FriendCollabRunState::WaitingReply` (`awaitingMcpCallback: true`).
    pub async fn trigger_grok_routine_collab_run(
        self: &Arc<Self>,
        ctx: &RequestContext,
        input: TriggerGrokRoutineCollabInput,
        header_idempotency_key: Option<String>,
    ) -> HubResult<(FriendCollabRun, TriggerGrokRoutineResult)> {
        if input.target_route.provider_id.trim() != "grok" {
            return Err(HubError::invalid_input(
                "Grok Routine trigger requires targetRoute.providerId == \"grok\"",
            ));
        }
        let idem_key = input
            .idempotency_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or(header_idempotency_key)
            .ok_or_else(|| HubError::invalid_input("idempotencyKey is required"))?;
        if input.prompt.trim().is_empty() {
            return Err(HubError::invalid_input("prompt must not be empty"));
        }
        assert_no_secrets(&input.prompt, None).map_err(|e| HubError {
            code: "SECRET_REJECTED".to_string(),
            message: e.message,
            status: StatusCode::FORBIDDEN,
            details: e.details,
        })?;
        if let Some(ref cs) = input.context_summary {
            assert_no_secrets(cs, None).map_err(|e| HubError {
                code: "SECRET_REJECTED".to_string(),
                message: e.message,
                status: StatusCode::FORBIDDEN,
                details: e.details,
            })?;
        }

        // 1. Pre-validate webhook URL & live external call safety gate BEFORE creating a collab run
        let url_policy = WebhookUrlPolicy {
            allow_loopback_stub: self.config.allow_loopback_connectors,
            allowed_official_hosts: GROK_ROUTINE_DEFAULT_OFFICIAL_HOSTS
                .iter()
                .map(|s| s.to_string())
                .collect(),
        };
        let validated_url = validate_grok_webhook_url(&input.webhook_url, &url_policy)?;
        if !validated_url.is_loopback_stub && !self.config.allow_live_grok_routine_requests {
            return Err(HubError::with_details(
                "FORBIDDEN",
                "Live external Grok routine calls are disabled (allow_live_external_requests = false)",
                StatusCode::FORBIDDEN,
                json!({ "bridgeCode": "LIVE_EXTERNAL_CALL_DISABLED" }),
            ));
        }

        // 2. Shared cross-channel anti-loop check against `delegation_guard_state`
        let correlation_id = input
            .correlation_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("corr_{}", generate_uuid_v7(now_ms())));
        let (_, visited, edges, batch_depth, prev_hops, batch_round) =
            DelegationEngine::load_collab_batch_chain_snapshot(self, &correlation_id, None);
        let caller_rk = input.caller_route.route_key();
        let target_rk = input.target_route.route_key();
        DelegationEngine::validate_collab_chain_hop_readonly(
            &caller_rk,
            &target_rk,
            &visited,
            &edges,
            batch_depth,
            batch_round,
            prev_hops + 1,
        )?;

        // 3. Prepare RHEA-680 FriendCollabRun (`Queued`)
        let source_msg_id = input
            .source_message_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("gr_src_{}", idem_key));
        let prepared = self.prepare_collab_run_submission_with_channel(
            ctx,
            &input.source_conversation_id,
            &source_msg_id,
            &input.caller_route,
            input.caller_display_name.as_deref(),
            &input.target_route,
            input.topic_key.as_deref(),
            None,
            None,
            &correlation_id,
            &idem_key,
            &input.prompt,
            &input.prompt,
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            input.timeout_ms.map(|t| t.max(50) as u64),
            None,
            true,
        )?;
        if prepared.deduplicated {
            let existing_req_id = self
                .inner
                .read()
                .unwrap()
                .event_log
                .collab_run_internals
                .get(&prepared.run.run_id)
                .and_then(|m| m.grok_routine_request_id.clone());
            if let Some(req_id) = existing_req_id {
                if let Some(view) = self.grok_routine.get_run(&req_id) {
                    return Ok((
                        prepared.run,
                        TriggerGrokRoutineResult {
                            webhook_http_status: view.webhook_http_status,
                            run: view,
                            deduplicated: true,
                        },
                    ));
                }
            }
        }

        let run_id = prepared.run.run_id.clone();
        let thread_id = prepared.thread.collab_thread_id.clone();

        // 4. Queued -> CompilingContext
        self.transition_collab_run_state(
            &ctx.tenant_id,
            &run_id,
            &ctx.device_id,
            FriendCollabRunState::CompilingContext,
            "整理 Grok Routine 协作上下文",
            None,
            None,
            None,
            None,
            None,
            None,
        )?;

        let ctx_inputs = self.get_collab_thread_context_inputs(&ctx.tenant_id, &thread_id)?;
        let compiled = compile_collab_turn_context(
            &ctx_inputs.thread,
            ctx_inputs.memory.as_ref(),
            &ctx_inputs.backing_messages,
            &ctx_inputs.completed_run_ids,
            &prepared.run.core_question,
            &prepared.prompt_for_friend,
            &[],
            &[],
            &[],
            None,
            None,
            false,
        )?;

        // 5. Persist Dispatching + backing `friend_collab_request` BEFORE external Webhook POST
        let Some((_dispatched, outbound_msg_id, outbound_seq)) =
            self.commit_collab_run_dispatch_with_channel(
                ctx,
                &run_id,
                &compiled.effective_prompt,
                true,
            )?
        else {
            return Err(HubError::new(
                "COLLAB_PERMISSION_REVOKED",
                "Collaboration permission revoked before Grok Routine dispatch",
                StatusCode::FORBIDDEN,
            ));
        };

        // 6. Execute Grok Routine Webhook POST
        let trig_input = TriggerGrokRoutineInput {
            tenant_id: ctx.tenant_id.clone(),
            account_id: ctx.account_id.clone(),
            actor_id: ctx.actor_id.clone(),
            target_routine_id: input.target_routine_id.clone(),
            target_account_id: Some(input.target_route.account_id.clone()),
            source_bot_id: Some(caller_rk.clone()),
            webhook_url: input.webhook_url.clone(),
            idempotency_key: idem_key,
            correlation_id: Some(correlation_id.clone()),
            correlation_chain: input.correlation_chain,
            prompt: compiled.effective_prompt.clone(),
            context_summary: input.context_summary.or(compiled.system_prefix),
            metadata: input.metadata,
            timeout_ms: input.timeout_ms,
            auth: input.auth.map(|a| TriggerGrokRoutineAuth {
                bearer_token: a.bearer_token,
                signing_secret: a.signing_secret,
            }),
        };

        let trig_res = match self.grok_routine.trigger_routine(trig_input).await {
            Ok(res) => res,
            Err(err) => {
                let _ = self.transition_collab_run_state(
                    &ctx.tenant_id,
                    &run_id,
                    &ctx.device_id,
                    FriendCollabRunState::Failed,
                    "Grok Routine 触发失败",
                    Some(err.code.clone()),
                    Some(err.message.clone()),
                    Some(true),
                    Some("retry_turn".to_string()),
                    None,
                    None,
                );
                return Err(err);
            }
        };

        // 7. Record cross-channel hop + strictly map HTTP 200/202 -> `WaitingReply` (NEVER Completed!)
        DelegationEngine::record_collab_chain_hops(
            self,
            &correlation_id,
            None,
            batch_depth,
            &[(caller_rk, target_rk, sha256_hex(&input.prompt))],
        );

        let accepted_now = now_ms();
        {
            let mut inner = self.inner.write().unwrap();
            if let Some(meta) = inner.event_log.collab_run_internals.get_mut(&run_id) {
                meta.accepted_at_ms = Some(accepted_now);
                meta.grok_routine_request_id = Some(trig_res.run.request_id.clone());
            }
            if let Some(r) = inner
                .event_log
                .collab_runs
                .iter_mut()
                .find(|r| r.tenant_id == ctx.tenant_id && r.run_id == run_id)
            {
                r.context_audit = Some(compiled.audit);
            }
            self.persist_event_log(&inner)?;
        }

        let waiting_run = self
            .transition_collab_run_state(
                &ctx.tenant_id,
                &run_id,
                &ctx.device_id,
                FriendCollabRunState::WaitingReply,
                "等待 Grok Routine 异步回调",
                None,
                None,
                None,
                None,
                crate::availability::get_official_web_fallback_url("grok").map(|s| s.to_string()),
                None,
            )?
            .ok_or_else(|| {
                HubError::conflict(
                    "RUN_ALREADY_TERMINAL",
                    "Collab run became terminal before entering waiting_reply",
                )
            })?;

        self.grok_routine_collab_links.write().unwrap().insert(
            trig_res.run.request_id.clone(),
            GrokRoutineCollabLink {
                ctx: ctx.clone(),
                run_id: waiting_run.run_id.clone(),
                outbound_msg_id,
                outbound_seq,
                mode_used: compiled.mode_used,
                tenant_id: ctx.tenant_id.clone(),
            },
        );

        Ok((waiting_run, trig_res))
    }

    /// Handles signed `botark_grok_routine_callback` and advances the linked `FriendCollabRun`.
    /// - Late callback after cancel/timeout -> `409 RUN_ALREADY_TERMINAL` (zero dirty writes/cursor).
    /// - Late callback after mid-flight revocation -> `403 COLLAB_PERMISSION_REVOKED` (zero dirty writes/cursor).
    pub fn handle_grok_routine_collab_callback(
        &self,
        input: GrokRoutineMcpCallbackInput,
        auth: &McpCallbackAuthContext,
    ) -> HubResult<Value> {
        let _ = self.sync_grok_routine_timeouts();
        let req_id = input.request_id.trim().to_string();
        let outcome = input.outcome;
        let reply_text_opt = input.result.as_ref().map(|r| r.text.clone());
        let provider_run_id_opt = input
            .result
            .as_ref()
            .and_then(|r| r.provider_run_id.clone());
        let error_opt = input.error.clone();

        // Check `assert_no_secrets` on inbound callback text too (`403 SECRET_REJECTED`)
        if let Some(ref text) = reply_text_opt {
            if assert_no_secrets(text, None).is_err() {
                return Err(HubError::with_details(
                    "SECRET_REJECTED",
                    "Blocked secret material in Grok Routine callback payload",
                    StatusCode::FORBIDDEN,
                    json!({ "bridgeCode": "SECRET_REJECTED" }),
                ));
            }
        }

        // Delegate Bearer auth + Standard Webhooks HMAC-SHA256 (±300s replay + CT compare) +
        // 5-tuple binding (`requestId`, `tenantId`, `accountId`, `targetRoutineId`, `correlationId`)
        // to `GrokRoutineBridge`.
        let link = self
            .grok_routine_collab_links
            .read()
            .unwrap()
            .get(&req_id)
            .cloned();

        let cb_res = match self.grok_routine.handle_mcp_callback(input, auth) {
            Ok(res) => res,
            Err(err) => {
                // Map late cancel/timeout conflict strictly to `409 RUN_ALREADY_TERMINAL`
                // (or `403 COLLAB_PERMISSION_REVOKED` if the linked FriendCollabRun was revoked!)
                let bridge_code = err
                    .details
                    .as_ref()
                    .and_then(|d| d.get("bridgeCode"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if err.status == StatusCode::CONFLICT
                    && matches!(
                        bridge_code,
                        "RUN_CANCELLED" | "RUN_TIMED_OUT" | "RUN_ALREADY_TERMINAL"
                    )
                {
                    if let Some(ref l) = link {
                        let linked_state = {
                            let inner = self.inner.read().unwrap();
                            inner
                                .event_log
                                .collab_runs
                                .iter()
                                .find(|r| r.tenant_id == l.tenant_id && r.run_id == l.run_id)
                                .map(|r| r.state)
                        };
                        if linked_state == Some(FriendCollabRunState::RevokedCancelled) {
                            return Err(HubError::with_details(
                                "COLLAB_PERMISSION_REVOKED",
                                "Late Grok Routine callback rejected: collaboration permission was revoked",
                                StatusCode::FORBIDDEN,
                                json!({ "bridgeCode": "COLLAB_PERMISSION_REVOKED", "runId": l.run_id }),
                            ));
                        }
                        if bridge_code == "RUN_TIMED_OUT"
                            && linked_state.is_some_and(|s| s.is_active())
                        {
                            let _ = self.transition_collab_run_state(
                                &l.tenant_id,
                                &l.run_id,
                                &l.ctx.device_id,
                                FriendCollabRunState::Timeout,
                                "Grok Routine 回调超时",
                                Some("UPSTREAM_TIMEOUT".to_string()),
                                Some("Grok Routine asynchronous MCP callback timed out".to_string()),
                                Some(true),
                                Some("retry_turn".to_string()),
                                None,
                                None,
                            );
                        }
                    }
                    return Err(HubError::with_details(
                        "RUN_ALREADY_TERMINAL",
                        err.message,
                        StatusCode::CONFLICT,
                        json!({ "bridgeCode": bridge_code }),
                    ));
                }
                return Err(err);
            }
        };

        let Some(link) = link else {
            return Ok(json!({
                "ok": true,
                "deduplicated": cb_res.deduplicated,
                "cursorAdvanced": false,
                "routineRun": cb_res.run
            }));
        };

        let linked_run = {
            let inner = self.inner.read().unwrap();
            inner
                .event_log
                .collab_runs
                .iter()
                .find(|r| r.tenant_id == link.tenant_id && r.run_id == link.run_id)
                .cloned()
        };
        let linked_state = linked_run.as_ref().map(|r| r.state);

        // Always enforce revocation/terminal precedence even on idempotent duplicate callbacks
        if linked_state == Some(FriendCollabRunState::RevokedCancelled) {
            self.grok_routine.mark_run_revoked(&req_id);
            return Err(HubError::with_details(
                "COLLAB_PERMISSION_REVOKED",
                "Late Grok Routine callback rejected: collaboration permission was revoked",
                StatusCode::FORBIDDEN,
                json!({ "runId": link.run_id }),
            ));
        }

        if cb_res.deduplicated {
            if matches!(
                linked_state,
                Some(FriendCollabRunState::Cancelled) | Some(FriendCollabRunState::Timeout)
            ) {
                return Err(HubError::with_details(
                    "RUN_ALREADY_TERMINAL",
                    "Linked FriendCollabRun is already terminal",
                    StatusCode::CONFLICT,
                    json!({ "runId": link.run_id }),
                ));
            }
            return Ok(json!({
                "ok": true,
                "deduplicated": true,
                "cursorAdvanced": false,
                "run": linked_run,
                "routineRun": cb_res.run
            }));
        }

        if linked_state.is_some_and(|s| s.is_terminal()) {
            return Err(HubError::with_details(
                "RUN_ALREADY_TERMINAL",
                "Linked FriendCollabRun is already terminal",
                StatusCode::CONFLICT,
                json!({ "runId": link.run_id }),
            ));
        }

        match outcome {
            GrokRoutineCallbackOutcome::Completed => {
                let reply_text = reply_text_opt.unwrap_or_default();
                let synth = self.transition_collab_run_state(
                    &link.tenant_id,
                    &link.run_id,
                    &link.ctx.device_id,
                    FriendCollabRunState::Synthesizing,
                    "汇总 Grok Routine 异步回调",
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                )?;
                if synth.is_none() {
                    return Err(HubError::conflict(
                        "RUN_ALREADY_TERMINAL",
                        "Linked FriendCollabRun became terminal concurrently",
                    ));
                }

                match self.commit_collab_run_completion(
                    &link.ctx,
                    &link.run_id,
                    &reply_text,
                    &link.outbound_msg_id,
                    link.outbound_seq,
                    provider_run_id_opt,
                    &link.mode_used,
                )? {
                    Some((completed_run, updated_thread, _in_msg_id)) => Ok(json!({
                        "ok": true,
                        "deduplicated": false,
                        "cursorAdvanced": true,
                        "run": completed_run,
                        "collabThread": updated_thread,
                        "routineRun": cb_res.run
                    })),
                    None => {
                        self.grok_routine.mark_run_revoked(&req_id);
                        Err(HubError::with_details(
                            "COLLAB_PERMISSION_REVOKED",
                            "Live permission verification failed before committing Grok Routine callback",
                            StatusCode::FORBIDDEN,
                            json!({ "runId": link.run_id }),
                        ))
                    }
                }
            }
            GrokRoutineCallbackOutcome::Failed => {
                let err_code = error_opt
                    .as_ref()
                    .map(|e| e.code.clone())
                    .unwrap_or_else(|| "ROUTINE_EXECUTION_FAILED".to_string());
                let err_msg = error_opt
                    .as_ref()
                    .map(|e| e.message.clone())
                    .unwrap_or_else(|| "Grok Routine reported failure".to_string());
                let retryable = error_opt.as_ref().map(|e| e.retryable).unwrap_or(true);
                let failed_run = self
                    .transition_collab_run_state(
                        &link.tenant_id,
                        &link.run_id,
                        &link.ctx.device_id,
                        FriendCollabRunState::Failed,
                        "Grok Routine 执行失败",
                        Some(err_code),
                        Some(err_msg),
                        Some(retryable),
                        Some("retry_turn".to_string()),
                        None,
                        None,
                    )?
                    .ok_or_else(|| {
                        HubError::conflict(
                            "RUN_ALREADY_TERMINAL",
                            "Linked FriendCollabRun is already terminal",
                        )
                    })?;
                Ok(json!({
                    "ok": true,
                    "deduplicated": false,
                    "cursorAdvanced": false,
                    "run": failed_run,
                    "routineRun": cb_res.run
                }))
            }
        }
    }

    /// Cancels a Grok Routine run by `requestId`, honestly propagating `local_wait_aborted`
    /// onto both `GrokRoutineBridge` and the linked `FriendCollabRun` with zero cursor advance.
    pub fn cancel_grok_routine_collab_run(
        &self,
        ctx: &RequestContext,
        request_id: &str,
        reason: Option<&str>,
    ) -> HubResult<(Option<FriendCollabRun>, GrokRoutineRunView)> {
        let _ = self.sync_grok_routine_timeouts();
        let link = self
            .grok_routine_collab_links
            .read()
            .unwrap()
            .get(request_id)
            .cloned();
        if let Some(link) = link {
            let (run, _, _) = self.cancel_collab_run(ctx, &link.run_id, reason)?;
            let routine_view = self
                .grok_routine
                .get_run(request_id)
                .ok_or_else(|| HubError::not_found("Unknown Grok routine requestId"))?;
            return Ok((Some(run), routine_view));
        }
        let routine_view =
            self.grok_routine
                .cancel_run(&ctx.tenant_id, &ctx.account_id, request_id, reason)?;
        Ok((None, routine_view))
    }

    /// Helper invoked inside `cancel_collab_run` / `revoke_collab_runs_matching` to keep
    /// `GrokRoutineBridge` synchronized when a linked `FriendCollabRun` terminates.
    pub(crate) fn abort_linked_grok_routine_best_effort(
        &self,
        tenant_id: &str,
        account_id: &str,
        request_id: &str,
        reason: Option<&str>,
    ) {
        if let Some(view) = self.grok_routine.get_run(request_id) {
            if view.status == GrokRoutineRunStatus::Accepted {
                let _ = self
                    .grok_routine
                    .cancel_run(tenant_id, account_id, request_id, reason);
            }
        }
    }
}
