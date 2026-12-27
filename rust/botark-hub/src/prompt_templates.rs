//! Authoritative Rust Hub Prompt Template Library validation & domain logic (RHEA-698).
//!
//! Enforces strict parity with `src/shared/promptTemplates.ts`:
//! - Per-account cap of 200 templates (strict `(tenant_id, account_id)` isolation)
//! - Bounded title, description, body (16 KiB UTF-8, max 20 variables, no NUL),
//!   trigger (normalized lowercase, unique per account), category, and id
//! - Mandatory `assert_no_secrets` gate before persisting or broadcasting config events
//! - Plain-text draft insertion only (never auto-sent)

use crate::error::{HubError, HubResult};
use crate::security::assert_no_secrets;
use http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

pub const PROMPT_TEMPLATE_MAX_COUNT: usize = 200;
pub const PROMPT_TEMPLATE_TITLE_MAX: usize = 120;
pub const PROMPT_TEMPLATE_DESCRIPTION_MAX: usize = 500;
pub const PROMPT_TEMPLATE_BODY_MAX_BYTES: usize = 16 * 1024;
pub const PROMPT_TEMPLATE_MAX_VARIABLES: usize = 20;
pub const PROMPT_TEMPLATE_VARIABLE_NAME_MAX: usize = 64;
pub const PROMPT_TEMPLATE_TRIGGER_MAX: usize = 64;
pub const PROMPT_TEMPLATE_CATEGORY_MAX: usize = 60;
pub const PROMPT_TEMPLATE_ID_MAX: usize = 128;

