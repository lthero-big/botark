//! Pull-only relay. Lock order: jobs, then Hub state. Never hold a lock across await.
//! Jobs are ephemeral: startup reconciliation fails interrupted runs, never replays them.
use super::relay_consult::{self, ConsultTrigger, PendingRelayConsult, RelayConsultPlan};
use super::*;
use std::time::Duration;
use FriendCollabRunState as S;

const LEASE_MS: i64 = 35_000;
pub(crate) const RELAY_PROGRESS_WS_THROTTLE_MS: i64 = 500;
pub(crate) const MAX_PROGRESS_PREVIEW_CHARS: usize = 200;
const ALLOWED_CANCELLATION_OUTCOMES: &[&str] = &[
    "queued_cancelled",
    "remote_interrupted",
    "local_wait_aborted",
    "revoked_cancelled",
];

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

/// State a relay transaction may change, captured under the write lock before the first change.
/// Events and jobs are only ever appended, so their old lengths are enough to drop new ones.
pub(super) struct RelayUndo {
    events: usize,
    log_seq: u64,
    job_count: usize,
    jobs: Vec<(usize, GroupRelayJobRecord)>,
    cursors: Vec<(String, Option<BotConversationCursor>)>,
    runs: Vec<(usize, FriendCollabRun, Option<PersistedCollabRunInternal>)>,
    run_count: usize,
    thread_count: usize,
    threads: Vec<(usize, FriendCollabThread)>,
    conversation_count: usize,
    conversations: Vec<ConversationUndo>,
    dedup: Vec<(String, Option<PersistedCollabDedupEntry>)>,
}

/// A conversation about to receive messages. `messages` is `None` when it had no list yet.
struct ConversationUndo {
    key: String,
    idx: usize,
    latest_seq: u64,
    updated_at_ms: i64,
    messages: Option<usize>,
}

/// Who receives a run's lease. Saved together with the dispatch.
pub(super) struct RunLease<'a> {
    pub node_id: &'a str,
    pub device_id: &'a str,
    pub binding: String,
}

impl RelayUndo {
    pub(super) fn begin(inner: &HubInner) -> Self {
        let log = &inner.event_log;
        Self {
            events: log.events.len(),
            log_seq: log.latest_log_seq,
            job_count: log.group_relay_jobs.len(),
            jobs: Vec::new(),
            cursors: Vec::new(),
            runs: Vec::new(),
            run_count: log.collab_runs.len(),
            thread_count: log.collab_threads.len(),
            threads: Vec::new(),
            conversation_count: log.conversations.len(),
            conversations: Vec::new(),
            dedup: Vec::new(),
        }
    }

    pub(super) fn job(&mut self, inner: &HubInner, idx: usize) {
        self.jobs.push((idx, inner.event_log.group_relay_jobs[idx].clone()));
    }

    fn cursor(&mut self, inner: &HubInner, job: &GroupRelayJobRecord) {
        let key = relay_cursor_key(job);
        let old = inner.event_log.bot_cursors.get(&key).cloned();
        self.cursors.push((key, old));
    }

    pub(super) fn run(&mut self, inner: &HubInner, idx: usize) {
        let run = inner.event_log.collab_runs[idx].clone();
        let internal = inner.event_log.collab_run_internals.get(&run.run_id).cloned();
        self.runs.push((idx, run, internal));
    }

    pub(super) fn thread(&mut self, inner: &HubInner, idx: usize) {
        self.threads.push((idx, inner.event_log.collab_threads[idx].clone()));
    }

    pub(super) fn dedup(&mut self, inner: &HubInner, key: &str) {
        let old = inner.event_log.collab_dedup_ledger.get(key).cloned();
        self.dedup.push((key.to_string(), old));
    }

    /// Call before appending messages; new messages and their stored text are dropped on restore.
    pub(super) fn conversation(&mut self, inner: &HubInner, tenant_id: &str, id: &str) {
        let log = &inner.event_log;
        let found = log
            .conversations
            .iter()
            .position(|c| c.tenant_id == tenant_id && c.conversation_id == id);
        if let Some(idx) = found {
            let key = conv_composite_key(tenant_id, id);
            self.conversations.push(ConversationUndo {
                idx,
                latest_seq: log.conversations[idx].latest_seq,
                updated_at_ms: log.conversations[idx].updated_at_ms,
                messages: log.messages_by_conversation.get(&key).map(Vec::len),
                key,
            });
        }
    }

    pub(super) fn restore(self, inner: &mut HubInner) {
        let log = &mut inner.event_log;
        for c in self.conversations.into_iter().rev() {
            log.conversations[c.idx].latest_seq = c.latest_seq;
            log.conversations[c.idx].updated_at_ms = c.updated_at_ms;
            if let Some(list) = log.messages_by_conversation.get_mut(&c.key) {
                for added in list.drain(c.messages.unwrap_or(0)..) {
                    inner.content_slots.slots.remove(&added.current_content_slot_id);
                }
            }
            if c.messages.is_none() {
                log.messages_by_conversation.remove(&c.key);
            }
        }
        log.conversations.truncate(self.conversation_count);
        for (idx, thread) in self.threads.into_iter().rev() {
            log.collab_threads[idx] = thread;
        }
        log.collab_threads.truncate(self.thread_count);
        for (key, old) in self.dedup.into_iter().rev() {
            match old {
                Some(e) => log.collab_dedup_ledger.insert(key, e),
                None => log.collab_dedup_ledger.remove(&key),
            };
        }
        for run in log.collab_runs.drain(self.run_count..) {
            log.collab_run_internals.remove(&run.run_id);
        }
        log.events.truncate(self.events);
        log.latest_log_seq = self.log_seq;
        // Newest first, so the oldest snapshot of an entry wins.
        for (idx, job) in self.jobs.into_iter().rev() {
            log.group_relay_jobs[idx] = job;
        }
        log.group_relay_jobs.truncate(self.job_count);
        for (key, old) in self.cursors.into_iter().rev() {
            match old {
                Some(c) => log.bot_cursors.insert(key, c),
                None => log.bot_cursors.remove(&key),
            };
        }
        for (idx, run, internal) in self.runs.into_iter().rev() {
            if let Some(m) = internal {
                log.collab_run_internals.insert(run.run_id.clone(), m);
            }
            log.collab_runs[idx] = run;
        }
    }
}

fn relay_cursor_key(job: &GroupRelayJobRecord) -> String {
    format!("{}::{}::{}", job.tenant_id, job.conversation_id, job.target_route_key)
}

impl HubEngine {
    /// Saves the transaction and only then tells clients. A failed save leaves memory as it was.
    pub(super) fn commit_relay_locked(
        &self,
        inner: &mut HubInner,
        undo: RelayUndo,
        events: &[HubEvent],
    ) -> HubResult<()> {
        // Message text goes first; the other order could save a message without its text.
        let has_text = !undo.conversations.is_empty();
        if has_text {
            if let Err(e) = self.persist_content_slots(inner) {
                undo.restore(inner);
                return Err(e);
            }
        }
        if let Err(e) = self.persist_event_log(inner) {
            undo.restore(inner);
            // Nothing refers to the saved text now. If this fails too, the next save drops it.
            if has_text {
                let _ = self.persist_content_slots(inner);
            }
            return Err(e);
        }
        for ev in events {
            self.broadcast_event_locked(inner, ev);
        }
        Ok(())
    }

    pub(crate) fn relay_online(
        &self,
        ctx: &RequestContext,
        route: &BotRouteTuple,
        node: Option<&str>,
    ) -> bool {
        if !crate::availability::supports_local_auto_collab_relay(&route.provider_id) {
            return false;
        }
        let inner = self.inner.read().unwrap();
        let key = route.route_key();
        let bot_opt = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == key);
        if let Some(b) = bot_opt {
            if !b.enabled
                || crate::availability::effective_connector_state_for_bot(b) != "ready"
            {
                return false;
            }
        }
        let pinned = bot_opt.and_then(|b| b.execution_node_id.as_deref());
        inner.event_log.execution_nodes.iter().any(|n| {
            n.tenant_id == ctx.tenant_id
                && n.account_id == route.account_id
                && n.status == "online"
                && node.is_none_or(|id| id == n.node_id)
                && pinned.is_none_or(|id| id == n.node_id)
                && n.exposed_bot_keys.contains(&key)
                && now_ms() - n.heartbeat_ms() <= DEFAULT_DESKTOP_NODE_TTL_MS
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
        if !crate::availability::supports_local_auto_collab_relay(&route.provider_id) {
            return Ok(false);
        }
        let inner = self.inner.read().unwrap();
        let key = route.route_key();
        let bot_opt = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == key);
        if let Some(b) = bot_opt {
            if !b.enabled
                || crate::availability::effective_connector_state_for_bot(b) != "ready"
            {
                return Ok(false);
            }
        }
        let pinned = bot_opt.and_then(|b| b.execution_node_id.as_deref());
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
                    && now - n.heartbeat_ms() <= DEFAULT_DESKTOP_NODE_TTL_MS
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
        self.relay_signal(&ctx.tenant_id).notify_waiters();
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
        Self::relay_node_locked(&self.inner.read().unwrap(), ctx, nid)
    }

