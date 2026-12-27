//! Pull-only relay. Lock order: jobs, then Hub state. Never hold a lock across await.
//! Jobs are ephemeral: startup reconciliation fails interrupted runs, never replays them.
use super::*;
use std::time::Duration;
use FriendCollabRunState as S;

const LEASE_MS: i64 = 35_000;

#[derive(Debug, Clone)]
pub(crate) struct RelayAttachmentGrant {
    pub grant_id: String,
    pub binding_sha256: String,
    pub tenant_id: String,
    pub device_id: String,
    pub node_id: String,
    pub lease_id: String,
    pub run_id: String,
    pub source_conversation_id: String,
    pub target_route_key: String,
    pub attachment_id: String,
    pub name: String,
    pub mime_type: String,
    pub size_bytes: usize,
    pub sha256: String,
    pub expires_at_ms: i64,
    pub max_fetches: u32,
    pub fetch_count: u32,
    pub invalidated: bool,
    pub source_shredded: bool,
}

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
    attachments: Vec<CollabMediaRefSummary>,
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

    pub(crate) fn invalidate_relay_grants_for_run(&self, tenant_id: &str, run_id: &str) {
        let mut grants = self.relay_attachment_grants.lock().unwrap();
        for g in grants.values_mut() {
            if g.tenant_id == tenant_id && g.run_id == run_id {
                g.invalidated = true;
            }
        }
    }

    pub(crate) fn invalidate_relay_grants_for_attachments(
        &self,
        tenant_id: &str,
        attachment_ids: &[String],
    ) {
        if attachment_ids.is_empty() {
            return;
        }
        let mut grants = self.relay_attachment_grants.lock().unwrap();
        for g in grants.values_mut() {
            if g.tenant_id == tenant_id
                && attachment_ids.iter().any(|id| id == &g.attachment_id)
            {
                g.source_shredded = true;
                g.invalidated = true;
            }
        }
    }

    /// Test & runtime helper: expires all active relay attachment grants for a run immediately.
    pub fn expire_relay_grants_for_run(&self, tenant_id: &str, run_id: &str) {
        let mut grants = self.relay_attachment_grants.lock().unwrap();
        for g in grants.values_mut() {
            if g.tenant_id == tenant_id && g.run_id == run_id {
                g.expires_at_ms = now_ms() - 1;
            }
        }
    }

    /// Checks whether at least one online execution node for `route` exists AND (when `attachments`
    /// is non-empty) explicitly authorizes every attachment's MIME, count, and size.
    /// Returns:
    /// - `Ok(false)` when NO online node is available (caller should converge to `NodeOffline`);
    /// - `Ok(true)` when at least one online node satisfies the media gate;
    /// - `Err(RELAY_MEDIA_CAPABILITY_UNSUPPORTED)` when online node(s) exist but NONE authorize the requested media.
    pub(crate) fn check_relay_online_and_media_capable(
        &self,
        ctx: &RequestContext,
        route: &BotRouteTuple,
        attachments: &[CollabMediaRefSummary],
    ) -> HubResult<bool> {
        let inner = self.inner.read().unwrap();
        let key = route.route_key();
        let pinned = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == key)
            .and_then(|b| b.execution_node_id.as_deref());
        let now = now_ms();
        let online_nodes: Vec<&HubExecutionNodeStatus> = inner
            .event_log
            .execution_nodes
            .iter()
            .filter(|n| {
                n.tenant_id == ctx.tenant_id
                    && n.account_id == route.account_id
                    && n.status == "online"
                    && pinned.is_none_or(|id| id == n.node_id)
                    && n.exposed_bot_keys.contains(&key)
                    && now - n.last_heartbeat_at_ms <= DEFAULT_DESKTOP_NODE_TTL_MS
                    && Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &n.device_id, true)
                        .is_ok()
            })
            .collect();
        if online_nodes.is_empty() {
            return Ok(false);
        }
        if attachments.is_empty() {
            return Ok(true);
        }
        let mut last_err: Option<HubError> = None;
        for n in online_nodes {
            match crate::availability::evaluate_local_relay_media_capability(n, &key, attachments) {
                Ok(()) => return Ok(true),
                Err(e) => last_err = Some(e),
            }
        }
        Err(last_err.unwrap_or_else(|| {
            HubError::new(
                "RELAY_MEDIA_CAPABILITY_UNSUPPORTED",
                "No online Local Relay node authorizes the requested media attachments",
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            )
        }))
    }

    pub(crate) async fn wait_relay(
        &self,
        ctx: &RequestContext,
        r: &FriendCollabRun,
        compiled: crate::context_governance::CompiledCollabTurnContext,
        excerpts: Vec<String>,
        attachments: Vec<CollabMediaRefSummary>,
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
            "coreQuestion": r.core_question, "authorizedExcerpts": excerpts,
            "forwardedAttachmentCount": attachments.len(),
            "timeoutMs": timeout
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
                attachments,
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
                drop(jobs);
                self.invalidate_relay_grants_for_run(&ctx.tenant_id, id);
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
            if !j.attachments.is_empty()
                && crate::availability::evaluate_local_relay_media_capability(
                    &node,
                    &route.route_key(),
                    &j.attachments,
                )
                .is_err()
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
            let lease_id = format!("njl_{}", generate_uuid_v7(now));
            let lease_expires_at_ms = now + LEASE_MS;
            j.payload["leaseId"] = json!(lease_id);
            j.payload["leaseExpiresAtMs"] = json!(lease_expires_at_ms);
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
            // Mint short-lived one-time scoped attachment grants (ZERO raw base64 in claim JSON!)
            if !j.attachments.is_empty() {
                let src_conv_id = {
                    let inner = self.inner.read().unwrap();
                    inner
                        .event_log
                        .collab_runs
                        .iter()
                        .find(|r| &r.run_id == id)
                        .map(|r| r.source_conversation_id.clone())
                        .unwrap_or_default()
                };
                let mut grant_views: Vec<Value> = Vec::with_capacity(j.attachments.len());
                let mut grants_guard = self.relay_attachment_grants.lock().unwrap();
                for att in &j.attachments {
                    let Some(ref att_id) = att.attachment_id else {
                        continue;
                    };
                    let (_, binding) = compute_relay_attachment_grant_binding(
                        &ctx.tenant_id,
                        &ctx.device_id,
                        nid,
                        &lease_id,
                        id,
                        att_id,
                    )?;
                    let grant_id = format!("rlg_{}", random_hex(12));
                    let grant = RelayAttachmentGrant {
                        grant_id: grant_id.clone(),
                        binding_sha256: binding,
                        tenant_id: ctx.tenant_id.clone(),
                        device_id: ctx.device_id.clone(),
                        node_id: nid.to_string(),
                        lease_id: lease_id.clone(),
                        run_id: id.clone(),
                        source_conversation_id: src_conv_id.clone(),
                        target_route_key: route.route_key(),
                        attachment_id: att_id.clone(),
                        name: att.name.clone(),
                        mime_type: att.mime_type.clone(),
                        size_bytes: att.size_bytes,
                        sha256: att.sha256.clone(),
                        expires_at_ms: lease_expires_at_ms,
                        max_fetches: 1,
                        fetch_count: 0,
                        invalidated: false,
                        source_shredded: false,
                    };
                    grant_views.push(json!({
                        "grantId": grant.grant_id,
                        "attachmentId": grant.attachment_id,
                        "name": grant.name,
                        "mimeType": grant.mime_type,
                        "sizeBytes": grant.size_bytes,
                        "sha256": grant.sha256,
                        "expiresAtMs": grant.expires_at_ms,
                        "maxFetches": grant.max_fetches
                    }));
                    grants_guard.insert(grant_id, grant);
                }
                j.payload["attachmentGrants"] = Value::Array(grant_views);
            }
            leases.push(j.payload.clone());
            if leases.len() == limit {
                break;
            }
        }
        Ok(leases)
    }

    /// Controlled one-time attachment fetch for Local Relay (`GET /api/hub/v1/nodes/{node}/collab-jobs/{lease}/attachments/{attachment_id}`).
    /// Enforces header-only `X-BotArk-Relay-Grant`, binding hash, expiry, single-use (`maxFetches = 1`),
    /// live run/cancel/revocation status, node online status, and non-shredded source attachment.
    /// Zero blob copies: decrypts the existing encrypted blob in-place using its AAD.
    pub(crate) fn fetch_relay_attachment_with_grant(
        &self,
        ctx: &RequestContext,
        nid: &str,
        lease: &str,
        attachment_id: &str,
        grant_id: &str,
    ) -> HubResult<(Vec<u8>, String, String)> {
        validate_attachment_id(attachment_id)?;
        let node = self.relay_node(ctx, nid)?;
        let now = now_ms();

        let deny_grant = |code: &str, msg: &str, status: StatusCode| -> HubError {
            let mut inner = self.inner.write().unwrap();
            Self::push_audit(
                &mut inner,
                "relay.grant_denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("attachment"),
                Some(attachment_id),
                Some(code),
            );
            let _ = self.persist_security_state(&mut inner);
            HubError::new(code, msg, status)
        };

        let grant = {
            let grants = self.relay_attachment_grants.lock().unwrap();
            let Some(g) = grants.get(grant_id.trim()) else {
                drop(grants);
                return Err(deny_grant(
                    "RELAY_GRANT_INVALID",
                    "Relay attachment grant is unknown or invalid",
                    StatusCode::FORBIDDEN,
                ));
            };
            g.clone()
        };

        if grant.tenant_id != ctx.tenant_id
            || grant.device_id != ctx.device_id
            || grant.node_id != nid
            || grant.lease_id != lease
            || grant.attachment_id != attachment_id
        {
            return Err(deny_grant(
                "RELAY_GRANT_INVALID",
                "Relay attachment grant does not match active lease",
                StatusCode::FORBIDDEN,
            ));
        }
        let (_, expected_binding) = compute_relay_attachment_grant_binding(
            &ctx.tenant_id,
            &ctx.device_id,
            nid,
            lease,
            &grant.run_id,
            attachment_id,
        )?;
        if !safe_equal_str(&grant.binding_sha256, &expected_binding) {
            return Err(deny_grant(
                "RELAY_GRANT_INVALID",
                "Relay attachment grant binding verification failed",
                StatusCode::FORBIDDEN,
            ));
        }
        if grant.source_shredded {
            return Err(deny_grant(
                "ATTACHMENT_SHREDDED",
                "Source attachment was deleted or shredded",
                StatusCode::NOT_FOUND,
            ));
        }
        if grant.invalidated {
            return Err(deny_grant(
                "RELAY_GRANT_INVALID",
                "Relay attachment grant was invalidated by cancel or revocation",
                StatusCode::FORBIDDEN,
            ));
        }
        if now > grant.expires_at_ms {
            return Err(deny_grant(
                "RELAY_GRANT_EXPIRED",
                "Relay attachment grant has expired",
                StatusCode::GONE,
            ));
        }
        if grant.fetch_count >= grant.max_fetches {
            return Err(deny_grant(
                "RELAY_GRANT_INVALID",
                "Relay attachment grant has already been consumed",
                StatusCode::FORBIDDEN,
            ));
        }

        // Check live job lease expiry AND extract `source_ctx` while holding `self.relay.lock()`,
        // then release `jobs` BEFORE acquiring `self.inner` (strictly preserves `relay -> inner`
        // lock ordering and prevents any AB-BA deadlock).
        let source_ctx: RequestContext = {
            let jobs = self.relay.lock().unwrap();
            match jobs.get(&grant.run_id) {
                Some(j) if j.payload["leaseId"].as_str() == Some(lease) => {
                    if j.payload["leaseExpiresAtMs"]
                        .as_i64()
                        .is_some_and(|exp| exp <= now)
                        || j.deadline <= now
                    {
                        drop(jobs);
                        return Err(deny_grant(
                            "RELAY_GRANT_EXPIRED",
                            "Relay job lease has expired",
                            StatusCode::GONE,
                        ));
                    }
                    j.source.clone()
                }
                _ => {
                    drop(jobs);
                    return Err(deny_grant(
                        "RELAY_GRANT_INVALID",
                        "Relay job is no longer active for this lease",
                        StatusCode::FORBIDDEN,
                    ));
                }
            }
        };

        // Live state verification under `self.inner.read()` ONLY (never locks `self.relay` or
        // `self.relay_attachment_grants`). Any denial returns out of this block first so the read
        // lock is dropped before `deny_grant` writes the `relay.grant_denied` audit entry.
        let live_res: Result<(HubAttachmentRecord, Option<String>), (&'static str, &'static str, StatusCode)> = {
            let inner = self.inner.read().unwrap();
            if Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)
                .is_err()
            {
                Err((
                    "RELAY_GRANT_INVALID",
                    "Node device is no longer active",
                    StatusCode::FORBIDDEN,
                ))
            } else if node.status != "online"
                || now - node.last_heartbeat_at_ms > DEFAULT_DESKTOP_NODE_TTL_MS
                || !node.exposed_bot_keys.contains(&grant.target_route_key)
            {
                Err((
                    "RELAY_GRANT_INVALID",
                    "Relay node is offline or no longer exposes target bot",
                    StatusCode::FORBIDDEN,
                ))
            } else {
                let run_opt = inner
                    .event_log
                    .collab_runs
                    .iter()
                    .find(|r| r.tenant_id == ctx.tenant_id && r.run_id == grant.run_id);
                if let Some(run) = run_opt {
                    let cancel_requested = inner
                        .event_log
                        .collab_run_internals
                        .get(&grant.run_id)
                        .is_some_and(|m| m.cancel_requested);
                    if run.state.is_terminal() || cancel_requested {
                        Err((
                            "RELAY_GRANT_INVALID",
                            "Collab run was cancelled, revoked, or already terminated",
                            StatusCode::FORBIDDEN,
                        ))
                    } else if let Some(thread) = inner.event_log.collab_threads.iter().find(|t| {
                        t.tenant_id == ctx.tenant_id && t.collab_thread_id == run.collab_thread_id
                    }) {
                        if thread.status != FriendCollabThreadStatus::Active {
                            Err((
                                "RELAY_GRANT_INVALID",
                                "Collab thread was revoked or archived",
                                StatusCode::FORBIDDEN,
                            ))
                        } else {
                            let perm_ok = self
                                .evaluate_collab_permission_locked(
                                    &inner,
                                    &source_ctx,
                                    &run.caller_route,
                                    &run.target_route,
                                    Some(&run.caller_display_name),
                                )
                                .is_ok_and(|p| {
                                    p.permission_boundary_hash == thread.permission_boundary_hash
                                });
                            if !perm_ok {
                                Err((
                                    "RELAY_GRANT_INVALID",
                                    "Collaboration permission was revoked",
                                    StatusCode::FORBIDDEN,
                                ))
                            } else if let Some(att) = inner.event_log.attachments.iter().find(|a| {
                                a.tenant_id == ctx.tenant_id
                                    && a.conversation_id == grant.source_conversation_id
                                    && a.attachment_id == attachment_id
                            }) {
                                let parent_deleted = !att.parent_message_id.is_empty() && {
                                    let key = conv_composite_key(
                                        &ctx.tenant_id,
                                        &grant.source_conversation_id,
                                    );
                                    inner
                                        .event_log
                                        .messages_by_conversation
                                        .get(&key)
                                        .and_then(|list| {
                                            list.iter()
                                                .find(|m| m.message_id == att.parent_message_id)
                                        })
                                        .is_some_and(|m| m.status == "deleted")
                                };
                                if att.status.as_deref() == Some("shredded") || parent_deleted {
                                    Err((
                                        "ATTACHMENT_SHREDDED",
                                        "Source attachment was deleted or shredded",
                                        StatusCode::NOT_FOUND,
                                    ))
                                } else {
                                    let legacy = if att.content_slot_id.starts_with("blob:") {
                                        None
                                    } else {
                                        inner.content_slots.slots.get(&att.content_slot_id).cloned()
                                    };
                                    Ok((att.clone(), legacy))
                                }
                            } else {
                                Err((
                                    "ATTACHMENT_SHREDDED",
                                    "Source attachment no longer exists",
                                    StatusCode::NOT_FOUND,
                                ))
                            }
                        }
                    } else {
                        Err((
                            "RELAY_GRANT_INVALID",
                            "Collab thread not found",
                            StatusCode::FORBIDDEN,
                        ))
                    }
                } else {
                    Err((
                        "RELAY_GRANT_INVALID",
                        "Collab run not found",
                        StatusCode::FORBIDDEN,
                    ))
                }
            }
        };
        let (att_rec, legacy_slot) = match live_res {
            Ok(pair) => pair,
            Err((code, msg, status)) => return Err(deny_grant(code, msg, status)),
        };

        let bytes = if att_rec.content_slot_id.starts_with("blob:") {
            let aad = build_attachment_aad(
                &att_rec.tenant_id,
                &att_rec.conversation_id,
                &att_rec.attachment_id,
            );
            match self.storage.get_attachment_blob(&att_rec.attachment_id, &aad)? {
                Some(b) => b,
                None => {
                    return Err(deny_grant(
                        "ATTACHMENT_SHREDDED",
                        "Source attachment blob was shredded",
                        StatusCode::NOT_FOUND,
                    ));
                }
            }
        } else if let Some(s) = legacy_slot {
            BASE64_STD
                .decode(s.trim())
                .unwrap_or_else(|_| s.as_bytes().to_vec())
        } else {
            return Err(deny_grant(
                "ATTACHMENT_SHREDDED",
                "Source attachment blob was shredded",
                StatusCode::NOT_FOUND,
            ));
        };

        let actual_sha = sha256_bytes_hex(&bytes);
        if !grant.sha256.is_empty() && !safe_equal_str(&actual_sha, &grant.sha256) {
            return Err(deny_grant(
                "ATTACHMENT_INTEGRITY_MISMATCH",
                "Attachment SHA-256 digest mismatch",
                StatusCode::INTERNAL_SERVER_ERROR,
            ));
        }

        // Consume one-time fetch atomically (release `grants` lock before any `deny_grant` audit write)
        let consume_err: Option<(&'static str, &'static str, StatusCode)> = {
            let mut grants = self.relay_attachment_grants.lock().unwrap();
            match grants.get_mut(grant_id.trim()) {
                None => Some((
                    "RELAY_GRANT_INVALID",
                    "Relay attachment grant vanished",
                    StatusCode::FORBIDDEN,
                )),
                Some(g) if g.source_shredded => Some((
                    "ATTACHMENT_SHREDDED",
                    "Source attachment was deleted or shredded",
                    StatusCode::NOT_FOUND,
                )),
                Some(g) if g.invalidated || g.fetch_count >= g.max_fetches => Some((
                    "RELAY_GRANT_INVALID",
                    "Relay attachment grant already consumed or invalidated",
                    StatusCode::FORBIDDEN,
                )),
                Some(g) => {
                    g.fetch_count += 1;
                    None
                }
            }
        };
        if let Some((code, msg, status)) = consume_err {
            return Err(deny_grant(code, msg, status));
        }

        let sniffed_mime = att_rec
            .sniffed_mime_type
            .clone()
            .unwrap_or_else(|| att_rec.mime_type.clone());
        Ok((bytes, sniffed_mime, actual_sha))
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
        let mut pending_relay_artifacts: Vec<(crate::connectors::ConnectorGeneratedArtifact, Option<String>)> =
            Vec::new();
        if complete {
            match body["outcome"].as_str() {
                Some("completed") => {
                    if r.state == S::WaitingApproval {
                        return Err(HubError::conflict(
                            "APPROVAL_REQUIRED",
                            "Resume approval first",
                        ));
                    }
                    // Validate optional `outputArtifacts` against node's explicit outbound artifact capability gate (`RHEA-731` §3.2 / §4)
                    if let Some(arr) = body.get("outputArtifacts").and_then(|v| v.as_array()) {
                        if !arr.is_empty() {
                            let mut cap_checks: Vec<(String, usize)> = Vec::with_capacity(arr.len());
                            for item in arr {
                                let mime = item
                                    .get("mimeType")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .ok_or_else(|| {
                                        HubError::invalid_input(
                                            "outputArtifacts[].mimeType is required",
                                        )
                                    })?;
                                let b64 = item
                                    .get("dataBase64")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .ok_or_else(|| {
                                        HubError::invalid_input(
                                            "outputArtifacts[].dataBase64 is required",
                                        )
                                    })?;
                                let approx_bytes = (b64.len() / 4) * 3;
                                cap_checks.push((mime.to_string(), approx_bytes));
                                pending_relay_artifacts.push((
                                    crate::connectors::ConnectorGeneratedArtifact {
                                        name: item
                                            .get("name")
                                            .and_then(|v| v.as_str())
                                            .map(String::from),
                                        mime_type: mime.to_string(),
                                        data_base64: b64.to_string(),
                                        size_bytes: approx_bytes,
                                    },
                                    item.get("sha256")
                                        .and_then(|v| v.as_str())
                                        .map(String::from),
                                ));
                            }
                            let node_snap = node.clone();
                            if let Err(err) =
                                crate::availability::evaluate_local_relay_outbound_artifact_capability(
                                    &node_snap,
                                    &r.target_route_key,
                                    &cap_checks,
                                )
                            {
                                Self::push_audit(
                                    &mut inner,
                                    "relay.artifact_denied",
                                    "deny",
                                    Some(&ctx.tenant_id),
                                    Some(&ctx.actor_id),
                                    Some(&ctx.device_id),
                                    Some(&r.source_conversation_id),
                                    Some("collab_run"),
                                    Some(&r.run_id),
                                    Some(&err.code),
                                );
                                let _ = self.persist_security_state(&mut inner);
                                return Err(err);
                            }
                        }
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
            let staged_artifacts = if !pending_relay_artifacts.is_empty() {
                let raw_arts: Vec<crate::connectors::ConnectorGeneratedArtifact> =
                    pending_relay_artifacts.iter().map(|(a, _)| a.clone()).collect();
                let exp_shas: Vec<Option<String>> =
                    pending_relay_artifacts.iter().map(|(_, s)| s.clone()).collect();
                self.stage_collab_output_artifacts(
                    &j.source,
                    &r,
                    &raw_arts,
                    Some(&exp_shas),
                    "local_authorized_node",
                    "local_node_output",
                    Some(nid),
                )?
            } else {
                Vec::new()
            };
            let output_artifact_count = staged_artifacts.len();
            if self
                .transition_collab_run_state(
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
                .is_none()
            {
                self.shred_staged_output_artifacts(&staged_artifacts);
                return Err(terminal());
            }
            let (mds, dmode) = if !j.attachments.is_empty() {
                (
                    Some(CollabMediaDeliveryStatus::ForwardedScopedRead),
                    Some(CollabMediaDeliveryMode::ScopedRelayGrant),
                )
            } else {
                (Some(CollabMediaDeliveryStatus::None), None)
            };
            let committed = self.commit_collab_run_completion_with_artifacts(
                &j.source,
                id,
                reply,
                msg,
                *seq,
                Some(sid.into()),
                &j.mode,
                staged_artifacts,
                mds,
                dmode,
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
                json!({"ok":true,"runId":id,"state":"completed","cursorAdvanced":true,"collabProviderSessionIdBound":sid,"outputArtifactCount":output_artifact_count}),
            );
        }
        Ok(
            json!({"ok":true,"runId":id,"state":next,"cursorAdvanced":false,"cancellationOutcome":body["cancellationOutcome"]}),
        )
    }
}
