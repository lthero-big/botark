//! RHEA-736 / RHEA-738 Stage 2:
//! - Uniform anti-enumeration access gate (`authorize_conversation_access_opaque` /
//!   `authorize_message_access_opaque`) collapsing E1-E8 into byte-identical `404 MESSAGE_UNAVAILABLE`.
//! - Shared zero-copy bound-attachment verification aligned with `RHEA-731` / `RHEA-735`.
//! - Long-history message context window (`GET .../messages/{message_id}/context`) &
//!   bidirectional cursor pagination (`GET .../messages`).
//! - Structured cross-conversation `MessageReference` validation & real-time batch resolution
//!   (`POST /api/hub/v1/messages/references/resolve`) with weighted sliding-window rate limiting
//!   and desensitized audit logging.

use super::{conv_composite_key, HubEngine, HubInner};
use crate::crypto::now_ms;
use crate::error::{HubError, HubResult};
use crate::models::{
    ConversationMessagesPageResponse, ConversationMessagesPagination, HubAttachmentRecord,
    HubConversation, HubMessage, HubMessageRecord, HubParticipant, MessageContextResponse,
    MessageContextWindow, MessageReference, ResolvedMessageReferenceItem,
    ResolvedMessageReferencePreview, ResolvedReferenceAttachment, RequestContext,
};
use crate::security::{
    assert_no_secrets, build_canonical_permalink, is_valid_authenticated_attachment_fetch_path,
    is_valid_permalink_entity_id, is_valid_permalink_hub_id, redact_secrets_in_text,
};
use http::StatusCode;
use serde_json::{json, Value};

pub const CONTEXT_DEFAULT_BEFORE: usize = 25;
pub const CONTEXT_DEFAULT_AFTER: usize = 25;
pub const CONTEXT_MAX_BEFORE: usize = 100;
pub const CONTEXT_MAX_AFTER: usize = 100;

pub const HISTORY_PAGE_LIMIT_DEFAULT: usize = 50;
pub const HISTORY_PAGE_LIMIT_MAX: usize = 100;

pub const MAX_REFERENCES_PER_MESSAGE: usize = 5;
pub const MAX_RESOLVE_BATCH_SIZE: usize = 20;
pub const MAX_ATTACHMENTS_PER_REFERENCE: usize = 10;

pub const PREVIEW_CHARS_MIN: usize = 32;
pub const PREVIEW_CHARS_DEFAULT: usize = 240;
pub const PREVIEW_CHARS_MAX: usize = 300;

pub const RESOLVE_RATE_LIMIT_REQUESTS_PER_60S: usize = 60;
pub const RESOLVE_RATE_LIMIT_REFS_PER_60S: usize = 600;
pub const RESOLVE_RATE_LIMIT_WINDOW_MS: i64 = 60_000;

/// Unified denial classification for the shared `RHEA-731` / `RHEA-735` / `RHEA-736`
/// attachment reference authorization gate.
/// - `RHEA-731/735` maps each variant to its specific audit & collab error code.
/// - `RHEA-736` collapses ALL variants to byte-identical `404 MESSAGE_UNAVAILABLE` (anti-enumeration).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AttachmentAccessDeny {
    NotFound,
    CrossConversation,
    ParentMessageMismatch,
    AccountIsolated,
    Shredded,
    ParentMessageDeleted,
    StagedPrivate,
    RestrictedVisibility,
    MissingLegacySlot,
}

