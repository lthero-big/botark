//! Event-level singleflight coordination and persisted terminal deduplication ledger for
//! `POST /api/hub/v1/connector-runs` (`RHEA-714`).
//!
//! Guarantees:
//! - Canonical key: `(tenantId, accountId, actorId, conversationId, sourceMessageId, callerRouteKey, retryAttemptScope)`
//! - Concurrent same-event duplicates (even with different random `requestId`s) coalesce onto a single
//!   in-flight execution so upstream friend collaboration, Bot A LLM invocation, and Bot message persistence
//!   each happen at most once.
//! - Sequential & post-restart replays reuse the persisted terminal `messageId` and response payload
//!   (`deduplicated: true`) without emitting a second Bot bubble.
//! - Distinct bots (`@A @B` on the same `sourceMessageId`) have distinct `callerRouteKey`s and execute
//!   independently in parallel.
//! - Explicit retries after `failed` / `timed_out` / `cancelled` / `HUB_RESTART_INTERRUPTED` are allowed
//!   up to `MAX_CONNECTOR_RUN_ATTEMPTS` and promote the canonical default event entry on success so no
//!   conflicting duplicate success bubbles are ever created.
//! - Strict lock ordering: `connector_run_flights` -> `inner` (never inverted).

use crate::connectors::ConnectorRunChunk;
use crate::crypto::{now_ms, sha256_hex};
use crate::error::{HubError, HubResult};
use crate::hub_state::HubEngine;
use crate::models::{
    ConnectorRunDedupState, EventLogSnapshot, PersistedConnectorRunDedupEntry, RequestContext,
};
use http::StatusCode;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::watch;

pub const CONNECTOR_RUN_DEDUP_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub const MAX_CONNECTOR_RUN_DEDUP_ENTRIES: usize = 4096;
pub const MAX_CONNECTOR_RUN_ATTEMPTS: u32 = 5;

pub const ABORT_REASON_NONE: u8 = 0;
pub const ABORT_REASON_CANCELLED: u8 = 1;
pub const ABORT_REASON_REVOKED: u8 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectorRunDedupMode {
    Default,
    ExplicitRetry { retry_key: Option<String> },
    ExplicitIdempotency { idem_key: String },
}

#[derive(Debug, Clone)]
pub struct ConnectorRunSlotKey {
    pub tenant_id: String,
    pub account_id: String,
    pub actor_id: String,
    pub conversation_id: String,
    pub source_message_id: String,
    pub caller_route_key: String,
    pub base_event_key: String,
    pub retry_attempt_scope: String,
    pub dedup_key: String,
    pub default_dedup_key: String,
    pub flight_key: String,
    pub prompt_sha256: String,
    pub mode: ConnectorRunDedupMode,
}

#[derive(Debug, Clone)]
pub enum SingleflightOutcome {
    Completed(PersistedConnectorRunDedupEntry),
    Cancelled { leader_request_id: String },
    Revoked(HubError),
    Failed(HubError),
}

pub struct InFlightConnectorRun {
    pub leader_request_id: String,
    pub outcome_tx: watch::Sender<Option<SingleflightOutcome>>,
    pub follower_request_ids: Vec<String>,
}