    fn relay_node_locked(
        inner: &HubInner,
        ctx: &RequestContext,
        nid: &str,
    ) -> HubResult<HubExecutionNodeStatus> {
        Self::ensure_device_active_locked(inner, &ctx.tenant_id, &ctx.device_id, true)?;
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

    /// Orders claim requests by arrival. Numbers are never reused, whichever node they belong to.
    #[doc(hidden)]
    pub fn relay_claim_ticket(&self) -> u64 {
        self.relay_claim_tickets.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
    }

    /// The claim state of a node. Whoever locks it is the only one claiming for that node.
    fn relay_claim_slot(&self, tenant_id: &str, nid: &str) -> Arc<std::sync::Mutex<u64>> {
        let key = (tenant_id.to_string(), nid.to_string());
        let mut slots = self.relay_claim_slots.lock().unwrap();
        if let Some(slot) = slots.get(&key) {
            return Arc::clone(slot);
        }
        // A new node is a good moment to forget those whose device is gone.
        let inner = self.inner.read().unwrap();
        slots.retain(|(tenant, node), slot| {
            Arc::strong_count(slot) > 1
                || inner.event_log.execution_nodes.iter().any(|n| {
                    n.tenant_id == *tenant
                        && n.node_id == *node
                        && Self::ensure_device_active_locked(&inner, tenant, &n.device_id, true)
                            .is_ok()
                })
        });
        Arc::clone(slots.entry(key).or_default())
    }

    /// For tests: a claim for this node is between its checks and the end of its commit.
    #[doc(hidden)]
    pub fn relay_claim_in_progress(&self, tenant_id: &str, nid: &str) -> bool {
        self.relay_claim_slot(tenant_id, nid).try_lock().is_err()
    }

    /// One look at the queues, on arrival or after a wake-up. Planning reads the directory first,
    /// outside the claim lock.
    #[doc(hidden)]
    pub fn relay_claim_step(
        self: &Arc<Self>,
        delegation: &Arc<crate::delegation::DelegationEngine>,
        ctx: &RequestContext,
        nid: &str,
        body: &Value,
        ticket: u64,
        woken: bool,
    ) -> HubResult<(Vec<Value>, bool)> {
        let plans = self.plan_relay_consults(delegation, ctx, nid, body);
        let result = self.claim(ctx, nid, body, &plans, ticket, woken);
        self.spawn_pending_relay_consults(delegation);
        result
    }

    /// Returns the leases, and whether the request should keep waiting because some of its bots
    /// were withdrawn since it arrived.
    ///
    /// The node's claim lock is held from the ticket check to the last commit, so a newer request
    /// registers either before this one is checked, which then gets nothing, or after everything
    /// it leased is saved. Lock order: claim slot, relay jobs, state. Nothing here awaits.
    fn claim(
        &self,
        ctx: &RequestContext,
        nid: &str,
        body: &Value,
        plans: &HashMap<String, RelayConsultPlan>,
        ticket: u64,
        woken: bool,
    ) -> HubResult<(Vec<Value>, bool)> {
        let requested = |k: &str| body.get(k).and_then(Value::as_array).cloned();
        let (exposed_req, direct_req, main_session_req) = (
            requested("exposedBotKeys"),
            requested("directDmBotKeys"),
            requested("mainSessionDirectDmBotKeys"),
        );
        if exposed_req.is_none() && direct_req.is_none() && main_session_req.is_none() {
            return Err(HubError::invalid_input(
                "exposedBotKeys, directDmBotKeys, or mainSessionDirectDmBotKeys required",
            ));
        }
        let mut keys = exposed_req.unwrap_or_default();
        let mut direct_dm_keys = direct_req.unwrap_or_default();
        let mut main_session_keys = main_session_req.unwrap_or_default();
        let limit = body["maxJobs"].as_u64().unwrap_or(1).clamp(1, 4) as usize;
        self.relay_node(ctx, nid)?; // Only the node's own device may touch its claim state.
        let slot = self.relay_claim_slot(&ctx.tenant_id, nid);
        let mut newest = slot.lock().unwrap_or_else(|e| e.into_inner());
        let mut jobs = self.relay.lock().unwrap();
        let node = self.relay_node(ctx, nid)?;
        // P0-1: Legacy desktops may still include main-session-only provider keys (e.g. grok)
        // in `exposedBotKeys` or `directDmBotKeys` after reporting them in heartbeat (`catalog_bot_keys`).
        // Silently ignore those legacy keys before counting `asked` so they NEVER trigger a whole-request
        // 403 `NODE_LEASE_MISMATCH` that would starve co-hosted `meta-muse` / `gemini-web` bots, while
        // NEVER granting them execution authority. Unknown/unregistered keys still fail with 403.
        let is_legacy_main_only = |k: &Value| {
            k.as_str().is_some_and(|s| {
                s.split("::")
                    .nth(1)
                    .is_some_and(crate::availability::requires_main_session_for_direct_dm)
                    && node.catalog_bot_keys.iter().any(|c| c == s)
            })
        };
        let legacy_ignored = keys.iter().filter(|k| is_legacy_main_only(k)).count()
            + direct_dm_keys.iter().filter(|k| is_legacy_main_only(k)).count();
        keys.retain(|k| !is_legacy_main_only(k));
        direct_dm_keys.retain(|k| !is_legacy_main_only(k));
        let asked = keys.len() + direct_dm_keys.len();
        let exposed = |k: &Value| node.exposed_bot_keys.iter().any(|x| k == x);
        keys.retain(exposed);
        direct_dm_keys.retain(|k| node.direct_dm_bot_keys.iter().any(|x| k == x) || exposed(k));
        // P1-3: Filter `mainSessionDirectDmBotKeys` strictly against `node.main_session_direct_dm_bot_keys`
        // (zero fallback to `exposed_bot_keys` or `direct_dm_bot_keys`) and silently drop expired/revoked
        // Main keys WITHOUT rejecting the entire claim or starving other authorized bots.
        let main_asked = main_session_keys.len();
        main_session_keys.retain(|k| {
            node.main_session_direct_dm_bot_keys
                .iter()
                .any(|x| k == x)
        });
        let main_offered = main_session_keys.len();
        let offered = keys.len() + direct_dm_keys.len();
        // A new request must name only what the node advertises for non-main keys. One that was
        // already waiting goes on for the bots it has left, and fails once it has none.
        let withdrawn = offered < asked;
        if withdrawn && (!woken || (offered == 0 && main_offered == 0)) {
            return Err(denied("NODE_LEASE_MISMATCH"));
        }
        if asked == 0 && main_offered == 0 && (main_asked > 0 || legacy_ignored > 0) {
            return Ok((Vec::new(), false));
        }
        // A node has one request open at a time, so an older one was abandoned, perhaps behind a
        // proxy that keeps its connection up. A lease given to it would be lost until it expires.
        if ticket < *newest {
            return Ok((Vec::new(), false));
        }
        *newest = ticket; // Only a valid request gets here.
        let (keys, direct_dm_keys, main_session_keys) =
            (&keys, &direct_dm_keys, &main_session_keys);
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
            let now = now_ms();
            let lease_id = format!("njl_{}", generate_uuid_v7(now));
            let lease_expires_at_ms = now + LEASE_MS;
            // One save covers the dispatch and its lease, so a refused save leaves the run unsent
            // and unowned, and the next claim can take it.
            let lease = RunLease {
                node_id: nid,
                device_id: &ctx.device_id,
                binding: sha256_hex(&format!("{}:{nid}:{lease_id}", ctx.device_id)),
            };
            let (msg, seq) =
                match self.commit_run_dispatch(&j.source, id, &j.prompt, false, Some(lease)) {
                    Ok(Some((_, msg, seq))) => (msg, seq),
                    Ok(None) => continue,
                    // Leases already saved must still reach the node.
                    Err(e) if !leases.is_empty() => {
                        tracing::warn!(code = %e.code, "claim stopped early");
                        return Ok((leases, false));
                    }
                    Err(e) => return Err(e),
                };
            j.owner = Some((nid.into(), ctx.device_id.clone()));
            j.outbound = Some((msg, seq));
            j.payload["leaseId"] = json!(lease_id);
            j.payload["leaseExpiresAtMs"] = json!(lease_expires_at_ms);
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
        drop(jobs);

        if leases.len() < limit {
            let group_leases = self.claim_group_relay_jobs(
                ctx,
                nid,
                &node,
                keys,
                direct_dm_keys,
                main_session_keys,
                body,
                limit - leases.len(),
                plans,
            );
            match group_leases {
                Ok(more) => leases.extend(more),
                Err(e) if leases.is_empty() => return Err(e),
                Err(e) => tracing::warn!(code = %e.code, "claim stopped early"),
            }
        }
        let keep_waiting = withdrawn && leases.is_empty();
        Ok((leases, keep_waiting))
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
                || now - node.heartbeat_ms() > DEFAULT_DESKTOP_NODE_TTL_MS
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
            let is_group_lease = {
                let inner = self.inner.read().unwrap();
                inner.event_log.group_relay_jobs.iter().any(|g| {
                    g.tenant_id == ctx.tenant_id && g.lease_id.as_deref() == Some(lease)
                })
            };
            if is_group_lease {
                drop(jobs);
                return self.update_group_relay_job(ctx, nid, lease, body, complete);
            }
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
        if revoked {
            if !complete {
                return Ok(
                    json!({"ok":true,"runState":"revoked_cancelled","leaseExpiresAtMs":j.payload["leaseExpiresAtMs"],"cancelRequested":true,"revoked":true,"cancelReason":"COLLAB_PERMISSION_REVOKED"}),
                );
            }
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
            || now - node.heartbeat_ms() > DEFAULT_DESKTOP_NODE_TTL_MS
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

    // -----------------------------------------------------------------------
    // RHEA-745 / RHEA-750 Gap #6: Hybrid Group-Chat Pull-Only Local Relay
    // -----------------------------------------------------------------------

    pub fn reconcile_group_relay_jobs_on_startup_locked(
        event_log: &mut EventLogSnapshot,
        at_ms: i64,
    ) -> usize {
        let mut transitioned: Vec<(String, String, String, serde_json::Map<String, Value>)> =
            Vec::new();
        // P2-1: Use disjoint immutable field borrows on `event_log` instead of cloning snapshots
        // (zero memory overhead under the 192M ceiling even when conversations/messages are large).
        let bots_ref = &event_log.bots;
        let nodes_ref = &event_log.execution_nodes;
        let convs_ref = &event_log.conversations;
        let collab_threads_ref = &event_log.collab_threads;
        let delegations_ref = &event_log.delegations;
        let messages_ref = &event_log.messages_by_conversation;
        let enabled_bot_keys: HashSet<(&str, &str)> = bots_ref
            .iter()
            .filter(|b| b.enabled)
            .map(|b| (b.tenant_id.as_str(), b.route_key.as_str()))
            .collect();

        for job in &mut event_log.group_relay_jobs {
            if job.state == GroupRelayJobState::QueuedOffline {
                let expired = job.expires_at_ms.is_some_and(|exp| exp <= at_ms)
                    || job.deadline_at_ms <= at_ms;
                let bot_still_enabled = enabled_bot_keys
                    .contains(&(job.tenant_id.as_str(), job.target_route_key.as_str()));
                if expired {
                    job.state = GroupRelayJobState::Timeout;
                    job.error_code = Some("OFFLINE_QUEUE_TTL_EXPIRED".to_string());
                    job.error_message = Some(
                        "Queued offline relay job expired before execution node came online."
                            .to_string(),
                    );
                    job.completed_at_ms = Some(at_ms);
                    job.updated_at_ms = at_ms;
                    let payload = Self::build_group_relay_job_ws_payload(job);
                    transitioned.push((
                        job.tenant_id.clone(),
                        job.conversation_id.clone(),
                        job.source_actor_id.clone(),
                        payload,
                    ));
                } else if job.is_main_session() {
                    // P1-7 checkpoint #5: Unconditionally re-verify all Main-session invariants on startup.
                    let main_check: Result<(), &'static str> = (|| {
                        if job.job_purpose != RelayJobPurpose::DirectDm
                            || !job.initiated_by_human
                            || job.continuation_of_job_id.is_some()
                        {
                            return Err("MAIN_SESSION_AUTOMATION_FORBIDDEN");
                        }
                        let Some(bot) = bots_ref.iter().find(|b| {
                            b.tenant_id == job.tenant_id && b.route_key == job.target_route_key
                        }) else {
                            return Err("MAIN_SESSION_AUTH_REVOKED");
                        };
                        if !bot.enabled
                            || !crate::availability::supports_local_main_session_direct_dm(
                                &bot.provider_id,
                            )
                        {
                            return Err("MAIN_SESSION_AUTH_REVOKED");
                        }
                        if bot.visibility_scope.as_deref() != Some("owner_only")
                            || job.source_account_id != bot.route.account_id
                        {
                            return Err("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN");
                        }
                        if !bot.main_session_direct_dm_authorized
                            || bot.execution_node_id.as_deref()
                                != Some(job.execution_node_id.as_str())
                        {
                            return Err("MAIN_SESSION_AUTH_REVOKED");
                        }
                        let node_ok = nodes_ref.iter().any(|n| {
                            n.tenant_id == job.tenant_id
                                && n.node_id == job.execution_node_id
                                && n.account_id == bot.route.account_id
                                && n.owner_id == job.source_actor_id
                        });
                        if !node_ok {
                            return Err("MAIN_SESSION_AUTH_REVOKED");
                        }
                        let Some(conv) = convs_ref.iter().find(|c| {
                            c.tenant_id == job.tenant_id && c.conversation_id == job.conversation_id
                        }) else {
                            return Err("MAIN_SESSION_AUTOMATION_FORBIDDEN");
                        };
                        let is_internal_collab = collab_threads_ref.iter().any(|t| {
                            t.tenant_id == job.tenant_id
                                && t.backing_conversation_id == job.conversation_id
                        }) || delegations_ref.iter().any(|d| {
                            d.tenant_id == job.tenant_id
                                && d.delegation_conversation_id == job.conversation_id
                        });
                        if conv.kind != "dm"
                            || !conv.direct_dm_canonical
                            || conv
                                .primary_bot_route
                                .as_ref()
                                .map(|r| r.route_key())
                                .as_deref()
                                != Some(job.target_route_key.as_str())
                            || is_internal_collab
                        {
                            return Err("MAIN_SESSION_AUTOMATION_FORBIDDEN");
                        }
                        let has_other_account = conv.account_id != bot.route.account_id
                            || conv.participants.iter().any(|p| {
                                if p.left_at_ms.is_some() {
                                    return false;
                                }
                                if p.kind == "bot" {
                                    !p.route
                                        .as_ref()
                                        .is_some_and(|r| r.account_id == bot.route.account_id)
                                        || p.account_id
                                            .as_deref()
                                            .is_some_and(|a| a != bot.route.account_id)
                                } else {
                                    let proven_same = p.account_id.as_deref()
                                        == Some(bot.route.account_id.as_str())
                                        || (p.account_id.is_none()
                                            && p.participant_id == conv.created_by
                                            && conv.account_id == bot.route.account_id);
                                    !proven_same
                                }
                            });
                        if has_other_account {
                            return Err("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN");
                        }
                        let msg_key = conv_composite_key(&job.tenant_id, &job.conversation_id);
                        let src_ok = job.source_message_id.as_deref().is_some_and(|mid| {
                            messages_ref
                                .get(&msg_key)
                                .and_then(|list| {
                                    list.iter().find(|m| m.message_id == mid && m.status == "active")
                                })
                                .is_some_and(|m| {
                                    m.author_kind != "bot" && m.author_id == job.source_actor_id
                                })
                        });
                        if !src_ok {
                            return Err("MAIN_SESSION_AUTOMATION_FORBIDDEN");
                        }
                        Ok(())
                    })();
                    if let Err(err_code) = main_check {
                        job.state = GroupRelayJobState::RevokedCancelled;
                        job.error_code = Some(err_code.to_string());
                        job.error_message = Some(
                            "Queued offline main-session relay job failed startup security verification."
                                .to_string(),
                        );
                        job.cancellation_outcome = Some("revoked_cancelled".to_string());
                        job.completed_at_ms = Some(at_ms);
                        job.updated_at_ms = at_ms;
                        let payload = Self::build_group_relay_job_ws_payload(job);
                        transitioned.push((
                            job.tenant_id.clone(),
                            job.conversation_id.clone(),
                            job.source_actor_id.clone(),
                            payload,
                        ));
                    }
                } else if job.job_purpose == RelayJobPurpose::DirectDm
                    && (crate::availability::requires_main_session_for_direct_dm(
                        &job.target_route.provider_id,
                    ) || bots_ref.iter().any(|b| {
                        b.tenant_id == job.tenant_id
                            && b.route_key == job.target_route_key
                            && crate::availability::requires_main_session_for_direct_dm(
                                &b.provider_id,
                            )
                    }))
                {
                    // P1-B: Pre-upgrade DirectDm jobs for main-session-only providers (`session_kind: None`
                    // or `Some(Named)`) MUST be auto-cancelled on startup so they cannot bypass explicit
                    // per-bot Main authorization.
                    job.state = GroupRelayJobState::RevokedCancelled;
                    job.error_code = Some("MAIN_SESSION_NOT_AUTHORIZED".to_string());
                    job.error_message = Some(
                        "Legacy queued Direct DM relay job for a main-session-only provider cannot run without explicit main-session authorization."
                            .to_string(),
                    );
                    job.cancellation_outcome = Some("revoked_cancelled".to_string());
                    job.completed_at_ms = Some(at_ms);
                    job.updated_at_ms = at_ms;
                    let payload = Self::build_group_relay_job_ws_payload(job);
                    transitioned.push((
                        job.tenant_id.clone(),
                        job.conversation_id.clone(),
                        job.source_actor_id.clone(),
                        payload,
                    ));
                } else if !bot_still_enabled {
                    job.state = GroupRelayJobState::RevokedCancelled;
                    job.error_code = Some("COLLAB_PERMISSION_REVOKED".to_string());
                    job.error_message = Some(
                        "Queued offline relay job revoked before Hub startup recovery."
                            .to_string(),
                    );
                    job.cancellation_outcome = Some("revoked_cancelled".to_string());
                    job.completed_at_ms = Some(at_ms);
                    job.updated_at_ms = at_ms;
                    let payload = Self::build_group_relay_job_ws_payload(job);
                    transitioned.push((
                        job.tenant_id.clone(),
                        job.conversation_id.clone(),
                        job.source_actor_id.clone(),
                        payload,
                    ));
                }
                // Unexpired and non-revoked QueuedOffline jobs are PRESERVED across Hub restart!
                continue;
            }
            if job.state.is_active() {
                job.state = GroupRelayJobState::Failed;
                job.error_code = Some("HUB_RESTART_INTERRUPTED".to_string());
                job.error_message = Some(
                    "Group Local Relay job interrupted by Hub restart; explicit retry required."
                        .to_string(),
                );
                job.completed_at_ms = Some(at_ms);
                job.updated_at_ms = at_ms;
                let payload = Self::build_group_relay_job_ws_payload(job);
                transitioned.push((
                    job.tenant_id.clone(),
                    job.conversation_id.clone(),
                    job.source_actor_id.clone(),
                    payload,
                ));
            }
        }
        let count = transitioned.len();
        for (tenant_id, conv_id, actor_id, payload) in transitioned {
            event_log.latest_log_seq += 1;
            let conv_seq = event_log
                .conversations
                .iter()
                .find(|c| c.tenant_id == tenant_id && c.conversation_id == conv_id)
                .map(|c| c.latest_seq)
                .unwrap_or(0);
            event_log.events.push(HubEvent {
                event_id: format!("evt_{}", generate_uuid_v7(at_ms)),
                tenant_id,
                log_seq: event_log.latest_log_seq,
                conversation_id: conv_id,
                conversation_seq: conv_seq,
                event_type: "group_relay.job_updated".to_string(),
                actor_id,
                device_id: "hub-startup-recovery".to_string(),
                occurred_at_ms: at_ms,
                idempotency_key: None,
                visibility: MessageVisibility::All,
                content_slot_id: None,
                payload,
            });
        }
        count
    }

    pub(crate) fn expire_stale_queued_offline_jobs_locked(
        inner: &mut HubInner,
        tenant_id: &str,
        now: i64,
    ) -> Vec<HubEvent> {
        let mut expired_jobs: Vec<GroupRelayJobRecord> = Vec::new();
        for job in &mut inner.event_log.group_relay_jobs {
            if job.tenant_id != tenant_id || job.state != GroupRelayJobState::QueuedOffline {
                continue;
            }
            if job.expires_at_ms.is_some_and(|exp| exp <= now) || job.deadline_at_ms <= now {
                job.state = GroupRelayJobState::Timeout;
                job.error_code = Some("OFFLINE_QUEUE_TTL_EXPIRED".to_string());
                job.error_message = Some(
                    "Queued offline relay job expired before execution node came online."
                        .to_string(),
                );
                job.completed_at_ms = Some(now);
                job.updated_at_ms = now;
                expired_jobs.push(job.clone());
            }
        }
        let mut events = Vec::with_capacity(expired_jobs.len());
        for job in &expired_jobs {
            events.push(Self::append_group_relay_job_event_locked(
                inner,
                job,
                "hub-offline-ttl",
                now,
            ));
        }
        events
    }

    pub(crate) fn build_group_relay_job_ws_payload(
        job: &GroupRelayJobRecord,
    ) -> serde_json::Map<String, Value> {
        let mut m = serde_json::Map::new();
        m.insert("jobKind".into(), json!("group_chat_relay"));
        m.insert("jobPurpose".into(), json!(job.job_purpose.as_str()));
        if let Some(sk) = job.session_kind {
            m.insert("sessionKind".into(), json!(sk.as_str()));
        }
        m.insert("jobId".into(), json!(job.job_id));
        m.insert("runId".into(), json!(job.job_id));
        m.insert("conversationId".into(), json!(job.conversation_id));
        if let Some(ref sm) = job.source_message_id {
            m.insert("sourceMessageId".into(), json!(sm));
        }
        m.insert("targetRoute".into(), json!(job.target_route));
        m.insert("targetRouteKey".into(), json!(job.target_route_key));
        m.insert("targetDisplayName".into(), json!(job.target_display_name));
        m.insert("executionNodeId".into(), json!(job.execution_node_id));
        if let Some(ref ndn) = job.node_display_name {
            m.insert("nodeDisplayName".into(), json!(ndn));
        }
        m.insert("isolatedSessionMode".into(), json!(job.isolated_session_mode));
        m.insert("includesFullHistory".into(), json!(job.includes_full_history));
        m.insert("state".into(), json!(job.state.as_str()));
        m.insert("status".into(), json!(job.state.as_str()));
        m.insert("isActive".into(), json!(job.state.is_active()));
        if let Some(ref oqp) = job.offline_queue_policy {
            m.insert("offlineQueuePolicy".into(), json!(oqp));
        }
        if let Some(exp) = job.expires_at_ms {
            m.insert("expiresAtMs".into(), json!(exp));
        }
        if let Some(acc) = job.accepted_at_ms {
            m.insert("acceptedAtMs".into(), json!(acc));
        }
        if let Some(ref co) = job.cancellation_outcome {
            m.insert("cancellationOutcome".into(), json!(co));
        }
        if let Some(ref lid) = job.lease_id {
            m.insert("leaseId".into(), json!(lid));
        }
        if let Some(ref rmid) = job.reply_message_id {
            m.insert("replyMessageId".into(), json!(rmid));
        }
        if let Some(ref ec) = job.error_code {
            m.insert("errorCode".into(), json!(ec));
        }
        if let Some(ref em) = job.error_message {
            m.insert("errorMessage".into(), json!(em));
        }
        if let Some(ref parent) = job.continuation_of_job_id {
            m.insert("continuationOfJobId".into(), json!(parent));
        }
        if let Some(ref c) = job.consultation {
            m.insert(
                "consultation".into(),
                json!({
                    "stage": c.stage,
                    "trigger": c.trigger,
                    "targets": c.targets,
                    "continuedByJobId": c.continued_by_job_id,
                    "orchestratedBy": "botark_hub"
                }),
            );
            if c.stage == relay_consult::STAGE_CONSULTING && job.state.is_active() {
                m.insert("progressPhase".into(), json!("hub_consulting"));
            }
        }
        m.insert("createdAtMs".into(), json!(job.created_at_ms));
        m.insert("updatedAtMs".into(), json!(job.updated_at_ms));
        if let Some(c) = job.completed_at_ms {
            m.insert("completedAtMs".into(), json!(c));
        }
        m
    }

    pub(crate) fn append_group_relay_job_event_locked(
        inner: &mut HubInner,
        job: &GroupRelayJobRecord,
        device_id: &str,
        occurred_at_ms: i64,
    ) -> HubEvent {
        let conv_seq = inner
            .event_log
            .conversations
            .iter()
            .find(|c| c.tenant_id == job.tenant_id && c.conversation_id == job.conversation_id)
            .map(|c| c.latest_seq)
            .unwrap_or(0);
        let payload = Self::build_group_relay_job_ws_payload(job);
        Self::append_event_locked(
            inner,
            &job.tenant_id,
            &job.conversation_id,
            conv_seq,
            "group_relay.job_updated",
            &job.source_actor_id,
            device_id,
            occurred_at_ms,
            None,
            MessageVisibility::All,
            None,
            payload,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn enqueue_group_relay_job_locked(
        &self,
        inner: &mut HubInner,
        ctx: &RequestContext,
        conversation_id: &str,
        bot: &HubBotDirectoryItem,
        prompt: &str,
        source_message_id: Option<&str>,
        reply_to_message_id: Option<&str>,
        timeout_ms: u64,
        job_purpose: RelayJobPurpose,
        initiated_by_human: bool,
        offline_queue_policy: OfflineQueuePolicy,
        offline_queue_ttl_ms: i64,
        now: i64,
        continuation: Option<(&GroupRelayJobRecord, RelayConsultation)>,
        in_flight_human_source: Option<(&str, &str, &str)>,
    ) -> HubResult<(GroupRelayJobRecord, Option<HubEvent>)> {
        let clean_prompt = prompt.trim();
        if clean_prompt.is_empty() {
            return Err(HubError::invalid_input("Group relay prompt cannot be empty"));
        }
        assert_no_secrets(clean_prompt, None)?;
        let is_main_session = job_purpose == RelayJobPurpose::DirectDm
            && crate::availability::requires_main_session_for_direct_dm(&bot.provider_id);
        let session_kind = if is_main_session {
            Some(RelaySessionKind::Main)
        } else {
            Some(RelaySessionKind::Named)
        };
        if is_main_session && continuation.is_some() {
            return Err(HubError::new(
                "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                "Main session direct DM forbids Hub continuation / hop-2 synthesis jobs",
                StatusCode::FORBIDDEN,
            ));
        }
        // Depth is capped at one: only a live human turn may be continued, never a continuation.
        if let Some((parent, _)) = &continuation {
            if job_purpose != RelayJobPurpose::DirectDm
                || parent.job_purpose != RelayJobPurpose::DirectDm
                || parent.is_main_session()
                || !parent.initiated_by_human
                || parent.continuation_of_job_id.is_some()
                || parent.state != GroupRelayJobState::Running
                || parent.tenant_id != ctx.tenant_id
                || parent.conversation_id != conversation_id
                || parent.target_route_key != bot.route_key
                || parent.source_message_id.as_deref() != source_message_id
            {
                return Err(HubError::new(
                    "DIRECT_DM_AUTOMATION_FORBIDDEN",
                    "A continuation must derive from one live human direct DM turn",
                    StatusCode::FORBIDDEN,
                ));
            }
        }

        let conv_opt = inner
            .event_log
            .conversations
            .iter()
            .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
            .cloned();

        match job_purpose {
            RelayJobPurpose::DirectDm => {
                if !initiated_by_human {
                    return Err(HubError::new(
                        if is_main_session {
                            "MAIN_SESSION_AUTOMATION_FORBIDDEN"
                        } else {
                            "DIRECT_DM_AUTOMATION_FORBIDDEN"
                        },
                        "Direct DM relay jobs may only be initiated by human messages, never delegation/MCP/background automation",
                        StatusCode::FORBIDDEN,
                    ));
                }
                let is_dm_conv = conv_opt.as_ref().is_some_and(|c| c.kind == "dm");
                let is_internal_collab_or_delegation = inner
                    .event_log
                    .collab_threads
                    .iter()
                    .any(|t| t.tenant_id == ctx.tenant_id && t.backing_conversation_id == conversation_id)
                    || inner.event_log.delegations.iter().any(|d| {
                        d.tenant_id == ctx.tenant_id && d.delegation_conversation_id == conversation_id
                    });
                if !is_dm_conv || is_internal_collab_or_delegation {
                    return Err(HubError::new(
                        if is_main_session {
                            "MAIN_SESSION_AUTOMATION_FORBIDDEN"
                        } else {
                            "DIRECT_DM_AUTOMATION_FORBIDDEN"
                        },
                        "Direct DM relay jobs require a canonical human DM conversation",
                        StatusCode::FORBIDDEN,
                    ));
                }
                crate::availability::require_direct_dm_relay_capability(
                    &bot.provider_id,
                    Some(&bot.locality),
                )?;
                if is_main_session {
                    // P1-6 & P1-7 Checkpoint #1: Unconditional Main-session enqueue verification.
                    let Some(ref conv) = conv_opt else {
                        return Err(HubError::new(
                            "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                            "Main session direct DM requires an existing canonical DM conversation",
                            StatusCode::FORBIDDEN,
                        ));
                    };
                    if !conv.direct_dm_canonical
                        || conv
                            .primary_bot_route
                            .as_ref()
                            .map(|r| r.route_key())
                            .as_deref()
                            != Some(bot.route_key.as_str())
                    {
                        return Err(HubError::new(
                            "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                            "Main session direct DM requires canonical DM bound to the target bot",
                            StatusCode::FORBIDDEN,
                        ));
                    }
                    let Some(src_mid) = source_message_id.map(str::trim).filter(|s| !s.is_empty())
                    else {
                        return Err(HubError::new(
                            "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                            "Main session direct DM requires a human-authored sourceMessageId",
                            StatusCode::FORBIDDEN,
                        ));
                    };
                    let matches_in_flight = in_flight_human_source.is_some_and(
                        |(in_mid, in_author, in_text)| {
                            in_mid == src_mid
                                && in_author == ctx.actor_id
                                && in_text.trim() == clean_prompt
                        },
                    );
                    let matches_stored = if matches_in_flight {
                        true
                    } else {
                        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
                        inner
                            .event_log
                            .messages_by_conversation
                            .get(&key)
                            .and_then(|list| {
                                list.iter()
                                    .find(|m| m.message_id == src_mid && m.status == "active")
                            })
                            .is_some_and(|m| {
                                m.author_kind != "bot"
                                    && m.author_id == ctx.actor_id
                                    && Self::hydrate_message(inner, m).text.trim() == clean_prompt
                            })
                    };
                    if !matches_stored {
                        return Err(HubError::new(
                            "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                            "Main session direct DM text must match an existing human-authored sourceMessageId",
                            StatusCode::FORBIDDEN,
                        ));
                    }
                    if bot.visibility_scope.as_deref() != Some("owner_only")
                        || ctx.account_id != bot.route.account_id
                        || Self::conversation_has_other_account_participants_locked(
                            inner,
                            conv,
                            &bot.route.account_id,
                        )
                    {
                        return Err(HubError::new(
                            "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN",
                            "Main session direct DM is unconditionally restricted to owner_only single-account DMs",
                            StatusCode::FORBIDDEN,
                        ));
                    }
                    if !bot.main_session_direct_dm_authorized {
                        return Err(HubError::new(
                            "MAIN_SESSION_NOT_AUTHORIZED",
                            "Main session direct DM is not authorized for this bot",
                            StatusCode::FORBIDDEN,
                        ));
                    }
                }
            }
            RelayJobPurpose::GroupChatRelay | RelayJobPurpose::AutoFriendCollab => {
                crate::availability::require_isolation(&bot.provider_id)?;
                crate::availability::require_remote_relay_capability(
                    &bot.provider_id,
                    Some(&bot.locality),
                )?;
                if !bot.accepts_delegation {
                    return Err(HubError::new(
                        "COLLAB_PERMISSION_REVOKED",
                        "Target bot does not accept group/autonomous collaboration (acceptsDelegation=false)",
                        StatusCode::FORBIDDEN,
                    ));
                }
            }
        }

        let conn_state = crate::availability::effective_connector_state_for_bot(bot);
        if conn_state != "ready" {
            let code = if conn_state == "auth_expired" {
                "PROVIDER_AUTH_EXPIRED"
            } else {
                "CONNECTOR_NOT_READY"
            };
            return Err(HubError::new(
                code,
                format!("Local connector is not ready (connectorState={})", conn_state),
                StatusCode::CONFLICT,
            ));
        }
        if let Some(ref conv) = conv_opt {
            Self::authorize_bot_target_in_conversation_locked(inner, ctx, conv, bot)?;
        } else {
            Self::authorize_bot_target_locked(inner, ctx, bot)?;
        }

        let matched_node = match job_purpose {
            RelayJobPurpose::DirectDm => {
                Self::find_matching_node_for_direct_dm_bot_locked(inner, &ctx.tenant_id, bot)
            }
            RelayJobPurpose::GroupChatRelay | RelayJobPurpose::AutoFriendCollab => {
                Self::find_matching_node_for_bot_locked(inner, &ctx.tenant_id, bot)
            }
        };
        let online_node = matched_node
            .filter(|n| {
                n.status == "online"
                    && now - n.heartbeat_ms() <= DEFAULT_DESKTOP_NODE_TTL_MS
                    && (n.device_id.is_empty()
                        || Self::ensure_device_active_locked(inner, &ctx.tenant_id, &n.device_id, true)
                            .is_ok())
            })
            .cloned();

        let (initial_state, execution_node_id, node_display_name, expires_at_ms, deadline_at_ms) =
            if let Some(node) = online_node {
                // P1-2 & P1-7: Enqueue validates `ctx.actor_id == node.owner_id` (and account match)
                // WITHOUT requiring `ctx.device_id == node.device_id` so Web/Android can enqueue legally.
                if is_main_session
                    && (node.owner_id != ctx.actor_id || node.account_id != bot.route.account_id)
                {
                    return Err(HubError::new(
                        "MAIN_SESSION_NOT_AUTHORIZED",
                        "Main session direct DM requires the caller actor to match the execution node owner",
                        StatusCode::FORBIDDEN,
                    ));
                }
                (
                    GroupRelayJobState::Queued,
                    node.node_id,
                    Some(node.display_name),
                    None,
                    now + timeout_ms as i64,
                )
            } else {
                match offline_queue_policy {
                    OfflineQueuePolicy::FailClosed => {
                        return Err(HubError::new(
                            "EXECUTION_NODE_OFFLINE",
                            "Target desktop execution node is offline or heartbeat expired",
                            StatusCode::SERVICE_UNAVAILABLE,
                        ));
                    }
                    OfflineQueuePolicy::QueueCancellable => {
                        if !(1_000..=MAX_OFFLINE_QUEUE_TTL_MS).contains(&offline_queue_ttl_ms) {
                            return Err(HubError::invalid_input(format!(
                                "offlineQueueTtlMs must be between 1000 and {} ms",
                                MAX_OFFLINE_QUEUE_TTL_MS
                            )));
                        }
                        let offline_node = matched_node
                            .or_else(|| {
                                Self::find_catalog_node_for_bot_locked(inner, &ctx.tenant_id, bot)
                            })
                            .or_else(|| {
                                bot.execution_node_id.as_deref().and_then(|nid| {
                                    inner.event_log.execution_nodes.iter().find(|n| {
                                        n.tenant_id == ctx.tenant_id
                                            && n.node_id == nid
                                            && n.account_id == bot.route.account_id
                                    })
                                })
                            });
                        if is_main_session {
                            let owner_matches = offline_node.is_some_and(|n| {
                                n.account_id == bot.route.account_id && n.owner_id == ctx.actor_id
                            });
                            if !owner_matches {
                                return Err(HubError::new(
                                    "MAIN_SESSION_NOT_AUTHORIZED",
                                    "Main session offline queue requires a bound execution node owned by the caller",
                                    StatusCode::FORBIDDEN,
                                ));
                            }
                        }
                        if let Some(n) = offline_node {
                            if !n.device_id.is_empty() {
                                Self::ensure_device_active_locked(
                                    inner,
                                    &ctx.tenant_id,
                                    &n.device_id,
                                    true,
                                )?;
                            }
                        }
                        let target_node_id = offline_node
                            .map(|n| n.node_id.clone())
                            .or_else(|| bot.execution_node_id.clone())
                            .ok_or_else(|| {
                                HubError::new(
                                    "EXECUTION_NODE_OFFLINE",
                                    "Target bot has no bound execution node for offline queueing",
                                    StatusCode::SERVICE_UNAVAILABLE,
                                )
                            })?;
                        let ndn = offline_node
                            .map(|n| n.display_name.clone())
                            .or_else(|| bot.node_display_name.clone());
                        let exp = now + offline_queue_ttl_ms;
                        (
                            GroupRelayJobState::QueuedOffline,
                            target_node_id,
                            ndn,
                            Some(exp),
                            exp,
                        )
                    }
                }
            };

        let dedup_anchor = source_message_id.unwrap_or(clean_prompt);
        // The desktop node also drops repeated keys, so the synthesis turn needs its own.
        let stage_suffix = continuation
            .as_ref()
            .map(|(parent, c)| format!(":{}:{}", c.stage, parent.job_id))
            .unwrap_or_default();
        let dedup_key = sha256_hex(&format!(
            "group_relay:{}:{}:{}:{}:{}{}",
            ctx.tenant_id,
            conversation_id,
            job_purpose.as_str(),
            dedup_anchor,
            bot.route_key,
            stage_suffix
        ));
        if source_message_id.is_some() {
            if let Some(existing) = inner.event_log.group_relay_jobs.iter().find(|j| {
                j.tenant_id == ctx.tenant_id
                    && j.conversation_id == conversation_id
                    && j.dedup_key == dedup_key
                    && (j.state.is_active() || j.state == GroupRelayJobState::Completed)
                    && !Self::relay_continuation_failed_locked(inner, j)
            }) {
                return Ok((existing.clone(), None));
            }
        }

        // A message-backed job can wait offline. Resolve excerpts only when it is leased.
        // P1-8: Main session jobs never attach Hub excerpts or Hub system prompts.
        let excerpts = if is_main_session || source_message_id.is_some() {
            Vec::new()
        } else {
            self.relay_excerpts(
                inner,
                ctx,
                conversation_id,
                &bot.route_key,
                None,
                reply_to_message_id,
            )
        };

        let conv_title = conv_opt
            .as_ref()
            .map(|c| c.title.clone())
            .unwrap_or_else(|| "Group".to_string());
        let system_prefix = if is_main_session {
            None
        } else {
            Some(match job_purpose {
                RelayJobPurpose::DirectDm => format!(
                    "You are {} ({}) replying in a direct 1-on-1 BotArk conversation. Operate strictly inside this dedicated isolated cross-device session and continue the conversation directly without mixing unrelated local history.",
                    bot.display_name, bot.provider_id
                ),
                RelayJobPurpose::GroupChatRelay => format!(
                    "You are {} ({}) replying inside hybrid group conversation \"{}\". Operate strictly inside an isolated fresh session; do not reference or pollute private DM threads.",
                    bot.display_name, bot.provider_id, conv_title
                ),
                RelayJobPurpose::AutoFriendCollab => format!(
                    "You are {} ({}) fulfilling an isolated friend collaboration turn. Operate strictly inside an isolated fresh session without mixing private DM history.",
                    bot.display_name, bot.provider_id
                ),
            })
        };

        let parent_sid = continuation
            .as_ref()
            .and_then(|(p, _)| p.provider_session_id.clone());
        let existing_cursor_sid = if is_main_session {
            // P1-5: Force `provider_session_id = None` for Main session even if an old Named cursor exists.
            None
        } else {
            let ck = format!("{}::{}::{}", ctx.tenant_id, conversation_id, bot.route_key);
            inner
                .event_log
                .bot_cursors
                .get(&ck)
                .and_then(|c| c.provider_session_id.clone())
        };

        let job = GroupRelayJobRecord {
            continuation_of_job_id: continuation.as_ref().map(|(p, _)| p.job_id.clone()),
            consultation: continuation.map(|(_, c)| c),
            job_id: format!("grj_{}", generate_uuid_v7(now)),
            tenant_id: ctx.tenant_id.clone(),
            conversation_id: conversation_id.to_string(),
            job_purpose,
            session_kind,
            initiated_by_human,
            offline_queue_policy: Some(offline_queue_policy.as_str().to_string()),
            expires_at_ms,
            source_message_id: source_message_id.map(String::from),
            source_actor_id: ctx.actor_id.clone(),
            source_account_id: ctx.account_id.clone(),
            source_device_id: ctx.device_id.clone(),
            target_route: bot.route.clone(),
            target_route_key: bot.route_key.clone(),
            target_display_name: bot.display_name.clone(),
            target_account_alias: bot.account_alias.clone(),
            execution_node_id,
            node_display_name,
            isolated_session_mode: if is_main_session {
                "authorized_main_session".to_string()
            } else {
                "fresh_session".to_string()
            },
            includes_full_history: false,
            prompt: clean_prompt.to_string(),
            authorized_excerpts: excerpts,
            system_prefix,
            dedup_key,
            state: initial_state,
            lease_id: None,
            lease_binding: None,
            lease_expires_at_ms: None,
            claimed_node_id: None,
            claimed_device_id: None,
            claimed_at_ms: None,
            accepted_at_ms: None,
            platform_approval_ref: None,
            resume_state: None,
            provider_session_id: if is_main_session {
                None
            } else {
                parent_sid.or(existing_cursor_sid)
            },
            reply_message_id: None,
            error_code: None,
            error_message: None,
            cancellation_outcome: None,
            timeout_ms,
            deadline_at_ms,
            created_at_ms: now,
            updated_at_ms: now,
            completed_at_ms: None,
        };
        inner.event_log.group_relay_jobs.push(job.clone());
        self.relay_signal(&ctx.tenant_id).notify_waiters();
        let ev = Self::append_group_relay_job_event_locked(inner, &job, &ctx.device_id, now);
        Ok((job, Some(ev)))
    }

    pub(crate) fn revoke_group_relay_jobs_matching_locked<F>(
        inner: &mut HubInner,
        tenant_id: &str,
        now: i64,
        error_code: &str,
        error_message: &str,
        pred: F,
    ) -> Vec<HubEvent>
    where
        F: Fn(&GroupRelayJobRecord) -> bool,
    {
        let mut updated_jobs: Vec<GroupRelayJobRecord> = Vec::new();
        for job in &mut inner.event_log.group_relay_jobs {
            if job.tenant_id != tenant_id || !job.state.is_active() {
                continue;
            }
            if pred(job) {
                job.state = GroupRelayJobState::RevokedCancelled;
                job.cancellation_outcome = Some("revoked_cancelled".to_string());
                job.error_code = Some(error_code.to_string());
                job.error_message = Some(error_message.to_string());
                job.completed_at_ms = Some(now);
                job.updated_at_ms = now;
                updated_jobs.push(job.clone());
            }
        }
        let mut events = Vec::with_capacity(updated_jobs.len());
        for job in &updated_jobs {
            events.push(Self::append_group_relay_job_event_locked(
                inner,
                job,
                "hub-revocation",
                now,
            ));
        }
        events
    }

    pub(crate) fn fail_group_relay_jobs_node_offline_locked(
        inner: &mut HubInner,
        tenant_id: &str,
        node_id: &str,
        now: i64,
    ) -> Vec<HubEvent> {
        let mut updated_jobs: Vec<GroupRelayJobRecord> = Vec::new();
        let active_indices: Vec<usize> = inner
            .event_log
            .group_relay_jobs
            .iter()
            .enumerate()
            .filter_map(|(i, job)| {
                // RHEA-769 P0-3: NEVER kill unclaimed `QueuedOffline` jobs when a node goes offline!
                // They terminate ONLY on TTL expiry, user cancellation, or route revocation.
                if job.state == GroupRelayJobState::QueuedOffline {
                    return None;
                }
                if job.tenant_id == tenant_id
                    && job.state.is_active()
                    && (job.claimed_node_id.as_deref() == Some(node_id)
                        || (job.claimed_node_id.is_none() && job.execution_node_id == node_id))
                {
                    Some(i)
                } else {
                    None
                }
            })
            .collect();

        for idx in active_indices {
            let job = &mut inner.event_log.group_relay_jobs[idx];
            let was_claimed = job.claimed_at_ms.is_some();
            job.state = GroupRelayJobState::NodeOffline;
            job.error_code = Some(
                if was_claimed {
                    "NODE_DISCONNECTED_AFTER_ACCEPT"
                } else {
                    "EXECUTION_NODE_OFFLINE"
                }
                .to_string(),
            );
            job.error_message = Some("Desktop execution node went offline".to_string());
            job.completed_at_ms = Some(now);
            job.updated_at_ms = now;
            updated_jobs.push(job.clone());
        }
        let mut events = Vec::with_capacity(updated_jobs.len());
        for job in &updated_jobs {
            events.push(Self::append_group_relay_job_event_locked(
                inner,
                job,
                "hub-node-offline",
                now,
            ));
        }
        events
    }

    pub(super) fn verify_group_relay_job_live_acl_locked(
        inner: &HubInner,
        job: &GroupRelayJobRecord,
    ) -> Result<HubBotDirectoryItem, &'static str> {
        let Some(bot) = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == job.tenant_id && b.route_key == job.target_route_key)
        else {
            return Err("COLLAB_PERMISSION_REVOKED");
        };
        if !bot.enabled
            || crate::availability::no_isolated_session(&bot.provider_id)
            || crate::availability::effective_connector_state_for_bot(bot) != "ready"
        {
            return Err("COLLAB_PERMISSION_REVOKED");
        }
        // P1-6 & P1-7 Checkpoints #2, #3, #4 (claim / heartbeat / complete):
        // Unconditionally enforce Main-session invariants, bypassing the conditional `if owner_only`
        // branch so `shared_workspace`, cross-account participants, or revoked auth ALWAYS fail-closed.
        if job.is_main_session() {
            if job.job_purpose != RelayJobPurpose::DirectDm
                || !job.initiated_by_human
                || job.continuation_of_job_id.is_some()
            {
                return Err("MAIN_SESSION_AUTOMATION_FORBIDDEN");
            }
            if !crate::availability::supports_local_main_session_direct_dm(&bot.provider_id) {
                return Err("MAIN_SESSION_AUTH_REVOKED");
            }
            if bot.visibility_scope.as_deref() != Some("owner_only")
                || job.source_account_id != bot.route.account_id
            {
                return Err("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN");
            }
            if !bot.main_session_direct_dm_authorized {
                return Err("MAIN_SESSION_AUTH_REVOKED");
            }
            if bot.execution_node_id.as_deref() != Some(job.execution_node_id.as_str()) {
                return Err("MAIN_SESSION_AUTH_REVOKED");
            }
            let node_owner_ok = inner.event_log.execution_nodes.iter().any(|n| {
                n.tenant_id == job.tenant_id
                    && n.node_id == job.execution_node_id
                    && n.account_id == bot.route.account_id
                    && n.owner_id == job.source_actor_id
            });
            if !node_owner_ok {
                return Err("MAIN_SESSION_AUTH_REVOKED");
            }
            let Some(conv) = inner.event_log.conversations.iter().find(|c| {
                c.tenant_id == job.tenant_id && c.conversation_id == job.conversation_id
            }) else {
                return Err("MAIN_SESSION_AUTOMATION_FORBIDDEN");
            };
            let is_internal_collab_or_delegation = inner.event_log.collab_threads.iter().any(|t| {
                t.tenant_id == job.tenant_id && t.backing_conversation_id == job.conversation_id
            }) || inner.event_log.delegations.iter().any(|d| {
                d.tenant_id == job.tenant_id
                    && d.delegation_conversation_id == job.conversation_id
            });
            if conv.kind != "dm"
                || !conv.direct_dm_canonical
                || conv
                    .primary_bot_route
                    .as_ref()
                    .map(|r| r.route_key())
                    .as_deref()
                    != Some(job.target_route_key.as_str())
                || is_internal_collab_or_delegation
            {
                return Err("MAIN_SESSION_AUTOMATION_FORBIDDEN");
            }
            if Self::conversation_has_other_account_participants_locked(
                inner,
                conv,
                &bot.route.account_id,
            ) {
                return Err("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN");
            }
            let msg_key = conv_composite_key(&job.tenant_id, &job.conversation_id);
            let src_human_ok = job.source_message_id.as_deref().is_some_and(|mid| {
                inner
                    .event_log
                    .messages_by_conversation
                    .get(&msg_key)
                    .and_then(|list| {
                        list.iter()
                            .find(|m| m.message_id == mid && m.status == "active")
                    })
                    .is_some_and(|m| m.author_kind != "bot" && m.author_id == job.source_actor_id)
            });
            if !src_human_ok {
                return Err("MAIN_SESSION_AUTOMATION_FORBIDDEN");
            }
            if Self::require_active_participant(
                inner,
                &job.tenant_id,
                &job.conversation_id,
                &job.source_actor_id,
                &job.source_account_id,
            )
            .is_err()
            {
                return Err("MAIN_SESSION_AUTH_REVOKED");
            }
            return Ok(bot.clone());
        }

        // RHEA-769 P1-2 & RHEA-923 P1-B: Strict orthogonal capability & purpose boundary enforcement
        match job.job_purpose {
            RelayJobPurpose::DirectDm => {
                if !job.initiated_by_human {
                    return Err("DIRECT_DM_AUTOMATION_FORBIDDEN");
                }
                if crate::availability::requires_main_session_for_direct_dm(&bot.provider_id)
                    || crate::availability::requires_main_session_for_direct_dm(
                        &job.target_route.provider_id,
                    )
                {
                    return Err("MAIN_SESSION_NOT_AUTHORIZED");
                }
                if !crate::availability::supports_local_direct_dm_relay(&bot.provider_id) {
                    return Err("COLLAB_PERMISSION_REVOKED");
                }
                let Some(conv) = inner.event_log.conversations.iter().find(|c| {
                    c.tenant_id == job.tenant_id && c.conversation_id == job.conversation_id
                }) else {
                    return Err("COLLAB_PERMISSION_REVOKED");
                };
                if conv.kind != "dm" {
                    return Err("DIRECT_DM_AUTOMATION_FORBIDDEN");
                }
                let is_internal_collab_or_delegation = inner.event_log.collab_threads.iter().any(|t| {
                    t.tenant_id == job.tenant_id && t.backing_conversation_id == job.conversation_id
                }) || inner.event_log.delegations.iter().any(|d| {
                    d.tenant_id == job.tenant_id
                        && d.delegation_conversation_id == job.conversation_id
                });
                if is_internal_collab_or_delegation {
                    return Err("DIRECT_DM_AUTOMATION_FORBIDDEN");
                }
            }
            RelayJobPurpose::GroupChatRelay | RelayJobPurpose::AutoFriendCollab => {
                if !crate::availability::supports_local_auto_collab_relay(&bot.provider_id) {
                    return Err("COLLAB_PERMISSION_REVOKED");
                }
                if !bot.accepts_delegation {
                    return Err("COLLAB_PERMISSION_REVOKED");
                }
            }
        }
        if bot.visibility_scope.as_deref() == Some("owner_only") {
            if let Some(conv) = inner.event_log.conversations.iter().find(|c| {
                c.tenant_id == job.tenant_id && c.conversation_id == job.conversation_id
            }) {
                if Self::conversation_has_other_account_participants_locked(
                    inner,
                    conv,
                    &bot.route.account_id,
                ) {
                    return Err("COLLAB_PERMISSION_REVOKED");
                }
            }
        }
        if job.source_account_id != job.target_route.account_id {
            if bot.visibility_scope.as_deref() == Some("owner_only") {
                return Err("COLLAB_PERMISSION_REVOKED");
            }
            if !Self::can_accounts_collaborate_locked(
                inner,
                &job.tenant_id,
                &job.source_account_id,
                &job.target_route.account_id,
            ) {
                return Err("COLLAB_PERMISSION_REVOKED");
            }
            if let Some(sp) =
                Self::find_account_policy(inner, &job.tenant_id, &job.source_account_id)
            {
                if sp.denied.iter().any(|d| d == "DIRECTORY" || d == "DELEGATE") {
                    return Err("COLLAB_PERMISSION_REVOKED");
                }
            }
            if let Some(tp) =
                Self::find_account_policy(inner, &job.tenant_id, &job.target_route.account_id)
            {
                if tp.denied.iter().any(|d| d == "DIRECTORY" || d == "DELEGATE") {
                    return Err("COLLAB_PERMISSION_REVOKED");
                }
            }
        }
        if Self::require_active_participant(
            inner,
            &job.tenant_id,
            &job.conversation_id,
            &job.source_actor_id,
            &job.source_account_id,
        )
        .is_err()
        {
            return Err("COLLAB_PERMISSION_REVOKED");
        }
        Ok(bot.clone())
    }

    fn relay_excerpts(
        &self,
        inner: &HubInner,
        ctx: &RequestContext,
        conversation_id: &str,
        route: &str,
        trigger_id: Option<&str>,
        fallback: Option<&str>,
    ) -> Vec<String> {
        let authorized = |id: &str| {
            Self::authorize_message_access_opaque(inner, ctx, conversation_id, id)
                .ok()
                .map(|(_, _, m)| m)
                .filter(|m| m.status == "active" && m.visibility.can_see(route))
        };
        let trigger = trigger_id.and_then(authorized);
        if let Some(rec) = trigger {
            if rec.references.iter().any(MessageReference::is_selection) {
                let msg = self.hydrate_message_for_window(ctx, inner, rec);
                return crate::context_governance::selected_excerpts(&msg, route, |id| {
                    authorized(id).is_some()
                });
            }
        }
        let Some(quoted) = trigger
            .and_then(|m| m.reply_to_message_id.as_deref())
            .or(fallback)
            .and_then(authorized)
        else {
            return Vec::new();
        };
        let hydrated = Self::hydrate_message(inner, quoted);
        let excerpt: String = hydrated.text.chars().take(400).collect();
        if excerpt.is_empty() || assert_no_secrets(&excerpt, None).is_err() {
            return Vec::new();
        }
        let author = hydrated
            .author_display_name
            .as_deref()
            .unwrap_or(&hydrated.author_id);
        vec![format!("[Reply #{} {}]: {}", hydrated.seq, author, excerpt)]
    }

    #[allow(clippy::too_many_arguments)]
    fn claim_group_relay_jobs(
        &self,
        ctx: &RequestContext,
        nid: &str,
        node: &HubExecutionNodeStatus,
        keys: &[Value],
        direct_dm_keys: &[Value],
        main_session_keys: &[Value],
        body: &Value,
        limit: usize,
        plans: &HashMap<String, RelayConsultPlan>,
    ) -> HubResult<Vec<Value>> {
        let now = now_ms();
        if node.status != "online" || now - node.heartbeat_ms() > DEFAULT_DESKTOP_NODE_TTL_MS {
            return Ok(Vec::new());
        }

        {
            let inner = self.inner.read().unwrap();
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
            if !inner.event_log.group_relay_jobs.iter().any(|j| j.tenant_id == ctx.tenant_id
                && matches!(j.state, GroupRelayJobState::Queued | GroupRelayJobState::QueuedOffline)) {
                return Ok(Vec::new());
            }
        }
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;

        let mut leases: Vec<Value> = Vec::new();
        let mut pending_events: Vec<HubEvent> = Vec::new();
        let mut consults: Vec<PendingRelayConsult> = Vec::new();
        let mut undo = RelayUndo::begin(&inner);
        let mut active_consults = Self::active_consults_locked(&inner, &ctx.tenant_id);

        let job_count = inner.event_log.group_relay_jobs.len();
        for idx in 0..job_count {
            if leases.len() >= limit {
                break;
            }
            let job = &inner.event_log.group_relay_jobs[idx];
            if job.tenant_id != ctx.tenant_id
                || !matches!(
                    job.state,
                    GroupRelayJobState::Queued | GroupRelayJobState::QueuedOffline
                )
            {
                continue;
            }
            let snap = job.clone();
            let is_queued_offline = snap.state == GroupRelayJobState::QueuedOffline;
            let expired = if is_queued_offline {
                snap.expires_at_ms.is_some_and(|exp| exp <= now) || snap.deadline_at_ms <= now
            } else {
                snap.deadline_at_ms <= now
            };
            if expired {
                undo.job(&inner, idx);
                let job = &mut inner.event_log.group_relay_jobs[idx];
                job.state = GroupRelayJobState::Timeout;
                job.error_code = Some(
                    if is_queued_offline {
                        "OFFLINE_QUEUE_TTL_EXPIRED"
                    } else {
                        "UPSTREAM_TIMEOUT"
                    }
                    .to_string(),
                );
                job.completed_at_ms = Some(now);
                job.updated_at_ms = now;
                let updated = job.clone();
                pending_events.push(Self::append_group_relay_job_event_locked(
                    &mut inner,
                    &updated,
                    if is_queued_offline {
                        "hub-offline-ttl"
                    } else {
                        "hub-timeout"
                    },
                    now,
                ));
                continue;
            }
            let rk_json = json!(snap.target_route_key);
            let key_authorized_for_purpose = match snap.job_purpose {
                RelayJobPurpose::DirectDm if snap.is_main_session() => {
                    // P1-3: Main session ONLY recognizes `mainSessionDirectDmBotKeys` on BOTH
                    // claim request and execution node record — zero fallback to exposed/directDm keys.
                    main_session_keys.contains(&rk_json)
                        && node
                            .main_session_direct_dm_bot_keys
                            .contains(&snap.target_route_key)
                }
                RelayJobPurpose::DirectDm => {
                    // Only legacy nodes without a separate DM capability may
                    // use exposedBotKeys as a fallback. Once the node advertises
                    // DM routes, a collab-only poll cannot consume private jobs.
                    let legacy = node.direct_dm_bot_keys.is_empty()
                        && body.get("directDmBotKeys").is_none();
                    (direct_dm_keys.contains(&rk_json) || (legacy && keys.contains(&rk_json)))
                        && (node.direct_dm_bot_keys.contains(&snap.target_route_key)
                            || node.exposed_bot_keys.contains(&snap.target_route_key))
                }
                RelayJobPurpose::GroupChatRelay | RelayJobPurpose::AutoFriendCollab => {
                    keys.contains(&rk_json) && node.exposed_bot_keys.contains(&snap.target_route_key)
                }
            };
            if snap.target_route.account_id != ctx.account_id
                || snap.execution_node_id != nid
                || !key_authorized_for_purpose
                || body["supportedProviders"]
                    .as_array()
                    .is_some_and(|a| !a.contains(&json!(snap.target_route.provider_id)))
            {
                continue;
            }
            if let Err(err_code) = Self::verify_group_relay_job_live_acl_locked(&inner, &snap) {
                undo.job(&inner, idx);
                let job = &mut inner.event_log.group_relay_jobs[idx];
                job.state = GroupRelayJobState::RevokedCancelled;
                job.cancellation_outcome = Some("revoked_cancelled".to_string());
                job.error_code = Some(err_code.to_string());
                job.error_message =
                    Some("Permission revoked before execution node claimed job".to_string());
                job.completed_at_ms = Some(now);
                job.updated_at_ms = now;
                let updated = job.clone();
                pending_events.push(Self::append_group_relay_job_event_locked(
                    &mut inner,
                    &updated,
                    "hub-revocation",
                    now,
                ));
                continue;
            }

            let plan = if Self::may_consult_friends_locked(&inner, &snap) {
                match plans.get(&snap.job_id) {
                    Some(p) => Some(p),
                    // Enqueued after planning; the same signal wakes the next claim to plan it.
                    None => continue,
                }
            } else {
                None
            };
            if let Some(p) = plan.filter(|p| !p.named.is_empty()) {
                if active_consults >= relay_consult::MAX_ACTIVE_CONSULTS {
                    continue; // Finishing a consultation wakes the next claim.
                }
                active_consults += 1;
                undo.job(&inner, idx);
                let (consult, ev) = Self::begin_consult_locked(
                    &mut inner,
                    idx,
                    ConsultTrigger::Named(p.named.clone()),
                    &ctx.device_id,
                    now,
                );
                consults.push(consult);
                pending_events.push(ev);
                continue;
            }

            let lease_id = format!("njl_{}", generate_uuid_v7(now));
            let lease_expires_at_ms = now + LEASE_MS;
            let lease_binding = sha256_hex(&format!(
                "{}:{}:{}:{}",
                ctx.device_id, nid, lease_id, snap.target_route_key
            ));

            // Always pick up the freshest canonical providerSessionId from bot_cursors at claim time
            // P1-5: For Main session, unconditionally force `None` even if an old Named cursor exists.
            let latest_provider_session_id = if snap.is_main_session() {
                None
            } else {
                let current = inner
                    .event_log
                    .bot_cursors
                    .get(&relay_cursor_key(&snap))
                    .and_then(|c| c.provider_session_id.clone());
                let own = snap.provider_session_id.clone();
                if snap.continuation_of_job_id.is_some() {
                    // Synthesis stays in the session that asked, even if another turn moved on.
                    own.or(current)
                } else {
                    current.or(own)
                }
            };

            let (excerpts, directory_state, lease_prompt) = if snap.is_main_session() {
                // P1-8: Main session lease carries ONLY the exact user message with ZERO Hub
                // context, ZERO excerpts wrapper, and ZERO format instructions.
                (Vec::new(), None, snap.prompt.clone())
            } else {
                let ex = if snap.source_message_id.is_some() {
                    let sender = RequestContext {
                        tenant_id: snap.tenant_id.clone(),
                        account_id: snap.source_account_id.clone(),
                        actor_id: snap.source_actor_id.clone(),
                        device_id: snap.source_device_id.clone(),
                        peer_id: None,
                    };
                    self.relay_excerpts(
                        &inner,
                        &sender,
                        &snap.conversation_id,
                        &snap.target_route_key,
                        snap.source_message_id.as_deref(),
                        None,
                    )
                } else {
                    snap.authorized_excerpts.clone()
                };
                let (hub_context, dir_state) =
                    plan.map(|p| p.lease_context()).unwrap_or_default();
                let lp = if snap.job_purpose == RelayJobPurpose::DirectDm {
                    relay_consult::compose_lease_prompt(&snap, &ex, &hub_context)
                } else {
                    snap.prompt.clone()
                };
                (ex, dir_state, lp)
            };
            let lease_session_kind = snap
                .session_kind
                .unwrap_or(RelaySessionKind::Named)
                .as_str();
            let lease_isolated_mode = if snap.is_main_session() {
                "authorized_main_session"
            } else {
                "fresh_session"
            };
            let mut lease_payload = json!({
                "jobKind": "group_chat_relay",
                "jobPurpose": snap.job_purpose.as_str(),
                "sessionKind": lease_session_kind,
                "jobId": snap.job_id,
                "runId": snap.job_id,
                "leaseId": lease_id,
                "leaseExpiresAtMs": lease_expires_at_ms,
                "conversationId": snap.conversation_id,
                "sourceMessageId": snap.source_message_id,
                "targetRoute": snap.target_route,
                "targetRouteKey": snap.target_route_key,
                "targetDisplayName": snap.target_display_name,
                "nodeId": nid,
                "deviceId": ctx.device_id,
                "isolatedSessionMode": lease_isolated_mode,
                "includesFullHistory": false,
                "prompt": lease_prompt,
                "authorizedExcerpts": excerpts,
                "systemPrefix": if snap.is_main_session() { "" } else { snap.system_prefix.as_deref().unwrap_or("") },
                "providerSessionId": latest_provider_session_id,
                // The desktop drops repeated keys for minutes, so each approved job gets its own.
                "dedupKey": sha256_hex(&format!("lease_exec:{}:{}", snap.dedup_key, snap.job_id)),
                "timeoutMs": snap.timeout_ms
            });
            if let Some(exp) = snap.expires_at_ms {
                lease_payload["expiresAtMs"] = json!(exp);
            }
            undo.job(&inner, idx);
            if check_payload(&lease_payload).is_err() {
                let job = &mut inner.event_log.group_relay_jobs[idx];
                job.state = GroupRelayJobState::Failed;
                job.error_code = Some("SECRET_REJECTED".to_string());
                job.completed_at_ms = Some(now);
                job.updated_at_ms = now;
                let updated = job.clone();
                pending_events.push(Self::append_group_relay_job_event_locked(
                    &mut inner,
                    &updated,
                    "hub-secret-guard",
                    now,
                ));
                continue;
            }

            let updated_job = {
                let job = &mut inner.event_log.group_relay_jobs[idx];
                job.state = GroupRelayJobState::Claimed;
                job.lease_id = Some(lease_id);
                job.lease_binding = Some(lease_binding);
                job.lease_expires_at_ms = Some(lease_expires_at_ms);
                job.claimed_node_id = Some(nid.to_string());
                job.claimed_device_id = Some(ctx.device_id.clone());
                job.claimed_at_ms = Some(now);
                job.provider_session_id = latest_provider_session_id;
                if directory_state.is_some() {
                    job.consultation = directory_state;
                }
                if is_queued_offline {
                    job.deadline_at_ms = now + job.timeout_ms as i64;
                }
                job.updated_at_ms = now;
                job.clone()
            };
            pending_events.push(Self::append_group_relay_job_event_locked(
                &mut inner,
                &updated_job,
                &ctx.device_id,
                now,
            ));
            leases.push(lease_payload);
        }

        if !pending_events.is_empty() {
            self.commit_relay_locked(&mut inner, undo, &pending_events)?;
            self.queue_consults(consults);
        }
        Ok(leases)
    }

    fn consulting_response(job: &GroupRelayJobRecord) -> Value {
        json!({
            "ok": true,
            "jobKind": "group_chat_relay",
            "jobPurpose": job.job_purpose.as_str(),
            "jobId": job.job_id,
            "runId": job.job_id,
            "conversationId": job.conversation_id,
            "state": job.state.as_str(),
            "runState": job.state.as_str(),
            "consultationStage": relay_consult::STAGE_CONSULTING,
            "cancelRequested": false,
            "revoked": false,
            "acceptedAtMs": job.accepted_at_ms
        })
    }

    /// Binds the provider session to the conversation. Without a published reply the read
    /// position stays where it was.
    fn bind_relay_cursor_locked(
        inner: &mut HubInner,
        job: &GroupRelayJobRecord,
        sid: &str,
        published: Option<(u64, String)>,
        now: i64,
    ) {
        let cursor_key = relay_cursor_key(job);
        let existing = inner.event_log.bot_cursors.get(&cursor_key);
        let (seq, message_id) = match published {
            Some((seq, id)) => (seq, Some(id)),
            None => existing
                .map(|c| (c.last_processed_seq, c.last_processed_message_id.clone()))
                .unwrap_or((0, None)),
        };
        let generation = existing.map(|c| c.provider_session_generation).unwrap_or(1);
        let scope = if job.job_purpose == RelayJobPurpose::DirectDm {
            "direct_dm_local_relay"
        } else {
            "group_local_relay"
        };
        inner.event_log.bot_cursors.insert(
            cursor_key,
            BotConversationCursor {
                conversation_id: job.conversation_id.clone(),
                bot_id: job.target_route_key.clone(),
                last_processed_seq: seq,
                last_processed_message_id: message_id,
                thread_cursors: None,
                provider_session_id: Some(sid.to_string()),
                session_kind: Some(RelaySessionKind::Named),
                provider_session_scope: Some(scope.to_string()),
                provider_session_generation: generation,
                session_mode: "stateful".to_string(),
                brief_version_seen: None,
                last_compiled_at_ms: Some(now),
                delivered_versions: None,
                delivered_memory_ids: None,
            },
        );
    }

    /// P1-5: Advances `last_processed_seq` on Main-session completion WITHOUT writing or
    /// overwriting any pre-existing Named `provider_session_id` cursor binding.
    fn advance_main_session_cursor_locked(
        inner: &mut HubInner,
        job: &GroupRelayJobRecord,
        published: (u64, String),
        now: i64,
    ) {
        let cursor_key = relay_cursor_key(job);
        let (seq, msg_id) = published;
        if let Some(existing) = inner.event_log.bot_cursors.get_mut(&cursor_key) {
            existing.last_processed_seq = existing.last_processed_seq.max(seq);
            existing.last_processed_message_id = Some(msg_id);
            existing.session_kind = Some(RelaySessionKind::Main);
            existing.provider_session_scope = Some("direct_dm_main_session".to_string());
            existing.last_compiled_at_ms = Some(now);
            return;
        }
        inner.event_log.bot_cursors.insert(
            cursor_key,
            BotConversationCursor {
                conversation_id: job.conversation_id.clone(),
                bot_id: job.target_route_key.clone(),
                last_processed_seq: seq,
                last_processed_message_id: Some(msg_id),
                thread_cursors: None,
                provider_session_id: None,
                session_kind: Some(RelaySessionKind::Main),
                provider_session_scope: Some("direct_dm_main_session".to_string()),
                provider_session_generation: 1,
                session_mode: "stateful".to_string(),
                brief_version_seen: None,
                last_compiled_at_ms: Some(now),
                delivered_versions: None,
                delivered_memory_ids: None,
            },
        );
    }

    fn update_group_relay_job(
        &self,
        ctx: &RequestContext,
        nid: &str,
        lease: &str,
        body: &Value,
        complete: bool,
    ) -> HubResult<Value> {
        self.relay_node(ctx, nid)?;
        check_payload(body)?;
        assert_no_local_credential_upload(body)?;

        let now = now_ms();
        // Everything below happens under one state lock.
        {
            let mut inner = self.inner.write().unwrap();
            // Read again under the lock that saves the result: a node or device revoked since
            // the check above must not finish the job.
            let node = Self::relay_node_locked(&inner, ctx, nid)?;
            let idx = inner
                .event_log
                .group_relay_jobs
                .iter()
                .position(|j| j.tenant_id == ctx.tenant_id && j.lease_id.as_deref() == Some(lease))
                .ok_or_else(|| denied("NODE_LEASE_MISMATCH"))?;
            let snap = inner.event_log.group_relay_jobs[idx].clone();
            let mut undo = RelayUndo::begin(&inner);
            undo.job(&inner, idx);
            let expected_binding = sha256_hex(&format!(
                "{}:{}:{}:{}",
                ctx.device_id, nid, lease, snap.target_route_key
            ));
            if snap.lease_binding.as_deref() != Some(expected_binding.as_str())
                || snap.claimed_node_id.as_deref() != Some(nid)
                || snap.claimed_device_id.as_deref() != Some(ctx.device_id.as_str())
                || snap.target_route.account_id != ctx.account_id
            {
                return Err(denied("NODE_LEASE_MISMATCH"));
            }

            if snap.state == GroupRelayJobState::RevokedCancelled {
                let rev_code = snap
                    .error_code
                    .as_deref()
                    .unwrap_or("COLLAB_PERMISSION_REVOKED");
                if !complete {
                    return Ok(json!({
                        "ok": true,
                        "jobKind": "group_chat_relay",
                        "jobPurpose": snap.job_purpose.as_str(),
                        "jobId": snap.job_id,
                        "runId": snap.job_id,
                        "runState": "revoked_cancelled",
                        "cancelRequested": true,
                        "revoked": true,
                        "cancelReason": rev_code,
                        "persisted": false
                    }));
                }
                return Err(denied(rev_code));
            }
            if snap.state == GroupRelayJobState::Cancelled {
                if !complete {
                    return Ok(json!({
                        "ok": true,
                        "jobKind": "group_chat_relay",
                        "jobPurpose": snap.job_purpose.as_str(),
                        "jobId": snap.job_id,
                        "runId": snap.job_id,
                        "runState": "cancelled",
                        "cancelRequested": true,
                        "revoked": false,
                        "cancelReason": "USER_CANCELLED",
                        "persisted": false
                    }));
                }
                if body["outcome"] != "cancelled" {
                    return Err(terminal());
                }
            } else if snap.state.is_terminal() {
                return Err(terminal());
            }

            // The node already delivered its directive; a repeated request must not consult twice.
            if relay_consult::stage(&snap) == Some(relay_consult::STAGE_CONSULTING) {
                return Ok(Self::consulting_response(&snap));
            }

            if snap.deadline_at_ms <= now
                || snap.lease_expires_at_ms.is_none_or(|exp| exp <= now)
            {
                return Err(HubError::conflict("NODE_LEASE_EXPIRED", "Lease expired"));
            }

            // Anti-TOCTOU live permission re-check BEFORE node status check so revocations always report COLLAB_PERMISSION_REVOKED
            let bot = match Self::verify_group_relay_job_live_acl_locked(&inner, &snap) {
                Ok(b) => b,
                Err(err_code) => {
                    let updated = {
                        let job = &mut inner.event_log.group_relay_jobs[idx];
                        job.state = GroupRelayJobState::RevokedCancelled;
                        job.cancellation_outcome = Some("revoked_cancelled".to_string());
                        job.error_code = Some(err_code.to_string());
                        job.error_message =
                            Some("Bot or workspace collaboration permission revoked".to_string());
                        job.completed_at_ms = Some(now);
                        job.updated_at_ms = now;
                        job.clone()
                    };
                    self.relay_progress_throttle
                        .lock()
                        .unwrap()
                        .remove(&snap.job_id);
                    let ev = Self::append_group_relay_job_event_locked(
                        &mut inner,
                        &updated,
                        "hub-revocation",
                        now,
                    );
                    self.commit_relay_locked(&mut inner, undo, &[ev])?;
                    if !complete {
                        return Ok(json!({
                            "ok": true,
                            "jobKind": "group_chat_relay",
                            "jobPurpose": snap.job_purpose.as_str(),
                            "jobId": snap.job_id,
                            "runId": snap.job_id,
                            "runState": "revoked_cancelled",
                            "cancelRequested": true,
                            "revoked": true,
                            "cancelReason": err_code
                        }));
                    }
                    return Err(denied(err_code));
                }
            };

            let node_still_exposes_bot = match snap.job_purpose {
                RelayJobPurpose::DirectDm if snap.is_main_session() => {
                    // P1-3: Main session NEVER falls back to exposed_bot_keys or direct_dm_bot_keys.
                    node.main_session_direct_dm_bot_keys
                        .contains(&snap.target_route_key)
                }
                RelayJobPurpose::DirectDm => {
                    node.direct_dm_bot_keys.contains(&snap.target_route_key)
                        || node.exposed_bot_keys.contains(&snap.target_route_key)
                }
                RelayJobPurpose::GroupChatRelay | RelayJobPurpose::AutoFriendCollab => {
                    node.exposed_bot_keys.contains(&snap.target_route_key)
                }
            };
            if node.status != "online"
                || now - node.heartbeat_ms() > DEFAULT_DESKTOP_NODE_TTL_MS
                || !node_still_exposes_bot
            {
                return Err(denied("NODE_LEASE_MISMATCH"));
            }

            let accepted = body["acceptedAtMs"].as_i64().filter(|n| *n > 0);

            // Decides both whether text may be previewed and whether a directive is obeyed, so
            // text that a preview showed is never obeyed afterwards.
            let directory_seen = Self::directives_expected_locked(&inner, &snap);
            if !complete {
                let progress_preview: Option<String> = match body.get("progressPreview") {
                    None | Some(Value::Null) => None,
                    Some(v) => {
                        let raw = v.as_str().ok_or_else(|| {
                            HubError::invalid_input("progressPreview must be a string")
                        })?;
                        assert_no_secrets(raw, None).map_err(|_| denied("SECRET_REJECTED"))?;
                        let trimmed = raw.trim();
                        if trimmed.is_empty() {
                            None
                        } else {
                            Some(trimmed.chars().take(MAX_PROGRESS_PREVIEW_CHARS).collect())
                        }
                    }
                }
                // A partial reply may be half a directive, so these turns only report their phase.
                .filter(|p: &String| {
                    !directory_seen
                        && !(relay_consult::is_grok_direct_dm(&snap)
                            && relay_consult::has_control_marker(p))
                });
                let progress_phase: Option<String> = match body.get("progressPhase") {
                    None | Some(Value::Null) => None,
                    Some(v) => {
                        let raw = v.as_str().ok_or_else(|| {
                            HubError::invalid_input("progressPhase must be a string")
                        })?;
                        assert_no_secrets(raw, None).map_err(|_| denied("SECRET_REJECTED"))?;
                        let trimmed = raw.trim();
                        if trimmed.is_empty() {
                            None
                        } else {
                            Some(trimmed.chars().take(64).collect())
                        }
                    }
                }
                .filter(|p: &String| !directory_seen || relay_consult::is_phase_name(p));

                let (next_state, approval_ref) = match body["phase"].as_str() {
                    Some("dispatching") => {
                        if snap.state == GroupRelayJobState::Running {
                            return Err(HubError::conflict(
                                "INVALID_STATE_TRANSITION",
                                "Invalid relay resume",
                            ));
                        }
                        (GroupRelayJobState::Claimed, None)
                    }
                    Some("accepted_by_platform" | "streaming") => {
                        (GroupRelayJobState::Running, None)
                    }
                    Some("waiting_platform_approval") => {
                        let r = body["platformApprovalRef"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                HubError::invalid_input("platformApprovalRef required")
                            })?;
                        (GroupRelayJobState::WaitingApproval, Some(r.to_string()))
                    }
                    _ => return Err(HubError::invalid_input("Unknown phase")),
                };
                if next_state != GroupRelayJobState::WaitingApproval
                    && snap.state == GroupRelayJobState::WaitingApproval
                    && snap.resume_state.is_some()
                    && snap.resume_state != Some(next_state)
                {
                    return Err(HubError::conflict(
                        "INVALID_STATE_TRANSITION",
                        "Invalid relay resume",
                    ));
                }

                let next_accepted_at_ms = snap
                    .accepted_at_ms
                    .or(accepted)
                    .or_else(|| (next_state == GroupRelayJobState::Running).then_some(now));
                let state_changed = next_state != snap.state;
                let accepted_latched = snap.accepted_at_ms.is_none() && next_accepted_at_ms.is_some();
                let approval_ref_changed = approval_ref != snap.platform_approval_ref;
                let needs_persist = state_changed || accepted_latched || approval_ref_changed;

                let updated = {
                    let job = &mut inner.event_log.group_relay_jobs[idx];
                    if next_state == GroupRelayJobState::WaitingApproval
                        && snap.state != GroupRelayJobState::WaitingApproval
                    {
                        job.resume_state = Some(snap.state);
                    }
                    job.state = next_state;
                    job.platform_approval_ref = approval_ref;
                    job.accepted_at_ms = next_accepted_at_ms;
                    job.lease_expires_at_ms = Some(now + LEASE_MS);
                    job.updated_at_ms = now;
                    job.clone()
                };

                let mut ws_broadcast = false;
                let mut throttled = false;

                if needs_persist {
                    // Durable state transition / acceptedAtMs latch -> persist to event_log (never stores streaming preview!)
                    let ev = Self::append_group_relay_job_event_locked(
                        &mut inner,
                        &updated,
                        &ctx.device_id,
                        now,
                    );
                    self.commit_relay_locked(&mut inner, undo, &[])?;
                    if progress_preview.is_some() || progress_phase.is_some() {
                        let mut ws_ev = ev.clone();
                        if let Some(ref pp) = progress_preview {
                            ws_ev.payload.insert("progressPreview".into(), json!(pp));
                        }
                        if let Some(ref ph) = progress_phase {
                            ws_ev.payload.insert("progressPhase".into(), json!(ph));
                        }
                        self.relay_progress_throttle
                            .lock()
                            .unwrap()
                            .insert(updated.job_id.clone(), now);
                        self.broadcast_event_locked(&inner, &ws_ev);
                    } else {
                        self.broadcast_event_locked(&inner, &ev);
                    }
                    ws_broadcast = true;
                } else if progress_preview.is_some() || progress_phase.is_some() {
                    // RHEA-769 P2-2: Streaming progress heartbeat is strictly in-memory transient WS
                    // with >= 500ms throttling and ZERO `persist_event_log(&inner)` writes!
                    let should_emit = {
                        let mut guard = self.relay_progress_throttle.lock().unwrap();
                        let last = guard.get(&updated.job_id).copied();
                        if last.is_none_or(|ts| now - ts >= RELAY_PROGRESS_WS_THROTTLE_MS) {
                            guard.insert(updated.job_id.clone(), now);
                            true
                        } else {
                            false
                        }
                    };
                    if should_emit {
                        let conv_seq = inner
                            .event_log
                            .conversations
                            .iter()
                            .find(|c| {
                                c.tenant_id == updated.tenant_id
                                    && c.conversation_id == updated.conversation_id
                            })
                            .map(|c| c.latest_seq)
                            .unwrap_or(0);
                        let mut payload = Self::build_group_relay_job_ws_payload(&updated);
                        payload.insert("transient".into(), json!(true));
                        if let Some(ref pp) = progress_preview {
                            payload.insert("progressPreview".into(), json!(pp));
                        }
                        if let Some(ref ph) = progress_phase {
                            payload.insert("progressPhase".into(), json!(ph));
                        }
                        let ephemeral_ev = HubEvent {
                            event_id: format!("evt_ephemeral_{}", generate_uuid_v7(now)),
                            tenant_id: updated.tenant_id.clone(),
                            log_seq: inner.event_log.latest_log_seq,
                            conversation_id: updated.conversation_id.clone(),
                            conversation_seq: conv_seq,
                            event_type: "group_relay.job_updated".to_string(),
                            actor_id: updated.source_actor_id.clone(),
                            device_id: ctx.device_id.clone(),
                            occurred_at_ms: now,
                            idempotency_key: None,
                            visibility: MessageVisibility::All,
                            content_slot_id: None,
                            payload,
                        };
                        self.broadcast_event_locked(&inner, &ephemeral_ev);
                        ws_broadcast = true;
                    } else {
                        throttled = true;
                    }
                }

                let mut resp = json!({
                    "ok": true,
                    "jobKind": "group_chat_relay",
                    "jobPurpose": updated.job_purpose.as_str(),
                    "jobId": updated.job_id,
                    "runId": updated.job_id,
                    "leaseExpiresAtMs": now + LEASE_MS,
                    "runState": updated.state.as_str(),
                    "waitingOn": if updated.state == GroupRelayJobState::WaitingApproval { "approval" } else { "running" },
                    "cancelRequested": false,
                    "revoked": false,
                    "acceptedAtMs": updated.accepted_at_ms,
                    "persisted": needs_persist,
                    "wsBroadcast": ws_broadcast,
                    "throttled": throttled
                });
                if let Some(ref pp) = progress_preview {
                    resp["progressPreview"] = json!(pp);
                    resp["progressPreviewLength"] = json!(pp.chars().count());
                }
                if let Some(ref ph) = progress_phase {
                    resp["progressPhase"] = json!(ph);
                }
                return Ok(resp);
            }

            // Completion handling (clean up transient progress throttle entry)
            self.relay_progress_throttle
                .lock()
                .unwrap()
                .remove(&snap.job_id);
            let final_accepted_at_ms = snap.accepted_at_ms.or(accepted);

            match body["outcome"].as_str() {
                Some("completed") => {
                    if snap.state == GroupRelayJobState::WaitingApproval {
                        return Err(HubError::conflict(
                            "APPROVAL_REQUIRED",
                            "Resume approval first",
                        ));
                    }
                    let reply = body["replyText"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| HubError::invalid_input("replyText required"))?;
                    // P1-5: Split Main-session vs Named-session providerSessionId validation cleanly.
                    let sid_opt: Option<&str> = if snap.is_main_session() {
                        if let Some(sk_val) = body.get("sessionKind") {
                            if !sk_val.is_null() && sk_val.as_str() != Some("main") {
                                return Err(denied("NODE_LEASE_MISMATCH"));
                            }
                        }
                        if let Some(raw_sid) = body.get("providerSessionId") {
                            let non_empty = match raw_sid {
                                Value::Null => false,
                                Value::String(s) => !s.trim().is_empty(),
                                _ => true,
                            };
                            if non_empty {
                                return Err(HubError::new(
                                    "NODE_LEASE_MISMATCH",
                                    "Main session relay completion must not supply a non-empty providerSessionId",
                                    StatusCode::FORBIDDEN,
                                ));
                            }
                        }
                        None
                    } else {
                        let sid = body["providerSessionId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                HubError::invalid_input("Isolated providerSessionId required")
                            })?;
                        // Prevent main-thread DM / cross-conversation session pollution!
                        if inner.event_log.bot_cursors.values().any(|cursor| {
                            cursor.bot_id == snap.target_route_key
                                && cursor.conversation_id != snap.conversation_id
                                && cursor.provider_session_id.as_deref() == Some(sid)
                        }) || inner.event_log.collab_threads.iter().any(|t| {
                            t.tenant_id == ctx.tenant_id
                                && t.collab_provider_session_id.as_deref() == Some(sid)
                        }) {
                            return Err(denied("NODE_LEASE_MISMATCH"));
                        }
                        Some(sid)
                    };
                    if !snap.is_main_session()
                        && directory_seen
                        && Self::may_consult_friends_locked(&inner, &snap)
                    {
                        if let Some(directive) =
                            crate::delegation::parse_structured_friend_dm_directive(reply)
                        {
                            let sid = sid_opt.unwrap();
                            {
                                let job = &mut inner.event_log.group_relay_jobs[idx];
                                job.provider_session_id = Some(sid.to_string());
                                job.accepted_at_ms = final_accepted_at_ms;
                            }
                            undo.cursor(&inner, &snap);
                            // Synthesis must resume this exact Grok session.
                            Self::bind_relay_cursor_locked(&mut inner, &snap, sid, None, now);
                            let (consult, ev) = Self::begin_consult_locked(
                                &mut inner,
                                idx,
                                ConsultTrigger::Directive(directive),
                                &ctx.device_id,
                                now,
                            );
                            self.commit_relay_locked(&mut inner, undo, &[ev])?;
                            let resp = Self::consulting_response(&consult.job);
                            self.queue_consults(vec![consult]);
                            return Ok(resp);
                        }
                    }
                    let (mut safe_reply, _) = redact_secrets_in_text(reply);
                    if relay_consult::is_grok_direct_dm(&snap) {
                        safe_reply = relay_consult::displayable_reply(&safe_reply, directory_seen);
                    }
                    let source_ctx = RequestContext {
                        tenant_id: snap.tenant_id.clone(),
                        actor_id: snap.source_actor_id.clone(),
                        account_id: snap.source_account_id.clone(),
                        device_id: snap.source_device_id.clone(),
                        peer_id: None,
                    };
                    let bot_author = InternalBotAuthor {
                        author_id: snap.target_route_key.clone(),
                        author_display_name: bot.display_name.clone(),
                        author_route: snap.target_route.clone(),
                    };
                    let reply_kind = if snap.job_purpose == RelayJobPurpose::DirectDm {
                        "direct_dm_local_relay_reply"
                    } else {
                        "group_local_relay_reply"
                    };
                    let mut completion_meta = json!({
                        "kind": reply_kind,
                        "jobPurpose": snap.job_purpose.as_str(),
                        "sessionKind": snap.session_kind.unwrap_or(RelaySessionKind::Named).as_str(),
                        "executionLocality": "desktop_local_node",
                        "executionNodeId": nid,
                        "nodeDisplayName": node.display_name,
                        "route": snap.target_route,
                        "routeKey": snap.target_route_key,
                        "relayJobId": snap.job_id,
                        "leaseId": lease,
                        "sourceMessageId": snap.source_message_id,
                        "isolatedSessionMode": if snap.is_main_session() { "authorized_main_session" } else { "fresh_session" },
                        "includesFullHistory": false,
                        "providerSessionId": sid_opt
                    });
                    if let Some(acc) = final_accepted_at_ms {
                        completion_meta["acceptedAtMs"] = json!(acc);
                    }
                    if let Some(ref parent) = snap.continuation_of_job_id {
                        completion_meta["continuationOfJobId"] = json!(parent);
                    }
                    if let Some(s) = snap.consultation.as_ref().and_then(|c| c.summary.as_ref()) {
                        completion_meta["autonomousFriendCollaboration"] = s.clone();
                    }
                    // The reply, its event, the finished job and the cursor are one save. The
                    // state and permission checks above hold for it because the lock never opens.
                    let (message, message_ev) = self.append_relay_reply_locked(
                        &mut inner,
                        &mut undo,
                        &source_ctx,
                        &snap.conversation_id,
                        &safe_reply,
                        completion_meta,
                        &bot_author,
                        now,
                    )?;
                    let updated = {
                        let job = &mut inner.event_log.group_relay_jobs[idx];
                        job.state = GroupRelayJobState::Completed;
                        job.reply_message_id = Some(message.message_id.clone());
                        if let Some(c) = job.consultation.as_mut() {
                            c.summary = None; // Now stored on the reply itself.
                        }
                        job.provider_session_id = sid_opt.map(String::from);
                        job.accepted_at_ms = final_accepted_at_ms;
                        job.completed_at_ms = Some(now);
                        job.updated_at_ms = now;
                        job.clone()
                    };
                    undo.cursor(&inner, &updated);
                    if let Some(sid) = sid_opt {
                        Self::bind_relay_cursor_locked(
                            &mut inner,
                            &updated,
                            sid,
                            Some((message.seq, message.message_id.clone())),
                            now,
                        );
                    } else {
                        Self::advance_main_session_cursor_locked(
                            &mut inner,
                            &updated,
                            (message.seq, message.message_id.clone()),
                            now,
                        );
                    }
                    let job_ev = Self::append_group_relay_job_event_locked(
                        &mut inner,
                        &updated,
                        &ctx.device_id,
                        now,
                    );
                    self.commit_relay_locked(&mut inner, undo, &[message_ev, job_ev])?;
                    Ok(json!({
                        "ok": true,
                        "jobKind": "group_chat_relay",
                        "jobPurpose": updated.job_purpose.as_str(),
                        "sessionKind": updated.session_kind.unwrap_or(RelaySessionKind::Named).as_str(),
                        "jobId": updated.job_id,
                        "runId": updated.job_id,
                        "conversationId": updated.conversation_id,
                        "state": "completed",
                        "replyMessageId": message.message_id,
                        "replyMessage": message,
                        "targetRoute": updated.target_route,
                        "targetRouteKey": updated.target_route_key,
                        "executionNodeId": nid,
                        "nodeDisplayName": node.display_name,
                        "providerSessionIdBound": sid_opt,
                        "acceptedAtMs": updated.accepted_at_ms
                    }))
                }
                Some("cancelled") => {
                    let outcome = body["cancellationOutcome"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("local_wait_aborted");
                    if !ALLOWED_CANCELLATION_OUTCOMES.contains(&outcome) {
                        return Err(HubError::invalid_input(format!(
                            "Unsupported cancellationOutcome: {}",
                            outcome
                        )));
                    }
                    let updated = {
                        let job = &mut inner.event_log.group_relay_jobs[idx];
                        job.state = GroupRelayJobState::Cancelled;
                        job.cancellation_outcome = Some(outcome.to_string());
                        job.accepted_at_ms = job.accepted_at_ms.or(accepted);
                        job.completed_at_ms = job.completed_at_ms.or(Some(now));
                        job.updated_at_ms = now;
                        job.clone()
                    };
                    let ev = Self::append_group_relay_job_event_locked(
                        &mut inner,
                        &updated,
                        &ctx.device_id,
                        now,
                    );
                    self.commit_relay_locked(&mut inner, undo, &[ev])?;
                    return Ok(json!({
                        "ok": true,
                        "jobKind": "group_chat_relay",
                        "jobPurpose": updated.job_purpose.as_str(),
                        "jobId": updated.job_id,
                        "runId": updated.job_id,
                        "state": "cancelled",
                        "cancellationOutcome": outcome,
                        "acceptedAtMs": updated.accepted_at_ms
                    }));
                }
                Some("failed") | Some("auth_expired") | Some("timeout") => {
                    let is_timeout = body["outcome"].as_str() == Some("timeout");
                    let is_auth = body["outcome"].as_str() == Some("auth_expired");
                    let err_code = if is_timeout {
                        "UPSTREAM_TIMEOUT"
                    } else if is_auth {
                        "PROVIDER_AUTH_EXPIRED"
                    } else {
                        "NODE_EXECUTION_FAILED"
                    };
                    let updated = {
                        let job = &mut inner.event_log.group_relay_jobs[idx];
                        job.state = if is_timeout {
                            GroupRelayJobState::Timeout
                        } else {
                            GroupRelayJobState::Failed
                        };
                        job.accepted_at_ms = job.accepted_at_ms.or(accepted);
                        job.error_code = Some(err_code.to_string());
                        job.error_message = body
                            .get("errorMessage")
                            .and_then(|v| v.as_str())
                            .map(|s| {
                                let clean = if relay_consult::is_grok_direct_dm(&snap) {
                                    relay_consult::scrub_control_text(s, directory_seen)
                                } else {
                                    s.to_string()
                                };
                                clean.chars().take(240).collect()
                            });
                        job.completed_at_ms = Some(now);
                        job.updated_at_ms = now;
                        job.clone()
                    };
                    let ev = Self::append_group_relay_job_event_locked(
                        &mut inner,
                        &updated,
                        &ctx.device_id,
                        now,
                    );
                    self.commit_relay_locked(&mut inner, undo, &[ev])?;
                    return Ok(json!({
                        "ok": true,
                        "jobKind": "group_chat_relay",
                        "jobPurpose": updated.job_purpose.as_str(),
                        "jobId": updated.job_id,
                        "runId": updated.job_id,
                        "state": updated.state.as_str(),
                        "errorCode": err_code,
                        "acceptedAtMs": updated.accepted_at_ms
                    }));
                }
                _ => Err(HubError::invalid_input("Unknown outcome")),
            }
        }
    }

