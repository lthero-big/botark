//! Server-side whitelisted conversation export (RHEA-698, inspired by upstream `#312`).
//!
//! Security & reliability guarantees:
//! - Strictly allowlisted DTOs: never serializes raw `HubConversation`, `HubMessageRecord`,
//!   `content_slot`, internal paths, `metadata`, `audit`, `revisions`, or `provider_session_id`.
//! - Strips inline `data:...;base64,...` blobs, oversized raw base64 chunks, and local file paths,
//!   plus runs `redact_secrets_in_text` defense-in-depth on all exported text fields.
//! - Hard incremental `2 MiB` (2,097,152 bytes) UTF-8 budget: builds exports message-by-message
//!   within budget (zero OOM), truncating cleanly on message/UTF-8 char boundaries while always
//!   emitting valid Markdown or valid round-trip-parseable JSON with explicit truncation notice
//!   and `X-Export-Truncated` header.
//! - Hardened `Content-Disposition` filename sanitizer preventing CR/LF header injection,
//!   path traversal, control/bidi characters, and Windows reserved device names.

use crate::error::{HubError, HubResult};
use crate::models::{HubConversation, HubMessage};
use crate::security::redact_secrets_in_text;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use regex::Regex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub const MAX_EXPORT_UTF8_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
pub const EXPORT_SCHEMA_VERSION: u32 = 2;
const MAX_FILENAME_STEM_BYTES: usize = 96;

/// RFC 5987 attr-char safe set (encode everything except ALPHA / DIGIT / `-` / `.` / `_`).
const RFC5987_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_');

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportFormat {
    Markdown,
    Json,
}

impl ExportFormat {
    pub fn parse(raw: Option<&str>) -> HubResult<Self> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("md") | Some("markdown") => Ok(Self::Markdown),
            Some("json") => Ok(Self::Json),
            Some(_) => Err(HubError::invalid_input(
                "format must be \"md\" or \"json\"",
            )),
        }
    }

    pub fn ext(self) -> &'static str {
        match self {
            Self::Markdown => "md",
            Self::Json => "json",
        }
    }

    pub fn content_type(self) -> &'static str {
        match self {
            Self::Markdown => "text/markdown; charset=utf-8",
            Self::Json => "application/json; charset=utf-8",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportParticipant {
    name: String,
    role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    platform: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportAttachment {
    kind: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportMessage {
    sender: String,
    role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    timestamp: Option<String>,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    quote: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    attachments: Vec<ExportAttachment>,
}

#[derive(Debug, Clone)]
pub struct ExportRenderResult {
    pub body: String,
    pub content_type: &'static str,
    pub content_disposition: String,
    pub safe_filename: String,
    pub truncated: bool,
    pub omitted_message_count: usize,
    pub byte_len: usize,
}

fn inline_data_url_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)data:[\w.+/-]*(?:;[\w.+-]+=[\w.+-]+)*;base64,[a-z0-9+/=_-]+").unwrap()
    })
}

fn raw_base64_blob_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[A-Za-z0-9+/]{512,}={0,2}").unwrap())
}

fn local_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)(?:file://[^\s"'`<>]+|(?:/(?:Users|home|root|var|etc|tmp|private|opt)/[^\s"'`<>]+)|(?:[A-Z]:\\(?:Users|Windows|ProgramData|Temp|home)\\[^\s"'`<>]+))"#,
        )
        .unwrap()
    })
}

fn windows_reserved_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$").unwrap())
}

fn strip_control_chars_body(text: &str) -> String {
    text.chars()
        .filter(|&c| {
            let code = c as u32;
            c == '\n' || c == '\t' || (code >= 0x20 && code != 0x7f)
        })
        .collect()
}

fn strip_control_chars_inline(text: &str) -> String {
    text.chars()
        .map(|c| {
            if matches!(c, '\r' | '\n' | '\u{2028}' | '\u{2029}') {
                ' '
            } else {
                c
            }
        })
        .filter(|&c| {
            let code = c as u32;
            code >= 0x20
                && code != 0x7f
                && code != 0x061c
                && code != 0x200e
                && code != 0x200f
                && !(0x202a..=0x202e).contains(&code)
                && !(0x2066..=0x2069).contains(&code)
        })
        .collect::<String>()
        .trim()
        .to_string()
}