#[derive(Default)]
pub struct ConnectorRunFlightRegistry {
    pub inflight: HashMap<String, InFlightConnectorRun>,
    pub request_aliases: HashMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct ConnectorRunLeaderTicket {
    pub slot: ConnectorRunSlotKey,
    pub request_id: String,
    pub connector_id: String,
    pub attempt_count: u32,
}

pub enum AcquireConnectorRunSlotOutcome {
    Leader {
        ticket: ConnectorRunLeaderTicket,
    },
    CoalesceFollower {
        leader_request_id: String,
        rx: watch::Receiver<Option<SingleflightOutcome>>,
    },
    ReplayCompleted {
        entry: PersistedConnectorRunDedupEntry,
    },
    /// For `groupMode == "auto"` relay groups when a caller replays a completed `sourceMessageId`
    /// with a *different* prompt (cap-bypass probe): fall through to `reserve_group_relay_turn`
    /// so `RELAY_REPLAY_REJECTED` / `RELAY_PAUSED` is enforced authoritatively without invoking upstream.
    DeferToRelayGuard,
}

fn encode_key_parts(parts: &[&str]) -> String {
    let mut buf = String::new();
    for p in parts {
        buf.push_str(&p.len().to_string());
        buf.push(':');
        buf.push_str(p);
        buf.push('|');
    }
    sha256_hex(&buf)
}

pub fn build_connector_run_base_event_key(
    tenant_id: &str,
    account_id: &str,
    actor_id: &str,
    conversation_id: &str,
    source_message_id: &str,
    caller_route_key: &str,
) -> String {
    encode_key_parts(&[
        "conn_evt_v1",
        tenant_id,
        account_id,
        actor_id,
        conversation_id,
        source_message_id,
        caller_route_key,
    ])
}

pub fn build_connector_run_dedup_key(base_event_key: &str, retry_attempt_scope: &str) -> String {
    encode_key_parts(&["conn_dedup_v1", base_event_key, retry_attempt_scope])
}

impl ConnectorRunSlotKey {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        tenant_id: &str,
        account_id: &str,
        actor_id: &str,
        conversation_id: &str,
        source_message_id: &str,
        caller_route_key: &str,
        prompt: &str,
        mode: ConnectorRunDedupMode,
    ) -> Self {
        let base_event_key = build_connector_run_base_event_key(
            tenant_id,
            account_id,
            actor_id,
            conversation_id,
            source_message_id,
            caller_route_key,
        );
        let default_dedup_key = build_connector_run_dedup_key(&base_event_key, "default");
        let retry_attempt_scope = match &mode {
            ConnectorRunDedupMode::Default => "default".to_string(),
            ConnectorRunDedupMode::ExplicitRetry {
                retry_key: Some(rk),
            } => format!("retry:{}", rk),
            ConnectorRunDedupMode::ExplicitRetry { retry_key: None } => "default".to_string(),
            ConnectorRunDedupMode::ExplicitIdempotency { idem_key } => {
                format!("idem:{}", idem_key)
            }
        };
        let dedup_key = build_connector_run_dedup_key(&base_event_key, &retry_attempt_scope);
        let flight_key = match &mode {
            ConnectorRunDedupMode::Default | ConnectorRunDedupMode::ExplicitRetry { .. } => {
                base_event_key.clone()
            }
            ConnectorRunDedupMode::ExplicitIdempotency { .. } => dedup_key.clone(),
        };
        Self {
            tenant_id: tenant_id.to_string(),
            account_id: account_id.to_string(),
            actor_id: actor_id.to_string(),
            conversation_id: conversation_id.to_string(),
            source_message_id: source_message_id.to_string(),
            caller_route_key: caller_route_key.to_string(),
            base_event_key,
            retry_attempt_scope,
            dedup_key,
            default_dedup_key,
            flight_key,
            prompt_sha256: sha256_hex(prompt.trim()),
            mode,
        }
    }
}

fn prune_connector_run_dedup_ledger_locked(event_log: &mut EventLogSnapshot, now: i64) {
    event_log
        .connector_run_dedup_ledger
        .retain(|_, v| v.state == ConnectorRunDedupState::InFlight || v.expires_at_ms > now);
    if event_log.connector_run_dedup_ledger.len() > MAX_CONNECTOR_RUN_DEDUP_ENTRIES {
        let mut removable: Vec<(String, i64)> = event_log
            .connector_run_dedup_ledger
            .iter()
            .filter(|(_, v)| v.state != ConnectorRunDedupState::InFlight)
            .map(|(k, v)| (k.clone(), v.updated_at_ms))
            .collect();
        removable.sort_by_key(|(_, ts)| *ts);
        let to_drop = event_log
            .connector_run_dedup_ledger
            .len()
            .saturating_sub(MAX_CONNECTOR_RUN_DEDUP_ENTRIES);
        for (k, _) in removable.into_iter().take(to_drop) {
            event_log.connector_run_dedup_ledger.remove(&k);
        }
    }
}