impl HubEngine {
    /// Uniform anti-enumeration gate for conversation-level read endpoints (`E1`-`E5`).
    /// Any non-existent conversation, cross-tenant mismatch, inactive/removed participant, or
    /// isolated cross-account access collapses to byte-identical `404 MESSAGE_UNAVAILABLE`.
    pub(crate) fn authorize_conversation_access_opaque<'a>(
        inner: &'a HubInner,
        ctx: &RequestContext,
        conversation_id: &str,
    ) -> HubResult<(&'a HubConversation, &'a HubParticipant)> {
        Self::require_active_participant(
            inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )
        .map_err(|_| HubError::message_unavailable())
    }

    /// Uniform anti-enumeration gate for message-level read/resolve/write-ref validation (`E1`-`E7`).
    /// Collapses conversation missing, cross-tenant, non-active/removed member, isolated account,
    /// missing message, and `MessageVisibility::Restricted` invisibility into identical
    /// `404 MESSAGE_UNAVAILABLE`.
    pub(crate) fn authorize_message_access_opaque<'a>(
        inner: &'a HubInner,
        ctx: &RequestContext,
        conversation_id: &str,
        message_id: &str,
    ) -> HubResult<(&'a HubConversation, &'a HubParticipant, &'a HubMessageRecord)> {
        let (conv, participant) =
            Self::authorize_conversation_access_opaque(inner, ctx, conversation_id)?;
        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let msg = inner
            .event_log
            .messages_by_conversation
            .get(&key)
            .and_then(|list| list.iter().find(|m| m.message_id == message_id))
            .ok_or_else(HubError::message_unavailable)?;
        if !msg.visibility.can_see(&ctx.actor_id) {
            return Err(HubError::message_unavailable());
        }
        Ok((conv, participant, msg))
    }

    /// Shared zero-copy attachment reference authorization predicate used by both
    /// `RHEA-731/735` (friend collab attachments/artifacts) and `RHEA-736` (cross-conversation
    /// message references). Enforces tenant, conversation, optional parent-message binding,
    /// account isolation policy, `"bound"` / `"staged"` / `"shredded"` lifecycle, and parent
    /// message visibility/deletion without ever copying blobs.
    pub(crate) fn check_attachment_access_locked<'a>(
        inner: &'a HubInner,
        ctx: &RequestContext,
        source_conversation_id: &str,
        id: &str,
        is_artifact: bool,
        expected_parent_message_id: Option<&str>,
        require_bound: bool,
    ) -> Result<&'a HubAttachmentRecord, AttachmentAccessDeny> {
        let att = inner
            .event_log
            .attachments
            .iter()
            .find(|a| {
                a.tenant_id == ctx.tenant_id
                    && if is_artifact {
                        a.artifact_id.as_deref() == Some(id) || a.attachment_id == id
                    } else {
                        a.attachment_id == id
                    }
            })
            .ok_or(AttachmentAccessDeny::NotFound)?;

        if att.conversation_id != source_conversation_id {
            return Err(AttachmentAccessDeny::CrossConversation);
        }

        if let Some(expected_mid) = expected_parent_message_id {
            if att.parent_message_id != expected_mid {
                return Err(AttachmentAccessDeny::ParentMessageMismatch);
            }
        }

        if att.account_id != ctx.account_id
            && !Self::can_accounts_collaborate_locked(
                inner,
                &ctx.tenant_id,
                &ctx.account_id,
                &att.account_id,
            )
        {
            return Err(AttachmentAccessDeny::AccountIsolated);
        }

        let status = att.status.as_deref().unwrap_or("bound");
        if status == "shredded" {
            return Err(AttachmentAccessDeny::Shredded);
        }
        if status == "staged" {
            if require_bound || att.created_by != ctx.actor_id {
                return Err(AttachmentAccessDeny::StagedPrivate);
            }
        } else if require_bound && status != "bound" {
            return Err(AttachmentAccessDeny::NotFound);
        } else if !att.parent_message_id.is_empty() {
            let key = conv_composite_key(&ctx.tenant_id, source_conversation_id);
            if let Some(parent_msg) = inner
                .event_log
                .messages_by_conversation
                .get(&key)
                .and_then(|list| list.iter().find(|m| m.message_id == att.parent_message_id))
            {
                if parent_msg.status == "deleted" {
                    return Err(AttachmentAccessDeny::ParentMessageDeleted);
                }
                if !parent_msg.visibility.can_see(&ctx.actor_id) {
                    return Err(AttachmentAccessDeny::RestrictedVisibility);
                }
            }
        }

        if require_bound
            && !att.content_slot_id.starts_with("blob:")
            && !inner.content_slots.slots.contains_key(&att.content_slot_id)
        {
            return Err(AttachmentAccessDeny::MissingLegacySlot);
        }

        Ok(att)
    }

    /// RHEA-736 opaque wrapper over `check_attachment_access_locked`: requires `"bound"` status
    /// on the exact source message and collapses every denial into `None` (`MESSAGE_UNAVAILABLE`).
    pub(crate) fn verify_bound_message_attachment_locked<'a>(
        inner: &'a HubInner,
        ctx: &RequestContext,
        conversation_id: &str,
        message: &HubMessageRecord,
        attachment_id: &str,
    ) -> Option<&'a HubAttachmentRecord> {
        if message.status == "deleted" || !message.visibility.can_see(&ctx.actor_id) {
            return None;
        }
        Self::check_attachment_access_locked(
            inner,
            ctx,
            conversation_id,
            attachment_id,
            false,
            Some(&message.message_id),
            true,
        )
        .ok()
    }

    /// Validates syntax, limits, deduplication, and absence of secret material for a list of
    /// `MessageReference` pointers.
    pub(crate) fn validate_and_normalize_message_references(
        raw_refs: &[MessageReference],
        max_refs: usize,
        batch_limit_error_code: Option<&str>,
    ) -> HubResult<Vec<MessageReference>> {
        if raw_refs.len() > max_refs {
            if let Some(code) = batch_limit_error_code {
                return Err(HubError::new(
                    code,
                    format!("Reference batch exceeds maximum of {} items", max_refs),
                    StatusCode::BAD_REQUEST,
                ));
            }
            return Err(HubError::invalid_input(format!(
                "At most {} references are allowed per message",
                max_refs
            )));
        }

        let mut cleaned = Vec::with_capacity(raw_refs.len());
        for raw in raw_refs {
            let hub_id = raw.source_hub_id.trim().to_string();
            let conv_id = raw.source_conversation_id.trim().to_string();
            let msg_id = raw.source_message_id.trim().to_string();
            if !is_valid_permalink_hub_id(&hub_id)
                || !is_valid_permalink_entity_id(&conv_id)
                || !is_valid_permalink_entity_id(&msg_id)
            {
                return Err(HubError::invalid_input(
                    "Invalid sourceHubId, sourceConversationId, or sourceMessageId in reference",
                ));
            }
            if raw.source_attachment_ids.len() > MAX_ATTACHMENTS_PER_REFERENCE {
                return Err(HubError::invalid_input(format!(
                    "At most {} sourceAttachmentIds are allowed per reference",
                    MAX_ATTACHMENTS_PER_REFERENCE
                )));
            }
            let mut dedup_att_ids = Vec::with_capacity(raw.source_attachment_ids.len());
            for raw_att in &raw.source_attachment_ids {
                let att_id = raw_att.trim().to_string();
                if !is_valid_permalink_entity_id(&att_id) {
                    return Err(HubError::invalid_input(
                        "Invalid sourceAttachmentId format in reference",
                    ));
                }
                if !dedup_att_ids.contains(&att_id) {
                    dedup_att_ids.push(att_id);
                }
            }
            let mut item = MessageReference {
                selection: None,
                selection_status: None,
                resolved_selection: None,
                source_hub_id: hub_id,
                source_conversation_id: conv_id,
                source_message_id: msg_id,
                source_attachment_ids: dedup_att_ids,
            };
            let serialized = serde_json::to_value(&item).unwrap_or(Value::Null);
            assert_no_secrets("", Some(&serialized))?;
            // Output fields are never trusted. Defer text checks until after opaque ACL.
            item.selection = raw.selection.clone();
            if raw.selection.is_none() && raw.selection_status.is_some() {
                // A redacted pointer must never silently become a full-message quote.
                item.selection_status = Some("unavailable".into());
            }
            cleaned.push(item);
        }
        Ok(cleaned)
    }

    /// Enforces write-time authorization for local-hub references (`RHEA-736` §5.1):
    /// - For `sourceHubId == current_hub_id`: caller must currently have read access to the
    ///   source message and every specified `sourceAttachmentIds` must be `"bound"` to that exact
    ///   source message; any violation returns uniform `404 MESSAGE_UNAVAILABLE` (`E1`-`E8`).
    /// - For `sourceHubId != current_hub_id`: stores pointer only; NEVER performs outbound network
    ///   calls or forwards local credentials.
    pub(crate) fn validate_local_references_on_write_locked(
        &self,
        inner: &HubInner,
        ctx: &RequestContext,
        refs: &mut [MessageReference],
    ) -> HubResult<()> {
        for r in refs {
            if r.source_hub_id != self.config.hub_id {
                r.redact("cross_hub");
                continue;
            }
            let (conv, _, src_msg) = Self::authorize_message_access_opaque(
                inner,
                ctx,
                &r.source_conversation_id,
                &r.source_message_id,
            )?;
            if r.is_selection() && src_msg.status != "active" {
                return Err(HubError::message_unavailable());
            }
            if let Some(q) = &mut r.selection {
                for value in [&q.exact, &q.prefix, &q.suffix] {
                    assert_no_secrets(value, None)?;
                }
                let body = inner
                    .content_slots
                    .slots
                    .get(&src_msg.current_content_slot_id)
                    .ok_or_else(HubError::message_unavailable)?;
                if q.source_version.is_none() {
                    q.source_version = Some(src_msg.version);
                }
                *q = super::quote::resolve(body, q, src_msg.version).ok_or_else(|| {
                    HubError::new(
                        "INVALID_QUOTE_SELECTION",
                        "Selection does not match source",
                        StatusCode::BAD_REQUEST,
                    )
                })?;
            }
            if !r.source_attachment_ids.is_empty() {
                if src_msg.status == "deleted" {
                    return Err(HubError::message_unavailable());
                }
                for att_id in &r.source_attachment_ids {
                    if Self::verify_bound_message_attachment_locked(
                        inner,
                        ctx,
                        &conv.conversation_id,
                        src_msg,
                        att_id,
                    )
                    .is_none()
                    {
                        return Err(HubError::message_unavailable());
                    }
                }
            }
        }
        Ok(())
    }

    pub(super) fn project_reference(
        &self,
        inner: &HubInner,
        ctx: &RequestContext,
        raw: &MessageReference,
    ) -> MessageReference {
        let mut r = raw.clone();
        if !r.is_selection() {
            return r;
        }
        if r.source_hub_id != self.config.hub_id {
            r.redact("cross_hub");
        } else if let Ok((_, _, msg)) = Self::authorize_message_access_opaque(
            inner,
            ctx,
            &r.source_conversation_id,
            &r.source_message_id,
        ) {
            if msg.status != "active" {
                r.redact("source_deleted");
            } else if let Some(found) = r.selection.as_ref().and_then(|q| {
                let body = inner
                    .content_slots
                    .slots
                    .get(&msg.current_content_slot_id)?;
                super::quote::resolve(body, q, msg.version)
            }) {
                let edited = r
                    .selection
                    .as_ref()
                    .and_then(|q| q.source_version)
                    .is_some_and(|v| v < msg.version);
                r.selection_status = Some(if edited { "exact_after_edit" } else { "exact" }.into());
                r.selection = Some(found.clone());
                r.resolved_selection = Some(found);
            } else {
                r.redact("source_edited_unmatched");
            }
        } else {
            r.redact("unavailable");
        }
        r
    }

    pub(super) fn hydrate_message_for_window(
        &self,
        ctx: &RequestContext,
        inner: &HubInner,
        rec: &HubMessageRecord,
    ) -> HubMessage {
        let mut msg = Self::hydrate_message(inner, rec);
        msg.references = rec
            .references
            .iter()
            .map(|r| self.project_reference(inner, ctx, r))
            .collect();
        if rec.status == "deleted" {
            msg.text.clear();
            msg.revisions.clear();
            msg.attachments.clear();
            msg.references.clear();
        }
        msg
    }

    /// `GET /api/hub/v1/conversations/{conversation_id}/messages/{message_id}/context`
    pub fn get_message_context(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        message_id: &str,
        before: usize,
        after: usize,
    ) -> HubResult<MessageContextResponse> {
        if !is_valid_permalink_entity_id(conversation_id)
            || !is_valid_permalink_entity_id(message_id)
        {
            return Err(HubError::invalid_input(
                "Invalid conversationId or messageId format",
            ));
        }
        if before > CONTEXT_MAX_BEFORE || after > CONTEXT_MAX_AFTER {
            return Err(HubError::invalid_input(format!(
                "before/after must be within 0..={} and 0..={}",
                CONTEXT_MAX_BEFORE, CONTEXT_MAX_AFTER
            )));
        }

        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (conv, _, target_rec) =
            Self::authorize_message_access_opaque(&inner, ctx, conversation_id, message_id)?;

        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let mut visible: Vec<&HubMessageRecord> = inner
            .event_log
            .messages_by_conversation
            .get(&key)
            .map(|list| {
                list.iter()
                    .filter(|m| m.visibility.can_see(&ctx.actor_id))
                    .collect()
            })
            .unwrap_or_default();
        visible.sort_by_key(|m| m.seq);

        let target_idx = visible
            .iter()
            .position(|m| m.message_id == target_rec.message_id)
            .ok_or_else(HubError::message_unavailable)?;

        let start_idx = target_idx.saturating_sub(before);
        let end_idx = target_idx
            .saturating_add(after)
            .saturating_add(1)
            .min(visible.len());
        let slice = &visible[start_idx..end_idx];

        let messages: Vec<HubMessage> = slice
            .iter()
            .map(|rec| self.hydrate_message_for_window(ctx, &inner, rec))
            .collect();
        let first_seq = slice.first().map(|m| m.seq);
        let last_seq = slice.last().map(|m| m.seq);
        let has_before = start_idx > 0;
        let has_after = end_idx < visible.len();
        let latest_visible_seq = visible.last().map(|m| m.seq).unwrap_or(0);

        Ok(MessageContextResponse {
            ok: true,
            hub_id: self.config.hub_id.clone(),
            conversation_id: conv.conversation_id.clone(),
            conversation_title: conv.title.clone(),
            conversation_kind: conv.kind.clone(),
            target_message_id: target_rec.message_id.clone(),
            target_seq: target_rec.seq,
            target_deleted: target_rec.status == "deleted",
            messages,
            window: MessageContextWindow {
                before_requested: before,
                after_requested: after,
                first_seq,
                last_seq,
                has_before,
                has_after,
                before_cursor: first_seq.map(|s| s.to_string()),
                after_cursor: last_seq.map(|s| s.to_string()),
                latest_visible_seq,
            },
        })
    }

    /// `GET /api/hub/v1/conversations/{conversation_id}/messages`
    pub fn list_conversation_messages_page(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        before_seq: Option<u64>,
        after_seq: Option<u64>,
        limit: usize,
    ) -> HubResult<ConversationMessagesPageResponse> {
        if !is_valid_permalink_entity_id(conversation_id) {
            return Err(HubError::invalid_input("Invalid conversationId format"));
        }
        if before_seq.is_some() && after_seq.is_some() {
            return Err(HubError::invalid_input(
                "beforeSeq and afterSeq cannot both be specified",
            ));
        }
        if limit == 0 || limit > HISTORY_PAGE_LIMIT_MAX {
            return Err(HubError::invalid_input(format!(
                "limit must be within 1..={}",
                HISTORY_PAGE_LIMIT_MAX
            )));
        }

        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (conv, _) = Self::authorize_conversation_access_opaque(&inner, ctx, conversation_id)?;

        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let mut visible: Vec<&HubMessageRecord> = inner
            .event_log
            .messages_by_conversation
            .get(&key)
            .map(|list| {
                list.iter()
                    .filter(|m| m.visibility.can_see(&ctx.actor_id))
                    .collect()
            })
            .unwrap_or_default();
        visible.sort_by_key(|m| m.seq);

        let latest_visible_seq = visible.last().map(|m| m.seq).unwrap_or(0);

        let (page, has_before, has_after): (Vec<&HubMessageRecord>, bool, bool) =
            match (before_seq, after_seq) {
                (Some(b), None) => {
                    let candidates: Vec<&HubMessageRecord> =
                        visible.iter().copied().filter(|m| m.seq < b).collect();
                    let start = candidates.len().saturating_sub(limit);
                    let page = candidates[start..].to_vec();
                    let hb = start > 0;
                    let ha = match page.last() {
                        Some(last) => visible.iter().any(|m| m.seq > last.seq),
                        None => visible.iter().any(|m| m.seq >= b),
                    };
                    (page, hb, ha)
                }
                (None, Some(a)) => {
                    let candidates: Vec<&HubMessageRecord> =
                        visible.iter().copied().filter(|m| m.seq > a).collect();
                    let end = candidates.len().min(limit);
                    let page = candidates[..end].to_vec();
                    let hb = match page.first() {
                        Some(first) => visible.iter().any(|m| m.seq < first.seq),
                        None => visible.iter().any(|m| m.seq <= a),
                    };
                    let ha = candidates.len() > limit;
                    (page, hb, ha)
                }
                (None, None) => {
                    let start = visible.len().saturating_sub(limit);
                    let page = visible[start..].to_vec();
                    let hb = start > 0;
                    (page, hb, false)
                }
                (Some(_), Some(_)) => unreachable!("checked above"),
            };

        let messages: Vec<HubMessage> = page
            .iter()
            .map(|rec| self.hydrate_message_for_window(ctx, &inner, rec))
            .collect();
        let first_seq = page.first().map(|m| m.seq);
        let last_seq = page.last().map(|m| m.seq);

        Ok(ConversationMessagesPageResponse {
            ok: true,
            hub_id: self.config.hub_id.clone(),
            conversation_id: conv.conversation_id.clone(),
            messages,
            pagination: ConversationMessagesPagination {
                limit,
                first_seq,
                last_seq,
                has_before,
                has_after,
                before_cursor: first_seq.map(|s| s.to_string()),
                after_cursor: last_seq.map(|s| s.to_string()),
                latest_visible_seq,
            },
        })
    }

    /// `POST /api/hub/v1/messages/references/resolve`
    /// Evaluates every reference independently against the live caller's
    /// `(tenantId, accountId, actorId, deviceId)`, enforces batch & weighted rate limits,
    /// performs zero blob copies, and writes a desensitized audit entry.
    pub fn resolve_message_references(
        &self,
        ctx: &RequestContext,
        raw_refs: &[MessageReference],
        max_preview_chars_opt: Option<usize>,
    ) -> HubResult<Vec<ResolvedMessageReferenceItem>> {
        let clean_refs = Self::validate_and_normalize_message_references(
            raw_refs,
            MAX_RESOLVE_BATCH_SIZE,
            Some("REFERENCE_BATCH_LIMIT_EXCEEDED"),
        )?;
        let max_preview_chars = max_preview_chars_opt
            .unwrap_or(PREVIEW_CHARS_DEFAULT)
            .clamp(PREVIEW_CHARS_MIN, PREVIEW_CHARS_MAX);

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let rate_key = format!("{}:{}:{}", ctx.tenant_id, ctx.account_id, ctx.device_id);
        if let Err(rate_err) = inner
            .ref_resolve_limiter
            .consume(&rate_key, clean_refs.len(), now)
        {
            Self::push_audit_with_metrics(
                &mut inner,
                "message_reference_resolve",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("message_reference_resolve"),
                None,
                Some("RATE_LIMITED"),
                Some(json!({
                    "eventType": "message_reference_resolve",
                    "requestedCount": clean_refs.len(),
                    "resolvedCount": 0,
                    "deletedCount": 0,
                    "unavailableCount": 0,
                    "crossHubCount": 0
                })),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(rate_err);
        }

        let mut results = Vec::with_capacity(clean_refs.len());
        let mut resolved_count: usize = 0;
        let mut deleted_count: usize = 0;
        let mut unavailable_count: usize = 0;
        let mut cross_hub_count: usize = 0;

        for raw in clean_refs {
            let mut r = self.project_reference(&inner, ctx, &raw);
            if r.source_hub_id != self.config.hub_id {
                cross_hub_count += 1;
                results.push(ResolvedMessageReferenceItem::CrossHub {
                    reference: r,
                    reason_code: "CROSS_HUB_UNRESOLVED".to_string(),
                });
                continue;
            }

            let Ok((conv, _, msg)) = Self::authorize_message_access_opaque(
                &inner,
                ctx,
                &r.source_conversation_id,
                &r.source_message_id,
            ) else {
                unavailable_count += 1;
                results.push(ResolvedMessageReferenceItem::Unavailable {
                    reference: r,
                    reason_code: "MESSAGE_UNAVAILABLE".to_string(),
                });
                continue;
            };

            if msg.status == "deleted" {
                deleted_count += 1;
                results.push(ResolvedMessageReferenceItem::Deleted {
                    reference: r,
                    reason_code: "SOURCE_MESSAGE_DELETED".to_string(),
                    deleted_at_ms: msg.deleted_at_ms,
                    text_preview: None,
                    attachments: Vec::new(),
                });
                continue;
            }

            // Attachment resolution aligned with RHEA-731 / RHEA-735 (zero blob copies, relative auth fetchPath)
            let mut resolved_attachments = Vec::new();
            let mut forged_or_invalid_att = false;
            if !r.source_attachment_ids.is_empty() {
                for att_id in &r.source_attachment_ids {
                    match Self::verify_bound_message_attachment_locked(
                        &inner,
                        ctx,
                        &conv.conversation_id,
                        msg,
                        att_id,
                    ) {
                        Some(att) => {
                            let fetch_path = format!(
                                "/api/hub/v1/conversations/{}/attachments/{}",
                                conv.conversation_id, att.attachment_id
                            );
                            if !is_valid_authenticated_attachment_fetch_path(&fetch_path) {
                                forged_or_invalid_att = true;
                                break;
                            }
                            resolved_attachments.push(ResolvedReferenceAttachment {
                                attachment_id: att.attachment_id.clone(),
                                name: att.name.clone(),
                                mime_type: att.mime_type.clone(),
                                sniffed_mime_type: att.sniffed_mime_type.clone(),
                                size_bytes: att.size_bytes,
                                sha256: att.sha256.clone(),
                                width: att.width,
                                height: att.height,
                                status: "bound".to_string(),
                                fetch_path,
                            });
                        }
                        None => {
                            forged_or_invalid_att = true;
                            break;
                        }
                    }
                }
            } else {
                for summary in &msg.attachments {
                    if let Some(att) = Self::verify_bound_message_attachment_locked(
                        &inner,
                        ctx,
                        &conv.conversation_id,
                        msg,
                        &summary.attachment_id,
                    ) {
                        let fetch_path = format!(
                            "/api/hub/v1/conversations/{}/attachments/{}",
                            conv.conversation_id, att.attachment_id
                        );
                        if is_valid_authenticated_attachment_fetch_path(&fetch_path) {
                            resolved_attachments.push(ResolvedReferenceAttachment {
                                attachment_id: att.attachment_id.clone(),
                                name: att.name.clone(),
                                mime_type: att.mime_type.clone(),
                                sniffed_mime_type: att.sniffed_mime_type.clone(),
                                size_bytes: att.size_bytes,
                                sha256: att.sha256.clone(),
                                width: att.width,
                                height: att.height,
                                status: "bound".to_string(),
                                fetch_path,
                            });
                        }
                    }
                }
            }

            if forged_or_invalid_att {
                r.redact("unavailable");
                unavailable_count += 1;
                results.push(ResolvedMessageReferenceItem::Unavailable {
                    reference: r,
                    reason_code: "MESSAGE_UNAVAILABLE".to_string(),
                });
                continue;
            }

            let raw_text = inner
                .content_slots
                .slots
                .get(&msg.current_content_slot_id)
                .map(String::as_str)
                .unwrap_or("");
            let (sanitized_text, _) = redact_secrets_in_text(raw_text);
            let char_count = sanitized_text.chars().count();
            let has_more_text = char_count > max_preview_chars;
            let text_preview = if has_more_text {
                sanitized_text.chars().take(max_preview_chars).collect()
            } else {
                sanitized_text
            };

            let author_display_name = msg
                .author_display_name
                .clone()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    conv.participants
                        .iter()
                        .find(|p| p.participant_id == msg.author_id)
                        .map(|p| p.display_name.clone())
                        .filter(|s| !s.trim().is_empty())
                });

            let permalink = self.config.public_origin.as_deref().and_then(|origin| {
                build_canonical_permalink(origin, &conv.conversation_id, &msg.message_id, None).ok()
            });

            let (text_preview, has_more_text) = if r.is_selection() {
                (
                    r.resolved_selection
                        .as_ref()
                        .map(|q| q.exact.clone())
                        .unwrap_or_default(),
                    false,
                )
            } else {
                (text_preview, has_more_text)
            };
            resolved_count += 1;
            results.push(ResolvedMessageReferenceItem::Resolved {
                reference: r.clone(),
                reason_code: "OK".to_string(),
                preview: ResolvedMessageReferencePreview {
                    selection_status: r.selection_status,
                    resolved_selection: r.resolved_selection,
                    hub_id: self.config.hub_id.clone(),
                    conversation_id: conv.conversation_id.clone(),
                    conversation_title: conv.title.clone(),
                    conversation_kind: conv.kind.clone(),
                    message_id: msg.message_id.clone(),
                    seq: msg.seq,
                    author_id: msg.author_id.clone(),
                    author_kind: msg.author_kind.clone(),
                    author_display_name,
                    created_at_ms: msg.created_at_ms,
                    text_preview,
                    has_more_text,
                    permalink,
                    attachments: resolved_attachments,
                },
            });
        }

        Self::push_audit_with_metrics(
            &mut inner,
            "message_reference_resolve",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("message_reference_resolve"),
            None,
            Some("OK"),
            Some(json!({
                "eventType": "message_reference_resolve",
                "requestedCount": results.len(),
                "resolvedCount": resolved_count,
                "deletedCount": deleted_count,
                "unavailableCount": unavailable_count,
                "crossHubCount": cross_hub_count
            })),
        );
        let _ = self.persist_security_state(&mut inner);

        Ok(results)
    }
}