fn sanitize_export_text(raw: &str) -> String {
    let no_data_url = inline_data_url_re().replace_all(raw, "[inline file]");
    let no_b64 = raw_base64_blob_re().replace_all(&no_data_url, "[base64 data omitted]");
    let no_paths = local_path_re().replace_all(&no_b64, "[local path omitted]");
    let (redacted, _) = redact_secrets_in_text(&no_paths);
    strip_control_chars_body(&redacted.replace("\r\n", "\n").replace('\r', "\n"))
}

fn sanitize_export_inline(raw: &str) -> String {
    let body = sanitize_export_text(raw);
    strip_control_chars_inline(&body)
}

fn sanitize_attachment_basename(raw_name: &str) -> String {
    // Strip any directory prefix first so internal paths never leak via attachment names.
    let base = raw_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw_name);
    let cleaned = sanitize_export_inline(base);
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "attachment".to_string()
    } else {
        cleaned
    }
}

/// Closes an unclosed Markdown fenced code block (` ``` ` or `~~~`) so message content
/// cannot swallow subsequent transcript headings or separators.
fn close_unclosed_fence(text: &str) -> String {
    let mut open_char: Option<char> = None;
    let mut open_len: usize = 0;

    for line in text.split('\n') {
        let trimmed = line.trim_start_matches([' ', '\t']);
        let leading_ws = line.len() - trimmed.len();
        if leading_ws > 3 {
            continue;
        }
        let first = trimmed.chars().next();
        if !matches!(first, Some('`') | Some('~')) {
            continue;
        }
        let ch = first.unwrap();
        let run_len = trimmed.chars().take_while(|&c| c == ch).count();
        if run_len < 3 {
            continue;
        }
        let rest = &trimmed[run_len..];
        if open_len == 0 {
            if ch == '`' && rest.contains('`') {
                continue;
            }
            open_char = Some(ch);
            open_len = run_len;
        } else if open_char == Some(ch) && run_len >= open_len && rest.trim().is_empty() {
            open_char = None;
            open_len = 0;
        }
    }

    match open_char {
        Some(ch) if open_len >= 3 => {
            let mut out = String::with_capacity(text.len() + open_len + 1);
            out.push_str(text);
            out.push('\n');
            for _ in 0..open_len {
                out.push(ch);
            }
            out
        }
        _ => text.to_string(),
    }
}

/// Truncates `text` cleanly on a valid UTF-8 char boundary so its UTF-8 length <= `max_bytes`.
pub fn truncate_utf8_boundary(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// Howard Hinnant civil-from-days UTC ISO-8601 formatter (zero external dependencies).
pub fn format_epoch_ms_iso8601(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, minute, second, millis
    )
}

/// Sanitizes an untrusted conversation title into a safe download filename and builds
/// an injection-proof `Content-Disposition` header (`filename="..."` + RFC 5987 `filename*=`).
pub fn build_safe_content_disposition(raw_title: &str, format: ExportFormat) -> (String, String) {
    let ext = format.ext();
    // Discard everything at or after the first CR/LF line break (defense against header injection),
    // and redact any secret patterns before deriving the download stem.
    let first_line = raw_title.split(['\r', '\n']).next().unwrap_or("");
    let (redacted_first, _) = redact_secrets_in_text(first_line);
    // Strip any path segments, control/bidi chars, and non-safe punctuation.
    let mut cleaned_unicode = String::new();
    let mut last_dash = false;
    for ch in redacted_first.chars() {
        let code = ch as u32;
        if code < 0x20
            || code == 0x7f
            || code == 0x061c
            || code == 0x200e
            || code == 0x200f
            || (0x202a..=0x202e).contains(&code)
            || (0x2066..=0x2069).contains(&code)
        {
            continue;
        }
        if ch.is_alphanumeric() || ch == '_' || ch == '-' {
            cleaned_unicode.push(ch);
            last_dash = ch == '-';
        } else if !last_dash && !cleaned_unicode.is_empty() {
            cleaned_unicode.push('-');
            last_dash = true;
        }
    }
    let mut stem = cleaned_unicode.trim_matches('-').to_string();
    // Strip trailing matching extension to keep sanitization idempotent.
    let dot_ext = format!(".{}", ext);
    if stem.to_ascii_lowercase().ends_with(&dot_ext) {
        let keep = stem.len() - dot_ext.len();
        stem.truncate(keep);
        stem = stem.trim_matches('-').to_string();
    }
    stem = truncate_utf8_boundary(&stem, MAX_FILENAME_STEM_BYTES)
        .trim_end_matches('-')
        .to_string();
    if stem.is_empty() || stem == "." || stem == ".." {
        stem = "conversation".to_string();
    }
    if windows_reserved_re().is_match(&stem) {
        stem = format!("_{}", stem);
    }

    let utf8_filename = format!("{}.{}", stem, ext);
    let ascii_stem_raw: String = stem
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let mut ascii_stem = ascii_stem_raw.trim_matches('-').to_string();
    if ascii_stem.is_empty() || windows_reserved_re().is_match(&ascii_stem) {
        ascii_stem = "conversation".to_string();
    }
    let ascii_filename = format!("{}.{}", ascii_stem, ext);
    let encoded_utf8 = utf8_percent_encode(&utf8_filename, RFC5987_ENCODE_SET).to_string();
    let header_value = format!(
        "attachment; filename=\"{}\"; filename*=UTF-8''{}",
        ascii_filename, encoded_utf8
    );
    (utf8_filename, header_value)
}

