//! Server-authoritative autonomous group-chat relay loop-prevention engine (RHEA-698).
//!
//! Mirrors upstream `#339` (`roomRelayCaps.ts`) semantics with strict server-side
//! anti-forging, anti-replay, and concurrency-safe turn reservation:
//! - `maxRelayHops` (default 6, bounds 1..=15)
//! - `maxRevisitsPerMember` (default 3, bounds 1..=10)
//! - `allowRelayReturn` (default true; when false, blocks A->B->A ping-pong return)
//!
//! Security invariants:
//! - Client-supplied `relayMeta` (`isCoordinatorReport`, `isToolContinuation`,
//!   `speakerBotId`, `speakerDepth`, `invokedByBotId`) is NEVER trusted directly
//!   to grant exemptions or lower depth. Every exemption and hop depth is derived
//!   and verified against server-persisted room config, active membership, and
//!   real completed runs within the current `chain_id`.
//! - Turn reservations occur atomically under the `HubInner` write lock before
//!   spawning upstream connector execution, preventing concurrent bursts from
//!   exceeding any cap.
//! - Orthogonal to RHEA-680 `FriendCollabRun` background friend collaboration.

use crate::error::{HubError, HubResult};
use crate::models::{HubConversation, HubParticipant};
use http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};

pub const DEFAULT_MAX_RELAY_HOPS: u32 = 6;
pub const MIN_MAX_RELAY_HOPS: u32 = 1;
pub const MAX_MAX_RELAY_HOPS: u32 = 15;

pub const DEFAULT_MAX_REVISITS_PER_MEMBER: u32 = 3;
pub const MIN_MAX_REVISITS_PER_MEMBER: u32 = 1;
pub const MAX_MAX_REVISITS_PER_MEMBER: u32 = 10;

pub const DEFAULT_ALLOW_RELAY_RETURN: bool = true;

const MAX_RETAINED_COMPLETED_RUNS: usize = 64;
const MAX_RETAINED_CONSUMED_REQUESTS: usize = 256;
const MAX_RETAINED_HUMAN_TRIGGERS: usize = 256;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomRelayCaps {
    pub max_relay_hops: u32,
    pub max_revisits_per_member: u32,
    pub allow_relay_return: bool,
}