impl HubEngine {
    /// Deterministic startup reconciliation (`RHEA-714`):
    /// Any connector-run dedup entry left `in_flight` across a Hub crash/restart transitions to
    /// `failed` (`HUB_RESTART_INTERRUPTED`, `retryable: true`) so explicit retry can recover cleanly,
    /// while `completed` entries remain intact for post-restart deduplication.
    pub fn reconcile_connector_run_dedup_on_startup_locked(
        event_log: &mut EventLogSnapshot,
        at_ms: i64,
    ) -> usize {
        let mut count = 0usize;
        for entry in event_log.connector_run_dedup_ledger.values_mut() {
            if entry.state == ConnectorRunDedupState::InFlight {
                entry.state = ConnectorRunDedupState::Failed;
                entry.error_code = Some("HUB_RESTART_INTERRUPTED".to_string());
                entry.error_message = Some(
                    "Connector run interrupted by Hub restart; explicit retry required."
                        .to_string(),
                );
                entry.error_status = Some(StatusCode::SERVICE_UNAVAILABLE.as_u16());
                entry.retryable = true;
                entry.updated_at_ms = at_ms;
                entry.completed_at_ms = Some(at_ms);
                count += 1;
            }
        }
        count
    }

    /// Resolves a coalesced follower `requestId` back to the leader's `requestId` so `action: "cancel"`
    /// terminates the shared in-flight run regardless of which coalesced `requestId` the caller holds.
    pub fn resolve_connector_run_request_alias(&self, request_id: &str) -> String {
        let guard = self.connector_run_flights.lock().unwrap();
        guard
            .request_aliases
            .get(request_id)
            .cloned()
            .unwrap_or_else(|| request_id.to_string())
    }

