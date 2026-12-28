//! Security primitives strictly aligned with TS `security.ts`, `secretGuard.ts`,
//! `httpServer.ts`, and `cloudConnectorVault.ts`:
//! - Strict loopback bind guard (`127.0.0.1`, `::1`, `localhost`)
//! - RFC 6750 URL query token prohibition
//! - 64-wide sliding window replay bitmap (`verify_and_advance_replay_window`)
//! - Durable 60s clock-skew + nonce anti-replay guard (`ReplayGuard`)
//! - Sliding-window rate limiter & login failure tracker
//! - Local-first secret isolation guard (`assert_no_secrets`, `redact_secrets_in_text`)
//! - Strict CORS origin allowlist (never `*` or `null`)
//! - SSRF IP & endpoint URL classifier

use crate::crypto::{hmac_sha256_bytes, safe_equal_str, sha256_hex};
use crate::error::{HubError, HubResult};
use crate::models::{PersistedNonceEntry, ReplayWindowState};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64_URL;
use base64::Engine;
use http::{header, HeaderMap, StatusCode};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::OnceLock;
use url::Url;

pub const REPLAY_WINDOW_WIDTH: u64 = 64;
pub const DEFAULT_HTTP_REPLAY_SKEW_MS: i64 = 60_000;
pub const CORS_ALLOWED_METHODS: &str = "GET, POST, PATCH, DELETE, OPTIONS";
pub const CORS_ALLOWED_HEADERS: &str =
    "Content-Type, Authorization, X-Hub-Timestamp, X-Hub-Nonce, Idempotency-Key, X-Client-Version, X-Hub-Ws-Ticket, X-Hub-Client-Seq, X-Hub-Capabilities, X-Hub-Csrf-Token, X-Hub-Account-Id, X-Hub-Device-Id";
pub const CORS_EXPOSED_HEADERS: &str =
    "Content-Disposition, X-Export-Truncated, X-Export-Limit-Bytes, X-Hub-Capabilities";

pub const MAX_CLIENT_CAPABILITY_TOKENS: usize = 32;
pub const MAX_CLIENT_CAPABILITY_TOKEN_LEN: usize = 64;

/// Parses optional `X-Hub-Capabilities` header into a bounded, deduplicated list of safe
/// lowercase ASCII capability tokens. Advisory feature discovery ONLY — NEVER authorization.
pub fn parse_client_capabilities_header(raw: Option<&str>) -> Vec<String> {
    let Some(header_val) = raw else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for piece in header_val.split(',') {
        if out.len() >= MAX_CLIENT_CAPABILITY_TOKENS {
            break;
        }
        let tok = piece.trim().to_ascii_lowercase();
        if tok.is_empty() || tok.len() > MAX_CLIENT_CAPABILITY_TOKEN_LEN {
            continue;
        }
        if !tok
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.' | b'/'))
        {
            continue;
        }
        if !out.iter().any(|existing| existing == &tok) {
            out.push(tok);
        }
    }
    out
}

const FORBIDDEN_URL_TOKEN_PARAMS: &[&str] = &[
    "token",
    "access_token",
    "auth",
    "bearer",
    "secret",
    "api_key",
    "ticket",
    "ws_ticket",
];

pub fn is_loopback_host(host: &str) -> bool {
    let clean = host.trim().to_ascii_lowercase();
    matches!(clean.as_str(), "127.0.0.1" | "::1" | "[::1]" | "localhost")
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, clap::ValueEnum)]
pub enum BindPolicy {
    #[default]
    Loopback,
    TailscaleLocalhost,
    All,
}

impl BindPolicy {
    pub fn allows(self, ip: IpAddr) -> bool {
        if self == Self::All || ip.is_loopback() {
            return true;
        }
        self == Self::TailscaleLocalhost && match ip {
            IpAddr::V4(v4) => matches!(v4.octets(), [100, 64..=127, _, _]),
            IpAddr::V6(v6) => v6.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
        }
    }

    // Return the exact authority host to bind. Restricted modes never resolve DNS.
    pub fn bind_host(self, host: &str) -> HubResult<String> {
        if host.eq_ignore_ascii_case("localhost") {
            return Ok("127.0.0.1".into());
        }
        let ip = host.parse::<IpAddr>().ok().or_else(|| {
            host.strip_prefix('[')?.strip_suffix(']')?.parse::<Ipv6Addr>().ok().map(IpAddr::V6)
        });
        match ip {
            Some(ip) if self.allows(ip) => Ok(match ip {
                IpAddr::V4(v4) => v4.to_string(),
                IpAddr::V6(v6) => format!("[{v6}]"),
            }),
            None if self == Self::All => Ok(host.to_owned()),
            _ => Err(HubError::new(
                "TLS_REQUIRED",
                "Refusing host outside configured Hub bind policy",
                StatusCode::INTERNAL_SERVER_ERROR,
            )),
        }
    }
}

pub fn assert_safe_bind_policy(host: &str, allow_non_loopback: bool) -> HubResult<()> {
    let policy = if allow_non_loopback { BindPolicy::All } else { BindPolicy::Loopback };
    policy.bind_host(host).map(|_| ())
}

pub fn assert_no_url_query_token(query: Option<&str>) -> HubResult<()> {
    let Some(q) = query else {
        return Ok(());
    };
    for (key, _) in url::form_urlencoded::parse(q.as_bytes()) {
        let lower = key.to_ascii_lowercase();
        if FORBIDDEN_URL_TOKEN_PARAMS.contains(&lower.as_str()) {
            return Err(HubError::new(
                "URL_TOKEN_FORBIDDEN",
                format!(
                    "Credentials in URL query parameter \"?{}=\" are forbidden; use Authorization header",
                    key
                ),
                StatusCode::UNAUTHORIZED,
            ));
        }
    }
    Ok(())
}

pub fn resolve_allowed_cors_origin(
    raw_origin: Option<&str>,
    explicit_allowed: &[String],
) -> Option<String> {
    let trimmed = raw_origin?.trim();
    if trimmed.is_empty() || trimmed == "null" || trimmed == "*" {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    let origin_str = parsed.origin().ascii_serialization();
    if origin_str != trimmed {
        return None;
    }
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }

    for candidate in explicit_allowed {
        let clean = candidate.trim().trim_end_matches('/');
        if clean.is_empty() || clean == "*" || clean == "null" {
            continue;
        }
        if let Ok(norm) = Url::parse(clean) {
            if norm.origin().ascii_serialization() == clean
                && norm.origin().ascii_serialization() == origin_str
            {
                return Some(origin_str);
            }
        }
    }

    None
}

// ---------------------------------------------------------------------------
// 64-Wide Sliding Window Replay Bitmap (RFC 6479)
// ---------------------------------------------------------------------------

pub fn create_initial_replay_window() -> ReplayWindowState {
    ReplayWindowState {
        highest_seq: 0,
        window_bitmap_hex: "0".to_string(),
    }
}

pub fn verify_and_advance_replay_window(
    state: &ReplayWindowState,
    incoming_seq: u64,
) -> HubResult<ReplayWindowState> {
    if incoming_seq < 1 {
        return Err(HubError::new(
            "REPLAY_DETECTED",
            "clientSeq must be a positive safe integer",
            StatusCode::UNAUTHORIZED,
        ));
    }

    let mut highest = state.highest_seq;
    let hex_str = state.window_bitmap_hex.trim();
    let mut bitmap: u64 = if hex_str.is_empty() {
        0
    } else {
        u64::from_str_radix(hex_str, 16).unwrap_or(0)
    };

    if incoming_seq > highest {
        let shift = incoming_seq - highest;
        bitmap = if shift >= REPLAY_WINDOW_WIDTH {
            1u64
        } else {
            (bitmap << shift) | 1u64
        };
        highest = incoming_seq;
        return Ok(ReplayWindowState {
            highest_seq: highest,
            window_bitmap_hex: format!("{:x}", bitmap),
        });
    }

    let diff = highest - incoming_seq;
    if diff >= REPLAY_WINDOW_WIDTH {
        return Err(HubError::new(
            "REPLAY_DETECTED",
            "clientSeq is outside 64-wide replay window",
            StatusCode::UNAUTHORIZED,
        ));
    }
    let bit = 1u64 << diff;
    if (bitmap & bit) != 0 {
        return Err(HubError::new(
            "REPLAY_DETECTED",
            "Duplicate clientSeq rejected by replay bitmap",
            StatusCode::UNAUTHORIZED,
        ));
    }
    bitmap |= bit;
    Ok(ReplayWindowState {
        highest_seq: highest,
        window_bitmap_hex: format!("{:x}", bitmap),
    })
}