    pub fn list_group_relay_jobs(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
    ) -> HubResult<Vec<GroupRelayJobRecord>> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        let expired_evs = Self::expire_stale_queued_offline_jobs_locked(&mut inner, &ctx.tenant_id, now);
        if !expired_evs.is_empty() {
            self.persist_event_log(&inner)?;
            for ev in &expired_evs {
                self.broadcast_event_locked(&inner, ev);
            }
        }
        Ok(inner
            .event_log
            .group_relay_jobs
            .iter()
            .filter(|j| j.tenant_id == ctx.tenant_id && j.conversation_id == conversation_id)
            .cloned()
            .collect())
    }

    pub fn cancel_group_relay_job(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        job_id: &str,
    ) -> HubResult<GroupRelayJobRecord> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let caller_role = {
            let (_, caller) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            caller.role.clone()
        };
        let mut undo = RelayUndo::begin(&inner);
        for (idx, j) in inner.event_log.group_relay_jobs.iter().enumerate() {
            if j.tenant_id == ctx.tenant_id && j.state == GroupRelayJobState::QueuedOffline {
                undo.job(&inner, idx);
            }
        }
        let mut events =
            Self::expire_stale_queued_offline_jobs_locked(&mut inner, &ctx.tenant_id, now);
        let find = |inner: &HubInner, id: &str| {
            inner.event_log.group_relay_jobs.iter().position(|j| {
                j.tenant_id == ctx.tenant_id
                    && j.conversation_id == conversation_id
                    && j.job_id == id
            })
        };
        let mut idx = find(&inner, job_id)
            .ok_or_else(|| HubError::not_found(format!("Group relay job not found: {}", job_id)))?;
        // Cancelling the user's turn after hand-off means cancelling its synthesis.
        if let Some(child) = inner.event_log.group_relay_jobs[idx]
            .consultation
            .as_ref()
            .and_then(|c| c.continued_by_job_id.as_deref())
            .and_then(|id| find(&inner, id))
        {
            idx = child;
        }
        let snap = inner.event_log.group_relay_jobs[idx].clone();
        if snap.source_actor_id != ctx.actor_id
            && snap.target_route.account_id != ctx.account_id
            && caller_role != "owner"
            && caller_role != "admin"
        {
            return Err(HubError::forbidden(
                "Only the caller, bot owner, or room admin may cancel this relay job",
            ));
        }
        if snap.state.is_terminal() {
            if !events.is_empty() {
                self.commit_relay_locked(&mut inner, undo, &events)?;
            }
            return Ok(snap);
        }
        self.relay_progress_throttle
            .lock()
            .unwrap()
            .remove(&snap.job_id);
        undo.job(&inner, idx);
        let updated = {
            let job = &mut inner.event_log.group_relay_jobs[idx];
            let was_claimed = job.claimed_at_ms.is_some();
            job.state = GroupRelayJobState::Cancelled;
            job.cancellation_outcome = Some(
                if was_claimed {
                    "local_wait_aborted"
                } else {
                    "queued_cancelled"
                }
                .to_string(),
            );
            job.completed_at_ms = Some(now);
            job.updated_at_ms = now;
            job.clone()
        };
        events.push(Self::append_group_relay_job_event_locked(
            &mut inner,
            &updated,
            &ctx.device_id,
            now,
        ));
        // Saved together with the turn, so its consultations are stopped even after a crash.
        let (run_events, stopped) =
            Self::stop_consult_runs_locked(&mut inner, &mut undo, &updated.job_id, now);
        events.extend(run_events);
        self.commit_relay_locked(&mut inner, undo, &events)?;
        drop(inner);
        if !stopped.is_empty() {
            self.signal_consult_runs_stopped(&ctx.tenant_id, &stopped);
        }
        Ok(updated)
    }
}