    /// Atomically coordinates in-flight singleflight coalescing and persisted terminal dedup lookup
    /// for a validated, already-authorized `POST /api/hub/v1/connector-runs` execution.
    pub fn acquire_connector_run_slot(
        &self,
        slot: ConnectorRunSlotKey,
        request_id: &str,
        connector_id: &str,
        is_auto_relay_group: bool,
    ) -> HubResult<AcquireConnectorRunSlotOutcome> {
        let mut flights = self.connector_run_flights.lock().unwrap();

        // 1. In-flight singleflight check: coalesce concurrent duplicate onto active leader.
        if let Some(active) = flights.inflight.get_mut(&slot.flight_key) {
            let leader_req_id = active.leader_request_id.clone();
            let rx = active.outcome_tx.subscribe();
            if request_id != leader_req_id {
                active.follower_request_ids.push(request_id.to_string());
                flights
                    .request_aliases
                    .insert(request_id.to_string(), leader_req_id.clone());
            }
            return Ok(AcquireConnectorRunSlotOutcome::CoalesceFollower {
                leader_request_id: leader_req_id,
                rx,
            });
        }

        // 2. Check persisted terminal ledger under `inner` write lock (strict lock order: flights -> inner).
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        prune_connector_run_dedup_ledger_locked(&mut inner.event_log, now);

        let scope_entry = inner
            .event_log
            .connector_run_dedup_ledger
            .get(&slot.dedup_key)
            .filter(|e| e.expires_at_ms > now)
            .cloned();
        let default_entry = inner
            .event_log
            .connector_run_dedup_ledger
            .get(&slot.default_dedup_key)
            .filter(|e| e.expires_at_ms > now)
            .cloned();

        let next_attempt_count: u32 = match &slot.mode {
            ConnectorRunDedupMode::Default => {
                if let Some(ref e) = default_entry {
                    match e.state {
                        ConnectorRunDedupState::Completed => {
                            if is_auto_relay_group && e.prompt_sha256 != slot.prompt_sha256 {
                                return Ok(AcquireConnectorRunSlotOutcome::DeferToRelayGuard);
                            }
                            return Ok(AcquireConnectorRunSlotOutcome::ReplayCompleted {
                                entry: e.clone(),
                            });
                        }
                        ConnectorRunDedupState::Revoked => {
                            return Err(HubError::new(
                                "REVOKED",
                                "Previous run for this message was revoked; explicit retry is required after re-authorization",
                                StatusCode::FORBIDDEN,
                            ));
                        }
                        ConnectorRunDedupState::Failed
                        | ConnectorRunDedupState::TimedOut
                        | ConnectorRunDedupState::Cancelled => {
                            if e.attempt_count >= MAX_CONNECTOR_RUN_ATTEMPTS {
                                return Err(HubError::new(
                                    "MAX_RETRIES_EXCEEDED",
                                    format!(
                                        "Maximum retry attempts ({}) reached for this message",
                                        MAX_CONNECTOR_RUN_ATTEMPTS
                                    ),
                                    StatusCode::TOO_MANY_REQUESTS,
                                ));
                            }
                            e.attempt_count.saturating_add(1)
                        }
                        ConnectorRunDedupState::InFlight => {
                            // Defensive fallback if an entry was somehow left in-flight without a
                            // live flight slot (should be reconciled on startup).
                            e.attempt_count.saturating_add(1)
                        }
                    }
                } else {
                    1
                }
            }
            ConnectorRunDedupMode::ExplicitRetry { .. } => {
                if let Some(ref se) = scope_entry {
                    if se.state == ConnectorRunDedupState::Completed {
                        return Ok(AcquireConnectorRunSlotOutcome::ReplayCompleted {
                            entry: se.clone(),
                        });
                    }
                }
                if let Some(ref de) = default_entry {
                    if de.state == ConnectorRunDedupState::Completed {
                        if is_auto_relay_group && de.prompt_sha256 != slot.prompt_sha256 {
                            return Ok(AcquireConnectorRunSlotOutcome::DeferToRelayGuard);
                        }
                        return Ok(AcquireConnectorRunSlotOutcome::ReplayCompleted {
                            entry: de.clone(),
                        });
                    }
                }
                let prev_attempts = default_entry
                    .as_ref()
                    .map(|e| e.attempt_count)
                    .unwrap_or(0)
                    .max(scope_entry.as_ref().map(|e| e.attempt_count).unwrap_or(0));
                if prev_attempts >= MAX_CONNECTOR_RUN_ATTEMPTS {
                    return Err(HubError::new(
                        "MAX_RETRIES_EXCEEDED",
                        format!(
                            "Maximum retry attempts ({}) reached for this message",
                            MAX_CONNECTOR_RUN_ATTEMPTS
                        ),
                        StatusCode::TOO_MANY_REQUESTS,
                    ));
                }
                prev_attempts.saturating_add(1)
            }
            ConnectorRunDedupMode::ExplicitIdempotency { .. } => {
                if let Some(ref se) = scope_entry {
                    match se.state {
                        ConnectorRunDedupState::Completed => {
                            return Ok(AcquireConnectorRunSlotOutcome::ReplayCompleted {
                                entry: se.clone(),
                            });
                        }
                        ConnectorRunDedupState::Revoked => {
                            return Err(HubError::new(
                                "REVOKED",
                                "Previous run for this idempotencyKey was revoked",
                                StatusCode::FORBIDDEN,
                            ));
                        }
                        ConnectorRunDedupState::Failed
                        | ConnectorRunDedupState::TimedOut
                        | ConnectorRunDedupState::Cancelled
                        | ConnectorRunDedupState::InFlight => {
                            if se.attempt_count >= MAX_CONNECTOR_RUN_ATTEMPTS {
                                return Err(HubError::new(
                                    "MAX_RETRIES_EXCEEDED",
                                    format!(
                                        "Maximum retry attempts ({}) reached for this idempotencyKey",
                                        MAX_CONNECTOR_RUN_ATTEMPTS
                                    ),
                                    StatusCode::TOO_MANY_REQUESTS,
                                ));
                            }
                            se.attempt_count.saturating_add(1)
                        }
                    }
                } else {
                    1
                }
            }
        };

        // 3. Become Leader: persist `in_flight` record so crash/restart reconciles cleanly,
        //    then publish in-memory singleflight slot.
        let new_entry = PersistedConnectorRunDedupEntry {
            dedup_key: slot.dedup_key.clone(),
            base_event_key: slot.base_event_key.clone(),
            tenant_id: slot.tenant_id.clone(),
            account_id: slot.account_id.clone(),
            actor_id: slot.actor_id.clone(),
            conversation_id: slot.conversation_id.clone(),
            source_message_id: slot.source_message_id.clone(),
            caller_route_key: slot.caller_route_key.clone(),
            retry_attempt_scope: slot.retry_attempt_scope.clone(),
            prompt_sha256: slot.prompt_sha256.clone(),
            state: ConnectorRunDedupState::InFlight,
            request_id: request_id.to_string(),
            connector_id: connector_id.to_string(),
            attempt_count: next_attempt_count,
            message_id: None,
            chunk_id: None,
            final_text: None,
            response_payload: None,
            error_code: None,
            error_message: None,
            error_status: None,
            retryable: false,
            created_at_ms: now,
            updated_at_ms: now,
            completed_at_ms: None,
            expires_at_ms: now + CONNECTOR_RUN_DEDUP_TTL_MS,
        };
        inner
            .event_log
            .connector_run_dedup_ledger
            .insert(slot.dedup_key.clone(), new_entry.clone());
        if matches!(slot.mode, ConnectorRunDedupMode::ExplicitRetry { .. })
            && slot.dedup_key != slot.default_dedup_key
        {
            let mut mirrored = new_entry;
            mirrored.dedup_key = slot.default_dedup_key.clone();
            mirrored.retry_attempt_scope = "default".to_string();
            inner
                .event_log
                .connector_run_dedup_ledger
                .insert(slot.default_dedup_key.clone(), mirrored);
        }
        self.persist_event_log(&inner)?;
        drop(inner);

        let (outcome_tx, _outcome_rx) = watch::channel(None);
        flights.inflight.insert(
            slot.flight_key.clone(),
            InFlightConnectorRun {
                leader_request_id: request_id.to_string(),
                outcome_tx,
                follower_request_ids: Vec::new(),
            },
        );

        Ok(AcquireConnectorRunSlotOutcome::Leader {
            ticket: ConnectorRunLeaderTicket {
                slot,
                request_id: request_id.to_string(),
                connector_id: connector_id.to_string(),
                attempt_count: next_attempt_count,
            },
        })
    }