fn build_participants(conv: &HubConversation) -> Vec<ExportParticipant> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for p in &conv.participants {
        if p.left_at_ms.is_some() {
            continue;
        }
        let name = sanitize_export_inline(&p.display_name);
        if name.is_empty() {
            continue;
        }
        let role = if p.kind == "bot" { "bot" } else { "user" }.to_string();
        let platform = p
            .platform_id
            .as_deref()
            .or_else(|| p.route.as_ref().map(|r| r.provider_id.as_str()))
            .map(sanitize_export_inline)
            .filter(|s| !s.is_empty());
        let key = format!("{}\0{}\0{}", role, name, platform.as_deref().unwrap_or(""));
        if seen.insert(key) {
            out.push(ExportParticipant {
                name,
                role,
                platform,
            });
        }
    }
    out
}

fn build_export_message(
    msg: &HubMessage,
    by_id: &HashMap<&str, &HubMessage>,
    participant_names: &HashMap<&str, String>,
) -> ExportMessage {
    let is_bot = msg.author_kind == "bot";
    let raw_sender = msg
        .author_display_name
        .as_deref()
        .or_else(|| participant_names.get(msg.author_id.as_str()).map(String::as_str))
        .unwrap_or(if is_bot { "Assistant" } else { "User" });
    let sender = {
        let s = sanitize_export_inline(raw_sender);
        if s.is_empty() {
            if is_bot {
                "Assistant".to_string()
            } else {
                "User".to_string()
            }
        } else {
            s
        }
    };
    let role = if is_bot { "assistant" } else { "user" }.to_string();
    let text = sanitize_export_text(&msg.text);
    let quote = if msg.references.iter().any(|r| r.is_selection()) {
        msg.references
            .iter()
            .find_map(|r| r.resolved_selection.as_ref())
            .map(|q| sanitize_export_inline(&q.exact))
    } else {
        msg.reply_to_message_id.as_deref().and_then(|rid| {
            by_id.get(rid).and_then(|quoted| {
                if quoted.status != "active" {
                    return None;
                }
                let cleaned = sanitize_export_inline(&quoted.text);
                if cleaned.is_empty() {
                    None
                } else {
                    Some(truncate_utf8_boundary(&cleaned, 280).to_string())
                }
            })
        })
    };
    let attachments = msg
        .attachments
        .iter()
        .map(|att| {
            let mime = sanitize_export_inline(&att.mime_type);
            let is_img = mime.to_ascii_lowercase().starts_with("image/");
            ExportAttachment {
                kind: if is_img { "image" } else { "file" }.to_string(),
                name: sanitize_attachment_basename(&att.name),
                mime_type: if mime.is_empty() { None } else { Some(mime) },
                size: Some(att.size_bytes as u64),
            }
        })
        .collect();

    ExportMessage {
        sender,
        role,
        timestamp: if msg.created_at_ms > 0 {
            Some(format_epoch_ms_iso8601(msg.created_at_ms))
        } else {
            None
        },
        text,
        quote,
        attachments,
    }
}