impl Default for RoomRelayCaps {
    fn default() -> Self {
        Self {
            max_relay_hops: DEFAULT_MAX_RELAY_HOPS,
            max_revisits_per_member: DEFAULT_MAX_REVISITS_PER_MEMBER,
            allow_relay_return: DEFAULT_ALLOW_RELAY_RETURN,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomRelayPauseInfo {
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    pub hops: u32,
    pub member_turns: HashMap<String, u32>,
    pub blocked_bot_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker_bot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invoked_by_bot_id: Option<String>,
    pub paused_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedRelayParentRun {
    pub request_id: String,
    pub message_id: String,
    pub bot_route_key: String,
    pub depth: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invoked_by_bot_key: Option<String>,
    #[serde(default)]
    pub is_coordinator_report: bool,
    #[serde(default)]
    pub continuation_eligible: bool,
    #[serde(default)]
    pub continuation_used: bool,
    #[serde(default)]
    pub coordinator_report_used: bool,
    pub completed_at_ms: i64,
}

#[derive(Debug, Clone)]
pub struct InFlightRelayReservation {
    pub request_id: String,
    pub chain_id: String,
    pub target_bot_key: String,
    pub effective_depth: u32,
    pub is_coordinator_report: bool,
    pub is_tool_continuation: bool,
    pub counts_toward_turn: bool,
    pub invoked_by_bot_key: Option<String>,
    pub parent_request_id: Option<String>,
    pub reserved_at_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomRelayRuntimeState {
    #[serde(default)]
    pub chain_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chain_trigger_message_id: Option<String>,
    #[serde(default)]
    pub hops: u32,
    #[serde(default)]
    pub member_turns: HashMap<String, u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<RoomRelayPauseInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub completed_runs: Vec<VerifiedRelayParentRun>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub consumed_request_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub human_triggered_targets: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub relayed_edges: Vec<String>,
    #[serde(default)]
    pub continuations_used: u32,
    #[serde(skip)]
    pub in_flight: HashMap<String, InFlightRelayReservation>,
}

impl RoomRelayRuntimeState {
    pub fn reset_for_new_chain(
        &mut self,
        new_chain_id: String,
        chain_trigger_message_id: Option<String>,
    ) {
        self.chain_id = new_chain_id;
        self.chain_trigger_message_id = chain_trigger_message_id;
        self.hops = 0;
        self.member_turns.clear();
        self.paused = None;
        self.completed_runs.clear();
        self.relayed_edges.clear();
        self.continuations_used = 0;
        self.in_flight.clear();
        // Keep `consumed_request_ids` AND `human_triggered_targets` (bounded) across resets
        // so historical requestIds and historical human messageIds can never be replayed.
    }

    pub fn public_view(&self, conv: &HubConversation) -> RoomRelayPublicView {
        let caps = resolve_room_relay_caps(conv);
        RoomRelayPublicView {
            chain_id: self.chain_id.clone(),
            hops: self.hops,
            member_turns: self.member_turns.clone(),
            paused: self.paused.clone(),
            max_relay_hops: caps.max_relay_hops,
            max_revisits_per_member: caps.max_revisits_per_member,
            allow_relay_return: caps.allow_relay_return,
            coordinator_id: conv.coordinator_id.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomRelayPublicView {
    pub chain_id: String,
    pub hops: u32,
    pub member_turns: HashMap<String, u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<RoomRelayPauseInfo>,
    pub max_relay_hops: u32,
    pub max_revisits_per_member: u32,
    pub allow_relay_return: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coordinator_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayRunMetaInput {
    #[serde(default)]
    pub is_relay: bool,
    #[serde(default)]
    pub parent_request_id: Option<String>,
    #[serde(default)]
    pub parent_message_id: Option<String>,
    #[serde(default)]
    pub speaker_bot_id: Option<String>,
    #[serde(default)]
    pub speaker_depth: Option<u32>,
    #[serde(default)]
    pub invoked_by_bot_id: Option<String>,
    #[serde(default)]
    pub is_coordinator_report: bool,
    #[serde(default)]
    pub is_tool_continuation: bool,
}

#[derive(Debug, Clone)]
pub enum RelayReservationOutcome {
    /// Conversation is not an `auto` group room; no relay tracking required.
    NotApplicable,
    /// Reservation succeeded and must be either completed or released.
    Reserved(InFlightRelayReservation),
    /// Relay cap reached; conversation is now paused and WS event must be emitted.
    Paused {
        pause: RoomRelayPauseInfo,
        newly_paused: bool,
    },
}

pub fn validate_max_relay_hops(raw: Option<i64>) -> HubResult<Option<u32>> {
    match raw {
        None => Ok(None),
        Some(n) if (MIN_MAX_RELAY_HOPS as i64..=MAX_MAX_RELAY_HOPS as i64).contains(&n) => {
            Ok(Some(n as u32))
        }
        Some(_) => Err(HubError::invalid_input(format!(
            "maxRelayHops must be an integer between {} and {}",
            MIN_MAX_RELAY_HOPS, MAX_MAX_RELAY_HOPS
        ))),
    }
}

pub fn validate_max_revisits_per_member(raw: Option<i64>) -> HubResult<Option<u32>> {
    match raw {
        None => Ok(None),
        Some(n)
            if (MIN_MAX_REVISITS_PER_MEMBER as i64..=MAX_MAX_REVISITS_PER_MEMBER as i64)
                .contains(&n) =>
        {
            Ok(Some(n as u32))
        }
        Some(_) => Err(HubError::invalid_input(format!(
            "maxRevisitsPerMember must be an integer between {} and {}",
            MIN_MAX_REVISITS_PER_MEMBER, MAX_MAX_REVISITS_PER_MEMBER
        ))),
    }
}

pub fn resolve_room_relay_caps(conv: &HubConversation) -> RoomRelayCaps {
    RoomRelayCaps {
        max_relay_hops: conv
            .max_relay_hops
            .unwrap_or(DEFAULT_MAX_RELAY_HOPS)
            .clamp(MIN_MAX_RELAY_HOPS, MAX_MAX_RELAY_HOPS),
        max_revisits_per_member: conv
            .max_revisits_per_member
            .unwrap_or(DEFAULT_MAX_REVISITS_PER_MEMBER)
            .clamp(MIN_MAX_REVISITS_PER_MEMBER, MAX_MAX_REVISITS_PER_MEMBER),
        allow_relay_return: conv
            .allow_relay_return
            .unwrap_or(DEFAULT_ALLOW_RELAY_RETURN),
    }
}

/// Checks whether a bot participant identity matches a configured coordinator or speaker id.
pub fn participant_matches_bot_id(p: &HubParticipant, candidate: &str) -> bool {
    let clean = candidate.trim();
    if clean.is_empty() || p.kind != "bot" || p.left_at_ms.is_some() {
        return false;
    }
    if p.participant_id == clean {
        return true;
    }
    if let Some(ref r) = p.route {
        if r.route_key() == clean || r.bot_id == clean {
            return true;
        }
    }
    false
}

/// Checks whether a `bot_route_key` matches a configured `coordinator_id` (route key or botId).
pub fn bot_route_matches_id(
    conv: &HubConversation,
    bot_route_key: &str,
    candidate_id: &str,
) -> bool {
    let clean = candidate_id.trim();
    if clean.is_empty() {
        return false;
    }
    if bot_route_key == clean {
        return true;
    }
    conv.participants.iter().any(|p| {
        p.kind == "bot"
            && p.left_at_ms.is_none()
            && p.route
                .as_ref()
                .map(|r| r.route_key() == bot_route_key)
                .unwrap_or(false)
            && participant_matches_bot_id(p, clean)
    })
}

/// Resolves a bot member's canonical `route_key` from active conversation participants.
pub fn resolve_active_bot_member_route_key(
    conv: &HubConversation,
    candidate_id: &str,
) -> Option<String> {
    let clean = candidate_id.trim();
    if clean.is_empty() {
        return None;
    }
    for p in &conv.participants {
        if participant_matches_bot_id(p, clean) {
            if let Some(ref r) = p.route {
                return Some(r.route_key());
            }
            return Some(p.participant_id.clone());
        }
    }
    None
}

/// Validates that an optional `coordinatorId` refers to an active bot participant of `conv`.
pub fn validate_coordinator_member(
    conv_participants: &[HubParticipant],
    coordinator_id: Option<&str>,
) -> HubResult<Option<String>> {
    let Some(raw) = coordinator_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if raw.len() > 256 || raw.chars().any(|c| c.is_control()) {
        return Err(HubError::invalid_input("Invalid coordinatorId"));
    }
    let found = conv_participants
        .iter()
        .find(|p| participant_matches_bot_id(p, raw));
    let Some(p) = found else {
        return Err(HubError::invalid_input(
            "coordinatorId must reference an active bot participant in this conversation",
        ));
    };
    let canonical = p
        .route
        .as_ref()
        .map(|r| r.route_key())
        .unwrap_or_else(|| p.participant_id.clone());
    Ok(Some(canonical))
}

/// Pure multi-target evaluation helper (aligns directly with upstream `#339` `evaluateRelayHandoff`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayHandoffEvaluation {
    pub allowed_bot_ids: Vec<String>,
    pub pause_reason: Option<String>,
    pub pause_limit: Option<u32>,
    pub blocked_bot_ids: Vec<String>,
    pub next_depth: u32,
}

pub fn evaluate_relay_handoff(
    conv: &HubConversation,
    state: &RoomRelayRuntimeState,
    speaker_bot_id: &str,
    speaker_depth: u32,
    invoked_by_bot_id: Option<&str>,
    target_bot_ids: &[String],
) -> RelayHandoffEvaluation {
    let mut targets = Vec::new();
    let mut seen = HashSet::new();
    for raw in target_bot_ids {
        let id = raw.trim();
        if id.is_empty() || id == speaker_bot_id || !seen.insert(id.to_string()) {
            continue;
        }
        targets.push(id.to_string());
    }
    if targets.is_empty() {
        return RelayHandoffEvaluation {
            allowed_bot_ids: Vec::new(),
            pause_reason: None,
            pause_limit: None,
            blocked_bot_ids: Vec::new(),
            next_depth: speaker_depth,
        };
    }
    if conv.kind != "group" || conv.group_mode.as_deref().unwrap_or("auto") != "auto" {
        return RelayHandoffEvaluation {
            allowed_bot_ids: targets,
            pause_reason: None,
            pause_limit: None,
            blocked_bot_ids: Vec::new(),
            next_depth: speaker_depth,
        };
    }
    if let Some(ref coord_id) = conv.coordinator_id {
        if !bot_route_matches_id(conv, speaker_bot_id, coord_id) {
            // Only targets that actually match the coordinator are exempted as coordinator reports.
            let all_to_coordinator = targets
                .iter()
                .all(|t| bot_route_matches_id(conv, t, coord_id));
            if all_to_coordinator {
                return RelayHandoffEvaluation {
                    allowed_bot_ids: targets,
                    pause_reason: None,
                    pause_limit: None,
                    blocked_bot_ids: Vec::new(),
                    next_depth: 0,
                };
            }
        }
    }

    let caps = resolve_room_relay_caps(conv);
    let current_hops = effective_current_hops(state);
    let next_depth = speaker_depth.saturating_add(1);

    if current_hops >= caps.max_relay_hops || next_depth > caps.max_relay_hops {
        return RelayHandoffEvaluation {
            allowed_bot_ids: Vec::new(),
            pause_reason: Some("max-relay-hops".to_string()),
            pause_limit: Some(caps.max_relay_hops),
            blocked_bot_ids: targets,
            next_depth,
        };
    }

    let revisited: Vec<String> = targets
        .iter()
        .filter(|t| effective_member_turns(state, t) >= caps.max_revisits_per_member)
        .cloned()
        .collect();
    if !revisited.is_empty() {
        return RelayHandoffEvaluation {
            allowed_bot_ids: Vec::new(),
            pause_reason: Some("max-revisits".to_string()),
            pause_limit: Some(caps.max_revisits_per_member),
            blocked_bot_ids: revisited,
            next_depth,
        };
    }

    if !caps.allow_relay_return {
        if let Some(invoker) = invoked_by_bot_id {
            if seen.contains(invoker) {
                let allowed: Vec<String> = targets
                    .into_iter()
                    .filter(|t| t != invoker)
                    .collect();
                let pause_reason = if allowed.is_empty() {
                    Some("relay-return".to_string())
                } else {
                    None
                };
                return RelayHandoffEvaluation {
                    allowed_bot_ids: allowed,
                    pause_reason,
                    pause_limit: None,
                    blocked_bot_ids: vec![invoker.to_string()],
                    next_depth,
                };
            }
        }
    }

    RelayHandoffEvaluation {
        allowed_bot_ids: targets,
        pause_reason: None,
        pause_limit: None,
        blocked_bot_ids: Vec::new(),
        next_depth,
    }
}

fn effective_current_hops(state: &RoomRelayRuntimeState) -> u32 {
    let in_flight_relay_count = state
        .in_flight
        .values()
        .filter(|r| r.counts_toward_turn && r.effective_depth > 0)
        .count() as u32;
    let in_flight_max_depth = state
        .in_flight
        .values()
        .filter(|r| r.counts_toward_turn)
        .map(|r| r.effective_depth)
        .max()
        .unwrap_or(0);
    state
        .hops
        .saturating_add(in_flight_relay_count)
        .max(in_flight_max_depth)
}

fn effective_member_turns(state: &RoomRelayRuntimeState, bot_key: &str) -> u32 {
    let completed = state.member_turns.get(bot_key).copied().unwrap_or(0);
    let in_flight = state
        .in_flight
        .values()
        .filter(|r| r.counts_toward_turn && r.target_bot_key == bot_key)
        .count() as u32;
    completed.saturating_add(in_flight)
}

fn effective_member_turns_map(state: &RoomRelayRuntimeState) -> HashMap<String, u32> {
    let mut map = state.member_turns.clone();
    for res in state.in_flight.values() {
        if res.counts_toward_turn {
            *map.entry(res.target_bot_key.clone()).or_insert(0) += 1;
        }
    }
    map
}

/// Atomically verifies server-side membership, parent run provenance, anti-replay,
/// and three-threshold caps, reserving an in-flight turn slot under the Hub write lock.
#[allow(clippy::too_many_arguments)]
pub fn reserve_relay_turn_locked(
    conv: &HubConversation,
    state: &mut RoomRelayRuntimeState,
    request_id: &str,
    target_bot_route_key: &str,
    trigger_message_id: Option<&str>,
    trigger_message_author_kind: Option<&str>,
    reply_to_message_id: Option<&str>,
    relay_meta: Option<&RelayRunMetaInput>,
    now_ms: i64,
) -> HubResult<RelayReservationOutcome> {
    if conv.kind != "group" || conv.group_mode.as_deref().unwrap_or("auto") != "auto" {
        return Ok(RelayReservationOutcome::NotApplicable);
    }

    // Target bot MUST be an active bot participant of this conversation.
    if resolve_active_bot_member_route_key(conv, target_bot_route_key).is_none() {
        return Err(HubError::forbidden(
            "Target bot is not an active participant in this group conversation",
        ));
    }

    // Strict anti-replay on request_id (covers both concurrent duplicates and historical replays).
    if state.in_flight.contains_key(request_id)
        || state.consumed_request_ids.iter().any(|id| id == request_id)
    {
        return Err(HubError::with_details(
            "RELAY_REPLAY_REJECTED",
            "Duplicate or replayed connector run requestId rejected by relay guard",
            StatusCode::CONFLICT,
            json!({
                "conversationId": conv.conversation_id,
                "requestId": request_id
            }),
        ));
    }

    // If room is already paused, refuse ALL runs until an authorized human message or
    // `POST /conversations/{id}/relay/continue` resets the chain.
    if let Some(ref existing_pause) = state.paused {
        return Ok(RelayReservationOutcome::Paused {
            pause: existing_pause.clone(),
            newly_paused: false,
        });
    }

    let caps = resolve_room_relay_caps(conv);
    let meta = relay_meta.cloned().unwrap_or_default();

    // Verify whether this is a genuine first-time human-triggered turn (depth 0).
    // Security invariant (P0 #3): ONLY the exact human message that opened the current chain
    // (while hops == 0) may grant a depth-0 human trigger; historical human messages or late
    // triggers after autonomous hops have begun MUST NOT bypass `maxRelayHops`.
    let is_verified_human_trigger = !meta.is_relay
        && !meta.is_coordinator_report
        && !meta.is_tool_continuation
        && meta.parent_request_id.is_none()
        && meta.parent_message_id.is_none()
        && trigger_message_author_kind == Some("human")
        && trigger_message_id.is_some()
        && state.chain_trigger_message_id.as_deref() == trigger_message_id
        && effective_current_hops(state) == 0;

    if is_verified_human_trigger {
        let human_msg_id = trigger_message_id.unwrap();
        let trigger_key = format!("{}::{}", human_msg_id, target_bot_route_key);
        if state
            .human_triggered_targets
            .iter()
            .any(|k| k == &trigger_key)
        {
            return Err(HubError::with_details(
                "RELAY_REPLAY_REJECTED",
                "Human trigger message was already dispatched to this bot in the current relay chain",
                StatusCode::CONFLICT,
                json!({
                    "conversationId": conv.conversation_id,
                    "messageId": human_msg_id,
                    "targetBot": target_bot_route_key
                }),
            ));
        }

        // Human-triggered turn still respects `maxRevisitsPerMember` if chain wasn't reset.
        if effective_member_turns(state, target_bot_route_key) >= caps.max_revisits_per_member {
            let pause = RoomRelayPauseInfo {
                reason: "max-revisits".to_string(),
                limit: Some(caps.max_revisits_per_member),
                hops: effective_current_hops(state),
                member_turns: effective_member_turns_map(state),
                blocked_bot_ids: vec![target_bot_route_key.to_string()],
                speaker_bot_id: None,
                invoked_by_bot_id: None,
                paused_at_ms: now_ms,
            };
            state.paused = Some(pause.clone());
            return Ok(RelayReservationOutcome::Paused {
                pause,
                newly_paused: true,
            });
        }

        state.human_triggered_targets.push(trigger_key);
        if state.human_triggered_targets.len() > MAX_RETAINED_HUMAN_TRIGGERS {
            let excess = state.human_triggered_targets.len() - MAX_RETAINED_HUMAN_TRIGGERS;
            state.human_triggered_targets.drain(0..excess);
        }

        let res = InFlightRelayReservation {
            request_id: request_id.to_string(),
            chain_id: state.chain_id.clone(),
            target_bot_key: target_bot_route_key.to_string(),
            effective_depth: 0,
            is_coordinator_report: false,
            is_tool_continuation: false,
            counts_toward_turn: true,
            invoked_by_bot_key: None,
            parent_request_id: None,
            reserved_at_ms: now_ms,
        };
        state.in_flight.insert(request_id.to_string(), res.clone());
        return Ok(RelayReservationOutcome::Reserved(res));
    }

    // Non-human-trigger path: MUST be treated as autonomous relay / continuation.
    // Validate client-supplied `speakerBotId` (if present) against active room membership.
    let claimed_speaker_route = if let Some(ref raw_speaker) = meta.speaker_bot_id {
        let trimmed = raw_speaker.trim();
        if trimmed.is_empty() {
            None
        } else {
            let Some(canonical) = resolve_active_bot_member_route_key(conv, trimmed) else {
                return Err(HubError::forbidden(
                    "relayMeta.speakerBotId does not belong to an active bot participant in this room",
                ));
            };
            Some(canonical)
        }
    } else {
        None
    };

    // Resolve server-verified parent run within THIS conversation's current chain.
    let parent_idx: Option<usize> = if let Some(ref pid) = meta
        .parent_request_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let found = state
            .completed_runs
            .iter()
            .rposition(|r| r.request_id == *pid);
        if found.is_none() {
            return Err(HubError::with_details(
                "RELAY_CHAIN_MISMATCH",
                "relayMeta.parentRequestId does not match a verified completed run in this room's active chain",
                StatusCode::CONFLICT,
                json!({
                    "conversationId": conv.conversation_id,
                    "parentRequestId": pid
                }),
            ));
        }
        found
    } else if let Some(pmid) = meta
        .parent_message_id
        .as_deref()
        .or(reply_to_message_id)
        .or_else(|| {
            if trigger_message_author_kind == Some("bot") {
                trigger_message_id
            } else {
                None
            }
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let found = state
            .completed_runs
            .iter()
            .rposition(|r| r.message_id == pmid);
        if meta.parent_message_id.is_some() && found.is_none() {
            return Err(HubError::with_details(
                "RELAY_CHAIN_MISMATCH",
                "relayMeta.parentMessageId does not match a verified bot run in this room's active chain",
                StatusCode::CONFLICT,
                json!({
                    "conversationId": conv.conversation_id,
                    "parentMessageId": pmid
                }),
            ));
        }
        found
    } else if let Some(ref spk) = claimed_speaker_route {
        state
            .completed_runs
            .iter()
            .rposition(|r| r.bot_route_key == *spk)
    } else {
        state.completed_runs.len().checked_sub(1)
    };

    // If client supplied both a parent run and a speakerBotId that disagree, fail closed!
    if let (Some(idx), Some(ref spk)) = (parent_idx, &claimed_speaker_route) {
        if state.completed_runs[idx].bot_route_key != *spk {
            return Err(HubError::with_details(
                "RELAY_CHAIN_MISMATCH",
                "relayMeta.speakerBotId does not match the server-verified parent run author",
                StatusCode::CONFLICT,
                json!({
                    "conversationId": conv.conversation_id
                }),
            ));
        }
    }

    let current_hops = effective_current_hops(state);
    let (verified_speaker, verified_speaker_depth, verified_invoked_by, parent_req_id) =
        match parent_idx {
            Some(idx) => {
                let p = &state.completed_runs[idx];
                (
                    Some(p.bot_route_key.clone()),
                    p.depth,
                    p.invoked_by_bot_key.clone(),
                    Some(p.request_id.clone()),
                )
            }
            None => (claimed_speaker_route.clone(), current_hops, None, None),
        };

    // 1. Server-verified coordinator report exemption:
    // NEVER trust client `isCoordinatorReport` alone! Require:
    // - Server-configured `conv.coordinator_id`
    // - Target bot matches `coordinator_id`
    // - Genuine completed parent run in this chain by a DIFFERENT non-coordinator bot member
    // - That parent run has NOT already consumed its single coordinator-report handback
    let verified_coordinator_report = if let (Some(ref coord_id), Some(idx)) =
        (&conv.coordinator_id, parent_idx)
    {
        let parent = &state.completed_runs[idx];
        let target_is_coord = bot_route_matches_id(conv, target_bot_route_key, coord_id);
        let parent_is_teammate = !bot_route_matches_id(conv, &parent.bot_route_key, coord_id)
            && resolve_active_bot_member_route_key(conv, &parent.bot_route_key).is_some();
        target_is_coord && parent_is_teammate && !parent.coordinator_report_used
    } else {
        false
    };

    if verified_coordinator_report {
        if let Some(idx) = parent_idx {
            state.completed_runs[idx].coordinator_report_used = true;
        }
        let res = InFlightRelayReservation {
            request_id: request_id.to_string(),
            chain_id: state.chain_id.clone(),
            target_bot_key: target_bot_route_key.to_string(),
            effective_depth: 0,
            is_coordinator_report: true,
            is_tool_continuation: false,
            counts_toward_turn: false,
            invoked_by_bot_key: None,
            parent_request_id: parent_req_id,
            reserved_at_ms: now_ms,
        };
        state.in_flight.insert(request_id.to_string(), res.clone());
        return Ok(RelayReservationOutcome::Reserved(res));
    }

    // 2. Server-verified same-member tool continuation exemption:
    // NEVER trust client `isToolContinuation` alone! Require:
    // - Client requested continuation
    // - Genuine completed parent run in this chain by the EXACT SAME bot
    // - Server observed continuation eligibility (`[TOOL]` marker) on that parent run
    // - Single-use (`!parent.continuation_used`)
    // - Bounded by `conv.max_turns`
    let max_cont = conv.max_turns.unwrap_or(8).clamp(1, 24);
    let verified_tool_continuation = if meta.is_tool_continuation {
        if let Some(idx) = parent_idx {
            let parent = &state.completed_runs[idx];
            parent.bot_route_key == target_bot_route_key
                && parent.continuation_eligible
                && !parent.continuation_used
                && state.continuations_used < max_cont
        } else {
            false
        }
    } else {
        false
    };

    if verified_tool_continuation {
        if let Some(idx) = parent_idx {
            state.completed_runs[idx].continuation_used = true;
        }
        state.continuations_used = state.continuations_used.saturating_add(1);
        let res = InFlightRelayReservation {
            request_id: request_id.to_string(),
            chain_id: state.chain_id.clone(),
            target_bot_key: target_bot_route_key.to_string(),
            effective_depth: verified_speaker_depth,
            is_coordinator_report: false,
            is_tool_continuation: true,
            counts_toward_turn: false,
            invoked_by_bot_key: verified_invoked_by,
            parent_request_id: parent_req_id,
            reserved_at_ms: now_ms,
        };
        state.in_flight.insert(request_id.to_string(), res.clone());
        return Ok(RelayReservationOutcome::Reserved(res));
    }

    // 3. Normal autonomous relay hop: enforce all 3 thresholds authoritatively!
    // Monotonically advance hops across both depth and total non-exempt relay hops (P1 #4)
    // so pinning `parentRequestId` to a `depth == 0` run (or coordinator report) can NEVER
    // bypass `maxRelayHops`.
    let next_depth = if parent_idx.is_some() {
        verified_speaker_depth.saturating_add(1)
    } else {
        current_hops.saturating_add(1)
    };
    let next_effective_hops = current_hops.saturating_add(1).max(next_depth);

    // Reject duplicate `(parent_request_id, target_bot_route_key)` fan-out replay within same chain.
    if let Some(ref pid) = parent_req_id {
        let edge_key = format!("{}->{}", pid, target_bot_route_key);
        if state.relayed_edges.iter().any(|e| e == &edge_key) {
            return Err(HubError::with_details(
                "RELAY_REPLAY_REJECTED",
                "Parent relay run already dispatched to this target bot in the current chain",
                StatusCode::CONFLICT,
                json!({
                    "conversationId": conv.conversation_id,
                    "parentRequestId": pid,
                    "targetBot": target_bot_route_key
                }),
            ));
        }
    }

    // Threshold 1: maxRelayHops
    if current_hops >= caps.max_relay_hops || next_effective_hops > caps.max_relay_hops {
        let pause = RoomRelayPauseInfo {
            reason: "max-relay-hops".to_string(),
            limit: Some(caps.max_relay_hops),
            hops: current_hops,
            member_turns: effective_member_turns_map(state),
            blocked_bot_ids: vec![target_bot_route_key.to_string()],
            speaker_bot_id: verified_speaker,
            invoked_by_bot_id: verified_invoked_by,
            paused_at_ms: now_ms,
        };
        state.paused = Some(pause.clone());
        return Ok(RelayReservationOutcome::Paused {
            pause,
            newly_paused: true,
        });
    }

    // Threshold 2: maxRevisitsPerMember (includes completed + in-flight atomic reservations)
    if effective_member_turns(state, target_bot_route_key) >= caps.max_revisits_per_member {
        let pause = RoomRelayPauseInfo {
            reason: "max-revisits".to_string(),
            limit: Some(caps.max_revisits_per_member),
            hops: current_hops,
            member_turns: effective_member_turns_map(state),
            blocked_bot_ids: vec![target_bot_route_key.to_string()],
            speaker_bot_id: verified_speaker,
            invoked_by_bot_id: verified_invoked_by,
            paused_at_ms: now_ms,
        };
        state.paused = Some(pause.clone());
        return Ok(RelayReservationOutcome::Paused {
            pause,
            newly_paused: true,
        });
    }

    // Threshold 3: allowRelayReturn == false blocks immediate A -> B -> A ping-pong
    if !caps.allow_relay_return {
        let is_ping_pong_return = verified_invoked_by
            .as_deref()
            .map(|invoker| invoker == target_bot_route_key)
            .unwrap_or(false);
        if is_ping_pong_return {
            let pause = RoomRelayPauseInfo {
                reason: "relay-return".to_string(),
                limit: None,
                hops: current_hops,
                member_turns: effective_member_turns_map(state),
                blocked_bot_ids: vec![target_bot_route_key.to_string()],
                speaker_bot_id: verified_speaker,
                invoked_by_bot_id: verified_invoked_by,
                paused_at_ms: now_ms,
            };
            state.paused = Some(pause.clone());
            return Ok(RelayReservationOutcome::Paused {
                pause,
                newly_paused: true,
            });
        }
    }

    if let Some(ref pid) = parent_req_id {
        let edge_key = format!("{}->{}", pid, target_bot_route_key);
        state.relayed_edges.push(edge_key);
        if state.relayed_edges.len() > MAX_RETAINED_HUMAN_TRIGGERS {
            let excess = state.relayed_edges.len() - MAX_RETAINED_HUMAN_TRIGGERS;
            state.relayed_edges.drain(0..excess);
        }
    }

    let res = InFlightRelayReservation {
        request_id: request_id.to_string(),
        chain_id: state.chain_id.clone(),
        target_bot_key: target_bot_route_key.to_string(),
        effective_depth: next_depth,
        is_coordinator_report: false,
        is_tool_continuation: false,
        counts_toward_turn: true,
        invoked_by_bot_key: verified_speaker,
        parent_request_id: parent_req_id,
        reserved_at_ms: now_ms,
    };
    state.in_flight.insert(request_id.to_string(), res.clone());
    Ok(RelayReservationOutcome::Reserved(res))
}

/// Transitions an in-flight reservation into a persisted completed turn after verified bot reply.
pub fn complete_relay_turn_locked(
    state: &mut RoomRelayRuntimeState,
    request_id: &str,
    message_id: &str,
    reply_text: &str,
    now_ms: i64,
) {
    let Some(res) = state.in_flight.remove(request_id) else {
        return;
    };
    push_consumed_request_id(state, request_id);

    // If the chain was reset while this run was in flight, do not pollute the new chain.
    if state.chain_id != res.chain_id {
        return;
    }

    if res.counts_toward_turn {
        if res.effective_depth > 0 {
            state.hops = state.hops.saturating_add(1).max(res.effective_depth);
        }
        *state
            .member_turns
            .entry(res.target_bot_key.clone())
            .or_insert(0) += 1;
    }

    let continuation_eligible = reply_text.contains("[TOOL]");
    state.completed_runs.push(VerifiedRelayParentRun {
        request_id: res.request_id,
        message_id: message_id.to_string(),
        bot_route_key: res.target_bot_key,
        depth: res.effective_depth,
        invoked_by_bot_key: res.invoked_by_bot_key,
        is_coordinator_report: res.is_coordinator_report,
        continuation_eligible,
        continuation_used: false,
        coordinator_report_used: false,
        completed_at_ms: now_ms,
    });
    if state.completed_runs.len() > MAX_RETAINED_COMPLETED_RUNS {
        let excess = state.completed_runs.len() - MAX_RETAINED_COMPLETED_RUNS;
        state.completed_runs.drain(0..excess);
    }
}

/// Releases an in-flight reservation when a connector run fails or is cancelled before writeback.
/// Still marks `request_id` as consumed so failed request IDs cannot be replayed.
pub fn release_relay_reservation_locked(state: &mut RoomRelayRuntimeState, request_id: &str) {
    if state.in_flight.remove(request_id).is_some() {
        push_consumed_request_id(state, request_id);
    }
}

fn push_consumed_request_id(state: &mut RoomRelayRuntimeState, request_id: &str) {
    if !state.consumed_request_ids.iter().any(|id| id == request_id) {
        state.consumed_request_ids.push(request_id.to_string());
        if state.consumed_request_ids.len() > MAX_RETAINED_CONSUMED_REQUESTS {
            let excess = state.consumed_request_ids.len() - MAX_RETAINED_CONSUMED_REQUESTS;
            state.consumed_request_ids.drain(0..excess);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::BotRouteTuple;

    fn make_bot_participant(bot_id: &str) -> HubParticipant {
        let route = BotRouteTuple {
            hub_id: "hub-1".into(),
            provider_id: "gemini".into(),
            account_id: "acc-1".into(),
            bot_id: bot_id.into(),
        };
        HubParticipant {
            participant_id: route.route_key(),
            kind: "bot".into(),
            role: "member".into(),
            display_name: bot_id.into(),
            platform_id: Some("gemini".into()),
            account_id: Some("acc-1".into()),
            account_alias: None,
            route: Some(route),
            muted: None,
            joined_at_ms: 1,
            left_at_ms: None,
        }
    }

    fn make_group_conv(
        max_hops: u32,
        max_revisits: u32,
        allow_return: bool,
        coordinator_id: Option<&str>,
    ) -> HubConversation {
        HubConversation {
            tenant_id: "t1".into(),
            account_id: "acc-1".into(),
            conversation_id: "conv-1".into(),
            kind: "group".into(),
            surface: Some("chat".into()),
            title: "Board".into(),
            title_customized: true,
            primary_bot_route: None,
            direct_dm_canonical: false,
            config_version: 1,
            created_by: "user-1".into(),
            created_at_ms: 1,
            updated_at_ms: 1,
            latest_seq: 1,
            pinned: None,
            group_mode: Some("auto".into()),
            max_turns: Some(8),
            coordinator_id: coordinator_id.map(String::from),
            max_relay_hops: Some(max_hops),
            max_revisits_per_member: Some(max_revisits),
            allow_relay_return: Some(allow_return),
            parent_conversation_id: None,
            parent_message_id: None,
            participants: vec![
                make_bot_participant("bot-a"),
                make_bot_participant("bot-b"),
                make_bot_participant("bot-c"),
            ],
        }
    }

    #[test]
    fn allow_relay_return_false_blocks_ping_pong_but_allows_a_to_b_to_c() {
        let conv = make_group_conv(6, 3, false, None);
        let mut st = RoomRelayRuntimeState::default();
        st.reset_for_new_chain("chain-1".into(), Some("msg-human-1".into()));
        let bot_a = "hub-1::gemini::acc-1::bot-a";
        let bot_b = "hub-1::gemini::acc-1::bot-b";
        let bot_c = "hub-1::gemini::acc-1::bot-c";

        // Human -> A (depth 0)
        let r1 = reserve_relay_turn_locked(
            &conv,
            &mut st,
            "req-1",
            bot_a,
            Some("msg-human-1"),
            Some("human"),
            None,
            None,
            100,
        )
        .unwrap();
        assert!(matches!(r1, RelayReservationOutcome::Reserved(_)));
        complete_relay_turn_locked(&mut st, "req-1", "msg-a-1", "@bot-b please check", 110);

        // A -> B (depth 1, invoked_by = A)
        let r2 = reserve_relay_turn_locked(
            &conv,
            &mut st,
            "req-2",
            bot_b,
            Some("msg-a-1"),
            Some("bot"),
            None,
            Some(&RelayRunMetaInput {
                is_relay: true,
                parent_request_id: Some("req-1".into()),
                ..Default::default()
            }),
            120,
        )
        .unwrap();
        assert!(matches!(r2, RelayReservationOutcome::Reserved(_)));
        complete_relay_turn_locked(&mut st, "req-2", "msg-b-1", "@bot-c and @bot-a", 130);

        // B -> C is allowed (not returning to A)
        let r3 = reserve_relay_turn_locked(
            &conv,
            &mut st,
            "req-3",
            bot_c,
            Some("msg-b-1"),
            Some("bot"),
            None,
            Some(&RelayRunMetaInput {
                is_relay: true,
                parent_request_id: Some("req-2".into()),
                ..Default::default()
            }),
            140,
        )
        .unwrap();
        assert!(matches!(r3, RelayReservationOutcome::Reserved(_)));
        complete_relay_turn_locked(&mut st, "req-3", "msg-c-1", "done", 150);

        // B -> A ping-pong MUST pause with `relay-return`
        let r4 = reserve_relay_turn_locked(
            &conv,
            &mut st,
            "req-4",
            bot_a,
            Some("msg-b-1"),
            Some("bot"),
            None,
            Some(&RelayRunMetaInput {
                is_relay: true,
                parent_request_id: Some("req-2".into()),
                // Spoofing depth=0 and isCoordinatorReport=true MUST NOT bypass!
                speaker_depth: Some(0),
                is_coordinator_report: true,
                ..Default::default()
            }),
            160,
        )
        .unwrap();
        match r4 {
            RelayReservationOutcome::Paused { pause, .. } => {
                assert_eq!(pause.reason, "relay-return");
            }
            other => panic!("expected relay-return pause, got {:?}", other),
        }
    }

    #[test]
    fn forged_coordinator_and_tool_continuation_cannot_bypass_caps() {
        let conv = make_group_conv(1, 1, true, Some("hub-1::gemini::acc-1::bot-a"));
        let mut st = RoomRelayRuntimeState::default();
        st.reset_for_new_chain("chain-2".into(), Some("msg-h1".into()));
        let bot_a = "hub-1::gemini::acc-1::bot-a";
        let bot_b = "hub-1::gemini::acc-1::bot-b";

        // Human -> A (depth 0, turns[A]=1)
        assert!(matches!(
            reserve_relay_turn_locked(
                &conv,
                &mut st,
                "req-h1",
                bot_a,
                Some("msg-h1"),
                Some("human"),
                None,
                None,
                100,
            )
            .unwrap(),
            RelayReservationOutcome::Reserved(_)
        ));
        complete_relay_turn_locked(&mut st, "req-h1", "msg-a1", "delegate to B", 110);

        // Forged tool continuation on A (no `[TOOL]` marker in msg-a1) MUST hit max-revisits=1
        let forged_cont = reserve_relay_turn_locked(
            &conv,
            &mut st,
            "req-forged-cont",
            bot_a,
            Some("msg-a1"),
            Some("bot"),
            None,
            Some(&RelayRunMetaInput {
                is_relay: true,
                parent_request_id: Some("req-h1".into()),
                is_tool_continuation: true,
                ..Default::default()
            }),
            120,
        )
        .unwrap();
        assert!(matches!(
            forged_cont,
            RelayReservationOutcome::Paused { ref pause, .. } if pause.reason == "max-revisits"
        ));

        // Reset chain, run A -> B, then genuine B -> A coordinator report MUST succeed once,
        // and replaying B -> A a second time MUST be blocked!
        st.reset_for_new_chain("chain-3".into(), Some("msg-h2".into()));
        assert!(matches!(
            reserve_relay_turn_locked(
                &conv,
                &mut st,
                "req-c1",
                bot_a,
                Some("msg-h2"),
                Some("human"),
                None,
                None,
                200,
            )
            .unwrap(),
            RelayReservationOutcome::Reserved(_)
        ));
        complete_relay_turn_locked(&mut st, "req-c1", "msg-a2", "ask B", 210);

        assert!(matches!(
            reserve_relay_turn_locked(
                &conv,
                &mut st,
                "req-c2",
                bot_b,
                Some("msg-a2"),
                Some("bot"),
                None,
                Some(&RelayRunMetaInput {
                    is_relay: true,
                    parent_request_id: Some("req-c1".into()),
                    ..Default::default()
                }),
                220,
            )
            .unwrap(),
            RelayReservationOutcome::Reserved(_)
        ));
        complete_relay_turn_locked(&mut st, "req-c2", "msg-b2", "report back", 230);

        // First genuine teammate B -> coordinator A report succeeds despite hops=1 and turns[A]=1
        let report_ok = reserve_relay_turn_locked(
            &conv,
            &mut st,
            "req-c3",
            bot_a,
            Some("msg-b2"),
            Some("bot"),
            None,
            Some(&RelayRunMetaInput {
                is_relay: true,
                parent_request_id: Some("req-c2".into()),
                is_coordinator_report: true,
                ..Default::default()
            }),
            240,
        )
        .unwrap();
        assert!(matches!(
            report_ok,
            RelayReservationOutcome::Reserved(ref r) if r.is_coordinator_report && r.effective_depth == 0
        ));
        complete_relay_turn_locked(&mut st, "req-c3", "msg-a3", "summary", 250);

        // Replaying parent `req-c2` for a second coordinator report MUST NOT bypass caps!
        let report_replay = reserve_relay_turn_locked(
            &conv,
            &mut st,
            "req-c4",
            bot_a,
            Some("msg-b2"),
            Some("bot"),
            None,
            Some(&RelayRunMetaInput {
                is_relay: true,
                parent_request_id: Some("req-c2".into()),
                is_coordinator_report: true,
                ..Default::default()
            }),
            260,
        )
        .unwrap();
        assert!(matches!(
            report_replay,
            RelayReservationOutcome::Paused { ref pause, .. } if pause.reason == "max-relay-hops"
        ));
    }
}
