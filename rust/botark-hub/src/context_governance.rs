//! Hub-Side Incremental Context Compiler, Per-Bot Cursor, Traceable `RoomMemory`,
//! Error-Recovery Governance & Official 14-Platform Bidirectional Adapter Contracts
//! (`RHEA-668`, strictly aligned with `hubContextGovernance.ts`, `contextCompiler.ts`,
//! and `officialSessionAdapterContract.ts`).

use crate::connectors::get_catalog_entry;
use crate::crypto::now_ms;
use crate::error::{HubError, HubResult};
use crate::hub_state::HubEngine;
use crate::models::{
    BotConversationCursor, CollabContextAudit, CollabThreadMemory, CollabThreadMemoryEntry,
    FriendCollabThread, HubMessage, MessageVisibility, PersistedHubRoomMemory, RequestContext,
    RoomMemoryArtifactRef, TraceableSummaryEntry, VisibilityAcl,
};
use crate::security::{assert_no_secrets, redact_secrets_in_text};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock, RwLock};
use url::Url;

pub const HONEST_SIMULATION_NOTICE: &str =
    "真实登录待用户授权，当前仅为官方原会话双向消息契约模拟，严禁假称已实现真实登录调用";
pub const CODEX_APP_SERVER_DOCS_URL: &str = "https://learn.chatgpt.com/docs/app-server#threads";
pub const CODEX_WINDOWS_WSL_REFRESH_ISSUE_URL: &str =
    "https://github.com/openai/codex/issues/21743";
pub const CODEX_PLATFORM_INFERENCE_GUARD: &str =
    "openai/codex#21743 仅记录 Windows/WSL 持久化成功但已打开 Desktop 不即时刷新，不得由此推断 macOS 行为；真实 Mac 行为仅能在用户明确授权的空白 Mac 测试线程上验证";

// ---------------------------------------------------------------------------
// Zero-Accumulation Mutual Quote / Reply Stripping (`contextCompiler.ts`)
// ---------------------------------------------------------------------------

/// Strips nested (`> > ...`, `>> ...`) and redundant leading quote blocks (`> ...`,
/// `[Quoted ...]`, `「引用...」`) when a message carries a structured reply/quote reference,
/// ensuring mutual quote-replies across N rounds never accumulate quadratically.
pub fn strip_accumulated_quoted_text(raw: &str, has_structured_ref: bool) -> String {
    static NESTED_RE: OnceLock<Regex> = OnceLock::new();
    static LEADING_BRACKET_RE: OnceLock<Regex> = OnceLock::new();
    static LEADING_STRIP_RE: OnceLock<Regex> = OnceLock::new();

    let nested_re = NESTED_RE.get_or_init(|| Regex::new(r"^>\s*>").unwrap());
    let bracket_re = LEADING_BRACKET_RE
        .get_or_init(|| Regex::new(r"(?i)^\[(?:Quoted|引用|Reply\s+to)[^\]]*\]").unwrap());
    let strip_re = LEADING_STRIP_RE.get_or_init(|| Regex::new(r"^(?:\s*>\s*)+").unwrap());

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lines: Vec<&str> = trimmed.lines().collect();
    let mut out = Vec::with_capacity(lines.len());
    let mut in_leading_quote_block = true;

    for &line in &lines {
        let t = line.trim();
        if nested_re.is_match(t) {
            continue;
        }
        let is_leading_quote = t.starts_with('>')
            || bracket_re.is_match(t)
            || (t.starts_with("「引用") && t.contains('」'));

        if has_structured_ref && in_leading_quote_block && is_leading_quote {
            continue;
        }
        if !t.is_empty() {
            in_leading_quote_block = false;
        }
        out.push(line);
    }

    let normalized = out.join("\n").trim().to_string();
    if normalized.is_empty() {
        for &line in &lines {
            let cleaned = strip_re.replace(line, "").trim().to_string();
            if !cleaned.is_empty() {
                return cleaned;
            }
        }
        return trimmed.to_string();
    }
    normalized
}

// ---------------------------------------------------------------------------
// Compiled Context & Recovery Data Models
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotContextRecoveryState {
    pub conversation_id: String,
    pub bot_route_key: String,
    pub pending_from_seq: u64,
    pub error_code: String,
    pub error_message: String,
    pub retryable: bool,
    pub recovery_action: String,
    pub resume_cursor: String,
    pub failed_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledPromptTurn {
    pub role: String,
    pub content: String,
    pub source_message_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextInclusionEntry {
    pub message_id: String,
    pub seq: u64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextExclusionEntry {
    pub message_id: String,
    pub seq: u64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextLayerStats {
    pub total_messages: usize,
    pub visible_messages: usize,
    pub included_messages: usize,
    pub summary_entries_used: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledContextReport {
    pub mode_used: String,
    pub system_prefix: String,
    pub turns: Vec<CompiledPromptTurn>,
    pub bypass_adapter_local_history: bool,
    pub stable_prefix: String,
    pub dynamic_suffix: String,
    pub compiled_prompt: String,
    pub prefix_hash: String,
    pub estimated_tokens: usize,
    pub total_bytes: usize,
    pub duplicate_bytes: usize,
    pub duplicate_rate: f64,
    pub included_ids: Vec<String>,
    pub included_details: Vec<ContextInclusionEntry>,
    pub excluded_reasons: Vec<ContextExclusionEntry>,
    pub preserved_constraint_ids: Vec<String>,
    pub dropped_constraint_ids: Vec<String>,
    pub constraint_budget_exceeded_warning: bool,
    pub requires_session_rotation: bool,
    pub retracted_delivered_ids: Vec<String>,
    pub next_cursor: BotConversationCursor,
    pub layer_stats: ContextLayerStats,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledTurnHistoryEntry {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct CompiledHubTurnPackage {
    pub conversation_id: String,
    pub bot_route_key: String,
    pub provider_id: String,
    pub report: CompiledContextReport,
    pub room_memory: PersistedHubRoomMemory,
    pub system_prefix: String,
    pub history_turns: Vec<CompiledTurnHistoryEntry>,
    pub effective_user_prompt: String,
    pub pending_recovery: Option<BotContextRecoveryState>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CorrectRoomMemoryInput {
    pub entry_id: Option<String>,
    pub correction_note: Option<String>,
    pub human_verified: Option<bool>,
    pub human_notes: Option<String>,
}

// ---------------------------------------------------------------------------
// Extraction & Classification Helpers
// ---------------------------------------------------------------------------

fn decision_prefix_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:\[(?:DECISION|DECIDED|AGREED|决定|决策)\][\s:：-]*|(?:Decision|Decided|Agreed|Conclusion|决定|决策|结论)\s*[:：]\s*)")
            .unwrap()
    })
}

fn constraint_prefix_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:\[(?:CONSTRAINT|REQUIREMENT|RULE|INVARIANT|约束|限制|要求)\][\s:：-]*|(?:Constraint|Requirement|Rule|Invariant|约束|限制|要求)\s*[:：]\s*)")
            .unwrap()
    })
}

fn human_constraint_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:Must\b|Do not\b|Don't\b|Never\b|Always\b|Keep\b|Preserve\b|Required\b|Remember\b|Please\s+remember\b|必须|不要|禁止|务必|保持|请记住|记住|请保存|保存)|(?:请记住|记住|保存(?:你的|我的|这个|以下)?(?:随机)?(?:代号|暗语|暗号|口令|编号|设定)|我的代号|你的代号|随机代号|代号|暗语|暗号|口令|\bremember\b|\bcodename\b|\bpassphrase\b|\bsecret\s+code\b)",
        )
        .unwrap()
    })
}

fn msg_meta_bot_id(msg: &HubMessage) -> Option<String> {
    let meta = msg.metadata.as_ref()?.as_object()?;
    for key in ["botId", "targetBotId"] {
        if let Some(s) = meta
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

fn has_persisted_bot_metadata(msg: &HubMessage) -> bool {
    let Some(meta) = msg.metadata.as_ref().and_then(|v| v.as_object()) else {
        return false;
    };
    if meta
        .get("sourceConnectorId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        return true;
    }
    if msg_meta_bot_id(msg).is_some() {
        return true;
    }
    matches!(
        meta.get("kind").and_then(|v| v.as_str()),
        Some(
            "delegation_result"
                | "friend_dm_reply"
                | "parallel_delegation_batch"
                | "parallel_delegation_summary"
        )
    )
}

pub fn is_bot_authored_message(msg: &HubMessage, extra_bot_ids: &HashSet<String>) -> bool {
    msg.author_kind == "bot"
        || msg.author_route.is_some()
        || has_persisted_bot_metadata(msg)
        || extra_bot_ids.contains(&msg.message_id)
}

fn resolve_bot_author_id(
    msg: &HubMessage,
    bot_route_key: &str,
    own_bot_id_segment: &str,
) -> String {
    if msg.author_kind == "bot" {
        return msg.author_id.clone();
    }
    if let Some(ref r) = msg.author_route {
        return r.route_key();
    }
    if let Some(meta_bot_id) = msg_meta_bot_id(msg) {
        if !own_bot_id_segment.is_empty() && meta_bot_id.to_lowercase() == own_bot_id_segment {
            return bot_route_key.to_string();
        }
        return format!("legacy-bot::{}", meta_bot_id);
    }
    bot_route_key.to_string()
}

fn is_human_binding_text(text: &str) -> bool {
    for raw_line in text.lines() {
        let stripped = bullet_prefix_re().replace(raw_line, "");
        let line = stripped.trim();
        if line.is_empty() || line.starts_with("```") {
            continue;
        }
        if constraint_prefix_re().is_match(line)
            || decision_prefix_re().is_match(line)
            || human_constraint_re().is_match(line)
        {
            return true;
        }
    }
    false
}

fn bullet_prefix_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\s*(?:[-*+•]|\d+[.)])\s+").unwrap())
}