// ---------------------------------------------------------------------------
// Durable Anti-Replay Nonce Guard (60s window default)
// ---------------------------------------------------------------------------

fn nonce_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._:-]{8,128}$").expect("valid nonce regex"))
}

#[derive(Debug, Clone)]
pub struct ReplayGuard {
    pub max_clock_skew_ms: i64,
    pub max_entries: usize,
    seen: HashMap<String, i64>,
    order: VecDeque<String>,
}

impl ReplayGuard {
    pub fn new(max_clock_skew_ms: i64, max_entries: usize, initial: &[PersistedNonceEntry]) -> Self {
        let mut seen = HashMap::with_capacity(initial.len());
        let mut order = VecDeque::with_capacity(initial.len());
        for entry in initial {
            if !seen.contains_key(&entry.key) {
                order.push_back(entry.key.clone());
            }
            seen.insert(entry.key.clone(), entry.expires_at_ms);
        }
        Self {
            max_clock_skew_ms,
            max_entries: max_entries.max(64),
            seen,
            order,
        }
    }

    fn prune(&mut self, now_ms: i64) {
        self.seen.retain(|_, exp| *exp > now_ms);
        while self.order.len() > self.seen.len() * 2 {
            if let Some(front) = self.order.pop_front() {
                if self.seen.contains_key(&front) {
                    self.order.push_back(front);
                    break;
                }
            } else {
                break;
            }
        }
        while self.seen.len() > self.max_entries {
            if let Some(oldest) = self.order.pop_front() {
                self.seen.remove(&oldest);
            } else {
                break;
            }
        }
    }

    pub fn verify_and_consume(
        &mut self,
        scope_key: &str,
        timestamp_ms: i64,
        nonce: &str,
        now_ms: i64,
    ) -> HubResult<()> {
        if !nonce_regex().is_match(nonce) {
            return Err(HubError::new(
                "REPLAY_DETECTED",
                "Invalid or missing anti-replay nonce",
                StatusCode::UNAUTHORIZED,
            ));
        }
        if (now_ms - timestamp_ms).abs() > self.max_clock_skew_ms {
            return Err(HubError::new(
                "REPLAY_DETECTED",
                "Request timestamp is outside allowed replay window",
                StatusCode::UNAUTHORIZED,
            ));
        }
        self.prune(now_ms);
        let composite = format!("{}::{}", scope_key, nonce);
        if self.seen.contains_key(&composite) {
            return Err(HubError::new(
                "REPLAY_DETECTED",
                "Duplicate request nonce rejected (replay detected)",
                StatusCode::UNAUTHORIZED,
            ));
        }
        let exp = now_ms + self.max_clock_skew_ms * 2;
        self.seen.insert(composite.clone(), exp);
        self.order.push_back(composite);
        Ok(())
    }

    pub fn export_entries(&mut self, now_ms: i64) -> Vec<PersistedNonceEntry> {
        self.prune(now_ms);
        self.seen
            .iter()
            .map(|(k, v)| PersistedNonceEntry {
                key: k.clone(),
                expires_at_ms: *v,
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Sliding-Window Rate Limiter & Login Failure Tracker
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct RateLimiter {
    max_requests: usize,
    window_ms: i64,
    buckets: HashMap<String, Vec<i64>>,
}

impl RateLimiter {
    pub fn new(max_requests: usize, window_ms: i64) -> Self {
        Self {
            max_requests: max_requests.max(1),
            window_ms: window_ms.max(1),
            buckets: HashMap::new(),
        }
    }

    pub fn consume(&mut self, key: &str, now_ms: i64) -> HubResult<()> {
        let cutoff = now_ms - self.window_ms;
        let entry = self.buckets.entry(key.to_string()).or_default();
        entry.retain(|&ts| ts > cutoff);
        if entry.len() >= self.max_requests {
            let retry_after_ms = (entry[0] + self.window_ms - now_ms).max(1);
            return Err(HubError::with_details(
                "RATE_LIMITED",
                "Too many requests; rate limit exceeded",
                StatusCode::TOO_MANY_REQUESTS,
                json!({
                    "retryAfterMs": retry_after_ms,
                    "limit": self.max_requests,
                    "windowMs": self.window_ms
                }),
            ));
        }
        entry.push(now_ms);
        Ok(())
    }
}

/// Sliding-window rate limiter enforcing both request count and weighted unit count
/// (e.g., `POST /api/hub/v1/messages/references/resolve`: 60 req/60s and 600 refs/60s).
#[derive(Debug, Clone)]
pub struct WeightedRateLimiter {
    max_requests: usize,
    max_weight: usize,
    window_ms: i64,
    buckets: HashMap<String, Vec<(i64, usize)>>,
}

impl WeightedRateLimiter {
    pub fn new(max_requests: usize, max_weight: usize, window_ms: i64) -> Self {
        Self {
            max_requests: max_requests.max(1),
            max_weight: max_weight.max(1),
            window_ms: window_ms.max(1),
            buckets: HashMap::new(),
        }
    }

    pub fn consume(&mut self, key: &str, weight: usize, now_ms: i64) -> HubResult<()> {
        let cutoff = now_ms - self.window_ms;
        let entry = self.buckets.entry(key.to_string()).or_default();
        entry.retain(|&(ts, _)| ts > cutoff);
        let used_weight: usize = entry.iter().map(|&(_, w)| w).sum();
        if entry.len() >= self.max_requests || used_weight.saturating_add(weight) > self.max_weight
        {
            let retry_after_ms = entry
                .first()
                .map(|&(oldest, _)| (oldest + self.window_ms - now_ms).max(1))
                .unwrap_or(self.window_ms);
            return Err(HubError::with_details(
                "RATE_LIMITED",
                "Too many requests; rate limit exceeded",
                StatusCode::TOO_MANY_REQUESTS,
                json!({
                    "retryAfterMs": retry_after_ms,
                    "limit": self.max_requests,
                    "maxWeight": self.max_weight,
                    "windowMs": self.window_ms
                }),
            ));
        }
        entry.push((now_ms, weight));
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct LoginFailureTracker {
    max_attempts: usize,
    window_ms: i64,
    failures: HashMap<String, Vec<i64>>,
}

impl LoginFailureTracker {
    pub fn new(max_attempts: usize, window_ms: i64) -> Self {
        Self {
            max_attempts: max_attempts.max(1),
            window_ms: window_ms.max(1),
            failures: HashMap::new(),
        }
    }

    pub fn assert_not_blocked(&mut self, key: &str, now_ms: i64) -> HubResult<()> {
        let cutoff = now_ms - self.window_ms;
        if let Some(list) = self.failures.get_mut(key) {
            list.retain(|&ts| ts > cutoff);
            if list.len() >= self.max_attempts {
                let retry_after_ms = (list[0] + self.window_ms - now_ms).max(1);
                return Err(HubError::with_details(
                    "RATE_LIMITED",
                    "Too many failed login attempts; try again later",
                    StatusCode::TOO_MANY_REQUESTS,
                    json!({
                        "retryAfterMs": retry_after_ms,
                        "limit": self.max_attempts,
                        "windowMs": self.window_ms
                    }),
                ));
            }
            if list.is_empty() {
                self.failures.remove(key);
            }
        }
        Ok(())
    }

    pub fn record_failure(&mut self, key: &str, now_ms: i64) {
        let cutoff = now_ms - self.window_ms;
        let list = self.failures.entry(key.to_string()).or_default();
        list.retain(|&ts| ts > cutoff);
        list.push(now_ms);
    }

    pub fn clear(&mut self, key: &str) {
        self.failures.remove(key);
    }
}

// ---------------------------------------------------------------------------
// Secret Isolation Guard (matches `secretGuard.ts` + `delegationGuard.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, serde::Serialize)]
pub struct SecretFinding {
    pub rule: String,
    pub location: String,
}

struct SecretPattern {
    rule: &'static str,
    regex: Regex,
}

fn forbidden_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:internal\.|cookie|set-cookie|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|vault[_-]?blob|session[_-]?cookie|sapisid|psid)",
        )
        .expect("valid forbidden key regex")
    })
}

fn secret_text_patterns() -> &'static [SecretPattern] {
    static PATS: OnceLock<Vec<SecretPattern>> = OnceLock::new();
    PATS.get_or_init(|| {
        vec![
            SecretPattern {
                rule: "standard-webhook-secret",
                regex: Regex::new(r"\bwhsec_[A-Za-z0-9+/=_-]{12,}").unwrap(),
            },
            SecretPattern {
                rule: "electron-partition",
                regex: Regex::new(r"\bpersist:[a-zA-Z0-9._:-]{2,}").unwrap(),
            },
            SecretPattern {
                rule: "pem-private-key",
                regex: Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----").unwrap(),
            },
            SecretPattern {
                rule: "openai-style-key",
                regex: Regex::new(r"\bsk-[A-Za-z0-9_-]{16,}\b").unwrap(),
            },
            SecretPattern {
                rule: "google-api-key",
                regex: Regex::new(r"\bAIza[0-9A-Za-z_-]{20,}\b").unwrap(),
            },
            SecretPattern {
                rule: "aws-access-key",
                regex: Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap(),
            },
            SecretPattern {
                rule: "github-token",
                regex: Regex::new(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b").unwrap(),
            },
            SecretPattern {
                rule: "slack-token",
                regex: Regex::new(r"\bxox[baprs]-[A-Za-z0-9-]{12,}\b").unwrap(),
            },
            SecretPattern {
                rule: "bearer-header",
                regex: Regex::new(r"(?i)\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/-]{12,}")
                    .unwrap(),
            },
            SecretPattern {
                rule: "google-auth-cookie",
                regex: Regex::new(r"\b(?:SAPISID|__Secure-1PSID|__Secure-3PSID|SIDCC|OSID)=[^\s;]{8,}")
                    .unwrap(),
            },
            SecretPattern {
                rule: "vault-internal-ref",
                regex: Regex::new(r"\binternal\.[a-zA-Z0-9._:-]{3,}\b").unwrap(),
            },
        ]
    })
}

fn delegation_redact_patterns() -> &'static [Regex] {
    static PATS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATS.get_or_init(|| {
        vec![
            Regex::new(r"\beyJ[A-Za-z0-9+/=_-]{6,}(?:\.[A-Za-z0-9_-]+){0,2}\b").unwrap(),
            Regex::new(r"(?i)\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}").unwrap(),
            Regex::new(
                r"\b(?:sk|pk|rk|ak|xai|xox[baprs]|ghp|gho|ghu|ghs|ghr|github_pat|glpat|hf|AIza)[-_][A-Za-z0-9_-]{8,}\b",
            )
            .unwrap(),
            Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap(),
            Regex::new(
                r#"(?i)\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|cookie|__Secure-1PSID|OSID)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&}\]]+)"#,
            )
            .unwrap(),
            Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----").unwrap(),
        ]
    })
}