/// Renders a strictly whitelisted, redacted conversation export bounded by `max_bytes` UTF-8.
pub fn render_whitelisted_export(
    conv: &HubConversation,
    visible_messages: &[HubMessage],
    format: ExportFormat,
    exported_at_ms: i64,
    max_bytes: usize,
) -> ExportRenderResult {
    let limit = max_bytes.max(1024);
    let title = {
        let t = sanitize_export_inline(&conv.title);
        if t.is_empty() {
            "Conversation".to_string()
        } else {
            t
        }
    };
    let kind = if conv.kind == "dm" { "bot" } else { "room" };
    let exported_at_iso = format_epoch_ms_iso8601(exported_at_ms);
    let participants = build_participants(conv);
    let (safe_filename, content_disposition) = build_safe_content_disposition(&conv.title, format);

    let participant_names: HashMap<&str, String> = conv
        .participants
        .iter()
        .map(|p| (p.participant_id.as_str(), p.display_name.clone()))
        .collect();
    let active_messages: Vec<&HubMessage> = visible_messages
        .iter()
        .filter(|m| m.status == "active" && m.deleted_at_ms.is_none())
        .collect();
    let by_id: HashMap<&str, &HubMessage> = active_messages
        .iter()
        .map(|m| (m.message_id.as_str(), *m))
        .collect();

    match format {
        ExportFormat::Markdown => render_markdown_bounded(
            &title,
            &exported_at_iso,
            &participants,
            &active_messages,
            &by_id,
            &participant_names,
            safe_filename,
            content_disposition,
            limit,
        ),
        ExportFormat::Json => render_json_bounded(
            kind,
            &title,
            &exported_at_iso,
            &participants,
            &active_messages,
            &by_id,
            &participant_names,
            safe_filename,
            content_disposition,
            limit,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn render_markdown_bounded(
    title: &str,
    exported_at_iso: &str,
    participants: &[ExportParticipant],
    active_messages: &[&HubMessage],
    by_id: &HashMap<&str, &HubMessage>,
    participant_names: &HashMap<&str, String>,
    safe_filename: String,
    content_disposition: String,
    max_bytes: usize,
) -> ExportRenderResult {
    const FOOTER_RESERVE: usize = 160;
    let mut out = String::new();
    out.push_str("# ");
    out.push_str(title);
    out.push_str("\n\nExported: ");
    out.push_str(exported_at_iso);
    if !participants.is_empty() {
        out.push_str("\nParticipants: ");
        for (idx, p) in participants.iter().enumerate() {
            if idx > 0 {
                out.push_str(", ");
            }
            out.push_str(&p.name);
        }
    }

    if active_messages.is_empty() {
        out.push_str("\n\n---\n\n_No messages_\n");
        let byte_len = out.len();
        return ExportRenderResult {
            body: out,
            content_type: ExportFormat::Markdown.content_type(),
            content_disposition,
            safe_filename,
            truncated: false,
            omitted_message_count: 0,
            byte_len,
        };
    }

    let mut truncated = false;
    let mut omitted = 0usize;

    for (idx, raw_msg) in active_messages.iter().enumerate() {
        let msg = build_export_message(raw_msg, by_id, participant_names);
        let mut chunk = String::new();
        chunk.push_str("\n\n---\n\n### ");
        chunk.push_str(&msg.sender);
        if let Some(ref ts) = msg.timestamp {
            chunk.push_str(" · ");
            chunk.push_str(ts);
        }
        if let Some(ref q) = msg.quote {
            chunk.push_str("\n\n> ");
            chunk.push_str(q);
        }
        if !msg.text.trim().is_empty() {
            chunk.push_str("\n\n");
            chunk.push_str(&close_unclosed_fence(&msg.text));
        }
        if !msg.attachments.is_empty() {
            chunk.push_str("\n\n**Attachments**\n");
            for att in &msg.attachments {
                chunk.push_str("- ");
                if att.kind == "image" {
                    chunk.push_str("[Image: ");
                    chunk.push_str(&att.name);
                    chunk.push(']');
                } else {
                    chunk.push_str("[Attachment: ");
                    chunk.push_str(&att.name);
                    chunk.push(']');
                }
                chunk.push('\n');
            }
        }

        let budget_for_content = max_bytes.saturating_sub(FOOTER_RESERVE);
        if out.len() + chunk.len() <= budget_for_content {
            out.push_str(&chunk);
        } else {
            truncated = true;
            // If we haven't emitted ANY message yet (e.g. a single giant message),
            // cleanly slice its chunk on a UTF-8 boundary so the export still carries
            // readable content within the hard cap.
            if idx == 0 && budget_for_content > out.len() + 32 {
                let rem = budget_for_content - out.len() - 16;
                let partial = truncate_utf8_boundary(&chunk, rem);
                out.push_str(&close_unclosed_fence(partial));
                out.push_str("\n... [truncated]");
                omitted = active_messages.len().saturating_sub(1);
            } else {
                omitted = active_messages.len() - idx;
            }
            break;
        }
    }

    if truncated {
        let notice = format!(
            "\n\n---\n\n> [Export truncated at 2 MiB UTF-8 limit; {} message(s) omitted]\n",
            omitted
        );
        if out.len() + notice.len() <= max_bytes {
            out.push_str(&notice);
        }
    } else {
        out.push('\n');
    }

    // Final hard safety invariant: NEVER exceed max_bytes.
    if out.len() > max_bytes {
        let clipped = truncate_utf8_boundary(&out, max_bytes).to_string();
        out = clipped;
        truncated = true;
    }

    let byte_len = out.len();
    ExportRenderResult {
        body: out,
        content_type: ExportFormat::Markdown.content_type(),
        content_disposition,
        safe_filename,
        truncated,
        omitted_message_count: omitted,
        byte_len,
    }
}

#[allow(clippy::too_many_arguments)]
fn render_json_bounded(
    kind: &str,
    title: &str,
    exported_at_iso: &str,
    participants: &[ExportParticipant],
    active_messages: &[&HubMessage],
    by_id: &HashMap<&str, &HubMessage>,
    participant_names: &HashMap<&str, String>,
    safe_filename: String,
    content_disposition: String,
    max_bytes: usize,
) -> ExportRenderResult {
    // Build JSON incrementally so huge conversations never allocate unbounded strings.
    let participants_json = serde_json::to_string(participants).unwrap_or_else(|_| "[]".into());
    let title_json = serde_json::to_string(title).unwrap_or_else(|_| "\"Conversation\"".into());
    let exported_at_json = serde_json::to_string(exported_at_iso).unwrap_or_else(|_| "\"\"".into());
    let kind_json = serde_json::to_string(kind).unwrap_or_else(|_| "\"room\"".into());

    // Reserve enough space for the closing metadata trailer (`truncated`, `truncatedReason`, `omittedMessageCount`).
    const TRAILER_RESERVE: usize = 160;
    let prefix = format!(
        "{{\"schemaVersion\":{},\"kind\":{},\"title\":{},\"exportedAt\":{},\"participants\":{},\"messages\":[",
        EXPORT_SCHEMA_VERSION, kind_json, title_json, exported_at_json, participants_json
    );

    let mut out = String::with_capacity(prefix.len().min(max_bytes) + 4096);
    out.push_str(&prefix);

    let content_cap = max_bytes.saturating_sub(TRAILER_RESERVE);
    let mut emitted_count = 0usize;
    let mut truncated = false;
    let mut omitted = 0usize;

    for (idx, raw_msg) in active_messages.iter().enumerate() {
        let mut msg = build_export_message(raw_msg, by_id, participant_names);
        let sep_len = if emitted_count > 0 { 1 } else { 0 };
        let serialized = serde_json::to_string(&msg).unwrap_or_else(|_| "{}".into());

        if out.len() + sep_len + serialized.len() <= content_cap {
            if sep_len == 1 {
                out.push(',');
            }
            out.push_str(&serialized);
            emitted_count += 1;
        } else {
            truncated = true;
            // If even the first message exceeds the cap, cleanly shrink its `text` on a UTF-8
            // boundary so the JSON document remains 100% valid and parseable!
            if emitted_count == 0 && content_cap > out.len() + 128 {
                let remaining = content_cap - out.len();
                // Account for JSON escaping expansion (conservatively start at remaining / 2,
                // then refine if needed).
                let mut text_budget = remaining.saturating_sub(256).min(msg.text.len());
                loop {
                    let prefix_slice = truncate_utf8_boundary(&msg.text, text_budget);
                    msg.text = format!("{}... [truncated]", prefix_slice);
                    let candidate = serde_json::to_string(&msg).unwrap_or_else(|_| "{}".into());
                    if out.len() + candidate.len() <= content_cap {
                        out.push_str(&candidate);
                        emitted_count = 1;
                        break;
                    }
                    if text_budget == 0 {
                        break;
                    }
                    text_budget /= 2;
                }
                omitted = active_messages.len().saturating_sub(emitted_count);
            } else {
                omitted = active_messages.len() - idx;
            }
            break;
        }
    }

    if truncated {
        let trailer = format!(
            "],\"truncated\":true,\"truncatedReason\":\"max_export_bytes_2mib\",\"omittedMessageCount\":{}}}",
            omitted
        );
        out.push_str(&trailer);
    } else {
        out.push_str("],\"truncated\":false}");
    }

    let byte_len = out.len();
    ExportRenderResult {
        body: out,
        content_type: ExportFormat::Json.content_type(),
        content_disposition,
        safe_filename,
        truncated,
        omitted_message_count: omitted,
        byte_len,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{MessageAuditMeta, MessageVisibility};

    #[test]
    fn content_disposition_blocks_crlf_traversal_and_windows_reserved_names() {
        let (name1, hdr1) = build_safe_content_disposition(
            "../../etc/passwd\r\nX-Injected: evil\"name",
            ExportFormat::Markdown,
        );
        assert!(!hdr1.contains('\r') && !hdr1.contains('\n'));
        assert!(!name1.contains("..") && !name1.contains('/') && !name1.contains('\\'));
        assert!(name1.ends_with(".md"));

        let (name2, hdr2) = build_safe_content_disposition("CON", ExportFormat::Json);
        assert_eq!(name2, "_CON.json");
        assert!(hdr2.contains("filename=\"_CON.json\""));
    }

    #[test]
    fn json_export_truncates_validly_within_budget_and_strips_sensitive_data() {
        let conv = HubConversation {
            tenant_id: "t1".into(),
            account_id: "acc-1".into(),
            conversation_id: "conv-1".into(),
            kind: "dm".into(),
            surface: Some("chat".into()),
            title: "Audit Chat".into(),
            title_customized: true,
            primary_bot_route: None,
            direct_dm_canonical: false,
            config_version: 1,
            created_by: "u1".into(),
            created_at_ms: 1,
            updated_at_ms: 1,
            latest_seq: 2,
            pinned: None,
            group_mode: None,
            max_turns: None,
            coordinator_id: None,
            max_relay_hops: None,
            max_revisits_per_member: None,
            allow_relay_return: None,
            parent_conversation_id: None,
            parent_message_id: None,
            participants: vec![],
        };
        let huge_text = format!(
            "Secret sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890 path /root/.ssh/id_rsa data:image/png;base64,AAAA1234== {}",
            "汉".repeat(1200)
        );
        let msg = HubMessage {
            tenant_id: "t1".into(),
            message_id: "m1".into(),
            conversation_id: "conv-1".into(),
            seq: 1,
            thread_id: None,
            parent_message_id: None,
            reply_to_message_id: None,
            author_id: "u1".into(),
            author_kind: "human".into(),
            author_display_name: Some("Alice".into()),
            author_route: None,
            author_device_id: "dev-secret-99".into(),
            text: huge_text,
            version: 1,
            status: "active".into(),
            visibility: MessageVisibility::All,
            metadata: Some(serde_json::json!({"content_slot": "slot_secret_123"})),
            created_at_ms: 1_700_000_000_000,
            updated_at_ms: 1_700_000_000_000,
            deleted_at_ms: None,
            deleted_by: None,
            revisions: vec![],
            audit: MessageAuditMeta {
                created_event_id: "evt_1".into(),
                created_by: "u1".into(),
                created_device_id: "dev-secret-99".into(),
                idempotency_key: None,
                last_event_id: "evt_1".into(),
                content_sha256: "abc".into(),
                deleted_audit_reason: None,
            },
            external_ref: None,
            attachments: vec![],
            references: vec![],
        };

        let res = render_whitelisted_export(&conv, &[msg], ExportFormat::Json, 1_700_000_000_000, 2048);
        assert!(res.truncated);
        assert!(res.byte_len <= 2048);
        assert!(!res.body.contains("sk-ant-api03"));
        assert!(!res.body.contains("/root/.ssh/id_rsa"));
        assert!(!res.body.contains("slot_secret_123"));
        assert!(!res.body.contains("dev-secret-99"));
        assert!(!res.body.contains("data:image/png;base64"));
        let parsed: serde_json::Value = serde_json::from_str(&res.body).expect("truncated JSON must parse cleanly");
        assert_eq!(parsed["truncated"], true);
        assert_eq!(parsed["schemaVersion"], 2);
    }
}