fn url_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"https?://[^\s<>"'`()\[\]，。！？；、：]+"#).unwrap())
}

fn file_ref_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?:^|[\s`('"])((?:src|docs|tests|scripts|ios|android|rust)/[\w./@-]+(?::\d+(?:-\d+)?)?)"#)
            .unwrap()
    })
}

fn sanitize_public_url(raw: &str) -> Option<String> {
    let cleaned = raw.trim().trim_end_matches(|c: char| {
        matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | '，' | '。' | '；' | '：' | '！' | '？' | '、')
    });
    let mut parsed = Url::parse(cleaned).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);
    Some(parsed.to_string())
}

fn extract_room_memory_for_message(
    conversation_id: &str,
    msg: &HubMessage,
) -> (Vec<TraceableSummaryEntry>, Vec<RoomMemoryArtifactRef>) {
    let mut entries = Vec::new();
    let mut artifacts = Vec::new();
    // A consultation card quotes other bots, whose words must not become rules or facts of this room.
    let is_card = msg.metadata.as_ref().is_some_and(|m| m.get(crate::hub_state::consult::META).is_some());
    if msg.status == "deleted" || msg.text.trim().is_empty() || is_card {
        return (entries, artifacts);
    }

    let acl = VisibilityAcl::from_message_visibility(&msg.visibility);
    let is_bot = msg.author_kind == "bot"
        || msg.author_route.is_some()
        || has_persisted_bot_metadata(msg);
    let source = if is_bot { "bot" } else { "human" };
    let has_ref = msg.reply_to_message_id.is_some() || msg.parent_message_id.is_some();
    let clean_text = strip_accumulated_quoted_text(&msg.text, has_ref);

    let mut line_idx = 0usize;
    for raw_line in clean_text.lines() {
        let stripped = bullet_prefix_re().replace(raw_line, "");
        let line = stripped.trim();
        if line.is_empty() || line.starts_with("```") {
            continue;
        }
        line_idx += 1;

        let (kind, body) = if let Some(m) = constraint_prefix_re().find(line) {
            (Some("constraint"), line[m.end()..].trim())
        } else if let Some(m) = decision_prefix_re().find(line) {
            (Some("decision"), line[m.end()..].trim())
        } else if source == "human" && human_constraint_re().is_match(line) {
            (Some("constraint"), line)
        } else {
            (None, "")
        };

        if let Some(k) = kind {
            if body.chars().count() >= 2 {
                entries.push(TraceableSummaryEntry {
                    id: format!("rm_{}_{}_{}", k, msg.message_id, line_idx),
                    conversation_id: conversation_id.to_string(),
                    kind: k.to_string(),
                    source: source.to_string(),
                    text: body.chars().take(260).collect(),
                    source_message_ids: vec![msg.message_id.clone()],
                    covered_seq_range: [msg.seq, msg.seq],
                    visibility: acl.clone(),
                    shareable_on_join: Some(acl.scope == "all" && source == "human"),
                    immutable_chunk: Some(true),
                    version: msg.version,
                    human_verified: None,
                    human_correction_note: None,
                    superseded_by_id: None,
                    updated_at_ms: msg.updated_at_ms,
                });
            }
        }
    }

    if entries.is_empty() && clean_text.chars().count() >= 12 {
        let collapsed: String = clean_text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(180)
            .collect();
        entries.push(TraceableSummaryEntry {
            id: format!("rm_summary_{}", msg.message_id),
            conversation_id: conversation_id.to_string(),
            kind: "summary".to_string(),
            source: source.to_string(),
            text: format!("{}: {}", msg.author_id, collapsed),
            source_message_ids: vec![msg.message_id.clone()],
            covered_seq_range: [msg.seq, msg.seq],
            visibility: acl.clone(),
            shareable_on_join: Some(false),
            immutable_chunk: Some(true),
            version: msg.version,
            human_verified: None,
            human_correction_note: None,
            superseded_by_id: None,
            updated_at_ms: msg.updated_at_ms,
        });
    }

    let mut seen_refs = HashSet::new();
    for m in url_re().find_iter(&clean_text) {
        if let Some(safe) = sanitize_public_url(m.as_str()) {
            if seen_refs.insert(safe.clone()) {
                artifacts.push(RoomMemoryArtifactRef {
                    ref_value: safe.chars().take(180).collect(),
                    kind: "url".to_string(),
                    author_id: msg.author_id.clone(),
                    message_id: msg.message_id.clone(),
                    seq: msg.seq,
                    visibility: msg.visibility.clone(),
                });
            }
        }
    }
    for cap in file_ref_re().captures_iter(&clean_text) {
        if let Some(m) = cap.get(1) {
            let r = m.as_str().trim().to_string();
            if !r.is_empty() && seen_refs.insert(r.clone()) {
                artifacts.push(RoomMemoryArtifactRef {
                    ref_value: r.chars().take(180).collect(),
                    kind: "file".to_string(),
                    author_id: msg.author_id.clone(),
                    message_id: msg.message_id.clone(),
                    seq: msg.seq,
                    visibility: msg.visibility.clone(),
                });
            }
        }
    }

    (entries, artifacts)
}

fn supports_stateful_cursor(provider_id: &str) -> bool {
    matches!(
        provider_id,
        "antigravity" | "meta-muse" | "dot" | "hark" | "gemini-web" | "hermes" | "cue" | "today" | "orca"
    )
}

fn fnv1a_hex(input: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for b in input.as_bytes() {
        hash ^= *b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{:08x}", hash)
}

fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    (text.len() + 3) / 4
}

fn classify_recovery_action(error_code: &str) -> (bool, &'static str) {
    match error_code {
        "EXECUTION_NODE_OFFLINE" => (true, "wait_desktop_node"),
        "UPSTREAM_HTTP_401" | "UPSTREAM_HTTP_403" | "REVOKED" => (false, "reauthorize_connector"),
        "UPSTREAM_TIMEOUT"
        | "UPSTREAM_HTTP_429"
        | "UPSTREAM_HTTP_5XX"
        | "UPSTREAM_UNAVAILABLE"
        | "TASK_TIMEOUT" => (true, "retry_turn"),
        _ => (false, "manual_review"),
    }
}

/// Only explicitly selected, live, same-room text crosses the bot boundary.
/// The caller supplies the target's Layer-2 visibility check on the source.
pub(crate) fn selected_excerpts(
    trigger: &HubMessage,
    route: &str,
    visible: impl Fn(&str) -> bool,
) -> Vec<String> {
    if trigger.status != "active" || !trigger.visibility.can_see(route) {
        return Vec::new();
    }
    trigger
        .references
        .iter()
        .filter(|r| {
            r.source_conversation_id == trigger.conversation_id && visible(&r.source_message_id)
        })
        .filter_map(|r| r.resolved_selection.as_ref())
        .filter(|q| assert_no_secrets(&q.exact, None).is_ok())
        .map(|q| q.exact.clone())
        .collect()
}

fn is_message_visible_to_bot(vis: &MessageVisibility, bot_route_key: &str) -> bool {
    match vis {
        MessageVisibility::All => true,
        MessageVisibility::Restricted {
            allowed_participant_ids,
        } => allowed_participant_ids.iter().any(|id| id == bot_route_key),
    }
}

// ---------------------------------------------------------------------------
// ContextGovernanceEngine
// ---------------------------------------------------------------------------

pub struct ContextGovernanceEngine {
    sent_text_by_bot_conv: RwLock<HashMap<String, HashMap<String, String>>>,
    recovery_by_bot_conv: RwLock<HashMap<String, BotContextRecoveryState>>,
    bot_reply_message_ids: RwLock<HashSet<String>>,
}