    /// Commits a completed leader execution to the persisted ledger and wakes all coalesced followers.
    pub fn complete_connector_run_slot(
        &self,
        ticket: &ConnectorRunLeaderTicket,
        message_id: &str,
        chunk_id: &str,
        final_text: &str,
        response_payload: &Value,
    ) -> HubResult<PersistedConnectorRunDedupEntry> {
        let now = now_ms();
        let mut flights = self.connector_run_flights.lock().unwrap();

        let mut entry = PersistedConnectorRunDedupEntry {
            dedup_key: ticket.slot.dedup_key.clone(),
            base_event_key: ticket.slot.base_event_key.clone(),
            tenant_id: ticket.slot.tenant_id.clone(),
            account_id: ticket.slot.account_id.clone(),
            actor_id: ticket.slot.actor_id.clone(),
            conversation_id: ticket.slot.conversation_id.clone(),
            source_message_id: ticket.slot.source_message_id.clone(),
            caller_route_key: ticket.slot.caller_route_key.clone(),
            retry_attempt_scope: ticket.slot.retry_attempt_scope.clone(),
            prompt_sha256: ticket.slot.prompt_sha256.clone(),
            state: ConnectorRunDedupState::Completed,
            request_id: ticket.request_id.clone(),
            connector_id: ticket.connector_id.clone(),
            attempt_count: ticket.attempt_count,
            message_id: Some(message_id.to_string()),
            chunk_id: Some(chunk_id.to_string()),
            final_text: Some(final_text.to_string()),
            response_payload: Some(response_payload.clone()),
            error_code: None,
            error_message: None,
            error_status: None,
            retryable: false,
            created_at_ms: now,
            updated_at_ms: now,
            completed_at_ms: Some(now),
            expires_at_ms: now + CONNECTOR_RUN_DEDUP_TTL_MS,
        };

        {
            let mut inner = self.inner.write().unwrap();
            // The card of this turn may have been deleted before its answer is stored here.
            if Self::is_deleted_card_locked(&inner, &entry.tenant_id, &entry.conversation_id, message_id) {
                entry.erase_answer();
            }
            inner
                .event_log
                .connector_run_dedup_ledger
                .insert(ticket.slot.dedup_key.clone(), entry.clone());
            // When an explicit retry succeeds, also promote the canonical `"default"` event entry
            // to Completed pointing to the same unique `messageId`, preventing any later default
            // replay or second retry from creating a conflicting second Bot bubble.
            if matches!(ticket.slot.mode, ConnectorRunDedupMode::ExplicitRetry { .. })
                && ticket.slot.dedup_key != ticket.slot.default_dedup_key
            {
                let mut promoted = entry.clone();
                promoted.dedup_key = ticket.slot.default_dedup_key.clone();
                promoted.retry_attempt_scope = "default".to_string();
                inner
                    .event_log
                    .connector_run_dedup_ledger
                    .insert(ticket.slot.default_dedup_key.clone(), promoted);
            }
            prune_connector_run_dedup_ledger_locked(&mut inner.event_log, now);
            let _ = self.persist_event_log(&inner);
        }

        if let Some(flight) = flights.inflight.remove(&ticket.slot.flight_key) {
            for alias in &flight.follower_request_ids {
                flights.request_aliases.remove(alias);
            }
            let _ = flight
                .outcome_tx
                .send(Some(SingleflightOutcome::Completed(entry.clone())));
        }

        Ok(entry)
    }