pub fn scan_text_for_secrets(text: &str, location: &str) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    for pat in secret_text_patterns() {
        if pat.regex.is_match(text) {
            findings.push(SecretFinding {
                rule: pat.rule.to_string(),
                location: location.to_string(),
            });
        }
    }
    findings
}

pub fn scan_value_for_secrets(value: &Value, path: &str, depth: usize) -> Vec<SecretFinding> {
    if depth > 6 {
        return Vec::new();
    }
    match value {
        Value::String(s) => scan_text_for_secrets(s, path),
        Value::Array(arr) => {
            let mut out = Vec::new();
            for (i, item) in arr.iter().enumerate() {
                out.extend(scan_value_for_secrets(item, &format!("{}[{}]", path, i), depth + 1));
            }
            out
        }
        Value::Object(map) => {
            let mut out = Vec::new();
            for (k, v) in map {
                let next_path = format!("{}.{}", path, k);
                if forbidden_key_re().is_match(k) {
                    out.push(SecretFinding {
                        rule: "forbidden-secret-key".to_string(),
                        location: next_path,
                    });
                    continue;
                }
                out.extend(scan_value_for_secrets(v, &next_path, depth + 1));
            }
            out
        }
        _ => Vec::new(),
    }
}

pub fn assert_no_secrets(text: &str, metadata: Option<&Value>) -> HubResult<()> {
    let mut findings = scan_text_for_secrets(text, "text");
    if let Some(m) = metadata {
        findings.extend(scan_value_for_secrets(m, "metadata", 0));
    }
    if !findings.is_empty() {
        let summary: Vec<String> = findings
            .iter()
            .map(|f| format!("{}@{}", f.rule, f.location))
            .collect();
        return Err(HubError::with_details(
            "SECRET_REJECTED",
            format!(
                "Blocked secret material from entering Hub sync log ({})",
                summary.join(", ")
            ),
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({ "findings": findings }),
        ));
    }
    Ok(())
}

pub fn assert_no_auth_payload_secrets(body: &Value, allow_refresh_token_key: bool) -> HubResult<()> {
    let Some(obj) = body.as_object() else {
        return Ok(());
    };
    let mut findings = Vec::new();
    for (k, v) in obj {
        if allow_refresh_token_key && k == "refreshToken" {
            if let Some(s) = v.as_str() {
                findings.extend(scan_text_for_secrets(s, "body.refreshToken"));
            }
            continue;
        }
        let next_path = format!("body.{}", k);
        if forbidden_key_re().is_match(k) {
            findings.push(SecretFinding {
                rule: "forbidden-secret-key".to_string(),
                location: next_path,
            });
            continue;
        }
        findings.extend(scan_value_for_secrets(v, &next_path, 1));
    }
    if !findings.is_empty() {
        let summary: Vec<String> = findings
            .iter()
            .map(|f| format!("{}@{}", f.rule, f.location))
            .collect();
        return Err(HubError::with_details(
            "SECRET_REJECTED",
            format!(
                "Blocked secret material from entering Hub auth endpoint ({})",
                summary.join(", ")
            ),
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({ "findings": findings }),
        ));
    }
    Ok(())
}

pub fn redact_secrets_in_text(raw: &str) -> (String, usize) {
    let mut text = raw.to_string();
    let mut count = 0usize;
    for re in delegation_redact_patterns() {
        let matches: usize = re
            .find_iter(&text)
            .filter(|m| !m.as_str().contains("[REDACTED]"))
            .count();
        if matches > 0 {
            count += matches;
            text = re.replace_all(&text, "[REDACTED]").into_owned();
        }
    }
    (text, count)
}

// ---------------------------------------------------------------------------
// SSRF & Endpoint URL Validation (matches `cloudConnectorVault.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IpClass {
    Public,
    Loopback,
    Blocked,
}

fn classify_ipv4(ip: Ipv4Addr) -> IpClass {
    let [a, b, c, _d] = ip.octets();
    if a == 127 {
        return IpClass::Loopback;
    }
    if a == 0
        || a == 10
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (b == 18 || b == 19))
        || a >= 224
    {
        return IpClass::Blocked;
    }
    IpClass::Public
}

fn classify_ipv6(ip: Ipv6Addr) -> IpClass {
    let segs = ip.segments();
    if segs == [0; 8] {
        return IpClass::Blocked;
    }
    if ip.is_loopback() {
        return IpClass::Loopback;
    }
    // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::0:0/96), NAT64 well-known (64:ff9b::/96)
    let is_v4_mapped = segs[0..5] == [0, 0, 0, 0, 0] && segs[5] == 0xffff;
    let is_v4_compat = segs[0..6] == [0, 0, 0, 0, 0, 0];
    let is_nat64 = segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0];
    if is_v4_mapped || is_v4_compat || is_nat64 {
        let embedded = Ipv4Addr::new(
            ((segs[6] >> 8) & 0xff) as u8,
            (segs[6] & 0xff) as u8,
            ((segs[7] >> 8) & 0xff) as u8,
            (segs[7] & 0xff) as u8,
        );
        return classify_ipv4(embedded);
    }
    if (segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001)
        || segs[0] == 0x2002
        || (segs[0] == 0x0100 && segs[1..4] == [0, 0, 0])
        || (segs[0] & 0xffc0) == 0xfe80
        || (segs[0] & 0xffc0) == 0xfec0
        || (segs[0] & 0xfe00) == 0xfc00
        || (segs[0] & 0xff00) == 0xff00
    {
        return IpClass::Blocked;
    }
    IpClass::Public
}

