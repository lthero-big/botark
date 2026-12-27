//! Pull-only relay. Lock order: jobs, then Hub state. Never hold a lock across await.
//! Jobs are ephemeral: startup reconciliation fails interrupted runs, never replays them.
use super::*;
use std::time::Duration;
use FriendCollabRunState as S;

const LEASE_MS: i64 = 35_000;
pub(super) struct Job {
    source: RequestContext,
    payload: Value,
    prompt: String,
    mode: String,
    deadline: i64,
    owner: Option<(String, String)>,
    outbound: Option<(String, u64)>,
    resume: Option<S>,
    reply: Option<String>,
}

fn denied(code: &str) -> HubError {
    HubError::new(code, code, StatusCode::FORBIDDEN)
}
fn terminal() -> HubError {
    HubError::conflict("RUN_ALREADY_TERMINAL", "Relay run already closed")
}
pub(crate) fn check_payload(body: &Value) -> HubResult<()> {
    assert_no_secrets("", Some(body)).map_err(|_| denied("SECRET_REJECTED"))
}

impl HubEngine {
    pub(crate) fn relay_online(
        &self,
        ctx: &RequestContext,
        route: &BotRouteTuple,
        node: Option<&str>,
    ) -> bool {
        let inner = self.inner.read().unwrap();
        let key = route.route_key();
        let pinned = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == key)
            .and_then(|b| b.execution_node_id.as_deref());
        inner.event_log.execution_nodes.iter().any(|n| {
            n.tenant_id == ctx.tenant_id
                && n.account_id == route.account_id
                && n.status == "online"
                && node.is_none_or(|id| id == n.node_id)
                && pinned.is_none_or(|id| id == n.node_id)
                && n.exposed_bot_keys.contains(&key)
                && now_ms() - n.last_heartbeat_at_ms <= DEFAULT_DESKTOP_NODE_TTL_MS
                && Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &n.device_id, true)
                    .is_ok()
        })
    }

    pub(crate) async fn wait_relay(
        &self,
        ctx: &RequestContext,
        r: &FriendCollabRun,
        compiled: crate::context_governance::CompiledCollabTurnContext,
        excerpts: Vec<String>,
        timeout: u64,
    ) -> HubResult<(FriendCollabRun, Option<String>)> {
        let id = &r.run_id;
        let deadline = now_ms() + timeout as i64;
        let payload = json!({
            "runId": id, "collabThreadId": r.collab_thread_id,
            "collabScopeKey": r.collab_scope_key, "dedupKey": r.dedup_key,
            "targetRoute": r.target_route, "callerRoute": r.caller_route,
            "callerDisplayName": r.caller_display_name, "topicKey": r.topic_key,
            "turnIndex": r.turn_index, "isolatedSessionMode": "fresh_session",
            "includesFullHistory": false, "collabProviderSessionId": compiled.provider_session_id_to_send,
            "systemPrefix": compiled.system_prefix.unwrap_or_default(),
            "coreQuestion": r.core_question, "authorizedExcerpts": excerpts, "timeoutMs": timeout
        });
        if let Err(e) = check_payload(&payload) {
            self.transition_collab_run_state(
                &ctx.tenant_id,
                id,
                &ctx.device_id,
                S::Failed,
                "敏感信息已拦截",
                Some(e.code.clone()),
                None,
                Some(false),
                None,
                None,
                None,
            )?;
            return Err(e);
        }
        self.relay.lock().unwrap().insert(
            id.clone(),
            Job {
                source: ctx.clone(),
                payload,
                prompt: compiled.effective_prompt,
                mode: compiled.mode_used,
                deadline,
                owner: None,
                outbound: None,
                resume: None,
                reply: None,
            },
        );
        loop {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let mut jobs = self.relay.lock().unwrap();
            let job = jobs.get(id).unwrap();
            let (run, accepted, cancelled) = {
                let inner = self.inner.read().unwrap();
                let log = &inner.event_log;
                (
                    log.collab_runs
                        .iter()
                        .find(|x| x.run_id == *id)
                        .unwrap()
                        .clone(),
                    log.collab_run_internals[id].accepted_at_ms.is_some(),
                    log.collab_run_internals[id].cancel_requested,
                )
            };
            if run.state.is_terminal() {
                let reply = jobs.remove(id).unwrap().reply;
                return Ok((run, reply));
            }
            let now = now_ms();
            let expired = job.payload["leaseExpiresAtMs"]
                .as_i64()
                .is_some_and(|t| t <= now);
            let offline = !self.relay_online(
                ctx,
                &r.target_route,
                job.owner.as_ref().map(|o| o.0.as_str()),
            );
            if expired || offline || now >= deadline {
                if cancelled {
                    let mut inner = self.inner.write().unwrap();
                    if let Some(run) = inner
                        .event_log
                        .collab_runs
                        .iter_mut()
                        .find(|r| r.run_id == *id && r.state.is_active())
                    {
                        run.cancellation_outcome = Some("local_wait_aborted".into());
                    }
                    drop(inner);
                    self.transition_collab_run_state(
                        &ctx.tenant_id,
                        id,
                        &ctx.device_id,
                        S::Cancelled,
                        "本地等待已停止",
                        None,
                        None,
                        Some(false),
                        None,
                        None,
                        None,
                    )?;
                    continue;
                }
                let (state, code) = if accepted && (expired || offline) {
                    (S::Failed, "NODE_DISCONNECTED_AFTER_ACCEPT")
                } else if run.state == S::WaitingApproval || accepted {
                    (S::Timeout, "UPSTREAM_TIMEOUT")
                } else {
                    if run.state == S::CompilingContext {
                        self.transition_collab_run_state(
                            &ctx.tenant_id,
                            id,
                            &ctx.device_id,
                            S::Dispatching,
                            "等待节点",
                            None,
                            None,
                            None,
                            None,
                            None,
                            None,
                        )?;
                    }
                    (S::NodeOffline, "EXECUTION_NODE_OFFLINE")
                };
                self.transition_collab_run_state(
                    &ctx.tenant_id,
                    id,
                    &ctx.device_id,
                    state,
                    "节点执行中止",
                    Some(code.into()),
                    None,
                    Some(true),
                    Some("retry_turn".into()),
                    None,
                    None,
                )?;
            }
        }
    }

    fn relay_node(&self, ctx: &RequestContext, nid: &str) -> HubResult<HubExecutionNodeStatus> {
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
        inner
            .event_log
            .execution_nodes
            .iter()
            .find(|n| {
                n.tenant_id == ctx.tenant_id
                    && n.node_id == nid
                    && n.account_id == ctx.account_id
                    && n.owner_id == ctx.actor_id
                    && n.device_id == ctx.device_id
            })
            .cloned()
            .ok_or_else(|| denied("NODE_LEASE_MISMATCH"))
    }

    pub(crate) fn claim(
        &self,
        ctx: &RequestContext,
        nid: &str,
        body: &Value,
    ) -> HubResult<Vec<Value>> {
        let keys = body["exposedBotKeys"]
            .as_array()
            .ok_or_else(|| HubError::invalid_input("exposedBotKeys required"))?;
        let limit = body["maxJobs"].as_u64().unwrap_or(1).clamp(1, 4) as usize;
        let mut jobs = self.relay.lock().unwrap();
        let node = self.relay_node(ctx, nid)?;
        if keys.iter().any(|key| {
            !key.as_str()
                .is_some_and(|s| node.exposed_bot_keys.iter().any(|k| k == s))
        }) {
            return Err(denied("NODE_LEASE_MISMATCH"));
        }
        let mut leases = vec![];
        for (id, j) in jobs.iter_mut() {
            if j.source.tenant_id != ctx.tenant_id || j.owner.is_some() || now_ms() >= j.deadline {
                continue;
            }
            let route: BotRouteTuple = serde_json::from_value(j.payload["targetRoute"].clone())
                .map_err(|_| HubError::internal("Invalid relay route"))?;
            if route.account_id != ctx.account_id
                || !keys.contains(&json!(route.route_key()))
                || !node.exposed_bot_keys.contains(&route.route_key())
                || !self.relay_online(ctx, &route, Some(nid))
                || body["supportedProviders"]
                    .as_array()
                    .is_some_and(|a| !a.contains(&json!(route.provider_id)))
            {
                continue;
            }
            let Some((_, msg, seq)) = self.commit_collab_run_dispatch(&j.source, id, &j.prompt)?
            else {
                continue;
            };
            j.owner = Some((nid.into(), ctx.device_id.clone()));
            j.outbound = Some((msg, seq));
            let now = now_ms();
            j.payload["leaseId"] = json!(format!("njl_{}", generate_uuid_v7(now)));
            j.payload["leaseExpiresAtMs"] = json!(now + LEASE_MS);
            {
                let mut inner = self.inner.write().unwrap();
                let lease = j.payload["leaseId"].as_str().unwrap();
                if !inner
                    .event_log
                    .collab_runs
                    .iter()
                    .any(|r| &r.run_id == id && r.state == S::Dispatching)
                {
                    continue;
                }
                Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
                let meta = inner.event_log.collab_run_internals.get_mut(id).unwrap();
                meta.relay_node_id = Some(nid.to_owned());
                meta.relay_device_id = Some(ctx.device_id.clone());
                meta.lease_binding = Some(sha256_hex(&format!("{}:{nid}:{lease}", ctx.device_id)));
                self.persist_event_log(&inner)?;
            }
            leases.push(j.payload.clone());
            if leases.len() == limit {
                break;
            }
        }
        Ok(leases)
    }

    pub(crate) fn update_job(
        &self,
        ctx: &RequestContext,
        nid: &str,
        lease: &str,
        body: &Value,
        complete: bool,
    ) -> HubResult<Value> {
        let mut jobs = self.relay.lock().unwrap();
        self.relay_node(ctx, nid)?;
        let Some((id, j)) = jobs.iter_mut().find(|(_, j)| j.payload["leaseId"] == lease) else {
            let inner = self.inner.read().unwrap();
            let binding = sha256_hex(&format!("{}:{nid}:{lease}", ctx.device_id));
            if inner.event_log.collab_run_internals.iter().any(|(id, m)| {
                m.lease_binding.as_deref() == Some(binding.as_str())
                    && inner.event_log.collab_runs.iter().any(|r| {
                        &r.run_id == id
                            && r.tenant_id == ctx.tenant_id
                            && r.state == S::RevokedCancelled
                    })
            }) {
                if !complete {
                    return Ok(
                        json!({"ok":true,"runState":"revoked_cancelled","cancelRequested":true,"revoked":true,"cancelReason":"COLLAB_PERMISSION_REVOKED"}),
                    );
                }
                return Err(denied("COLLAB_PERMISSION_REVOKED"));
            }
            if inner
                .event_log
                .collab_run_internals
                .values()
                .any(|m| m.lease_binding.as_deref() == Some(binding.as_str()))
            {
                return Err(terminal());
            }
            return Err(denied("NODE_LEASE_MISMATCH"));
        };
        if j.source.tenant_id != ctx.tenant_id
            || j.owner != Some((nid.into(), ctx.device_id.clone()))
        {
            return Err(denied("NODE_LEASE_MISMATCH"));
        }
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        let idx = inner
            .event_log
            .collab_runs
            .iter()
            .position(|r| &r.run_id == id)
            .ok_or_else(terminal)?;
        let r = inner.event_log.collab_runs[idx].clone();
        let revoked = r.state == S::RevokedCancelled;
        if revoked && complete {
            return Err(denied("COLLAB_PERMISSION_REVOKED"));
        }
        if r.state.is_terminal() && !revoked && r.state != S::Cancelled {
            return Err(terminal());
        }
        if j.deadline <= now || j.payload["leaseExpiresAtMs"].as_i64().unwrap() <= now {
            return Err(HubError::conflict("NODE_LEASE_EXPIRED", "Lease expired"));
        }
        let node = inner
            .event_log
            .execution_nodes
            .iter()
            .find(|n| n.tenant_id == ctx.tenant_id && n.node_id == nid)
            .unwrap();
        if node.status != "online"
            || now - node.last_heartbeat_at_ms > DEFAULT_DESKTOP_NODE_TTL_MS
            || !node.exposed_bot_keys.contains(&r.target_route_key)
            || ctx.account_id != r.target_route.account_id
        {
            return Err(denied("NODE_LEASE_MISMATCH"));
        }
        check_payload(body)?;
        let meta = &inner.event_log.collab_run_internals[id];
        let cancel = meta.cancel_requested || r.state == S::Cancelled || revoked;
        if cancel && !complete {
            return Ok(
                json!({"ok":true,"runState":r.state,"leaseExpiresAtMs":j.payload["leaseExpiresAtMs"],"cancelRequested":true,"revoked":revoked,"cancelReason":if revoked{"COLLAB_PERMISSION_REVOKED"}else{"USER_CANCELLED"}}),
            );
        }
        if r.state.is_terminal() || cancel && body["outcome"] != "cancelled" {
            return Err(terminal());
        }
        let accepted = body["acceptedAtMs"].as_i64().filter(|n| *n > 0);
        let next;
        let mut reason = None;
        let mut cancellation = None;
        let mut approval = None;
        let mut success = None;
        if complete {
            match body["outcome"].as_str() {
                Some("completed") => {
                    if r.state == S::WaitingApproval {
                        return Err(HubError::conflict(
                            "APPROVAL_REQUIRED",
                            "Resume approval first",
                        ));
                    }
                    let reply = body["replyText"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .ok_or_else(|| HubError::invalid_input("replyText required"))?;
                    let sid = body["providerSessionId"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            HubError::invalid_input("Isolated provider session required")
                        })?;
                    if j.payload["collabProviderSessionId"]
                        .as_str()
                        .is_some_and(|old| old != sid)
                    {
                        return Err(denied("NODE_LEASE_MISMATCH"));
                    }
                    if inner.event_log.bot_cursors.values().any(|cursor| {
                        cursor.bot_id == r.target_route_key
                            && cursor.conversation_id != r.collab_thread_id
                            && cursor.provider_session_id.as_deref() == Some(sid)
                    }) || inner.event_log.collab_threads.iter().any(|t| {
                        t.tenant_id == ctx.tenant_id
                            && t.collab_thread_id != r.collab_thread_id
                            && t.collab_provider_session_id.as_deref() == Some(sid)
                    }) {
                        return Err(denied("NODE_LEASE_MISMATCH"));
                    }
                    success = Some((reply, sid));
                    next = S::WaitingReply;
                }
                Some("cancelled") => {
                    let outcome = body["cancellationOutcome"].as_str().unwrap_or("");
                    if !(outcome == "local_wait_aborted"
                        || outcome == "remote_interrupted"
                            && r.target_route.provider_id != "gemini-web"
                        || outcome == "queued_cancelled"
                            && meta.accepted_at_ms.is_none()
                            && accepted.is_none())
                    {
                        return Err(HubError::invalid_input("Invalid cancellation outcome"));
                    }
                    cancellation = Some(outcome.to_owned());
                    next = S::Cancelled;
                }
                Some("failed") => {
                    next = S::Failed;
                    reason = Some("NODE_EXECUTION_FAILED")
                }
                Some("auth_expired") => {
                    next = S::Failed;
                    reason = Some("PROVIDER_AUTH_EXPIRED")
                }
                Some("timeout") => {
                    next = S::Timeout;
                    reason = Some("UPSTREAM_TIMEOUT")
                }
                _ => return Err(HubError::invalid_input("Unknown outcome")),
            }
        } else {
            match body["phase"].as_str() {
                Some("waiting_platform_approval") => {
                    let reference = body["platformApprovalRef"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| HubError::invalid_input("platformApprovalRef required"))?;
                    if r.state != S::WaitingApproval {
                        j.resume = Some(r.state)
                    }
                    approval = Some(reference.to_owned());
                    next = S::WaitingApproval;
                }
                Some("dispatching") => next = S::Dispatching,
                Some("accepted_by_platform" | "streaming") => next = S::WaitingReply,
                _ => return Err(HubError::invalid_input("Unknown phase")),
            }
            if next != S::WaitingApproval
                && ((r.state == S::WaitingApproval && j.resume != Some(next))
                    || (r.state == S::WaitingReply && next == S::Dispatching))
            {
                return Err(HubError::conflict(
                    "INVALID_STATE_TRANSITION",
                    "Invalid relay resume",
                ));
            }
        }
        let meta = inner.event_log.collab_run_internals.get_mut(id).unwrap();
        meta.platform_approval_ref = approval;
        meta.accepted_at_ms = meta
            .accepted_at_ms
            .or(accepted)
            .or_else(|| (next == S::WaitingReply).then_some(now));
        let run = &mut inner.event_log.collab_runs[idx];
        if next != r.state {
            run.state = next;
            run.updated_at_ms = now;
            run.stage_label = match next {
                S::WaitingApproval => "等待平台审批",
                S::WaitingReply => "等待回复",
                S::Dispatching => "发送中",
                _ => next.as_str(),
            }
            .into();
            if next == S::WaitingApproval {
                run.native_web_url = crate::availability::get_official_web_fallback_url(
                    &run.target_route.provider_id,
                )
                .map(|s| s.trim_end_matches('/').into());
            }
            run.cancellation_outcome = cancellation;
            run.error_code = reason.map(String::from);
            run.retryable = reason.is_some();
            if next.is_terminal() {
                run.completed_at_ms = Some(now)
            }
            if reason == Some("PROVIDER_AUTH_EXPIRED") {
                run.recovery_action = Some("reauthorize_connector".into())
            }
            let snapshot = run.clone();
            let ev =
                Self::append_collab_run_event_locked(&mut inner, &snapshot, &ctx.device_id, now);
            self.persist_event_log(&inner)?;
            self.broadcast_event_locked(&inner, &ev);
        } else {
            self.persist_event_log(&inner)?
        }
        drop(inner);
        if !complete {
            j.payload["leaseExpiresAtMs"] = json!(now + LEASE_MS);
            return Ok(
                json!({"ok":true,"leaseExpiresAtMs":now+LEASE_MS,"runState":next,"waitingOn":if next==S::WaitingApproval{"approval"}else{"running"},"cancelRequested":false,"revoked":false}),
            );
        }
        if let Some((reply, sid)) = success {
            let (msg, seq) = j.outbound.as_ref().unwrap();
            self.transition_collab_run_state(
                &ctx.tenant_id,
                id,
                &ctx.device_id,
                S::Synthesizing,
                "汇总回复",
                None,
                None,
                None,
                None,
                None,
                None,
            )?
            .ok_or_else(terminal)?;
            let committed = self.commit_collab_run_completion(
                &j.source,
                id,
                reply,
                msg,
                *seq,
                Some(sid.into()),
                &j.mode,
            );
            match committed {
                Ok(Some(_)) => {}
                Ok(None) => return Err(denied("COLLAB_PERMISSION_REVOKED")),
                Err(err) => {
                    self.transition_collab_run_state(
                        &ctx.tenant_id,
                        id,
                        &ctx.device_id,
                        S::Failed,
                        "结果未提交",
                        Some(err.code.clone()),
                        None,
                        Some(true),
                        None,
                        None,
                        None,
                    )?;
                    return Err(err);
                }
            }
            j.reply = Some(reply.into());
            return Ok(
                json!({"ok":true,"runId":id,"state":"completed","cursorAdvanced":true,"collabProviderSessionIdBound":sid}),
            );
        }
        Ok(
            json!({"ok":true,"runId":id,"state":next,"cursorAdvanced":false,"cancellationOutcome":body["cancellationOutcome"]}),
        )
    }
}