    /// Commits a non-completed terminal state (`Failed` / `TimedOut` / `Cancelled` / `Revoked`),
    /// removes the in-flight singleflight slot, and notifies all coalesced followers.
    pub fn fail_connector_run_slot(
        &self,
        ticket: &ConnectorRunLeaderTicket,
        state: ConnectorRunDedupState,
        error_code: Option<&str>,
        error_message: Option<&str>,
        error_status: Option<u16>,
        outcome: SingleflightOutcome,
    ) {
        let now = now_ms();
        let mut flights = self.connector_run_flights.lock().unwrap();

        let entry = PersistedConnectorRunDedupEntry {
            dedup_key: ticket.slot.dedup_key.clone(),
            base_event_key: ticket.slot.base_event_key.clone(),
            tenant_id: ticket.slot.tenant_id.clone(),
            account_id: ticket.slot.account_id.clone(),
            actor_id: ticket.slot.actor_id.clone(),
            conversation_id: ticket.slot.conversation_id.clone(),
            source_message_id: ticket.slot.source_message_id.clone(),
            caller_route_key: ticket.slot.caller_route_key.clone(),
            retry_attempt_scope: ticket.slot.retry_attempt_scope.clone(),
            prompt_sha256: ticket.slot.prompt_sha256.clone(),
            state,
            request_id: ticket.request_id.clone(),
            connector_id: ticket.connector_id.clone(),
            attempt_count: ticket.attempt_count,
            message_id: None,
            chunk_id: None,
            final_text: None,
            response_payload: None,
            error_code: error_code.map(String::from),
            error_message: error_message.map(String::from),
            error_status,
            retryable: state.is_retryable_terminal(),
            created_at_ms: now,
            updated_at_ms: now,
            completed_at_ms: Some(now),
            expires_at_ms: now + CONNECTOR_RUN_DEDUP_TTL_MS,
        };

        {
            let mut inner = self.inner.write().unwrap();
            inner
                .event_log
                .connector_run_dedup_ledger
                .insert(ticket.slot.dedup_key.clone(), entry.clone());
            if matches!(ticket.slot.mode, ConnectorRunDedupMode::ExplicitRetry { .. })
                && ticket.slot.dedup_key != ticket.slot.default_dedup_key
            {
                let mut mirrored = entry;
                mirrored.dedup_key = ticket.slot.default_dedup_key.clone();
                mirrored.retry_attempt_scope = "default".to_string();
                inner
                    .event_log
                    .connector_run_dedup_ledger
                    .insert(ticket.slot.default_dedup_key.clone(), mirrored);
            }
            prune_connector_run_dedup_ledger_locked(&mut inner.event_log, now);
            let _ = self.persist_event_log(&inner);
        }

        if let Some(flight) = flights.inflight.remove(&ticket.slot.flight_key) {
            for alias in &flight.follower_request_ids {
                flights.request_aliases.remove(alias);
            }
            let _ = flight.outcome_tx.send(Some(outcome));
        }
    }