impl ContextGovernanceEngine {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            sent_text_by_bot_conv: RwLock::new(HashMap::new()),
            recovery_by_bot_conv: RwLock::new(HashMap::new()),
            bot_reply_message_ids: RwLock::new(HashSet::new()),
        })
    }

    pub fn mark_bot_reply_message(&self, message_id: &str) {
        self.bot_reply_message_ids
            .write()
            .unwrap()
            .insert(message_id.to_string());
    }

    fn bot_conv_key(tenant_id: &str, conversation_id: &str, bot_route_key: &str) -> String {
        format!("{}::{}::{}", tenant_id, conversation_id, bot_route_key)
    }

    /// Synchronizes and persists deterministic, source-traceable `RoomMemory`.
    /// Immediately scrubs retracted/deleted messages and invalidates stale entries on edit.
    pub fn sync_room_memory(
        &self,
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        conversation_id: &str,
    ) -> HubResult<PersistedHubRoomMemory> {
        let snap = hub.get_conversation_snapshot(ctx, conversation_id)?;
        let existing = hub.get_persisted_room_memory(ctx, conversation_id)?;

        let mut existing_annotations: HashMap<String, (String, Option<bool>, Option<String>, u32)> =
            HashMap::new();
        if let Some(ref ex) = existing {
            for e in &ex.entries {
                if e.human_verified == Some(true) || e.human_correction_note.is_some() {
                    existing_annotations.insert(
                        e.id.clone(),
                        (
                            e.text.clone(),
                            e.human_verified,
                            e.human_correction_note.clone(),
                            e.version,
                        ),
                    );
                }
            }
        }

        let mut entries = Vec::new();
        let mut artifact_refs = Vec::new();
        let mut folded_count = 0usize;

        for msg in &snap.messages {
            if msg.status == "deleted" {
                continue;
            }
            let (msg_entries, msg_artifacts) =
                extract_room_memory_for_message(conversation_id, msg);
            if !msg_entries.is_empty() || !msg_artifacts.is_empty() {
                folded_count += 1;
            }
            for mut entry in msg_entries {
                if let Some((prev_text, hv, hcn, prev_ver)) = existing_annotations.get(&entry.id) {
                    if prev_text == &entry.text {
                        entry.version = entry.version.max(*prev_ver);
                        entry.human_verified = *hv;
                        entry.human_correction_note = hcn.clone();
                    }
                }
                entries.push(entry);
            }
            artifact_refs.extend(msg_artifacts);
        }

        if entries.len() > 160 {
            // Preserve high-priority binding constraints/decisions even in long conversations
            let mut high_priority: Vec<TraceableSummaryEntry> = entries
                .iter()
                .filter(|e| e.kind == "constraint" || e.kind == "decision")
                .cloned()
                .collect();
            let mut summaries: Vec<TraceableSummaryEntry> = entries
                .iter()
                .filter(|e| e.kind != "constraint" && e.kind != "decision")
                .cloned()
                .collect();
            if high_priority.len() > 96 {
                high_priority = high_priority.split_off(high_priority.len() - 96);
            }
            let summary_budget = 160usize.saturating_sub(high_priority.len());
            if summaries.len() > summary_budget {
                summaries = summaries.split_off(summaries.len() - summary_budget);
            }
            let mut combined = Vec::with_capacity(high_priority.len() + summaries.len());
            combined.extend(high_priority);
            combined.extend(summaries);
            combined.sort_by_key(|e| (e.covered_seq_range[0], e.id.clone()));
            entries = combined;
        }
        if artifact_refs.len() > 192 {
            artifact_refs = artifact_refs.split_off(artifact_refs.len() - 192);
        }

        let memory = PersistedHubRoomMemory {
            version: existing.as_ref().map(|e| e.version).unwrap_or(0) + 1,
            conversation_id: conversation_id.to_string(),
            covered_seq: snap.conversation.latest_seq,
            folded_count,
            entries,
            artifact_refs,
            human_notes: existing.and_then(|e| e.human_notes),
            updated_at_ms: now_ms(),
        };

        hub.save_persisted_room_memory(ctx, conversation_id, memory)
    }

    pub fn correct_room_memory(
        &self,
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        conversation_id: &str,
        input: CorrectRoomMemoryInput,
    ) -> HubResult<PersistedHubRoomMemory> {
        let mut current = self.sync_room_memory(hub, ctx, conversation_id)?;
        let ts = now_ms();

        if let Some(ref entry_id) = input.entry_id {
            let entry = current
                .entries
                .iter_mut()
                .find(|e| &e.id == entry_id)
                .ok_or_else(|| {
                    HubError::not_found(format!("RoomMemory entry not found: {}", entry_id))
                })?;
            entry.version += 1;
            if let Some(hv) = input.human_verified {
                entry.human_verified = Some(hv);
            }
            if let Some(ref note) = input.correction_note {
                let trimmed = note.trim();
                entry.human_correction_note = if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                };
            }
            entry.updated_at_ms = ts;
        }

        if let Some(ref notes) = input.human_notes {
            let trimmed = notes.trim();
            current.human_notes = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
        current.version += 1;
        current.updated_at_ms = ts;

        hub.save_persisted_room_memory(ctx, conversation_id, current)
    }

    /// Compiles incremental context for `bot_route_key` without advancing its persisted cursor.
    /// Enforces Layer-2 ACL on both messages and RoomMemory entries, strips accumulated quotes,
    /// avoids duplicate re-embedding of already-delivered quoted refs, and detects retractions.
    #[allow(clippy::too_many_arguments)]
    pub fn compile_turn_for_bot(
        &self,
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        conversation_id: &str,
        bot_route_key: &str,
        bot_display_name: &str,
        provider_id: &str,
        current_prompt: Option<&str>,
        provider_session_id: Option<&str>,
    ) -> HubResult<CompiledHubTurnPackage> {
        self.compile_turn_for_bot_with_scope(
            hub,
            ctx,
            conversation_id,
            bot_route_key,
            bot_display_name,
            provider_id,
            current_prompt,
            provider_session_id,
            None,
            None,
        )
    }

    /// Compiles incremental context for `bot_route_key` without advancing its persisted cursor.
    /// Enforces Layer-2 ACL on both messages and RoomMemory entries, strips accumulated quotes,
    /// avoids duplicate re-embedding of already-delivered quoted refs, detects retractions,
    /// preserves evicted summaries & high-priority human facts in `systemPrefix` (A5/A6),
    /// restores persisted Bot metadata roles across restarts, and scopes group reply turns (G4).
    #[allow(clippy::too_many_arguments)]
    pub fn compile_turn_for_bot_with_scope(
        &self,
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        conversation_id: &str,
        bot_route_key: &str,
        bot_display_name: &str,
        provider_id: &str,
        current_prompt: Option<&str>,
        provider_session_id: Option<&str>,
        trigger_message_id: Option<&str>,
        reply_to_message_id: Option<&str>,
    ) -> HubResult<CompiledHubTurnPackage> {
        let snap = hub.get_conversation_snapshot(ctx, conversation_id)?;
        let mut room_memory = self.sync_room_memory(hub, ctx, conversation_id)?;
        let trigger =
            trigger_message_id.and_then(|id| snap.messages.iter().find(|m| m.message_id == id));
        let selected_ids: HashSet<&str> = trigger
            .into_iter()
            .flat_map(|m| &m.references)
            .filter(|r| r.is_selection() && r.source_conversation_id == conversation_id)
            .map(|r| r.source_message_id.as_str())
            .collect();
        let excerpts = trigger
            .map(|m| {
                selected_excerpts(m, bot_route_key, |id| {
                    snap.messages.iter().any(|src| {
                        src.message_id == id
                            && src.status == "active"
                            && is_message_visible_to_bot(&src.visibility, bot_route_key)
                    })
                })
            })
            .unwrap_or_default();
        room_memory.entries.retain(|entry| {
            !entry
                .source_message_ids
                .iter()
                .any(|id| selected_ids.contains(id.as_str()))
        });
        let persisted_cursor = hub.get_bot_cursor(ctx, conversation_id, bot_route_key)?;

        let stateful_capable = supports_stateful_cursor(provider_id);
        let session_mode = if stateful_capable {
            "stateful"
        } else {
            "stateless"
        };
        let base_cursor = match persisted_cursor {
            Some(mut c) => {
                if let Some(psid) = provider_session_id {
                    c.provider_session_id = Some(psid.to_string());
                }
                c.session_mode = session_mode.to_string();
                c
            }
            None => BotConversationCursor {
                conversation_id: conversation_id.to_string(),
                bot_id: bot_route_key.to_string(),
                last_processed_seq: 0,
                last_processed_message_id: None,
                thread_cursors: None,
                provider_session_id: provider_session_id.map(String::from),
                session_kind: None,
                provider_session_scope: None,
                provider_session_generation: 1,
                session_mode: session_mode.to_string(),
                brief_version_seen: None,
                last_compiled_at_ms: None,
                delivered_versions: Some(HashMap::new()),
                delivered_memory_ids: None,
            },
        };

        let delivered_versions = base_cursor
            .delivered_versions
            .clone()
            .unwrap_or_default();
        let mode_used = if stateful_capable
            && base_cursor.last_processed_seq > 0
            && base_cursor.provider_session_id.is_some()
        {
            "stateful_delta"
        } else {
            "stateless_rebuilt"
        };

        let key = Self::bot_conv_key(&ctx.tenant_id, conversation_id, bot_route_key);
        let previously_sent = self
            .sent_text_by_bot_conv
            .read()
            .unwrap()
            .get(&key)
            .cloned()
            .unwrap_or_default();
        let bot_replies = self.bot_reply_message_ids.read().unwrap().clone();

        // Filter RoomMemory strictly by Layer-2 ACL so restricted/human_only entries NEVER leak
        let visible_memory_entries: Vec<TraceableSummaryEntry> = room_memory
            .entries
            .iter()
            .filter(|e| e.visibility.is_visible_to_bot(bot_route_key))
            .cloned()
            .collect();
        let filtered_room_memory = PersistedHubRoomMemory {
            entries: visible_memory_entries.clone(),
            artifact_refs: room_memory
                .artifact_refs
                .iter()
                .filter(|a| is_message_visible_to_bot(&a.visibility, bot_route_key))
                .cloned()
                .collect(),
            ..room_memory.clone()
        };

        // Build stable system prefix from ACL-filtered constraints, decisions & human notes
        // (evicted summaries are appended below once stateless recent window is computed)
        let mut prefix_lines = Vec::new();
        let mut preserved_constraint_ids = Vec::new();
        if let Some(ref notes) = filtered_room_memory.human_notes {
            prefix_lines.push(format!("[Room Brief] {}", notes));
        }
        for e in &visible_memory_entries {
            if e.kind == "constraint" || e.kind == "decision" {
                preserved_constraint_ids.push(e.id.clone());
                let note_suffix = e
                    .human_correction_note
                    .as_deref()
                    .map(|n| format!(" (human correction: {})", n))
                    .unwrap_or_default();
                prefix_lines.push(format!(
                    "[{} v{} | src:{}] {}{}",
                    e.kind.to_uppercase(),
                    e.version,
                    e.source_message_ids.join(","),
                    e.text,
                    note_suffix
                ));
            }
        }

        let mut visible_msgs = Vec::new();
        let mut excluded_reasons = Vec::new();
        let mut retracted_delivered_ids = Vec::new();

        for msg in &snap.messages {
            if msg.status == "deleted" {
                if delivered_versions.contains_key(&msg.message_id) {
                    retracted_delivered_ids.push(msg.message_id.clone());
                }
                excluded_reasons.push(ContextExclusionEntry {
                    message_id: msg.message_id.clone(),
                    seq: msg.seq,
                    reason: "retracted".to_string(),
                });
                continue;
            }
            if !is_message_visible_to_bot(&msg.visibility, bot_route_key) {
                excluded_reasons.push(ContextExclusionEntry {
                    message_id: msg.message_id.clone(),
                    seq: msg.seq,
                    reason: "acl_restricted".to_string(),
                });
                continue;
            }
            // Do not also send the whole source via history, focus or reference expansion.
            if selected_ids.contains(msg.message_id.as_str()) {
                continue;
            }
            visible_msgs.push(msg);
        }

        let requires_session_rotation = !retracted_delivered_ids.is_empty();
        let effective_mode = if requires_session_rotation {
            "stateless_rebuilt"
        } else {
            mode_used
        };

        let is_dm = snap.conversation.kind == "dm";
        let own_bot_id_segment = bot_route_key
            .rsplit("::")
            .next()
            .unwrap_or("")
            .to_lowercase();
        let mut turns = Vec::new();
        let mut included_ids = Vec::new();
        let mut included_details = Vec::new();
        let mut next_delivered = delivered_versions.clone();
        let mut max_seq = base_cursor.last_processed_seq;
        let mut last_msg_id = base_cursor.last_processed_message_id.clone();
        let mut duplicate_bytes = 0usize;
        let mut dynamic_lines = Vec::new();

        // In stateful_delta mode include only new seqs or edited messages;
        // in stateless_rebuilt keep bounded recent window (8, matching TS contextCompiler.ts)
        // and fold evicted earlier messages into traceable `system_prefix` summaries!
        const STATELESS_RECENT_WINDOW: usize = 8;
        let candidate_msgs: Vec<&HubMessage> = if effective_mode == "stateful_delta" {
            visible_msgs
                .iter()
                .copied()
                .filter(|m| {
                    m.seq > base_cursor.last_processed_seq
                        || delivered_versions
                            .get(&m.message_id)
                            .is_some_and(|v| *v != m.version)
                })
                .collect()
        } else {
            let start = visible_msgs.len().saturating_sub(STATELESS_RECENT_WINDOW);
            if start > 0 {
                let mut evicted_ids = HashSet::new();
                for ev in &visible_msgs[..start] {
                    evicted_ids.insert(ev.message_id.as_str());
                    excluded_reasons.push(ContextExclusionEntry {
                        message_id: ev.message_id.clone(),
                        seq: ev.seq,
                        reason: "budget_evicted_to_summary".to_string(),
                    });
                }
                for e in &visible_memory_entries {
                    if e.kind == "summary"
                        && e.source_message_ids
                            .iter()
                            .any(|sid| evicted_ids.contains(sid.as_str()))
                    {
                        let note_suffix = e
                            .human_correction_note
                            .as_deref()
                            .map(|n| format!(" (human correction: {})", n))
                            .unwrap_or_default();
                        prefix_lines.push(format!(
                            "[SUMMARY v{} | src:{}] {}{}",
                            e.version,
                            e.source_message_ids.join(","),
                            e.text,
                            note_suffix
                        ));
                    }
                }
            }
            visible_msgs[start..].to_vec()
        };

        let system_prefix = prefix_lines.join("\n");
        let prefix_hash = fnv1a_hex(&system_prefix);

        let visible_by_id: HashMap<&str, &HubMessage> = visible_msgs
            .iter()
            .map(|m| (m.message_id.as_str(), *m))
            .collect();
        let candidate_id_set: HashSet<&str> = candidate_msgs
            .iter()
            .map(|m| m.message_id.as_str())
            .collect();

        // Referenced messages not already in candidate_msgs AND (in stateful_delta) not already delivered at same version
        let mut quoted_refs: Vec<&HubMessage> = Vec::new();
        let mut seen_quoted = HashSet::new();
        for m in &candidate_msgs {
            for ref_id in [m.reply_to_message_id.as_deref(), m.parent_message_id.as_deref()]
                .into_iter()
                .flatten()
            {
                if candidate_id_set.contains(ref_id) || !seen_quoted.insert(ref_id) {
                    continue;
                }
                if let Some(&ref_msg) = visible_by_id.get(ref_id) {
                    if effective_mode == "stateful_delta"
                        && delivered_versions.get(ref_id) == Some(&ref_msg.version)
                    {
                        // Already delivered at exact same version -> compact `(reply->id)` pointer suffices, 0 duplicate bytes!
                        continue;
                    }
                    quoted_refs.push(ref_msg);
                }
            }
        }

        for r in &quoted_refs {
            let clean = strip_accumulated_quoted_text(
                &r.text,
                r.reply_to_message_id.is_some() || r.parent_message_id.is_some(),
            );
            dynamic_lines.push(format!("[Referenced #{} | id:{}] {}", r.seq, r.message_id, clean));
        }

        let resolve_author_display = |m: &HubMessage, is_bot: bool, resolved_bot_id: &str| -> String {
            if is_bot {
                if let Some(ref d) = m.author_display_name {
                    if !d.trim().is_empty() {
                        return d.clone();
                    }
                }
                let meta_bot_id = msg_meta_bot_id(m);
                if let Some(p) = snap.conversation.participants.iter().find(|p| {
                    p.kind == "bot"
                        && (p.participant_id == resolved_bot_id
                            || meta_bot_id.as_deref().is_some_and(|mb| {
                                p.route.as_ref().is_some_and(|r| r.bot_id == mb)
                            }))
                }) {
                    if !p.display_name.trim().is_empty() {
                        return p.display_name.clone();
                    }
                }
                bot_display_name.to_string()
            } else {
                snap.conversation
                    .participants
                    .iter()
                    .find(|p| p.participant_id == m.author_id)
                    .map(|p| p.display_name.clone())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| m.author_id.clone())
            }
        };

        for m in &candidate_msgs {
            let is_bot = is_bot_authored_message(m, &bot_replies);
            let resolved_bot_id = if is_bot {
                resolve_bot_author_id(m, bot_route_key, &own_bot_id_segment)
            } else {
                m.author_id.clone()
            };
            let is_own_bot_reply = is_bot && (is_dm || resolved_bot_id == bot_route_key);
            let has_ref = m.reply_to_message_id.is_some() || m.parent_message_id.is_some();
            let mut clean = strip_accumulated_quoted_text(&m.text, has_ref);
            if !m.attachments.is_empty() {
                let att_summary = m
                    .attachments
                    .iter()
                    .map(|att| {
                        format!(
                            "[Attachment {}: {} ({}, {} B)]",
                            att.attachment_id, att.name, att.mime_type, att.size_bytes
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(" ");
                if clean.is_empty() {
                    clean = att_summary;
                } else {
                    clean = format!("{} {}", clean, att_summary);
                }
            }
            let ref_tag = match (m.reply_to_message_id.as_deref(), m.parent_message_id.as_deref()) {
                (Some(r), Some(p)) if r != p => format!(" (reply->{},{})", r, p),
                (Some(r), _) | (_, Some(r)) => format!(" (reply->{})", r),
                (None, None) => String::new(),
            };
            let edit_tag = if m.version > 1 {
                format!(" (edited v{})", m.version)
            } else {
                String::new()
            };
            let author_name = resolve_author_display(m, is_bot, &resolved_bot_id);
            let line = if is_dm {
                clean.clone()
            } else {
                format!(
                    "[#{} {}{} | id:{}]{} {}",
                    m.seq, author_name, edit_tag, m.message_id, ref_tag, clean
                )
            };

            if previously_sent
                .get(&m.message_id)
                .is_some_and(|prev| prev == &m.text)
                && effective_mode == "stateful_delta"
            {
                duplicate_bytes += clean.len();
            }

            turns.push(CompiledPromptTurn {
                role: if is_own_bot_reply {
                    "assistant".to_string()
                } else {
                    "user".to_string()
                },
                content: line.clone(),
                source_message_ids: vec![m.message_id.clone()],
            });
            dynamic_lines.push(line);
            included_ids.push(m.message_id.clone());
            included_details.push(ContextInclusionEntry {
                message_id: m.message_id.clone(),
                seq: m.seq,
                reason: if effective_mode == "stateful_delta" {
                    "delta".to_string()
                } else {
                    "recent_window".to_string()
                },
            });
            next_delivered.insert(m.message_id.clone(), m.version);
            if m.seq > max_seq {
                max_seq = m.seq;
                last_msg_id = Some(m.message_id.clone());
            }
        }

        let dynamic_suffix = dynamic_lines.join("\n");
        let compiled_prompt = if system_prefix.is_empty() {
            dynamic_suffix.clone()
        } else if dynamic_suffix.is_empty() {
            system_prefix.clone()
        } else {
            format!("{}\n\n{}", system_prefix, dynamic_suffix)
        };
        let total_bytes = compiled_prompt.len();
        let duplicate_rate = if total_bytes > 0 {
            duplicate_bytes as f64 / total_bytes as f64
        } else {
            0.0
        };

        let next_cursor = BotConversationCursor {
            conversation_id: conversation_id.to_string(),
            bot_id: bot_route_key.to_string(),
            last_processed_seq: max_seq,
            last_processed_message_id: last_msg_id,
            thread_cursors: base_cursor.thread_cursors.clone(),
            provider_session_id: base_cursor.provider_session_id.clone(),
            session_kind: base_cursor.session_kind,
            provider_session_scope: base_cursor.provider_session_scope.clone(),
            provider_session_generation: if requires_session_rotation {
                base_cursor.provider_session_generation + 1
            } else {
                base_cursor.provider_session_generation
            },
            session_mode: session_mode.to_string(),
            brief_version_seen: Some(filtered_room_memory.version),
            last_compiled_at_ms: Some(now_ms()),
            delivered_versions: Some(next_delivered),
            delivered_memory_ids: base_cursor.delivered_memory_ids.clone(),
        };

        let report = CompiledContextReport {
            mode_used: effective_mode.to_string(),
            system_prefix: system_prefix.clone(),
            turns: turns.clone(),
            bypass_adapter_local_history: !stateful_capable,
            stable_prefix: system_prefix.clone(),
            dynamic_suffix: dynamic_suffix.clone(),
            compiled_prompt: compiled_prompt.clone(),
            prefix_hash,
            estimated_tokens: estimate_tokens(&compiled_prompt),
            total_bytes,
            duplicate_bytes,
            duplicate_rate,
            included_ids,
            included_details,
            excluded_reasons,
            preserved_constraint_ids,
            dropped_constraint_ids: Vec::new(),
            constraint_budget_exceeded_warning: false,
            requires_session_rotation,
            retracted_delivered_ids,
            next_cursor,
            layer_stats: ContextLayerStats {
                total_messages: snap.messages.len(),
                visible_messages: visible_msgs.len(),
                included_messages: turns.len(),
                summary_entries_used: visible_memory_entries.len(),
            },
        };

        // Build clean history_turns with G4 group reply-scope guard and trailing duplicate trim
        let trigger_msg_obj = trigger_message_id.and_then(|id| visible_by_id.get(id).copied());
        let effective_reply_focus_id = if !is_dm {
            reply_to_message_id.or_else(|| {
                trigger_msg_obj.and_then(|m| {
                    m.reply_to_message_id
                        .as_deref()
                        .or(m.parent_message_id.as_deref())
                })
            })
        } else {
            None
        };
        let reply_focus_target =
            effective_reply_focus_id.and_then(|id| visible_by_id.get(id).copied());

        let mut history_turns: Vec<CompiledTurnHistoryEntry> = Vec::new();
        let mut included_turn_msg_ids: HashSet<String> = HashSet::new();
        for t in &turns {
            let single_src = if t.source_message_ids.len() == 1 {
                visible_by_id.get(t.source_message_ids[0].as_str()).copied()
            } else {
                None
            };

            // G4 group reply-scope guard: when the trigger explicitly replies to an earlier message
            // (e.g. G4 replying to G2), do NOT feed intervening unanswered/unrelated group messages
            // (such as G3) as pending user instruction turns to this Bot!
            if let (Some(focus), Some(src)) = (reply_focus_target, single_src) {
                if src.message_id != focus.message_id
                    && trigger_msg_obj.map(|tm| tm.message_id.as_str())
                        != Some(src.message_id.as_str())
                {
                    let is_between = src.seq > focus.seq
                        && trigger_msg_obj.map_or(true, |tm| src.seq < tm.seq);
                    let src_is_bot = is_bot_authored_message(src, &bot_replies);
                    let src_is_binding = !src_is_bot && is_human_binding_text(&src.text);
                    let src_is_own_reply = src_is_bot
                        && resolve_bot_author_id(src, bot_route_key, &own_bot_id_segment)
                            == bot_route_key;
                    if is_between && !src_is_binding && !src_is_own_reply {
                        continue;
                    }
                }
            }

            if let Some(src) = single_src {
                included_turn_msg_ids.insert(src.message_id.clone());
            }
            history_turns.push(CompiledTurnHistoryEntry {
                role: t.role.clone(),
                content: t.content.clone(),
            });
        }

        // Ensure the explicitly referenced group reply target (e.g. G2) is ALWAYS present in history
        if let Some(focus) = reply_focus_target {
            if !included_turn_msg_ids.contains(&focus.message_id) {
                let focus_is_bot = is_bot_authored_message(focus, &bot_replies);
                let focus_resolved_id = if focus_is_bot {
                    resolve_bot_author_id(focus, bot_route_key, &own_bot_id_segment)
                } else {
                    focus.author_id.clone()
                };
                let focus_role = if focus_is_bot && focus_resolved_id == bot_route_key {
                    "assistant"
                } else {
                    "user"
                };
                let focus_author = resolve_author_display(focus, focus_is_bot, &focus_resolved_id);
                let focus_clean = strip_accumulated_quoted_text(
                    &focus.text,
                    focus.reply_to_message_id.is_some() || focus.parent_message_id.is_some(),
                );
                history_turns.push(CompiledTurnHistoryEntry {
                    role: focus_role.to_string(),
                    content: format!(
                        "[#{} {} | id:{}] {}",
                        focus.seq, focus_author, focus.message_id, focus_clean
                    ),
                });
            }
        }

        if let Some(cp) = current_prompt.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(last) = history_turns.last() {
                if last.role == "user" && (last.content == cp || last.content.contains(cp)) {
                    history_turns.pop();
                }
            }
        }

        let effective_user_prompt = match current_prompt.map(str::trim).filter(|s| !s.is_empty()) {
            Some(cp) if effective_mode == "stateful_delta" && !dynamic_suffix.is_empty() => {
                format!("{}\n\nCurrent request:\n{}", dynamic_suffix, cp)
            }
            Some(cp) => cp.to_string(),
            None => compiled_prompt,
        };

        let effective_user_prompt = if excerpts.is_empty() {
            effective_user_prompt
        } else {
            let question = strip_accumulated_quoted_text(
                current_prompt.unwrap_or(&effective_user_prompt),
                true,
            );
            format!(
                "[Selected text] {}\n\n{}",
                excerpts.join("\n[Selected text] "),
                question
            )
        };
        let pending_recovery = self.recovery_by_bot_conv.read().unwrap().get(&key).cloned();

        Ok(CompiledHubTurnPackage {
            conversation_id: conversation_id.to_string(),
            bot_route_key: bot_route_key.to_string(),
            provider_id: provider_id.to_string(),
            report,
            room_memory: filtered_room_memory,
            system_prefix,
            history_turns,
            effective_user_prompt,
            pending_recovery,
        })
    }

    /// Advances the persisted Bot cursor ONLY after verified delivery success.
    pub fn commit_bot_turn_success(
        &self,
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        compiled: &CompiledHubTurnPackage,
        provider_session_id: Option<&str>,
    ) -> HubResult<BotConversationCursor> {
        let key = Self::bot_conv_key(
            &ctx.tenant_id,
            &compiled.conversation_id,
            &compiled.bot_route_key,
        );
        let snap = hub.get_conversation_snapshot(ctx, &compiled.conversation_id)?;
        let by_id: HashMap<&str, &HubMessage> = snap
            .messages
            .iter()
            .map(|m| (m.message_id.as_str(), m))
            .collect();
        {
            let mut sent_guard = self.sent_text_by_bot_conv.write().unwrap();
            let entry = sent_guard.entry(key.clone()).or_default();
            for id in &compiled.report.included_ids {
                if let Some(m) = by_id.get(id.as_str()) {
                    if m.status == "active" {
                        entry.insert(id.clone(), m.text.clone());
                    }
                }
            }
        }
        self.recovery_by_bot_conv.write().unwrap().remove(&key);

        let mut next = compiled.report.next_cursor.clone();
        let persisted =
            hub.get_bot_cursor(ctx, &compiled.conversation_id, &compiled.bot_route_key)?;
        if let Some(psid) = provider_session_id {
            next.provider_session_id = Some(psid.to_string());
        } else if let Some(ref p) = persisted {
            if next.provider_session_id.is_none() {
                next.provider_session_id = p.provider_session_id.clone();
            }
        }
        // Always preserve server-bound `provider_session_scope` written by `persist_provider_session_id_early`
        // so normal Turn-1 success does NOT wipe scope back to `None`!
        if next.provider_session_scope.is_none() {
            if let Some(ref p) = persisted {
                next.provider_session_scope = p.provider_session_scope.clone();
            }
        }
        next.last_compiled_at_ms = Some(now_ms());
        hub.save_bot_cursor(ctx, &compiled.conversation_id, &compiled.bot_route_key, next)
    }

    /// Records structured error-recovery state WITHOUT advancing the Bot's persisted cursor.
    pub fn record_bot_turn_failure(
        &self,
        hub: &Arc<HubEngine>,
        ctx: &RequestContext,
        compiled: &CompiledHubTurnPackage,
        error_code: &str,
        error_message: &str,
    ) -> HubResult<BotContextRecoveryState> {
        let key = Self::bot_conv_key(
            &ctx.tenant_id,
            &compiled.conversation_id,
            &compiled.bot_route_key,
        );
        let snap = hub.get_conversation_snapshot(ctx, &compiled.conversation_id)?;
        let persisted =
            hub.get_bot_cursor(ctx, &compiled.conversation_id, &compiled.bot_route_key)?;
        let (retryable, recovery_action) = classify_recovery_action(error_code);
        let state = BotContextRecoveryState {
            conversation_id: compiled.conversation_id.clone(),
            bot_route_key: compiled.bot_route_key.clone(),
            pending_from_seq: persisted.map(|c| c.last_processed_seq).unwrap_or(0) + 1,
            error_code: error_code.to_string(),
            error_message: error_message.chars().take(300).collect(),
            retryable,
            recovery_action: recovery_action.to_string(),
            resume_cursor: snap.resume_cursor,
            failed_at_ms: now_ms(),
        };
        self.recovery_by_bot_conv
            .write()
            .unwrap()
            .insert(key, state.clone());
        Ok(state)
    }

    pub fn get_recovery_state(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        bot_route_key: &str,
    ) -> Option<BotContextRecoveryState> {
        let key = Self::bot_conv_key(&ctx.tenant_id, conversation_id, bot_route_key);
        self.recovery_by_bot_conv.read().unwrap().get(&key).cloned()
    }
}