pub fn classify_ip_address(raw: &str) -> IpClass {
    let clean = raw
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split('%')
        .next()
        .unwrap_or("");
    match clean.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => classify_ipv4(v4),
        Ok(IpAddr::V6(v6)) => classify_ipv6(v6),
        Err(_) => IpClass::Blocked,
    }
}

fn is_blocked_special_hostname(host: &str) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    let lower = lower.trim_end_matches('.');
    lower.is_empty()
        || matches!(
            lower,
            "metadata"
                | "metadata.goog"
                | "metadata.google.internal"
                | "instance-data"
                | "instance-data.ec2.internal"
        )
        || lower.ends_with(".internal")
        || lower.ends_with(".local")
        || lower.ends_with(".localhost")
}

pub fn validate_connector_endpoint_url(
    raw_url: &str,
    allow_loopback: bool,
    label: &str,
) -> HubResult<String> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| {
        HubError::new(
            "UNSAFE_ENDPOINT",
            format!("{} must be a valid URL", label),
            StatusCode::BAD_REQUEST,
        )
    })?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(HubError::new(
            "UNSAFE_ENDPOINT",
            format!(
                "{} must not contain credentials, query parameters, or fragments",
                label
            ),
            StatusCode::BAD_REQUEST,
        ));
    }
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err(HubError::new(
            "UNSAFE_ENDPOINT",
            format!("{} must use HTTPS", label),
            StatusCode::BAD_REQUEST,
        ));
    }
    let host_raw = parsed.host_str().unwrap_or("").trim().to_ascii_lowercase();
    let host = host_raw.trim_start_matches('[').trim_end_matches(']').trim_end_matches('.');
    if host.is_empty() {
        return Err(HubError::new(
            "UNSAFE_ENDPOINT",
            format!("{} must have a valid hostname", label),
            StatusCode::BAD_REQUEST,
        ));
    }

    if host == "localhost" {
        if !allow_loopback {
            return Err(HubError::new(
                "UNSAFE_ENDPOINT",
                format!(
                    "{} must not target loopback host (loopback endpoints are disabled)",
                    label
                ),
                StatusCode::BAD_REQUEST,
            ));
        }
        return Ok(parsed.as_str().trim_end_matches('/').to_string());
    }

    if is_blocked_special_hostname(host) {
        return Err(HubError::new(
            "UNSAFE_ENDPOINT",
            format!(
                "{} must not target cloud metadata or internal hostnames",
                label
            ),
            StatusCode::BAD_REQUEST,
        ));
    }

    if host.parse::<IpAddr>().is_ok() {
        match classify_ip_address(host) {
            IpClass::Blocked => {
                return Err(HubError::new(
                    "UNSAFE_ENDPOINT",
                    format!(
                        "{} must not target private, link-local, CGNAT, ULA, or metadata IP addresses",
                        label
                    ),
                    StatusCode::BAD_REQUEST,
                ));
            }
            IpClass::Loopback => {
                if !allow_loopback || (host != "127.0.0.1" && host != "::1") {
                    return Err(HubError::new(
                        "UNSAFE_ENDPOINT",
                        format!("{} must not target loopback IP addresses", label),
                        StatusCode::BAD_REQUEST,
                    ));
                }
                return Ok(parsed.as_str().trim_end_matches('/').to_string());
            }
            IpClass::Public => {}
        }
    }

    if parsed.scheme() != "https" {
        return Err(HubError::new(
            "UNSAFE_ENDPOINT",
            format!(
                "{} requires HTTPS (plaintext HTTP is prohibited for non-loopback endpoints)",
                label
            ),
            StatusCode::BAD_REQUEST,
        ));
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

/// Pre-request DNS resolution SSRF / DNS-rebinding guard (`RHEA-665`).
/// Resolves non-IP hostnames via Tokio DNS lookup and rejects any private,
/// loopback (unless `allow_loopback`), CGNAT, link-local, ULA, or cloud metadata IP.
pub async fn assert_safe_outbound_endpoint_dns(
    raw_url: &str,
    allow_loopback: bool,
    label: &str,
) -> HubResult<()> {
    let normalized = validate_connector_endpoint_url(raw_url, allow_loopback, label)?;
    let parsed = Url::parse(&normalized).map_err(|_| {
        HubError::new(
            "UNSAFE_ENDPOINT",
            format!("{} must be a valid URL", label),
            StatusCode::BAD_REQUEST,
        )
    })?;
    let host_raw = parsed.host_str().unwrap_or("").trim().to_ascii_lowercase();
    let host = host_raw
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');

    if host.parse::<IpAddr>().is_ok() {
        return Ok(());
    }
    if host == "localhost" {
        if !allow_loopback {
            return Err(HubError::new(
                "UNSAFE_ENDPOINT",
                format!("{} must not resolve to loopback host", label),
                StatusCode::BAD_REQUEST,
            ));
        }
        return Ok(());
    }

    let port = parsed.port_or_known_default().unwrap_or(443);
    let addrs = tokio::net::lookup_host((host, port)).await.map_err(|_| {
        HubError::new(
            "UPSTREAM_UNAVAILABLE",
            format!("Failed to resolve hostname for {}", label),
            StatusCode::BAD_GATEWAY,
        )
    })?;

    let mut saw_any = false;
    for sa in addrs {
        saw_any = true;
        match classify_ip_address(&sa.ip().to_string()) {
            IpClass::Public => {}
            IpClass::Loopback => {
                if !allow_loopback {
                    return Err(HubError::new(
                        "UNSAFE_ENDPOINT",
                        format!("{} resolved to loopback IP (DNS rebinding blocked)", label),
                        StatusCode::BAD_REQUEST,
                    ));
                }
            }
            IpClass::Blocked => {
                return Err(HubError::new(
                    "UNSAFE_ENDPOINT",
                    format!(
                        "{} resolved to private, link-local, ULA, or cloud metadata IP (DNS rebinding blocked)",
                        label
                    ),
                    StatusCode::BAD_REQUEST,
                ));
            }
        }
    }
    if !saw_any {
        return Err(HubError::new(
            "UNSAFE_ENDPOINT",
            format!("{} hostname resolved to no valid addresses", label),
            StatusCode::BAD_REQUEST,
        ));
    }
    Ok(())
}

/// Hard zero-upload guard for local browser cookies, Electron partitions (`persist:*`),
/// OSID / `__Secure-1PSID`, PKCE refresh tokens, Noise private keys, and local CLI credentials
/// (`RHEA-668`). Fails closed with `403 LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN`.
pub fn assert_no_local_credential_upload(payload: &Value) -> HubResult<()> {
    static FORBIDDEN_VALUE_RE: OnceLock<Regex> = OnceLock::new();
    let value_re = FORBIDDEN_VALUE_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:__Secure-1PSID|__Secure-3PSID|OSID=|persist:[a-z0-9_-]+|session_cookie=|refresh_token=)",
        )
        .expect("valid local credential value regex")
    });
    const FORBIDDEN_KEYS: &[&str] = &[
        "cookie",
        "cookies",
        "storageState",
        "electronPartition",
        "localCliCredentials",
        "refreshToken",
        "notary",
        "noisePrivateKey",
        "osid",
        "__Secure-1PSID",
    ];

    fn visit(node: &Value, depth: usize, value_re: &Regex) -> HubResult<()> {
        if depth > 8 {
            return Ok(());
        }
        match node {
            Value::Null | Value::Bool(_) | Value::Number(_) => Ok(()),
            Value::String(s) => {
                if value_re.is_match(s) {
                    return Err(HubError::with_details(
                        "LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN",
                        "Blocked upload of local cookies/browser partition/session credentials to Hub (cookies must stay strictly on local desktop / Mac mini node)",
                        StatusCode::FORBIDDEN,
                        json!({ "errorCode": "LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN" }),
                    ));
                }
                Ok(())
            }
            Value::Array(arr) => {
                for item in arr {
                    visit(item, depth + 1, value_re)?;
                }
                Ok(())
            }
            Value::Object(map) => {
                for (k, v) in map {
                    let is_empty = v.is_null() || v.as_str().is_some_and(|s| s.is_empty());
                    if !is_empty
                        && FORBIDDEN_KEYS
                            .iter()
                            .any(|fk| fk.eq_ignore_ascii_case(k))
                    {
                        return Err(HubError::with_details(
                            "LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN",
                            format!(
                                "Blocked upload of forbidden local credential field \"{}\" to Hub",
                                k
                            ),
                            StatusCode::FORBIDDEN,
                            json!({
                                "errorCode": "LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN",
                                "field": k
                            }),
                        ));
                    }
                    visit(v, depth + 1, value_re)?;
                }
                Ok(())
            }
        }
    }

    visit(payload, 0, value_re)
}