const RESERVED_VARIABLES: &[&str] = &["date", "bot", "clipboard", "cursor"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HubPromptTemplate {
    pub tenant_id: String,
    pub account_id: String,
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub usage_count: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub built_in: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HubPromptTemplateView {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub pinned: bool,
    pub usage_count: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub built_in: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<&HubPromptTemplate> for HubPromptTemplateView {
    fn from(t: &HubPromptTemplate) -> Self {
        Self {
            id: t.id.clone(),
            title: t.title.clone(),
            description: t.description.clone(),
            body: t.body.clone(),
            trigger: t.trigger.clone(),
            category: t.category.clone(),
            pinned: t.pinned,
            usage_count: t.usage_count,
            built_in: t.built_in,
            created_at: t.created_at,
            updated_at: t.updated_at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedPromptDraft {
    pub title: String,
    pub description: Option<String>,
    pub body: String,
    pub trigger: Option<String>,
    pub category: Option<String>,
}

fn has_forbidden_control_or_bidi(s: &str) -> bool {
    s.chars().any(|c| {
        let code = c as u32;
        code <= 0x1f
            || code == 0x7f
            || code == 0x061c
            || code == 0x200e
            || code == 0x200f
            || (0x202a..=0x202e).contains(&code)
            || (0x2066..=0x2069).contains(&code)
    })
}

pub fn is_valid_prompt_template_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= PROMPT_TEMPLATE_ID_MAX
        && id.trim() == id
        && !has_forbidden_control_or_bidi(id)
}

pub fn normalize_prompt_trigger(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('/')
        .to_lowercase()
}

fn is_valid_trigger_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '-'
}

fn is_valid_variable_name(raw: &str) -> Option<String> {
    let name = raw.trim();
    if name.is_empty() || name.chars().count() > PROMPT_TEMPLATE_VARIABLE_NAME_MAX {
        return None;
    }
    let mut chars = name.chars();
    let first = chars.next()?;
    if !(first.is_alphanumeric() || first == '_') {
        return None;
    }
    if !chars.all(|c| c.is_alphanumeric() || matches!(c, '_' | ' ' | '.' | '-')) {
        return None;
    }
    Some(name.to_string())
}

/// Extracts unique user-fillable `{{variable}}` names matching `extractPromptTemplateVariables`.
pub fn extract_prompt_variables(body: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    let bytes = body.as_bytes();
    let mut pos = 0usize;
    while pos < bytes.len() {
        let Some(rel_open) = body[pos..].find("{{") else {
            break;
        };
        let open = pos + rel_open;
        if open > 0 && bytes[open - 1] == b'\\' {
            pos = open + 2;
            continue;
        }
        let after_open = open + 2;
        let Some(rel_close) = body[after_open..].find("}}") else {
            break;
        };
        let close = after_open + rel_close;
        let raw = &body[after_open..close];
        if raw.contains("{{") {
            pos = after_open;
            continue;
        }
        if let Some(name) = is_valid_variable_name(raw) {
            if !RESERVED_VARIABLES.contains(&name.as_str()) && seen.insert(name.clone()) {
                names.push(name);
            }
        }
        pos = close + 2;
    }
    names
}

/// Validates all fields of a prompt template draft and enforces `assert_no_secrets`.
pub fn validate_prompt_template_draft(obj: &Value) -> HubResult<ValidatedPromptDraft> {
    let Some(map) = obj.as_object() else {
        return Err(HubError::invalid_input("Prompt template payload must be a JSON object"));
    };

    let title = map
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if title.is_empty()
        || title.chars().count() > PROMPT_TEMPLATE_TITLE_MAX
        || has_forbidden_control_or_bidi(title)
    {
        return Err(HubError::invalid_input(format!(
            "Template title must be 1–{} characters without control characters",
            PROMPT_TEMPLATE_TITLE_MAX
        )));
    }

    let raw_body = map
        .get("body")
        .or_else(|| map.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if raw_body.trim().is_empty() {
        return Err(HubError::invalid_input("Prompt template body is required"));
    }
    if raw_body.contains('\0') || raw_body.len() > PROMPT_TEMPLATE_BODY_MAX_BYTES {
        return Err(HubError::invalid_input(format!(
            "Prompt template body must be at most {} bytes without NUL characters",
            PROMPT_TEMPLATE_BODY_MAX_BYTES
        )));
    }
    if extract_prompt_variables(raw_body).len() > PROMPT_TEMPLATE_MAX_VARIABLES {
        return Err(HubError::invalid_input(format!(
            "Prompt template supports at most {} variables",
            PROMPT_TEMPLATE_MAX_VARIABLES
        )));
    }

    let description = match map.get("description") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.chars().count() > PROMPT_TEMPLATE_DESCRIPTION_MAX
                || has_forbidden_control_or_bidi(trimmed)
            {
                return Err(HubError::invalid_input(format!(
                    "Template description must be at most {} characters without control characters",
                    PROMPT_TEMPLATE_DESCRIPTION_MAX
                )));
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(_) => return Err(HubError::invalid_input("Template description must be a string")),
    };

    let trigger = match map.get("trigger") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let norm = normalize_prompt_trigger(s);
            if norm.is_empty() {
                None
            } else if norm.chars().count() > PROMPT_TEMPLATE_TRIGGER_MAX
                || !norm.chars().all(is_valid_trigger_char)
            {
                return Err(HubError::invalid_input(format!(
                    "Template trigger must be 1–{} letters, numbers, hyphens, or underscores",
                    PROMPT_TEMPLATE_TRIGGER_MAX
                )));
            } else {
                Some(norm)
            }
        }
        Some(_) => return Err(HubError::invalid_input("Template trigger must be a string")),
    };

    let category = match map.get("category") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.chars().count() > PROMPT_TEMPLATE_CATEGORY_MAX
                || has_forbidden_control_or_bidi(trimmed)
            {
                return Err(HubError::invalid_input(format!(
                    "Template category must be at most {} characters without control characters",
                    PROMPT_TEMPLATE_CATEGORY_MAX
                )));
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(_) => return Err(HubError::invalid_input("Template category must be a string")),
    };

    // Mandatory secret-isolation gate on EVERY text field before persistence or config broadcast!
    let secret_meta = json!({
        "title": title,
        "description": description,
        "trigger": trigger,
        "category": category
    });
    assert_no_secrets(raw_body, Some(&secret_meta))?;

    Ok(ValidatedPromptDraft {
        title: title.to_string(),
        description,
        body: raw_body.to_string(),
        trigger,
        category,
    })
}

pub fn enforce_template_count_limit(current_account_count: usize) -> HubResult<()> {
    if current_account_count >= PROMPT_TEMPLATE_MAX_COUNT {
        return Err(HubError::with_details(
            "PROMPT_TEMPLATE_LIMIT_EXCEEDED",
            format!("Maximum of {} prompt templates per account reached", PROMPT_TEMPLATE_MAX_COUNT),
            StatusCode::BAD_REQUEST,
            json!({ "maxCount": PROMPT_TEMPLATE_MAX_COUNT }),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_secrets_in_body_and_metadata() {
        let secret_body = json!({
            "title": "API helper",
            "body": "Use sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890 to call Claude"
        });
        let err = validate_prompt_template_draft(&secret_body).unwrap_err();
        assert_eq!(err.code, "SECRET_REJECTED");
        assert_eq!(err.status, StatusCode::UNPROCESSABLE_ENTITY);

        let secret_title = json!({
            "title": "AIzaSyD12345678901234567890123456789012",
            "body": "Summarize this document"
        });
        let err2 = validate_prompt_template_draft(&secret_title).unwrap_err();
        assert_eq!(err2.code, "SECRET_REJECTED");
    }

    #[test]
    fn enforces_body_size_and_variable_bounds() {
        let huge = "a".repeat(PROMPT_TEMPLATE_BODY_MAX_BYTES + 1);
        let err = validate_prompt_template_draft(&json!({
            "title": "Huge",
            "body": huge
        }))
        .unwrap_err();
        assert_eq!(err.code, "INVALID_INPUT");

        let many_vars = (0..=PROMPT_TEMPLATE_MAX_VARIABLES)
            .map(|i| format!("{{{{var_{}}}}}", i))
            .collect::<Vec<_>>()
            .join(" ");
        let err_vars = validate_prompt_template_draft(&json!({
            "title": "Too many vars",
            "body": many_vars
        }))
        .unwrap_err();
        assert_eq!(err_vars.code, "INVALID_INPUT");
    }

    #[test]
    fn normalizes_trigger_and_allows_valid_draft() {
        let ok = validate_prompt_template_draft(&json!({
            "title": "代码审查",
            "trigger": " /Review_PR ",
            "category": "开发",
            "description": "审查 PR 风险",
            "body": "Today is {{date}}. Review {{file}}.\n{{cursor}}"
        }))
        .unwrap();
        assert_eq!(ok.trigger.as_deref(), Some("review_pr"));
        assert_eq!(extract_prompt_variables(&ok.body), vec!["file"]);
    }
}