// ---------------------------------------------------------------------------
// All 14 Official Session Bidirectional Adapter Contracts (RHEA-668 §4.1)
// ---------------------------------------------------------------------------

struct AdapterSpec {
    platform_id: &'static str,
    tier: &'static str,
    auth_mode: &'static str,
    protocol_family: &'static str,
    inbound_transport: &'static str,
    execution_locality: &'static str,
    cookie_locality: &'static str,
    group_chat: bool,
    refuses_room_frame: bool,
    session_persistence: &'static str,
    returns_stable_session_id: bool,
    can_rotate_session: bool,
    streaming: bool,
    cancellation_mode: &'static str,
    reply_quote: bool,
    attachments: &'static str,
    tool_approvals: bool,
    isolated_delegation: &'static str,
    autonomous_tool_calling: &'static str,
}

const ADAPTER_SPECS: &[AdapterSpec] = &[
    AdapterSpec {
        platform_id: "antigravity",
        tier: "T4",
        auth_mode: "browser-session",
        protocol_family: "google-partition-rpc (JetskiRemoteAgentProxyService)",
        inbound_transport: "sse_stream",
        execution_locality: "desktop_local_node",
        cookie_locality: "local_desktop_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateful",
        returns_stable_session_id: true,
        can_rotate_session: false,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "none",
        tool_approvals: false,
        isolated_delegation: "fresh-session",
        autonomous_tool_calling: "unsupported",
    },
    AdapterSpec {
        platform_id: "meta-muse",
        tier: "T4",
        auth_mode: "browser-session",
        protocol_family: "noise-xx-wss (hatch.metaaivm.com/v1/noise)",
        inbound_transport: "ws_push",
        execution_locality: "desktop_local_node",
        cookie_locality: "local_desktop_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateful",
        returns_stable_session_id: true,
        can_rotate_session: true,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "full",
        tool_approvals: true,
        isolated_delegation: "fresh-session",
        autonomous_tool_calling: "unsupported",
    },
    AdapterSpec {
        platform_id: "grok",
        tier: "T2",
        auth_mode: "oauth-pkce",
        protocol_family: "connect-rpc-pkce (aiserver.v1.*)",
        inbound_transport: "ws_push",
        execution_locality: "desktop_local_node",
        cookie_locality: "local_desktop_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateful",
        returns_stable_session_id: false,
        can_rotate_session: true,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: true,
        attachments: "full",
        tool_approvals: true,
        isolated_delegation: "fresh-session",
        autonomous_tool_calling: "mcp_native",
    },
    AdapterSpec {
        platform_id: "dot",
        tier: "T2",
        auth_mode: "hybrid-oauth-or-browser",
        protocol_family: "codex-app-server-ws + calpico (wss://codex-cloud-backend.chatgpt.com/)",
        inbound_transport: "ws_push",
        execution_locality: "desktop_local_node",
        cookie_locality: "local_desktop_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateful",
        returns_stable_session_id: true,
        can_rotate_session: false,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "full",
        tool_approvals: false,
        isolated_delegation: "none",
        autonomous_tool_calling: "mcp_native",
    },
    AdapterSpec {
        platform_id: "hark",
        tier: "T4",
        auth_mode: "browser-session",
        protocol_family: "google-partition-rest-sse",
        inbound_transport: "sse_stream",
        execution_locality: "desktop_local_node",
        cookie_locality: "local_desktop_only",
        group_chat: true,
        refuses_room_frame: true,
        session_persistence: "stateful",
        returns_stable_session_id: true,
        can_rotate_session: false,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "full",
        tool_approvals: false,
        isolated_delegation: "fresh-session",
        autonomous_tool_calling: "unsupported",
    },
    AdapterSpec {
        platform_id: "gemini",
        tier: "T1",
        auth_mode: "api-key",
        protocol_family: "gemini-v1beta-sse (x-goog-api-key)",
        inbound_transport: "sse_stream",
        execution_locality: "hub_cloud_connector",
        cookie_locality: "api_key_vault_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateless",
        returns_stable_session_id: false,
        can_rotate_session: false,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "full",
        tool_approvals: false,
        isolated_delegation: "ephemeral-stateless",
        autonomous_tool_calling: "native_function_calling",
    },
    AdapterSpec {
        platform_id: "qwen",
        tier: "T1",
        auth_mode: "api-key",
        protocol_family: "dashscope-openai-compatible-sse",
        inbound_transport: "sse_stream",
        execution_locality: "hub_cloud_connector",
        cookie_locality: "api_key_vault_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateless",
        returns_stable_session_id: false,
        can_rotate_session: false,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "none",
        tool_approvals: false,
        isolated_delegation: "ephemeral-stateless",
        autonomous_tool_calling: "native_function_calling",
    },
    AdapterSpec {
        platform_id: "doubao",
        tier: "T1",
        auth_mode: "api-key",
        protocol_family: "volcengine-ark-openai-compatible-sse",
        inbound_transport: "sse_stream",
        execution_locality: "hub_cloud_connector",
        cookie_locality: "api_key_vault_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateless",
        returns_stable_session_id: false,
        can_rotate_session: false,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "none",
        tool_approvals: false,
        isolated_delegation: "ephemeral-stateless",
        autonomous_tool_calling: "native_function_calling",
    },
    AdapterSpec {
        platform_id: "gemini-web",
        tier: "T4",
        auth_mode: "browser-session",
        protocol_family: "bard-chat-ui-batchexecute (host-only OSID cookie)",
        inbound_transport: "sse_stream",
        execution_locality: "desktop_local_node",
        cookie_locality: "local_desktop_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateful",
        returns_stable_session_id: true,
        can_rotate_session: false,
        streaming: true,
        cancellation_mode: "local-abort-only",
        reply_quote: false,
        attachments: "images-only",
        tool_approvals: false,
        isolated_delegation: "fresh-session",
        autonomous_tool_calling: "unsupported",
    },
    AdapterSpec {
        platform_id: "hermes",
        tier: "T3",
        auth_mode: "local-gateway-token",
        protocol_family: "hermes-http-sse (/api/sessions/{id}/chat/stream)",
        inbound_transport: "sse_stream",
        execution_locality: "hub_private_gateway",
        cookie_locality: "private_gateway_token_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateful",
        returns_stable_session_id: true,
        can_rotate_session: true,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "full",
        tool_approvals: true,
        isolated_delegation: "fresh-session",
        autonomous_tool_calling: "mcp_native",
    },
    AdapterSpec {
        platform_id: "cue",
        tier: "T2",
        auth_mode: "hybrid-apikey-or-browser",
        protocol_family: "cue-connect-ws + manus-openapi",
        inbound_transport: "ws_push",
        execution_locality: "desktop_local_node",
        cookie_locality: "local_desktop_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateful",
        returns_stable_session_id: true,
        can_rotate_session: false,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "full",
        tool_approvals: true,
        isolated_delegation: "none",
        autonomous_tool_calling: "unsupported",
    },
    AdapterSpec {
        platform_id: "ds-bot",
        tier: "T3",
        auth_mode: "local-gateway-token",
        protocol_family: "dsbot-channel-sse / mcp / noise-ik-relay",
        inbound_transport: "sse_stream",
        execution_locality: "hub_private_gateway",
        cookie_locality: "private_gateway_token_only",
        group_chat: true,
        refuses_room_frame: false,
        session_persistence: "stateful",
        returns_stable_session_id: false,
        can_rotate_session: false,
        streaming: true,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "full",
        tool_approvals: true,
        isolated_delegation: "none",
        autonomous_tool_calling: "unsupported",
    },
    AdapterSpec {
        platform_id: "today",
        tier: "T4",
        auth_mode: "desktop-credential-import",
        protocol_family: "today-http-poll (1.5s /v1/messages)",
        inbound_transport: "http_poll",
        execution_locality: "desktop_local_node",
        cookie_locality: "local_desktop_only",
        group_chat: false,
        refuses_room_frame: false,
        session_persistence: "stateful",
        returns_stable_session_id: true,
        can_rotate_session: false,
        streaming: false,
        cancellation_mode: "local-abort-only",
        reply_quote: false,
        attachments: "none",
        tool_approvals: false,
        isolated_delegation: "none",
        autonomous_tool_calling: "unsupported",
    },
    AdapterSpec {
        platform_id: "orca",
        tier: "T4",
        auth_mode: "local-cli",
        protocol_family: "orca-local-cli (execFile --json)",
        inbound_transport: "cli_stdout",
        execution_locality: "desktop_local_node",
        cookie_locality: "local_desktop_only",
        group_chat: false,
        refuses_room_frame: false,
        session_persistence: "stateful",
        returns_stable_session_id: true,
        can_rotate_session: false,
        streaming: false,
        cancellation_mode: "server-interrupt",
        reply_quote: false,
        attachments: "none",
        tool_approvals: false,
        isolated_delegation: "none",
        autonomous_tool_calling: "unsupported",
    },
];