/// Strict minimal-metadata guard for Bot directory registration/metadata & execution node status
/// uploads (`RHEA-745` / `RHEA-750`).
/// Enforces:
/// 1. `assert_no_local_credential_upload` (cookies, Electron partitions, OSID, Noise keys, etc.)
/// 2. Zero secret/credential/private-history/unauthorized-directory fields
/// 3. `assert_no_secrets` across all string values
pub fn assert_directory_minimal_metadata(payload: &Value) -> HubResult<()> {
    assert_no_local_credential_upload(payload)?;

    const FORBIDDEN_METADATA_KEYS: &[&str] = &[
        "apiKey",
        "api_key",
        "secret",
        "secrets",
        "password",
        "accessToken",
        "access_token",
        "authorization",
        "privateKey",
        "private_key",
        "sessionToken",
        "session_token",
        "rawPrivateHistory",
        "privateChatHistory",
        "fullChatHistory",
        "dmHistory",
        "unauthorizedDirectory",
        "unauthorizedBots",
        "localDirectoryDump",
    ];

    fn visit_keys(node: &Value, depth: usize) -> HubResult<()> {
        if depth > 8 {
            return Ok(());
        }
        match node {
            Value::Array(arr) => {
                for item in arr {
                    visit_keys(item, depth + 1)?;
                }
                Ok(())
            }
            Value::Object(map) => {
                for (k, v) in map {
                    let is_empty = v.is_null()
                        || v.as_str().is_some_and(|s| s.is_empty())
                        || v.as_array().is_some_and(|a| a.is_empty());
                    if !is_empty
                        && FORBIDDEN_METADATA_KEYS
                            .iter()
                            .any(|fk| fk.eq_ignore_ascii_case(k))
                    {
                        return Err(HubError::with_details(
                            "LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN",
                            format!(
                                "Blocked upload of forbidden metadata/history/credential field \"{}\" to Hub directory",
                                k
                            ),
                            StatusCode::FORBIDDEN,
                            json!({
                                "errorCode": "LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN",
                                "field": k
                            }),
                        ));
                    }
                    visit_keys(v, depth + 1)?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    visit_keys(payload, 0)?;
    assert_no_secrets("", Some(payload)).map_err(|err| HubError {
        code: "SECRET_REJECTED".to_string(),
        message: err.message,
        status: StatusCode::FORBIDDEN,
        details: err.details,
    })?;
    Ok(())
}

pub fn is_valid_entity_id(value: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._:-]{1,128}$").unwrap());
    re.is_match(value)
}

pub fn is_valid_idempotency_key(value: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._:/-]{1,160}$").unwrap());
    re.is_match(value)
}

pub fn is_valid_username(value: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{2,31}$").unwrap());
    re.is_match(value)
}

pub fn is_valid_connector_id(value: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9_-]{1,128}$").unwrap());
    re.is_match(value)
}

// ---------------------------------------------------------------------------
// RHEA-708 / RHEA-710: Web HttpOnly Cookie Refresh, Single-Header Loopback TLS,
// RFC 9110 Host/Origin Canonicalization, Fetch Metadata & Signed CSRF
// ---------------------------------------------------------------------------

pub const REFRESH_COOKIE_PATH: &str = "/api/hub/v1/auth/refresh";
pub const REFRESH_COOKIE_MAX_AGE_SECS: i64 = 604_800;
pub const MAX_COOKIE_HEADER_BYTES: usize = 8192;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffectiveScheme {
    Http,
    Https,
}

impl EffectiveScheme {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Https => "https",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedScheme {
    pub scheme: EffectiveScheme,
    pub untrusted_proxy_peer: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyHeaderError {
    InvalidForwardedProto,
}

/// Pure, fail-closed transport scheme resolver (`RHEA-708` v1 §2.1):
/// - Trusts `X-Forwarded-Proto` ONLY when `trust_proxy && peer_ip.to_canonical().is_loopback()`.
/// - Rejects duplicate headers, comma/semicolon-joined lists, internal whitespace, or any value
///   other than case-insensitive `"http"` / `"https"` with `InvalidForwardedProto`.
/// - Never trusts `Forwarded`, `X-Forwarded-Ssl`, `Front-End-Https`, or `X-Url-Scheme`.
pub fn resolve_effective_scheme(
    headers: &HeaderMap,
    peer_ip: IpAddr,
    trust_proxy: bool,
    direct_tls: bool,
) -> Result<ResolvedScheme, ProxyHeaderError> {
    if direct_tls {
        return Ok(ResolvedScheme {
            scheme: EffectiveScheme::Https,
            untrusted_proxy_peer: false,
        });
    }
    let peer_is_loopback = peer_ip.to_canonical().is_loopback();
    let has_xfp = headers.contains_key("x-forwarded-proto");
    if !trust_proxy || !peer_is_loopback {
        return Ok(ResolvedScheme {
            scheme: EffectiveScheme::Http,
            untrusted_proxy_peer: !peer_is_loopback && has_xfp,
        });
    }

    let mut values = headers.get_all("x-forwarded-proto").iter();
    let Some(first) = values.next() else {
        return Ok(ResolvedScheme {
            scheme: EffectiveScheme::Http,
            untrusted_proxy_peer: false,
        });
    };
    if values.next().is_some() {
        return Err(ProxyHeaderError::InvalidForwardedProto);
    }
    let raw = first
        .to_str()
        .map_err(|_| ProxyHeaderError::InvalidForwardedProto)?;
    if raw.contains(',') || raw.contains(';') || raw.contains('\r') || raw.contains('\n') {
        return Err(ProxyHeaderError::InvalidForwardedProto);
    }
    let trimmed = raw.trim_matches(|c| c == ' ' || c == '\t');
    if trimmed.is_empty() || trimmed.bytes().any(|b| b.is_ascii_whitespace()) {
        return Err(ProxyHeaderError::InvalidForwardedProto);
    }
    if trimmed.eq_ignore_ascii_case("https") {
        Ok(ResolvedScheme {
            scheme: EffectiveScheme::Https,
            untrusted_proxy_peer: false,
        })
    } else if trimmed.eq_ignore_ascii_case("http") {
        Ok(ResolvedScheme {
            scheme: EffectiveScheme::Http,
            untrusted_proxy_peer: false,
        })
    } else {
        Err(ProxyHeaderError::InvalidForwardedProto)
    }
}

/// RFC 9110 authority canonicalization:
/// - Lowercases ASCII hostnames, preserves IPv6 bracketed literals (`[::1]`), strips default
///   ports (`https:443`, `http:80`), rejects userinfo (`@`), invalid ports (`0` / `>65535`),
///   whitespace, and path/query/fragment delimiters.
/// Returns `(canonical_origin, effective_port)`.
pub fn canonicalize_authority(scheme: EffectiveScheme, raw_authority: &str) -> Option<(String, u16)> {
    let trimmed = raw_authority.trim_matches(|c| c == ' ' || c == '\t');
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.bytes().any(|b| {
        b.is_ascii_whitespace()
            || b.is_ascii_control()
            || matches!(b, b'@' | b'/' | b'?' | b'#' | b'\\')
    }) {
        return None;
    }

    if let Some(rest) = trimmed.strip_prefix('[') {
        let close = rest.find(']')?;
        let ipv6_inner = &rest[..close];
        if ipv6_inner.contains('%') || ipv6_inner.parse::<Ipv6Addr>().is_err() {
            return None;
        }
        let after = &rest[close + 1..];
        if !after.is_empty() {
            let port_str = after.strip_prefix(':')?;
            if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let p: u16 = port_str.parse().ok()?;
            if p == 0 {
                return None;
            }
        }
    } else if let Some((host_part, port_str)) = trimmed.rsplit_once(':') {
        if host_part.is_empty() || host_part.contains(':') {
            return None;
        }
        if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let p: u16 = port_str.parse().ok()?;
        if p == 0 {
            return None;
        }
    }

    let candidate = format!("{}://{}", scheme.as_str(), trimmed);
    let parsed = Url::parse(&candidate).ok()?;
    if parsed.scheme() != scheme.as_str()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || parsed.host_str().is_none()
    {
        return None;
    }
    let effective_port = parsed.port_or_known_default()?;
    if effective_port == 0 {
        return None;
    }
    Some((parsed.origin().ascii_serialization(), effective_port))
}

/// Parses and RFC-9110-canonicalizes an `Origin` header into `(scheme, canonical_origin, effective_port)`.
pub fn canonicalize_origin_header(raw_origin: &str) -> Option<(EffectiveScheme, String, u16)> {
    let trimmed = raw_origin.trim();
    if trimmed.is_empty() || trimmed == "null" || trimmed == "*" {
        return None;
    }
    let (scheme_str, authority) = trimmed.split_once("://")?;
    let scheme = if scheme_str.eq_ignore_ascii_case("https") {
        EffectiveScheme::Https
    } else if scheme_str.eq_ignore_ascii_case("http") {
        EffectiveScheme::Http
    } else {
        return None;
    };
    let (canonical_origin, port) = canonicalize_authority(scheme, authority)?;
    Some((scheme, canonical_origin, port))
}

/// Validates a single RFC 9110 `Host` header (rejecting missing or duplicate `Host` headers)
/// and returns its canonical origin string and effective port under `scheme`.
pub fn validate_single_host_header(
    headers: &HeaderMap,
    scheme: EffectiveScheme,
) -> HubResult<(String, u16)> {
    let mut values = headers.get_all(header::HOST).iter();
    let Some(first) = values.next() else {
        return Err(HubError::invalid_input("Host header is required"));
    };
    if values.next().is_some() {
        return Err(HubError::invalid_input("Duplicate Host headers are forbidden"));
    }
    let raw = first
        .to_str()
        .map_err(|_| HubError::invalid_input("Invalid Host header"))?;
    canonicalize_authority(scheme, raw)
        .ok_or_else(|| HubError::invalid_input("Invalid Host header authority"))
}

/// Validates single-header Fetch Metadata `Sec-Fetch-Site: same-origin` (fail-closed).
pub fn validate_sec_fetch_site_same_origin(headers: &HeaderMap) -> HubResult<()> {
    let mut values = headers.get_all("sec-fetch-site").iter();
    let Some(first) = values.next() else {
        return Err(HubError::new(
            "FETCH_METADATA_REQUIRED",
            "Sec-Fetch-Site: same-origin header is required",
            StatusCode::FORBIDDEN,
        ));
    };
    if values.next().is_some() {
        return Err(HubError::new(
            "FETCH_METADATA_REQUIRED",
            "Duplicate Sec-Fetch-Site headers are forbidden",
            StatusCode::FORBIDDEN,
        ));
    }
    let val = first
        .to_str()
        .map_err(|_| {
            HubError::new(
                "CROSS_SITE_FORBIDDEN",
                "Invalid Sec-Fetch-Site header",
                StatusCode::FORBIDDEN,
            )
        })?
        .trim();
    if val != "same-origin" {
        return Err(HubError::new(
            "CROSS_SITE_FORBIDDEN",
            "Cross-site or non-same-origin Fetch Metadata rejected",
            StatusCode::FORBIDDEN,
        ));
    }
    Ok(())
}

/// Returns true iff `name` is any BotArk refresh cookie name (HTTPS `__Secure-` or HTTP loopback).
pub fn is_botark_refresh_cookie_name(name: &str) -> bool {
    name.starts_with("botark_rt_") || name.starts_with("__Secure-botark_rt_")
}

pub fn hub_cookie_hash8(hub_id: &str) -> String {
    sha256_hex(&format!("botark-cookie-name-v1|{}", hub_id))[..8].to_string()
}

pub fn origin_cookie_hash6(canonical_origin: &str) -> String {
    sha256_hex(&format!("botark-cookie-origin-v1|{}", canonical_origin))[..6].to_string()
}

/// Computes the deterministic host-only Refresh Cookie name for the current transport mode:
/// - HTTPS: `__Secure-botark_rt_<hubHash8>_<originHash6>`
/// - HTTP loopback: `botark_rt_<hubHash8>_p<listenPort>`
pub fn expected_refresh_cookie_name(
    hub_id: &str,
    canonical_origin: &str,
    scheme: EffectiveScheme,
    listen_port: u16,
) -> String {
    let h8 = hub_cookie_hash8(hub_id);
    match scheme {
        EffectiveScheme::Https => {
            let o6 = origin_cookie_hash6(canonical_origin);
            format!("__Secure-botark_rt_{}_{}", h8, o6)
        }
        EffectiveScheme::Http => format!("botark_rt_{}_p{}", h8, listen_port),
    }
}

/// Returns `0` in HTTPS mode (origin binds external port) or `listen_port` in HTTP loopback mode.
pub fn listen_port_for_cookie_mac(scheme: EffectiveScheme, listen_port: u16) -> u16 {
    match scheme {
        EffectiveScheme::Https => 0,
        EffectiveScheme::Http => listen_port,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn compute_refresh_cookie_mac22(
    cookie_bind_key: &[u8; 32],
    cookie_name: &str,
    hub_id: &str,
    canonical_origin: &str,
    scheme: EffectiveScheme,
    listen_port: u16,
    account_id: &str,
    device_id: &str,
    raw_refresh_token: &str,
) -> HubResult<String> {
    let port_or_0 = listen_port_for_cookie_mac(scheme, listen_port);
    let rt_hash = sha256_hex(raw_refresh_token);
    let msg = format!(
        "botark-rt-cookie-v1|{}|{}|{}|{}|{}|{}|{}|{}",
        cookie_name,
        hub_id,
        canonical_origin,
        scheme.as_str(),
        port_or_0,
        account_id,
        device_id,
        rt_hash
    );
    let digest = hmac_sha256_bytes(cookie_bind_key, msg.as_bytes())?;
    Ok(BASE64_URL.encode(&digest[0..16]))
}

#[allow(clippy::too_many_arguments)]
pub fn format_refresh_cookie_value(
    cookie_bind_key: &[u8; 32],
    cookie_name: &str,
    hub_id: &str,
    canonical_origin: &str,
    scheme: EffectiveScheme,
    listen_port: u16,
    account_id: &str,
    device_id: &str,
    raw_refresh_token: &str,
) -> HubResult<String> {
    let mac22 = compute_refresh_cookie_mac22(
        cookie_bind_key,
        cookie_name,
        hub_id,
        canonical_origin,
        scheme,
        listen_port,
        account_id,
        device_id,
        raw_refresh_token,
    )?;
    Ok(format!("rt1.{}.{}", mac22, raw_refresh_token))
}

#[allow(clippy::too_many_arguments)]
pub fn verify_and_extract_refresh_cookie_value(
    raw_cookie_value: &str,
    cookie_bind_key: &[u8; 32],
    cookie_name: &str,
    hub_id: &str,
    canonical_origin: &str,
    scheme: EffectiveScheme,
    listen_port: u16,
    account_id: &str,
    device_id: &str,
) -> Option<String> {
    let mut parts = raw_cookie_value.split('.');
    let version = parts.next()?;
    let mac22 = parts.next()?;
    let raw_rt = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if version != "rt1" || mac22.len() != 22 || !raw_rt.starts_with("hubref_") || raw_rt.len() < 20
    {
        return None;
    }
    let expected_mac22 = compute_refresh_cookie_mac22(
        cookie_bind_key,
        cookie_name,
        hub_id,
        canonical_origin,
        scheme,
        listen_port,
        account_id,
        device_id,
        raw_rt,
    )
    .ok()?;
    if !safe_equal_str(mac22, &expected_mac22) {
        return None;
    }
    Some(raw_rt.to_string())
}

/// Builds a host-only `Set-Cookie` header (NO `Domain`, strict `Path=/api/hub/v1/auth/refresh`,
/// `HttpOnly`, `SameSite=Strict`, `Secure` iff HTTPS).
pub fn build_set_refresh_cookie_header(
    cookie_name: &str,
    cookie_value: &str,
    scheme: EffectiveScheme,
) -> String {
    match scheme {
        EffectiveScheme::Https => format!(
            "{}={}; HttpOnly; Secure; SameSite=Strict; Path={}; Max-Age={}",
            cookie_name, cookie_value, REFRESH_COOKIE_PATH, REFRESH_COOKIE_MAX_AGE_SECS
        ),
        EffectiveScheme::Http => format!(
            "{}={}; HttpOnly; SameSite=Strict; Path={}; Max-Age={}",
            cookie_name, cookie_value, REFRESH_COOKIE_PATH, REFRESH_COOKIE_MAX_AGE_SECS
        ),
    }
}

/// Builds a matching `Max-Age=0` `Set-Cookie` header to clear the refresh cookie.
pub fn build_clear_refresh_cookie_header(cookie_name: &str, scheme: EffectiveScheme) -> String {
    match scheme {
        EffectiveScheme::Https => format!(
            "{}=; Path={}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict; Secure",
            cookie_name, REFRESH_COOKIE_PATH
        ),
        EffectiveScheme::Http => format!(
            "{}=; Path={}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict",
            cookie_name, REFRESH_COOKIE_PATH
        ),
    }
}

#[derive(Debug, Clone, Default)]
pub struct CookieScanResult {
    pub total_bytes: usize,
    pub matching_values: Vec<String>,
    pub has_any_botark_rt: bool,
    pub has_other_botark_rt: bool,
}

/// Scans all `Cookie` request headers, enforcing the 8192-byte framing ceiling and counting exact
/// occurrences of `expected_cookie_name` (to detect Cookie-Tossing duplicates) as well as foreign
/// `botark_rt_*` / `__Secure-botark_rt_*` cookies. Unrelated cookies are safely ignored.
pub fn scan_cookie_headers(
    headers: &HeaderMap,
    expected_cookie_name: Option<&str>,
) -> HubResult<CookieScanResult> {
    let mut total_bytes: usize = 0;
    let mut header_count: usize = 0;
    let mut result = CookieScanResult::default();

    for val in headers.get_all(header::COOKIE).iter() {
        let bytes = val.as_bytes();
        if header_count > 0 {
            total_bytes = total_bytes.saturating_add(2);
        }
        total_bytes = total_bytes.saturating_add(bytes.len());
        header_count += 1;
        if total_bytes > MAX_COOKIE_HEADER_BYTES {
            return Err(HubError::new(
                "REQUEST_HEADER_FIELDS_TOO_LARGE",
                "Cookie header exceeds 8192-byte limit",
                StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE,
            ));
        }
        let raw = val
            .to_str()
            .map_err(|_| HubError::invalid_input("Malformed non-ASCII Cookie header"))?;
        for pair in raw.split(';') {
            let trimmed = pair.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Some((name_raw, value_raw)) = trimmed.split_once('=') else {
                continue;
            };
            let name = name_raw.trim();
            let value = value_raw.trim();
            if is_botark_refresh_cookie_name(name) {
                result.has_any_botark_rt = true;
                if let Some(expected) = expected_cookie_name {
                    if name == expected {
                        result.matching_values.push(value.to_string());
                    } else {
                        result.has_other_botark_rt = true;
                    }
                } else {
                    result.has_other_botark_rt = true;
                }
            }
        }
    }

    result.total_bytes = total_bytes;
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
pub fn sign_web_csrf_token(
    csrf_key: &[u8; 32],
    hub_id: &str,
    tenant_id: &str,
    account_id: &str,
    device_id: &str,
    canonical_origin: &str,
    csrf_binding_id: &str,
    issued_at_ms: i64,
) -> HubResult<String> {
    let msg = format!(
        "botark-csrf-v1|{}|{}|{}|{}|{}|{}|{}",
        hub_id, tenant_id, account_id, device_id, canonical_origin, csrf_binding_id, issued_at_ms
    );
    let sig = hmac_sha256_bytes(csrf_key, msg.as_bytes())?;
    Ok(format!("csrf1.{}.{}", issued_at_ms, BASE64_URL.encode(sig)))
}

#[allow(clippy::too_many_arguments)]
pub fn verify_web_csrf_token(
    csrf_key: &[u8; 32],
    raw_token: &str,
    hub_id: &str,
    tenant_id: &str,
    account_id: &str,
    device_id: &str,
    canonical_origin: &str,
    csrf_binding_id: &str,
) -> bool {
    let trimmed = raw_token.trim();
    let mut parts = trimmed.split('.');
    let (Some(ver), Some(ts_str), Some(sig_str), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    if ver != "csrf1" || sig_str.is_empty() {
        return false;
    }
    let Ok(issued_at_ms) = ts_str.parse::<i64>() else {
        return false;
    };
    if issued_at_ms <= 0 {
        return false;
    }
    let Ok(expected) = sign_web_csrf_token(
        csrf_key,
        hub_id,
        tenant_id,
        account_id,
        device_id,
        canonical_origin,
        csrf_binding_id,
        issued_at_ms,
    ) else {
        return false;
    };
    safe_equal_str(trimmed, &expected)
}

/// Minimum format guard for refresh `Idempotency-Key` (`^[A-Za-z0-9_-]{22,128}$`).
/// Note: server regex is a minimum format gate only; true cryptographic entropy (>=128-bit CSPRNG)
/// is generated client-side via `crypto.getRandomValues`.
pub fn is_valid_refresh_idempotency_key(value: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9_-]{22,128}$").unwrap());
    re.is_match(value)
}

// ---------------------------------------------------------------------------
// RHEA-736: Canonical Message Permalink, Public Origin & Redirect Validators
// ---------------------------------------------------------------------------

pub const PERMALINK_FORBIDDEN_QUERY_KEYS: &[&str] = &[
    "token",
    "access_token",
    "accesstoken",
    "refresh_token",
    "refreshtoken",
    "bearer",
    "auth",
    "authorization",
    "cookie",
    "session",
    "session_id",
    "sig",
    "signature",
    "secret",
    "key",
    "api_key",
    "apikey",
    "password",
    "passwd",
    "text",
    "body",
    "content",
    "preview",
    "excerpt",
    "summary",
    "email",
    "phone",
];

fn has_ascii_control_chars(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7F)
}

fn is_loopback_origin_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    matches!(lower.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1")
}

/// Validates and canonicalizes `BOTARK_HUB_PUBLIC_ORIGIN` (RHEA-736 §4.1, fail-closed):
/// - Must be an absolute `scheme://host[:port]` with no userinfo, path (except optional single
///   trailing `/`), query, or fragment.
/// - Non-loopback hosts MUST use `https://`; loopback (`127.0.0.1`, `localhost`, `[::1]`) may use
///   `http://` or `https://`.
/// - Canonicalizes scheme/host to lowercase, strips trailing `/` and default port (`:443` / `:80`).
/// - When `allowed_origins` is non-empty, the canonicalized origin MUST match at least one entry.
pub fn normalize_and_validate_public_origin(
    raw: &str,
    allowed_origins: &[String],
) -> HubResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || has_ascii_control_chars(trimmed) {
        return Err(HubError::invalid_input(
            "BOTARK_HUB_PUBLIC_ORIGIN must be a valid absolute origin",
        ));
    }
    if trimmed.contains('?') || trimmed.contains('#') || trimmed.contains('\\') {
        return Err(HubError::invalid_input(
            "BOTARK_HUB_PUBLIC_ORIGIN must not contain query, fragment, or backslash",
        ));
    }
    let stripped = trimmed.strip_suffix('/').unwrap_or(trimmed);
    let Some((_, after_scheme)) = stripped.split_once("://") else {
        return Err(HubError::invalid_input(
            "BOTARK_HUB_PUBLIC_ORIGIN must include scheme://host",
        ));
    };
    if after_scheme.contains('/') || after_scheme.contains('@') {
        return Err(HubError::invalid_input(
            "BOTARK_HUB_PUBLIC_ORIGIN must not contain a path or userinfo",
        ));
    }

    let parsed = url::Url::parse(stripped).map_err(|_| {
        HubError::invalid_input("BOTARK_HUB_PUBLIC_ORIGIN is not a valid URL origin")
    })?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(HubError::invalid_input(
            "BOTARK_HUB_PUBLIC_ORIGIN must not contain userinfo",
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(HubError::invalid_input(
            "BOTARK_HUB_PUBLIC_ORIGIN must not contain query or fragment",
        ));
    }
    if parsed.path() != "/" && !parsed.path().is_empty() {
        return Err(HubError::invalid_input(
            "BOTARK_HUB_PUBLIC_ORIGIN must not contain a path",
        ));
    }
    let host = parsed.host_str().ok_or_else(|| {
        HubError::invalid_input("BOTARK_HUB_PUBLIC_ORIGIN must include a host")
    })?;
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback_origin_host(host) => {}
        _ => {
            return Err(HubError::invalid_input(
                "BOTARK_HUB_PUBLIC_ORIGIN must use https:// (http:// is allowed only for loopback)",
            ));
        }
    }

    let canonical = parsed.origin().ascii_serialization();
    if canonical == "null" || canonical.is_empty() {
        return Err(HubError::invalid_input(
            "BOTARK_HUB_PUBLIC_ORIGIN failed canonical origin serialization",
        ));
    }

    if !allowed_origins.is_empty() {
        let matched = allowed_origins.iter().any(|entry| {
            let clean = entry.trim().trim_end_matches('/');
            if clean.is_empty() || clean == "*" || clean == "null" {
                return false;
            }
            url::Url::parse(clean)
                .ok()
                .map(|u| u.origin().ascii_serialization())
                .unwrap_or_else(|| clean.to_ascii_lowercase())
                == canonical
        });
        if !matched {
            return Err(HubError::invalid_input(
                "BOTARK_HUB_PUBLIC_ORIGIN must match an entry in allowed_origins",
            ));
        }
    }

    Ok(canonical)
}

/// Validates a `conversationId`, `messageId`, or `attachmentId` per RHEA-736 §4.2:
/// `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` AND strictly rejects `..` and control chars.
pub fn is_valid_permalink_entity_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 128 || has_ascii_control_chars(value) {
        return false;
    }
    if value.contains("..") {
        return false;
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// Validates a `hubId` per RHEA-736 §4.2:
/// `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` AND strictly rejects `..` and control chars.
pub fn is_valid_permalink_hub_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 64 || has_ascii_control_chars(value) {
        return false;
    }
    if value.contains("..") {
        return false;
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Checks whether a raw HTTP request pathname is a valid canonical message permalink route:
/// `/c/<conversationId>/m/<messageId>` (allowing dotted IDs while rejecting traversal/encoding tricks).
pub fn is_valid_canonical_permalink_path(raw_pathname: &str) -> bool {
    if raw_pathname.is_empty()
        || raw_pathname.len() > 384
        || has_ascii_control_chars(raw_pathname)
        || raw_pathname.contains('\\')
        || raw_pathname.contains("..")
    {
        return false;
    }
    let lower = raw_pathname.to_ascii_lowercase();
    if lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%00")
        || lower.contains("%2e")
    {
        return false;
    }
    let parts: Vec<&str> = raw_pathname.split('/').collect();
    if parts.len() != 5 || !parts[0].is_empty() || parts[1] != "c" || parts[3] != "m" {
        return false;
    }
    let Ok(conv) = percent_encoding::percent_decode_str(parts[2]).decode_utf8() else {
        return false;
    };
    let Ok(msg) = percent_encoding::percent_decode_str(parts[4]).decode_utf8() else {
        return false;
    };
    is_valid_permalink_entity_id(&conv) && is_valid_permalink_entity_id(&msg)
}

/// Validates a full Canonical Permalink URL against RHEA-736 §4.2 & NEG-12:
/// - Valid https (or loopback http) origin, no userinfo, no fragment
/// - Canonical `/c/<conversationId>/m/<messageId>` path
/// - Only optional `hub=<hubId>` query key; forbids all secret/content query keys and secret values
pub fn validate_canonical_permalink_url(raw_url: &str) -> HubResult<()> {
    if raw_url.is_empty() || raw_url.len() > 512 || has_ascii_control_chars(raw_url) {
        return Err(HubError::invalid_input("Invalid permalink URL"));
    }
    if raw_url.contains('#') || raw_url.contains('\\') {
        return Err(HubError::invalid_input(
            "Permalink URL must not contain fragment or backslash",
        ));
    }
    let parsed = url::Url::parse(raw_url)
        .map_err(|_| HubError::invalid_input("Permalink URL is malformed"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(HubError::invalid_input(
            "Permalink URL must not contain userinfo",
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| HubError::invalid_input("Permalink URL missing host"))?;
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback_origin_host(host) => {}
        _ => {
            return Err(HubError::invalid_input(
                "Permalink URL must use https:// (or loopback http://)",
            ));
        }
    }
    if !is_valid_canonical_permalink_path(parsed.path()) {
        return Err(HubError::invalid_input(
            "Permalink URL path must match /c/<conversationId>/m/<messageId>",
        ));
    }
    let mut seen_hub = false;
    for (k, v) in parsed.query_pairs() {
        let lower_k = k.to_ascii_lowercase();
        if PERMALINK_FORBIDDEN_QUERY_KEYS.contains(&lower_k.as_str()) {
            return Err(HubError::invalid_input(
                "Permalink URL contains forbidden query parameter",
            ));
        }
        if k != "hub" || seen_hub || !is_valid_permalink_hub_id(&v) {
            return Err(HubError::invalid_input(
                "Permalink URL only permits a single valid hub query parameter",
            ));
        }
        seen_hub = true;
    }
    let decoded = percent_encoding::percent_decode_str(raw_url).decode_utf8_lossy();
    assert_no_secrets(raw_url, None)?;
    assert_no_secrets(&decoded, None)?;
    Ok(())
}

/// Builds a canonical message permalink from a pre-validated `publicOrigin`.
pub fn build_canonical_permalink(
    public_origin: &str,
    conversation_id: &str,
    message_id: &str,
    hub_id: Option<&str>,
) -> HubResult<String> {
    let origin = normalize_and_validate_public_origin(public_origin, &[])?;
    if !is_valid_permalink_entity_id(conversation_id)
        || !is_valid_permalink_entity_id(message_id)
    {
        return Err(HubError::invalid_input(
            "Invalid conversationId or messageId for permalink",
        ));
    }
    let url = match hub_id {
        Some(hid) => {
            if !is_valid_permalink_hub_id(hid) {
                return Err(HubError::invalid_input("Invalid hubId for permalink"));
            }
            format!("{}/c/{}/m/{}?hub={}", origin, conversation_id, message_id, hid)
        }
        None => format!("{}/c/{}/m/{}", origin, conversation_id, message_id),
    };
    validate_canonical_permalink_url(&url)?;
    Ok(url)
}

/// Strict post-login redirect whitelist (RHEA-736 §4.6 & NEG-11 Open Redirect defense).
/// Always returns `"/"` on any non-matching or suspicious input.
pub fn sanitize_post_login_redirect(raw: &str) -> String {
    if raw.is_empty() || raw.len() > 384 {
        return "/".to_string();
    }
    let decoded = percent_encoding::percent_decode_str(raw).decode_utf8_lossy();
    for candidate in [raw, decoded.as_ref()] {
        if has_ascii_control_chars(candidate)
            || candidate.contains('\\')
            || candidate.contains('@')
            || candidate.contains('#')
            || candidate.contains("//")
            || candidate.contains("..")
            || candidate.contains("/.")
        {
            return "/".to_string();
        }
        let lower = candidate.to_ascii_lowercase();
        for forbidden_scheme in ["http:", "https:", "javascript:", "data:", "vbscript:"] {
            if lower.contains(forbidden_scheme) {
                return "/".to_string();
            }
        }
    }
    if raw == "/" {
        return "/".to_string();
    }
    let (path, query_opt) = match raw.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (raw, None),
    };
    if !is_valid_canonical_permalink_path(path) {
        return "/".to_string();
    }
    if let Some(q) = query_opt {
        let Some(hub_val) = q.strip_prefix("hub=") else {
            return "/".to_string();
        };
        if hub_val.contains('&') || hub_val.contains('=') || !is_valid_permalink_hub_id(hub_val) {
            return "/".to_string();
        }
    }
    raw.to_string()
}

/// Validates that a resolved attachment `fetchPath` is strictly a relative authenticated
/// Hub attachment endpoint (no external host, no query token/sig, no fragment) per NEG-18.
pub fn is_valid_authenticated_attachment_fetch_path(path: &str) -> bool {
    if !path.starts_with("/api/hub/v1/conversations/")
        || path.contains('?')
        || path.contains('#')
        || path.contains("://")
        || path.contains('\\')
        || has_ascii_control_chars(path)
    {
        return false;
    }
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() != 8
        || !parts[0].is_empty()
        || parts[1] != "api"
        || parts[2] != "hub"
        || parts[3] != "v1"
        || parts[4] != "conversations"
        || parts[6] != "attachments"
    {
        return false;
    }
    is_valid_permalink_entity_id(parts[5]) && is_valid_permalink_entity_id(parts[7])
}