    /// Builds a deduplicated HTTP 202 JSON payload from a persisted `Completed` entry,
    /// enforcing live writeback authorization, scrubbing shredded message content if deleted,
    /// and lazily rehydrating `run_chunks` after restart.
    pub fn build_deduplicated_connector_run_response(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        connector_id: &str,
        entry: &PersistedConnectorRunDedupEntry,
    ) -> HubResult<Value> {
        // Strict re-verification before returning any cached/coalesced reply to caller/follower.
        self.verify_run_writeback_authorized(ctx, conversation_id, connector_id)?;

        // Check whether the persisted Bot message was deleted/shredded since completion.
        let message_deleted = {
            let mut inner = self.inner.write().unwrap();
            let key = format!("{}::{}", ctx.tenant_id, conversation_id);
            let deleted = entry
                .message_id
                .as_deref()
                .and_then(|mid| {
                    inner
                        .event_log
                        .messages_by_conversation
                        .get(&key)
                        .and_then(|list| list.iter().find(|m| m.message_id == mid))
                })
                .is_some_and(|m| m.status != "active");

            // Lazily repopulate in-memory `run_chunks` after Hub restart when message is active.
            if !deleted {
                if let (Some(ref cid), Some(ref text)) = (&entry.chunk_id, &entry.final_text) {
                    let chunk_key = format!("{}:{}", entry.request_id, cid);
                    inner
                        .run_chunks
                        .entry(chunk_key)
                        .or_insert_with(|| ConnectorRunChunk {
                            request_id: entry.request_id.clone(),
                            chunk_id: cid.clone(),
                            sequence: 1,
                            text: text.clone(),
                            owner_id: ctx.actor_id.clone(),
                            tenant_id: ctx.tenant_id.clone(),
                            conversation_id: conversation_id.to_string(),
                            card_id: entry.message_id.clone(),
                        });
                }
            }
            deleted
        };

        let mut payload = entry.response_payload.clone().unwrap_or_else(|| {
            json!({
                "ok": true,
                "requestId": entry.request_id,
                "connectorId": entry.connector_id,
                "messageId": entry.message_id,
                "finalText": entry.final_text.clone().unwrap_or_default(),
                "state": "completed"
            })
        });

        if let Some(map) = payload.as_object_mut() {
            map.insert("deduplicated".into(), Value::Bool(true));
            map.insert(
                "deduplicatedFromRequestId".into(),
                Value::String(entry.request_id.clone()),
            );
            if let Some(fdm) = map
                .get_mut("autonomousFriendCollaboration")
                .and_then(|v| v.as_object_mut())
            {
                fdm.insert("deduplicated".into(), Value::Bool(true));
            }
            if message_deleted {
                map.insert("finalText".into(), Value::String(String::new()));
                map.remove("thought");
                map.insert("messageDeleted".into(), Value::Bool(true));
            }
        }

        Ok(payload)
    }
}

/// RAII guard held inside the spawned leader task: guarantees that even on `AbortHandle::abort()`
/// (cancellation or mid-flight revocation) or panic, `active_runs` is cleaned up, the singleflight
/// slot is removed, the persisted ledger is transitioned to a terminal state, and all coalesced
/// followers are unblocked immediately.
pub struct LeaderFlightGuard {
    pub hub: Arc<HubEngine>,
    pub request_id: String,
    pub ticket: Option<ConnectorRunLeaderTicket>,
    pub abort_reason: Arc<std::sync::atomic::AtomicU8>,
    pub disarmed: bool,
}

impl Drop for LeaderFlightGuard {
    fn drop(&mut self) {
        self.hub.unregister_active_run(&self.request_id);
        if self.disarmed {
            return;
        }
        if let Some(ref ticket) = self.ticket {
            let reason = self
                .abort_reason
                .load(std::sync::atomic::Ordering::SeqCst);
            match reason {
                ABORT_REASON_REVOKED => {
                    let err = HubError::new(
                        "REVOKED",
                        "Connector, device, or membership was revoked while request was in flight",
                        StatusCode::FORBIDDEN,
                    );
                    let code = err.code.clone();
                    let msg = err.message.clone();
                    let status = err.status.as_u16();
                    self.hub.fail_connector_run_slot(
                        ticket,
                        ConnectorRunDedupState::Revoked,
                        Some(&code),
                        Some(&msg),
                        Some(status),
                        SingleflightOutcome::Revoked(err),
                    );
                }
                ABORT_REASON_CANCELLED => {
                    self.hub.fail_connector_run_slot(
                        ticket,
                        ConnectorRunDedupState::Cancelled,
                        Some("CANCELLED"),
                        Some("Connector run cancelled by authorized caller"),
                        Some(StatusCode::OK.as_u16()),
                        SingleflightOutcome::Cancelled {
                            leader_request_id: self.request_id.clone(),
                        },
                    );
                }
                _ => {
                    let err = HubError::internal("Connector run task terminated unexpectedly");
                    let code = err.code.clone();
                    let msg = err.message.clone();
                    let status = err.status.as_u16();
                    self.hub.fail_connector_run_slot(
                        ticket,
                        ConnectorRunDedupState::Failed,
                        Some(&code),
                        Some(&msg),
                        Some(status),
                        SingleflightOutcome::Failed(err),
                    );
                }
            }
        }
    }
}