// ---------------------------------------------------------------------------
// RHEA-680 Thread-Scoped Background Friend Collaboration Context Compiler
// ---------------------------------------------------------------------------

pub const DEFAULT_COLLAB_RECENT_TURNS_K: usize = 3;
pub const MIN_COLLAB_RECENT_TURNS_K: usize = 1;
pub const MAX_COLLAB_RECENT_TURNS_K: usize = 6;
pub const DEFAULT_COLLAB_MAX_CONTEXT_CHARS: usize = 8_000;

pub fn is_stateful_collab_provider(provider_id: &str) -> bool {
    matches!(
        provider_id,
        "grok" | "meta-muse" | "hark" | "hermes" | "antigravity" | "gemini-web"
    )
}

#[derive(Debug, Clone)]
pub struct CollabContextExcerptInput {
    pub message_id: String,
    pub author: String,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct CompiledCollabTurnContext {
    pub mode_used: String,
    pub system_prefix: Option<String>,
    pub history_turns: Vec<(String, String)>,
    pub effective_prompt: String,
    pub provider_session_id_to_send: Option<String>,
    pub audit: CollabContextAudit,
}

fn estimate_tokens_from_bytes(bytes: usize) -> usize {
    (bytes.saturating_add(3)) / 4
}

/// Extracts constraints & decisions from a collab turn without silently dropping invariants.
pub fn build_collab_memory_entry(
    collab_thread_id: &str,
    run_id: &str,
    turn_index: u64,
    core_question: &str,
    raw_answer: &str,
    outbound_message_id: Option<&str>,
    inbound_message_id: Option<&str>,
    covered_seq_range: [u64; 2],
    next_version: u64,
    now_ms_val: i64,
) -> CollabThreadMemoryEntry {
    let (clean_q, _) = redact_secrets_in_text(core_question.trim());
    let (clean_a, _) = redact_secrets_in_text(raw_answer.trim());
    let stripped_q = strip_accumulated_quoted_text(&clean_q, false);
    let stripped_a = strip_accumulated_quoted_text(&clean_a, true);

    let mut constraints: Vec<String> = Vec::new();
    let mut decisions: Vec<String> = Vec::new();
    let dec_re = decision_prefix_re();
    let con_re = constraint_prefix_re();
    let hum_con_re = human_constraint_re();

    for line in stripped_q.lines().chain(stripped_a.lines()) {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if dec_re.is_match(t) {
            let item: String = t.chars().take(240).collect();
            if !decisions.contains(&item) && decisions.len() < 12 {
                decisions.push(item);
            }
        } else if con_re.is_match(t) || hum_con_re.is_match(t) {
            let item: String = t.chars().take(240).collect();
            if !constraints.contains(&item) && constraints.len() < 12 {
                constraints.push(item);
            }
        }
    }

    let mut source_message_ids = Vec::new();
    if let Some(id) = outbound_message_id.filter(|s| !s.is_empty()) {
        source_message_ids.push(id.to_string());
    }
    if let Some(id) = inbound_message_id.filter(|s| !s.is_empty()) {
        source_message_ids.push(id.to_string());
    }

    CollabThreadMemoryEntry {
        entry_id: format!("ctm_{}", run_id),
        collab_thread_id: collab_thread_id.to_string(),
        run_id: run_id.to_string(),
        turn_index,
        core_question: stripped_q.chars().take(600).collect(),
        core_answer: stripped_a.chars().take(1200).collect(),
        constraints,
        decisions,
        source_message_ids,
        covered_seq_range,
        version: next_version,
        updated_at_ms: now_ms_val,
    }
}

/// Compiles a thread-isolated background collaboration turn strictly from:
/// 1. This thread's `CollabThreadMemory` (`tenantId::collabThreadId`)
/// 2. Recent `K` completed Q&A turns from this thread's `backingConversationId`
/// 3. Current `core_question` + explicitly authorized excerpts (strictly bounded).
///
/// NEVER reads the user's origin DM full history or the user's direct DM with target Bot B.
#[allow(clippy::too_many_arguments)]
pub fn compile_collab_turn_context(
    thread: &FriendCollabThread,
    memory: Option<&CollabThreadMemory>,
    backing_messages: &[HubMessage],
    completed_run_ids: &HashSet<String>,
    core_question: &str,
    prompt_for_friend: &str,
    excerpts: &[CollabContextExcerptInput],
    authorized_excerpt_ids: &[String],
    authorized_artifact_ids: &[String],
    recent_k_opt: Option<usize>,
    max_context_chars_opt: Option<usize>,
    force_stateless_rebuild: bool,
) -> HubResult<CompiledCollabTurnContext> {
    // Fail-closed outbound secret check before compiling anything for upstream
    assert_no_secrets(core_question, None)?;
    assert_no_secrets(prompt_for_friend, None)?;
    for ex in excerpts {
        assert_no_secrets(&ex.text, None)?;
    }

    let k = recent_k_opt
        .unwrap_or(DEFAULT_COLLAB_RECENT_TURNS_K)
        .clamp(MIN_COLLAB_RECENT_TURNS_K, MAX_COLLAB_RECENT_TURNS_K);
    let max_chars = max_context_chars_opt
        .unwrap_or(DEFAULT_COLLAB_MAX_CONTEXT_CHARS)
        .clamp(1024, 32_000);

    let stateful_provider = is_stateful_collab_provider(&thread.target_route.provider_id);
    let existing_session = thread
        .collab_provider_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let use_stateful_delta =
        stateful_provider && existing_session.is_some() && !force_stateless_rebuild;

    let memory_version = memory.map(|m| m.version).unwrap_or(0);
    let mut included_run_ids: Vec<String> = Vec::new();
    let mut redacted_secret_count: usize = 0;

    // 1. Build deterministic thread-scoped system prefix from CollabThreadMemory
    let mut prefix_lines: Vec<String> = vec![format!(
        "[BotArk Internal Collaboration Thread | threadId={} | topic={} | caller={} -> target={}]",
        thread.collab_thread_id,
        thread.topic_key,
        thread.caller_display_name,
        thread.target_display_name
    )];
    prefix_lines.push(
        "Use ONLY this collaboration thread's continuity summary and recent turns. Never assume access to the user's unrelated private DMs."
            .to_string(),
    );

    if let Some(mem) = memory {
        if !mem.entries.is_empty() {
            prefix_lines.push(format!("Thread Memory (v{}):", mem.version));
            for entry in &mem.entries {
                if !included_run_ids.contains(&entry.run_id) {
                    included_run_ids.push(entry.run_id.clone());
                }
                let (q_safe, q_red) = redact_secrets_in_text(&entry.core_question);
                let (a_safe, a_red) = redact_secrets_in_text(&entry.core_answer);
                redacted_secret_count += q_red + a_red;
                prefix_lines.push(format!(
                    "- Turn {} [runId={}]: Q: {} | A: {}",
                    entry.turn_index, entry.run_id, q_safe, a_safe
                ));
                for c in &entry.constraints {
                    prefix_lines.push(format!("  [Constraint · runId={}] {}", entry.run_id, c));
                }
                for d in &entry.decisions {
                    prefix_lines.push(format!("  [Decision · runId={}] {}", entry.run_id, d));
                }
            }
        }
    }

    let full_system_prefix = prefix_lines.join("\n");

    // 2. Gather recent K completed Q&A pairs strictly from backingConversationId
    let mut completed_pairs: Vec<(u64, String, String, String)> = Vec::new();
    let mut req_by_run: HashMap<String, (u64, String)> = HashMap::new();
    let mut rep_by_run: HashMap<String, String> = HashMap::new();

    for msg in backing_messages {
        if msg.status != "active" {
            continue;
        }
        let Some(meta) = msg.metadata.as_ref().and_then(|v| v.as_object()) else {
            continue;
        };
        let kind = meta.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        let run_id = meta
            .get("runId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if run_id.is_empty() || !completed_run_ids.contains(run_id) {
            continue;
        }
        let turn_idx = meta.get("turnIndex").and_then(|v| v.as_u64()).unwrap_or(0);
        let stripped = strip_accumulated_quoted_text(&msg.text, msg.reply_to_message_id.is_some());
        let (safe_text, red) = redact_secrets_in_text(&stripped);
        redacted_secret_count += red;
        match kind {
            "friend_collab_request" => {
                req_by_run.insert(run_id.to_string(), (turn_idx, safe_text));
            }
            "friend_collab_reply" => {
                rep_by_run.insert(run_id.to_string(), safe_text);
            }
            _ => {}
        }
    }

    for (rid, (turn_idx, req_text)) in req_by_run {
        if let Some(rep_text) = rep_by_run.remove(&rid) {
            completed_pairs.push((turn_idx, rid, req_text, rep_text));
        }
    }
    completed_pairs.sort_by_key(|(t, rid, _, _)| (*t, rid.clone()));
    if completed_pairs.len() > k {
        let start = completed_pairs.len() - k;
        completed_pairs = completed_pairs.split_off(start);
    }

    // 3. Filter and budget-trim authorized excerpts
    let auth_set: HashSet<&str> = authorized_excerpt_ids
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let mut selected_excerpts: Vec<String> = Vec::new();
    let mut dropped_excerpt_count: usize = 0;
    let mut excerpt_chars: usize = 0;
    let excerpt_budget = max_chars / 3;
    for ex in excerpts {
        if !auth_set.is_empty() && !auth_set.contains(ex.message_id.trim()) {
            dropped_excerpt_count += 1;
            continue;
        }
        let cleaned = strip_accumulated_quoted_text(&ex.text, false);
        let line = format!("[Excerpt {} · {}]: {}", ex.message_id, ex.author, cleaned);
        if excerpt_chars + line.len() > excerpt_budget {
            dropped_excerpt_count += 1;
            continue;
        }
        excerpt_chars += line.len();
        selected_excerpts.push(line);
    }

    // Fail-closed artifact count limit (`RHEA-731` §2.2: max 5 artifacts, never silently truncated)
    let mut unique_artifacts: Vec<&str> = authorized_artifact_ids
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    unique_artifacts.sort_unstable();
    unique_artifacts.dedup();
    if unique_artifacts.len() > 5 {
        return Err(HubError::new(
            "TOO_MANY_ARTIFACTS",
            format!(
                "Collaboration supports at most 5 authorized artifacts per run (got {})",
                unique_artifacts.len()
            ),
            http::StatusCode::BAD_REQUEST,
        ));
    }
    let dropped_artifact_count = 0usize;

    let mut effective_prompt = prompt_for_friend.trim().to_string();
    if effective_prompt.is_empty() {
        effective_prompt = core_question.trim().to_string();
    }
    if !selected_excerpts.is_empty() {
        effective_prompt = format!(
            "{}\n\nAuthorized context excerpts:\n{}",
            effective_prompt,
            selected_excerpts.join("\n")
        );
    }

    let (mode_used, system_prefix, history_turns, provider_session_id_to_send, recent_turns_included) =
        if use_stateful_delta {
            // Stateful continuation: send delta-only current question + excerpts over existing thread session
            (
                "stateful_collab_delta".to_string(),
                None,
                Vec::new(),
                existing_session.map(String::from),
                0usize,
            )
        } else {
            // Stateless (or stateful first turn / rebuild): send systemPrefix + recent K turns within budget
            let mut history: Vec<(String, String)> = Vec::new();
            let mut used_chars = full_system_prefix.len() + effective_prompt.len();
            let mut included_turns = 0usize;
            for (_, rid, req_text, rep_text) in completed_pairs {
                let pair_len = req_text.len() + rep_text.len();
                if used_chars + pair_len > max_chars && included_turns > 0 {
                    continue;
                }
                used_chars += pair_len;
                if !included_run_ids.contains(&rid) {
                    included_run_ids.push(rid);
                }
                history.push(("user".to_string(), req_text));
                history.push(("assistant".to_string(), rep_text));
                included_turns += 1;
            }
            let capped_prefix = if full_system_prefix.len() > max_chars / 2 {
                full_system_prefix.chars().take(max_chars / 2).collect()
            } else {
                full_system_prefix
            };
            (
                "stateless_collab_rebuilt".to_string(),
                Some(capped_prefix),
                history,
                None,
                included_turns,
            )
        };

    let mut transmitted_bytes = effective_prompt.len();
    if let Some(ref sp) = system_prefix {
        transmitted_bytes += sp.len();
    }
    for (_, c) in &history_turns {
        transmitted_bytes += c.len();
    }

    let audit = CollabContextAudit {
        mode_used: mode_used.clone(),
        included_run_ids,
        memory_version,
        recent_turns_included,
        estimated_tokens: estimate_tokens_from_bytes(transmitted_bytes),
        transmitted_bytes,
        dropped_excerpt_count,
        dropped_artifact_count,
        redacted_secret_count,
        includes_full_user_dm: false,
        forwarded_attachment_ids: Vec::new(),
        forwarded_attachment_count: None,
        forwarded_attachment_bytes: None,
        output_artifact_ids: Vec::new(),
        output_artifact_count: None,
        zero_copy_blob_reused: None,
    };

    Ok(CompiledCollabTurnContext {
        mode_used,
        system_prefix,
        history_turns,
        effective_prompt,
        provider_session_id_to_send,
        audit,
    })
}

pub fn build_bidirectional_contracts_payload() -> Value {
    let contracts: Vec<Value> = ADAPTER_SPECS
        .iter()
        .map(|s| {
            let mut obj = json!({
                "platformId": s.platform_id,
                "tier": s.tier,
                "authMode": s.auth_mode,
                "protocolFamily": s.protocol_family,
                "inboundTransport": s.inbound_transport,
                "executionLocality": s.execution_locality,
                "cookieLocality": s.cookie_locality,
                "allowsCloudCookieUpload": false,
                "supportsMacMiniResidentNode": true,
                "realLoginStatus": "pending_user_authorization",
                "simulatedOnly": true,
                "honestNotice": HONEST_SIMULATION_NOTICE,
                "capabilities": {
                    "directChat": true,
                    "groupChat": s.group_chat,
                    "refusesRoomFrame": s.refuses_room_frame,
                    "sessionPersistence": s.session_persistence,
                    "returnsStableSessionId": s.returns_stable_session_id,
                    "canRotateSession": s.can_rotate_session,
                    "streaming": s.streaming,
                    "cancellationMode": s.cancellation_mode,
                    "replyQuote": s.reply_quote,
                    "attachments": s.attachments,
                    "toolApprovals": s.tool_approvals,
                    "isolatedDelegation": s.isolated_delegation,
                    "autonomousToolCalling": s.autonomous_tool_calling
                }
            });
            if let Some(url) = get_catalog_entry(s.platform_id).and_then(|c| c.native_web_url.as_ref()) {
                obj["nativeWebUrl"] = json!(url);
            }
            obj
        })
        .collect();

    json!({
        "ok": true,
        "simulatedOnly": true,
        "realLoginStatus": "pending_user_authorization",
        "honestNotice": HONEST_SIMULATION_NOTICE,
        "codexAppServerReference": {
            "docsUrl": CODEX_APP_SERVER_DOCS_URL,
            "windowsWslIssueUrl": CODEX_WINDOWS_WSL_REFRESH_ISSUE_URL,
            "platformInferenceGuard": CODEX_PLATFORM_INFERENCE_GUARD,
            "realAuthorizedBlankMacThreadVerified": false
        },
        "contracts": contracts
    })
}