impl MessageReference {
    /// Compare stable content only. Rehydration, never the retry, supplies the response text.
    pub(super) fn matches_retry(&self, retry: &Self) -> bool {
        if self.source_hub_id != retry.source_hub_id
            || self.source_conversation_id != retry.source_conversation_id
            || self.source_message_id != retry.source_message_id
            || self.source_attachment_ids != retry.source_attachment_ids
            || self.is_selection() != retry.is_selection()
        {
            return false;
        }
        match (&self.selection, &retry.selection) {
            (Some(stored), Some(sent)) => {
                // Both accepted selectors and the shared client use whitespace-folded exact.
                stored.version == sent.version && stored.exact == sent.exact
                    && (stored.source_version != sent.source_version
                        || sent.occurrence_index.is_none()
                        || stored.occurrence_index == sent.occurrence_index)
            }
            (Some(_), None) => false,
            (None, _) => !self.is_selection()
                || matches!(self.selection_status.as_deref(), Some("source_deleted" | "cross_hub" | "unavailable")),
        }
    }

    pub(crate) fn is_selection(&self) -> bool {
        self.selection.is_some() || self.selection_status.is_some()
    }

    pub(super) fn redact(&mut self, status: &str) {
        if self.is_selection() {
            self.selection = None;
            self.resolved_selection = None;
            self.selection_status = Some(status.into());
        }
    }
}
