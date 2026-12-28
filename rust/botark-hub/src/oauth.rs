//! Optional Google / GitHub OAuth 2.0 & OIDC Engine (RHEA-724 · Default Strictly Disabled).
//!
//! Enforces every user-locked security redline from RHEA-721 / RHEA-724:
//! - Fail-closed default off (`BOTARK_HUB_OAUTH_ENABLED=false` -> `404 OAUTH_DISABLED`).
//! - Authoritative `BOTARK_HUB_PUBLIC_ORIGIN` (HTTPS required for public deployments; NEVER
//!   constructs callback URIs from request `Host` / `X-Forwarded-Host` headers).
//! - Strict `clientKind` (`web | desktop | ios | android`) + `redirect_uri` whitelist
//!   (RFC 8252 `127.0.0.1:<port>/botark-oauth/callback` for Electron; `botark://auth/callback`
//!   for iOS/Android).
//! - High-entropy `state` + PKCE `S256` (encrypted at rest via `security-state.json`) + Google
//!   OIDC `nonce` + browser-binding cookie (`__Secure-botark_oauth_flow` / `botark_oauth_flow`).
//! - Upstream token exchange uses `Redirect::none()` + 10s timeout + `client_secret` + `code_verifier`.
//! - Single write-lock 5-step anti-takeover decision:
//!   1. Explicit link (`purpose == link`, fresh <= 5m re-auth, `409 IDENTITY_IN_USE` / `PROVIDER_ALREADY_LINKED`)
//!   2. Bound `(tenant_id, provider, subject)` login (active only; `403 USER_DISABLED` / `ACCOUNT_PENDING`)
//!   3. Email conflict wall across ALL users (`active` / `pending` / `disabled`) & `oauth_identities`
//!      -> `409 ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED` (STRICTLY no auto-claim, even with invite)
//!   4. Valid invite-code controlled registration (requires existing active admin; never bootstraps admin)
//!   5. Default deny unknown user -> `403 INVITATION_REQUIRED` (zero user/identity/session created).
//! - Unlink guard: requires fresh <= 5m re-auth & `(has_password + remaining_oauth >= 1)` else
//!   `409 LAST_LOGIN_METHOD`.
//! - Short-lived single-use `exchange_code` (Web 30s / App 60s) with client PKCE `S256` & full
//!   RHEA-710 `HttpOnly` Cookie dual-track compatibility.

use axum::http::{header, HeaderMap, StatusCode};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;
use url::Url;
use zeroize::Zeroizing;

use crate::crypto::{
    generate_uuid_v7, now_ms, random_base64url, random_hex, safe_equal_str, sha256_hex,
    verify_password_scrypt,
};
use crate::error::{HubError, HubResult};
use crate::hub_state::{CookieIssuedSession, CookieTransportSpec, HubEngine, HubInner, DEFAULT_TENANT_ID};
use crate::models::{
    CookieRefreshMode, HubUserRecord, HubUserView, IssuedDeviceCredentials, OAuthIdentityRecord,
    PersistedOAuthExchangeCode, PersistedOAuthFlow, PersistedOAuthLinkTicket, RegistrationPolicy,
};
use crate::security::{
    assert_no_secrets, build_set_refresh_cookie_header, format_refresh_cookie_value,
    is_loopback_host, is_valid_entity_id, is_valid_username, sign_web_csrf_token,
};

pub const OAUTH_FLOW_TTL_MS: i64 = 10 * 60 * 1000;
pub const OAUTH_LINK_TICKET_TTL_MS: i64 = 60 * 1000;
pub const OAUTH_WEB_EXCHANGE_TTL_MS: i64 = 30 * 1000;
pub const OAUTH_APP_EXCHANGE_TTL_MS: i64 = 60 * 1000;
pub const OAUTH_REAUTH_WINDOW_MS: i64 = 5 * 60 * 1000;
pub const OAUTH_UPSTREAM_TIMEOUT_SECS: u64 = 10;

pub const GOOGLE_DEFAULT_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const GOOGLE_DEFAULT_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const GOOGLE_DEFAULT_JWKS_URL: &str = "https://www.googleapis.com/oauth2/v3/certs";
pub const GOOGLE_DEFAULT_ISSUER: &str = "https://accounts.google.com";

pub const GITHUB_DEFAULT_AUTH_URL: &str = "https://github.com/login/oauth/authorize";
pub const GITHUB_DEFAULT_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
pub const GITHUB_DEFAULT_API_BASE_URL: &str = "https://api.github.com";

pub const FLOW_COOKIE_NAME_HTTPS: &str = "__Secure-botark_oauth_flow";
pub const FLOW_COOKIE_NAME_HTTP: &str = "botark_oauth_flow";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OAuthProvider {
    Google,
    Github,
}

impl OAuthProvider {
    pub fn parse(raw: &str) -> HubResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "google" => Ok(Self::Google),
            "github" => Ok(Self::Github),
            _ => Err(HubError::new(
                "OAUTH_DISABLED",
                "Unsupported OAuth provider",
                StatusCode::NOT_FOUND,
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::Github => "github",
        }
    }

    pub fn auth_method_str(self) -> &'static str {
        match self {
            Self::Google => "oauth_google",
            Self::Github => "oauth_github",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OAuthClientKind {
    Web,
    Desktop,
    Ios,
    Android,
}

impl OAuthClientKind {
    pub fn parse(raw: Option<&str>) -> HubResult<Self> {
        match raw.unwrap_or("web").trim().to_ascii_lowercase().as_str() {
            "" | "web" => Ok(Self::Web),
            "desktop" | "electron" => Ok(Self::Desktop),
            "ios" => Ok(Self::Ios),
            "android" => Ok(Self::Android),
            _ => Err(HubError::new(
                "OAUTH_REDIRECT_INVALID",
                "Unsupported clientKind (expected web | desktop | ios | android)",
                StatusCode::BAD_REQUEST,
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Desktop => "desktop",
            Self::Ios => "ios",
            Self::Android => "android",
        }
    }

    pub fn exchange_ttl_ms(self) -> i64 {
        match self {
            Self::Web => OAUTH_WEB_EXCHANGE_TTL_MS,
            Self::Desktop | Self::Ios | Self::Android => OAUTH_APP_EXCHANGE_TTL_MS,
        }
    }
}

#[derive(Debug, Clone)]
pub struct OAuthProviderConfig {
    pub enabled: bool,
    pub client_id: String,
    pub client_secret: Zeroizing<String>,
    pub auth_url: Option<String>,
    pub token_url: Option<String>,
    pub jwks_url: Option<String>,
    pub issuer: Option<String>,
    pub api_base_url: Option<String>,
}

impl Default for OAuthProviderConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            client_id: String::new(),
            client_secret: Zeroizing::new(String::new()),
            auth_url: None,
            token_url: None,
            jwks_url: None,
            issuer: None,
            api_base_url: None,
        }
    }
}

impl OAuthProviderConfig {
    pub fn is_ready(&self) -> bool {
        self.enabled
            && !self.client_id.trim().is_empty()
            && !self.client_secret.trim().is_empty()
    }
}

#[derive(Debug, Clone, Default)]
pub struct OAuthConfig {
    pub enabled: bool,
    pub public_origin: Option<String>,
    pub allow_loopback_http_origin: bool,
    pub google: OAuthProviderConfig,
    pub github: OAuthProviderConfig,
}

impl OAuthConfig {
    pub fn enabled_providers(&self) -> Vec<&'static str> {
        if !self.enabled {
            return Vec::new();
        }
        let Some(origin) = self.public_origin.as_deref() else {
            return Vec::new();
        };
        if validate_public_origin(origin, self.allow_loopback_http_origin).is_err() {
            return Vec::new();
        }
        let mut out = Vec::new();
        if self.google.is_ready() {
            out.push("google");
        }
        if self.github.is_ready() {
            out.push("github");
        }
        out
    }

    pub fn is_https_public_origin(&self) -> bool {
        self.public_origin
            .as_deref()
            .is_some_and(|o| o.starts_with("https://"))
    }

    pub fn provider_config(&self, provider: OAuthProvider) -> &OAuthProviderConfig {
        match provider {
            OAuthProvider::Google => &self.google,
            OAuthProvider::Github => &self.github,
        }
    }

    pub fn from_env_lookup<F>(lookup: F, allow_loopback_http_origin: bool) -> HubResult<Self>
    where
        F: Fn(&str) -> Option<String>,
    {
        let enabled = lookup("BOTARK_HUB_OAUTH_ENABLED").as_deref() == Some("true");
        let google_enabled = lookup("BOTARK_HUB_OAUTH_GOOGLE_ENABLED").as_deref() == Some("true");
        let github_enabled = lookup("BOTARK_HUB_OAUTH_GITHUB_ENABLED").as_deref() == Some("true");

        let public_origin = match lookup("BOTARK_HUB_PUBLIC_ORIGIN") {
            Some(raw) if !raw.trim().is_empty() => {
                let validated = validate_public_origin(&raw, allow_loopback_http_origin)?;
                Some(validated)
            }
            _ => None,
        };

        let google_secret = load_secret(
            lookup("BOTARK_HUB_OAUTH_GOOGLE_CLIENT_SECRET"),
            lookup("BOTARK_HUB_OAUTH_GOOGLE_CLIENT_SECRET_FILE"),
            "BOTARK_HUB_OAUTH_GOOGLE_CLIENT_SECRET",
        )?;
        let github_secret = load_secret(
            lookup("BOTARK_HUB_OAUTH_GITHUB_CLIENT_SECRET"),
            lookup("BOTARK_HUB_OAUTH_GITHUB_CLIENT_SECRET_FILE"),
            "BOTARK_HUB_OAUTH_GITHUB_CLIENT_SECRET",
        )?;

        let google = OAuthProviderConfig {
            enabled: google_enabled,
            client_id: lookup("BOTARK_HUB_OAUTH_GOOGLE_CLIENT_ID")
                .unwrap_or_default()
                .trim()
                .to_string(),
            client_secret: google_secret,
            auth_url: validate_loopback_override(
                lookup("BOTARK_HUB_OAUTH_GOOGLE_AUTH_URL"),
                "BOTARK_HUB_OAUTH_GOOGLE_AUTH_URL",
            )?,
            token_url: validate_loopback_override(
                lookup("BOTARK_HUB_OAUTH_GOOGLE_TOKEN_URL"),
                "BOTARK_HUB_OAUTH_GOOGLE_TOKEN_URL",
            )?,
            jwks_url: validate_loopback_override(
                lookup("BOTARK_HUB_OAUTH_GOOGLE_JWKS_URL"),
                "BOTARK_HUB_OAUTH_GOOGLE_JWKS_URL",
            )?,
            issuer: lookup("BOTARK_HUB_OAUTH_GOOGLE_ISSUER")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            api_base_url: None,
        };

        let github = OAuthProviderConfig {
            enabled: github_enabled,
            client_id: lookup("BOTARK_HUB_OAUTH_GITHUB_CLIENT_ID")
                .unwrap_or_default()
                .trim()
                .to_string(),
            client_secret: github_secret,
            auth_url: validate_loopback_override(
                lookup("BOTARK_HUB_OAUTH_GITHUB_AUTH_URL"),
                "BOTARK_HUB_OAUTH_GITHUB_AUTH_URL",
            )?,
            token_url: validate_loopback_override(
                lookup("BOTARK_HUB_OAUTH_GITHUB_TOKEN_URL"),
                "BOTARK_HUB_OAUTH_GITHUB_TOKEN_URL",
            )?,
            jwks_url: None,
            issuer: None,
            api_base_url: validate_loopback_override(
                lookup("BOTARK_HUB_OAUTH_GITHUB_API_BASE_URL"),
                "BOTARK_HUB_OAUTH_GITHUB_API_BASE_URL",
            )?,
        };

        if enabled && (google.enabled || github.enabled) && public_origin.is_none() {
            return Err(HubError::invalid_input(
                "BOTARK_HUB_PUBLIC_ORIGIN must be configured when OAuth is enabled",
            ));
        }

        Ok(Self {
            enabled,
            public_origin,
            allow_loopback_http_origin,
            google,
            github,
        })
    }
}

fn load_secret(
    direct: Option<String>,
    file_path: Option<String>,
    label: &str,
) -> HubResult<Zeroizing<String>> {
    if let Some(path_raw) = file_path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        let path = Path::new(&path_raw);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = std::fs::metadata(path).map_err(|e| {
                HubError::invalid_input(format!("Cannot stat {} file: {}", label, e))
            })?;
            let mode = meta.permissions().mode();
            if (mode & 0o077) != 0 {
                return Err(HubError::invalid_input(format!(
                    "{}_FILE must have 0600 or 0400 permissions (got {:o})",
                    label,
                    mode & 0o777
                )));
            }
        }
        let raw = std::fs::read_to_string(path).map_err(|e| {
            HubError::invalid_input(format!("Cannot read {} file: {}", label, e))
        })?;
        return Ok(Zeroizing::new(raw.trim().to_string()));
    }
    Ok(Zeroizing::new(
        direct.unwrap_or_default().trim().to_string(),
    ))
}

fn validate_loopback_override(raw: Option<String>, label: &str) -> HubResult<Option<String>> {
    let Some(val) = raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let parsed = Url::parse(&val)
        .map_err(|_| HubError::invalid_input(format!("Invalid URL for {}", label)))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| HubError::invalid_input(format!("Missing host in {}", label)))?;
    if !is_loopback_host(host) || !matches!(parsed.scheme(), "http" | "https") {
        return Err(HubError::invalid_input(format!(
            "{} override is strictly restricted to loopback hosts",
            label
        )));
    }
    Ok(Some(val))
}

pub fn validate_public_origin(raw: &str, allow_loopback_http: bool) -> HubResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('*') {
        return Err(HubError::new(
            "OAUTH_REDIRECT_INVALID",
            "BOTARK_HUB_PUBLIC_ORIGIN must be a concrete origin without wildcards",
            StatusCode::BAD_REQUEST,
        ));
    }
    let parsed = Url::parse(trimmed).map_err(|_| {
        HubError::new(
            "OAUTH_REDIRECT_INVALID",
            "Invalid BOTARK_HUB_PUBLIC_ORIGIN URL",
            StatusCode::BAD_REQUEST,
        )
    })?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(HubError::new(
            "OAUTH_REDIRECT_INVALID",
            "BOTARK_HUB_PUBLIC_ORIGIN must not contain userinfo",
            StatusCode::BAD_REQUEST,
        ));
    }
    if !(parsed.path().is_empty() || parsed.path() == "/")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(HubError::new(
            "OAUTH_REDIRECT_INVALID",
            "BOTARK_HUB_PUBLIC_ORIGIN must not include path, query, or fragment",
            StatusCode::BAD_REQUEST,
        ));
    }
    let host = parsed.host_str().ok_or_else(|| {
        HubError::new(
            "OAUTH_REDIRECT_INVALID",
            "BOTARK_HUB_PUBLIC_ORIGIN missing host",
            StatusCode::BAD_REQUEST,
        )
    })?;
    match parsed.scheme() {
        "https" => {}
        "http" if allow_loopback_http && is_loopback_host(host) => {}
        _ => {
            return Err(HubError::new(
                "OAUTH_REDIRECT_INVALID",
                "BOTARK_HUB_PUBLIC_ORIGIN must use https:// for non-loopback deployments",
                StatusCode::BAD_REQUEST,
            ))
        }
    }
    Ok(parsed.origin().ascii_serialization())
}

pub fn validate_return_to(raw: Option<&str>) -> HubResult<Option<String>> {
    let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if val.len() > 384
        || !val.starts_with('/')
        || val.starts_with("//")
        || val.contains('\\')
        || val.bytes().any(|b| b <= 31 || b == 127)
    {
        return Err(HubError::new(
            "OAUTH_REDIRECT_INVALID",
            "Invalid returnTo path (must be a safe same-origin relative path)",
            StatusCode::BAD_REQUEST,
        ));
    }
    Ok(Some(val.to_string()))
}

pub fn validate_client_redirect_uri(
    client_kind: OAuthClientKind,
    provider: OAuthProvider,
    public_origin: &str,
    requested_redirect_uri: Option<&str>,
    return_to: Option<&str>,
) -> HubResult<(String, Option<String>)> {
    let expected_hub_callback = format!(
        "{}/api/hub/v1/auth/oauth/{}/callback",
        public_origin.trim_end_matches('/'),
        provider.as_str()
    );

    match client_kind {
        OAuthClientKind::Web => {
            if let Some(req_uri) = requested_redirect_uri
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if req_uri != expected_hub_callback {
                    return Err(HubError::new(
                        "OAUTH_REDIRECT_INVALID",
                        "Web OAuth redirectUri must match authoritative Hub callback origin",
                        StatusCode::BAD_REQUEST,
                    ));
                }
            }
            let safe_return = validate_return_to(return_to)?;
            Ok((expected_hub_callback, safe_return))
        }
        OAuthClientKind::Desktop => {
            let req_uri = requested_redirect_uri
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    HubError::new(
                        "OAUTH_REDIRECT_INVALID",
                        "Desktop OAuth requires RFC 8252 loopback redirectUri",
                        StatusCode::BAD_REQUEST,
                    )
                })?;
            let parsed = Url::parse(req_uri).map_err(|_| {
                HubError::new(
                    "OAUTH_REDIRECT_INVALID",
                    "Malformed desktop redirectUri",
                    StatusCode::BAD_REQUEST,
                )
            })?;
            let host_ok = parsed.host_str() == Some("127.0.0.1");
            let port_ok = parsed.port().is_some_and(|p| p >= 1024);
            let clean = parsed.scheme() == "http"
                && parsed.username().is_empty()
                && parsed.password().is_none()
                && parsed.path() == "/botark-oauth/callback"
                && parsed.query().is_none()
                && parsed.fragment().is_none();
            if !(host_ok && port_ok && clean) {
                return Err(HubError::new(
                    "OAUTH_REDIRECT_INVALID",
                    "Desktop redirectUri must be http://127.0.0.1:<port>/botark-oauth/callback",
                    StatusCode::BAD_REQUEST,
                ));
            }
            Ok((req_uri.to_string(), None))
        }
        OAuthClientKind::Ios | OAuthClientKind::Android => {
            let req_uri = requested_redirect_uri
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("botark://auth/callback");
            if req_uri != "botark://auth/callback" {
                return Err(HubError::new(
                    "OAUTH_REDIRECT_INVALID",
                    "Mobile redirectUri must be exact botark://auth/callback",
                    StatusCode::BAD_REQUEST,
                ));
            }
            Ok((req_uri.to_string(), None))
        }
    }
}

pub fn pkce_s256_challenge(verifier: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(hasher.finalize())
}

pub fn flow_cookie_name(is_https: bool) -> &'static str {
    if is_https {
        FLOW_COOKIE_NAME_HTTPS
    } else {
        FLOW_COOKIE_NAME_HTTP
    }
}

pub fn build_set_flow_cookie_header(value: &str, is_https: bool) -> String {
    if is_https {
        format!(
            "{}={}; Path=/api/hub/v1/auth/oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
            FLOW_COOKIE_NAME_HTTPS, value
        )
    } else {
        format!(
            "{}={}; Path=/api/hub/v1/auth/oauth; HttpOnly; SameSite=Lax; Max-Age=600",
            FLOW_COOKIE_NAME_HTTP, value
        )
    }
}

pub fn build_clear_flow_cookie_header(is_https: bool) -> String {
    if is_https {
        format!(
            "{}=; Path=/api/hub/v1/auth/oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
            FLOW_COOKIE_NAME_HTTPS
        )
    } else {
        format!(
            "{}=; Path=/api/hub/v1/auth/oauth; HttpOnly; SameSite=Lax; Max-Age=0",
            FLOW_COOKIE_NAME_HTTP
        )
    }
}

pub fn extract_flow_cookie(headers: &HeaderMap, is_https: bool) -> Option<String> {
    let target = flow_cookie_name(is_https);
    let mut found: Option<String> = None;
    for raw in headers.get_all(header::COOKIE) {
        let Ok(s) = raw.to_str() else {
            return None;
        };
        for pair in s.split(';') {
            let trimmed = pair.trim();
            let Some((k, v)) = trimmed.split_once('=') else {
                continue;
            };
            if k.trim() == target {
                let val = v.trim();
                if val.is_empty() || found.is_some() {
                    // Reject duplicate/ambiguous flow cookies (cookie-tossing guard)
                    return None;
                }
                found = Some(val.to_string());
            }
        }
    }
    found
}

fn build_upstream_http_client() -> HubResult<reqwest::Client> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(OAUTH_UPSTREAM_TIMEOUT_SECS))
        .build()
        .map_err(|_| HubError::internal("Failed to construct OAuth upstream HTTP client"))
}

fn oauth_disabled_err() -> HubError {
    HubError::new("OAUTH_DISABLED", "OAuth is disabled", StatusCode::NOT_FOUND)
}

fn oauth_state_invalid_err(msg: &str) -> HubError {
    HubError::new("OAUTH_STATE_INVALID", msg, StatusCode::FORBIDDEN)
}

fn oauth_provider_err(msg: impl Into<String>) -> HubError {
    HubError::new("OAUTH_PROVIDER_ERROR", msg, StatusCode::FORBIDDEN)
}

#[derive(Debug, Clone)]
pub struct OAuthStartInput {
    pub provider: String,
    pub client_kind: Option<String>,
    pub purpose: Option<String>,
    pub invite_token: Option<String>,
    pub redirect_uri: Option<String>,
    pub return_to: Option<String>,
    pub app_code_challenge: Option<String>,
    pub app_code_challenge_method: Option<String>,
    pub app_state: Option<String>,
    pub link_code: Option<String>,
}

#[derive(Debug, Clone)]
pub struct OAuthStartResult {
    pub authorize_url: String,
    pub set_cookie_header: String,
    pub state: String,
    pub provider: String,
    pub client_kind: String,
}

#[derive(Debug, Clone)]
pub struct OAuthCallbackOutcome {
    pub clear_cookie_header: String,
    pub client_kind: String,
    pub client_redirect_uri: String,
    pub return_to: Option<String>,
    pub app_state: Option<String>,
    pub purpose: String,
    pub provider: String,
    pub exchange_code: Option<String>,
    pub linked_provider: Option<String>,
    pub error: Option<HubError>,
}

#[derive(Debug, Clone)]
struct VerifiedExternalIdentity {
    provider: OAuthProvider,
    subject: String,
    email: String,
    display_name: Option<String>,
}

fn normalize_verified_email(raw: &str) -> HubResult<String> {
    let s = raw.trim().to_ascii_lowercase();
    if s.len() > 254
        || !s.is_ascii()
        || s.bytes().any(|b| b <= 32 || b == 127)
        || !s
            .split_once('@')
            .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty() && !b.contains('@'))
    {
        return Err(HubError::new(
            "VERIFIED_EMAIL_REQUIRED",
            "Verified email is required",
            StatusCode::FORBIDDEN,
        ));
    }
    Ok(s)
}

fn is_active_admin(u: &HubUserRecord) -> bool {
    u.role == "admin" && u.status == "active" && !u.disabled
}

fn verify_recent_reauth_locked(
    inner: &HubInner,
    ctx: &crate::models::RequestContext,
    current_password: Option<&str>,
    now: i64,
) -> HubResult<()> {
    let dev = inner
        .security_state
        .devices
        .iter()
        .find(|d| {
            d.device_id == ctx.device_id
                && d.tenant_id == ctx.tenant_id
                && d.owner_id == ctx.actor_id
                && d.revoked_at_ms.is_none()
        })
        .ok_or_else(|| HubError::unauthorized("Device not found"))?;
    let fresh = dev
        .last_reauth_at_ms
        .is_some_and(|t| now.saturating_sub(t) <= OAUTH_REAUTH_WINDOW_MS);
    if fresh {
        return Ok(());
    }
    if let Some(pw) = current_password.filter(|s| !s.is_empty()) {
        let user = inner
            .users_state
            .users
            .iter()
            .find(|u| u.tenant_id == ctx.tenant_id && u.user_id == ctx.actor_id)
            .ok_or_else(|| HubError::unauthorized("User not found"))?;
        if user
            .password_hash
            .as_deref()
            .is_some_and(|h| verify_password_scrypt(pw, h))
        {
            return Ok(());
        }
        return Err(HubError::unauthorized("Invalid current password"));
    }
    Err(HubError::new(
        "REAUTH_REQUIRED",
        "Recent high-assurance re-authentication (<= 5 minutes) is required",
        StatusCode::FORBIDDEN,
    ))
}

impl HubEngine {
    pub fn oauth_enabled_providers(&self) -> Vec<&'static str> {
        self.config.oauth.enabled_providers()
    }

    pub fn oauth_require_provider(
        &self,
        provider_raw: &str,
    ) -> HubResult<(OAuthProvider, &OAuthProviderConfig, &str)> {
        if !self.config.oauth.enabled {
            return Err(oauth_disabled_err());
        }
        let origin = self
            .config
            .oauth
            .public_origin
            .as_deref()
            .ok_or_else(oauth_disabled_err)?;
        let provider = OAuthProvider::parse(provider_raw)?;
        let pcfg = self.config.oauth.provider_config(provider);
        if !pcfg.is_ready() {
            return Err(oauth_disabled_err());
        }
        Ok((provider, pcfg, origin))
    }

    pub fn oauth_list_my_identities(&self, ctx: &crate::models::RequestContext) -> HubResult<Value> {
        let inner = self.inner.read().unwrap();
        let user = inner
            .users_state
            .users
            .iter()
            .find(|u| {
                u.tenant_id == ctx.tenant_id
                    && u.user_id == ctx.actor_id
                    && u.account_id == ctx.account_id
            })
            .ok_or_else(|| HubError::unauthorized("User not found"))?;
        let identities: Vec<Value> = inner
            .users_state
            .oauth_identities
            .iter()
            .filter(|x| x.tenant_id == ctx.tenant_id && x.user_id == ctx.actor_id)
            .map(|x| {
                json!({
                    "identityId": x.identity_id,
                    "provider": x.provider,
                    "providerSubject": x.provider_subject,
                    "email": x.email,
                    "emailVerified": x.email_verified,
                    "linkedAtMs": x.linked_at_ms,
                    "lastUsedAtMs": x.last_used_at_ms
                })
            })
            .collect();
        let available = self.oauth_enabled_providers();
        Ok(json!({
            "ok": true,
            "hasPassword": user.password_hash.is_some(),
            "identities": identities,
            "availableProviders": available,
            "oauthProviders": available
        }))
    }

    pub fn oauth_start_link(
        &self,
        ctx: &crate::models::RequestContext,
        provider_raw: &str,
        current_password: Option<&str>,
    ) -> HubResult<Value> {
        let (provider, _, origin) = self.oauth_require_provider(provider_raw)?;
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();

        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
        verify_recent_reauth_locked(&inner, ctx, current_password, now)?;

        let user = inner
            .users_state
            .users
            .iter()
            .find(|u| {
                u.tenant_id == ctx.tenant_id
                    && u.user_id == ctx.actor_id
                    && u.account_id == ctx.account_id
            })
            .ok_or_else(|| HubError::unauthorized("User not found"))?;
        if user.disabled || user.status != "active" {
            return Err(HubError::new(
                "USER_DISABLED",
                "User is not active",
                StatusCode::FORBIDDEN,
            ));
        }
        let user_token_version = user.token_version;

        if inner.users_state.oauth_identities.iter().any(|x| {
            x.tenant_id == ctx.tenant_id
                && x.user_id == ctx.actor_id
                && x.provider == provider.as_str()
        }) {
            return Err(HubError::conflict(
                "PROVIDER_ALREADY_LINKED",
                "This OAuth provider is already linked to your account",
            ));
        }

        // Refresh device reauth timestamp if password was explicitly verified just now
        if current_password.is_some_and(|p| !p.is_empty()) {
            if let Some(dev) = inner
                .security_state
                .devices
                .iter_mut()
                .find(|d| d.device_id == ctx.device_id && d.tenant_id == ctx.tenant_id)
            {
                dev.last_reauth_at_ms = Some(now);
            }
        }

        inner
            .security_state
            .oauth_link_tickets
            .retain(|t| t.expires_at_ms > now && t.consumed_at_ms.is_none());

        let link_code = format!("olink_{}", random_base64url(32));
        let expires_at_ms = now + OAUTH_LINK_TICKET_TTL_MS;
        inner
            .security_state
            .oauth_link_tickets
            .push(PersistedOAuthLinkTicket {
                ticket_hash: sha256_hex(&link_code),
                tenant_id: ctx.tenant_id.clone(),
                user_id: ctx.actor_id.clone(),
                device_id: ctx.device_id.clone(),
                user_token_version,
                provider: provider.as_str().to_string(),
                created_at_ms: now,
                expires_at_ms,
                consumed_at_ms: None,
            });
        self.persist_security_state(&mut inner)?;

        let authorize_url = format!(
            "{}/api/hub/v1/auth/oauth/{}/start?purpose=link&link_code={}",
            origin.trim_end_matches('/'),
            provider.as_str(),
            url::form_urlencoded::byte_serialize(link_code.as_bytes()).collect::<String>()
        );
        Ok(json!({
            "ok": true,
            "authorizeUrl": authorize_url,
            "linkCode": link_code,
            "expiresAtMs": expires_at_ms
        }))
    }

    pub fn oauth_start_flow(&self, input: OAuthStartInput) -> HubResult<OAuthStartResult> {
        let (provider, pcfg, public_origin) = self.oauth_require_provider(&input.provider)?;
        let client_kind = OAuthClientKind::parse(input.client_kind.as_deref())?;
        let (client_redirect_uri, safe_return_to) = validate_client_redirect_uri(
            client_kind,
            provider,
            public_origin,
            input.redirect_uri.as_deref(),
            input.return_to.as_deref(),
        )?;

        let purpose_raw = input
            .purpose
            .as_deref()
            .unwrap_or("login")
            .trim()
            .to_ascii_lowercase();
        let is_link_purpose = purpose_raw == "link" || input.link_code.is_some();

        if let Some(method) = input.app_code_challenge_method.as_deref() {
            if !method.trim().is_empty() && method.trim() != "S256" {
                return Err(HubError::new(
                    "OAUTH_PKCE_MISMATCH",
                    "Only PKCE S256 is supported",
                    StatusCode::BAD_REQUEST,
                ));
            }
        }
        let app_code_challenge = input
            .app_code_challenge
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if client_kind != OAuthClientKind::Web && !is_link_purpose && app_code_challenge.is_none() {
            return Err(HubError::new(
                "OAUTH_PKCE_MISMATCH",
                "appCodeChallenge (S256) is required for native clients",
                StatusCode::BAD_REQUEST,
            ));
        }
        if let Some(ch) = app_code_challenge.as_deref() {
            if ch.len() < 32 || ch.len() > 128 {
                return Err(HubError::invalid_input("Invalid appCodeChallenge"));
            }
        }

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();

        // Prune expired OAuth state
        inner
            .security_state
            .oauth_flows
            .retain(|f| f.expires_at_ms > now && f.consumed_at_ms.is_none());
        inner
            .security_state
            .oauth_link_tickets
            .retain(|t| t.expires_at_ms > now && t.consumed_at_ms.is_none());

        let (purpose, invite_id, link_user_id, link_device_id, link_token_version, tenant_id) =
            if purpose_raw == "link" || input.link_code.is_some() {
                let raw_code = input
                    .link_code
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| HubError::unauthorized("Missing link_code"))?;
                let hash = sha256_hex(raw_code);
                let idx = inner
                    .security_state
                    .oauth_link_tickets
                    .iter()
                    .position(|t| {
                        safe_equal_str(&t.ticket_hash, &hash)
                            && t.provider == provider.as_str()
                            && t.expires_at_ms > now
                            && t.consumed_at_ms.is_none()
                    })
                    .ok_or_else(|| HubError::unauthorized("Invalid or expired link_code"))?;
                let ticket = &mut inner.security_state.oauth_link_tickets[idx];
                ticket.consumed_at_ms = Some(now);
                let (t_id, u_id, d_id, u_ver) = (
                    ticket.tenant_id.clone(),
                    ticket.user_id.clone(),
                    ticket.device_id.clone(),
                    ticket.user_token_version,
                );
                // Re-verify device & user active right now
                Self::ensure_device_active_locked(&inner, &t_id, &d_id, true)?;
                let user = inner
                    .users_state
                    .users
                    .iter()
                    .find(|u| u.tenant_id == t_id && u.user_id == u_id)
                    .ok_or_else(|| HubError::unauthorized("Link user missing"))?;
                if user.disabled || user.status != "active" || user.token_version != u_ver {
                    return Err(HubError::unauthorized("Link session no longer valid"));
                }
                (
                    "link".to_string(),
                    None,
                    Some(u_id),
                    Some(d_id),
                    Some(u_ver),
                    t_id,
                )
            } else if let Some(inv_tok) = input
                .invite_token
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let inv_hash = sha256_hex(inv_tok);
                let inv = inner
                    .users_state
                    .invites
                    .iter()
                    .find(|v| safe_equal_str(&v.token_hash, &inv_hash))
                    .ok_or_else(|| {
                        HubError::new("INVITE_INVALID", "INVITE_INVALID", StatusCode::FORBIDDEN)
                    })?;
                if inv.revoked_at_ms.is_some() {
                    return Err(HubError::new(
                        "INVITE_REVOKED",
                        "INVITE_REVOKED",
                        StatusCode::FORBIDDEN,
                    ));
                }
                if inv.expires_at_ms <= now {
                    return Err(HubError::new(
                        "INVITE_EXPIRED",
                        "INVITE_EXPIRED",
                        StatusCode::FORBIDDEN,
                    ));
                }
                if inv.uses >= inv.max_uses {
                    return Err(HubError::new(
                        "INVITE_EXHAUSTED",
                        "INVITE_EXHAUSTED",
                        StatusCode::FORBIDDEN,
                    ));
                }
                (
                    "invite_register".to_string(),
                    Some(inv.invite_id.clone()),
                    None,
                    None,
                    None,
                    inv.tenant_id.clone(),
                )
            } else {
                (
                    "login".to_string(),
                    None,
                    None,
                    None,
                    None,
                    DEFAULT_TENANT_ID.to_string(),
                )
            };

        let state = random_base64url(32);
        let pkce_verifier = random_base64url(32);
        let pkce_challenge = pkce_s256_challenge(&pkce_verifier);
        let browser_cookie_val = random_base64url(32);
        let nonce_opt = if provider == OAuthProvider::Google {
            Some(random_base64url(32))
        } else {
            None
        };
        let hub_callback_uri = format!(
            "{}/api/hub/v1/auth/oauth/{}/callback",
            public_origin.trim_end_matches('/'),
            provider.as_str()
        );

        inner.security_state.oauth_flows.push(PersistedOAuthFlow {
            state_hash: sha256_hex(&state),
            browser_binding_hash: sha256_hex(&browser_cookie_val),
            tenant_id: tenant_id.clone(),
            provider: provider.as_str().to_string(),
            pkce_verifier,
            nonce_hash: nonce_opt.as_deref().map(sha256_hex),
            hub_callback_uri: hub_callback_uri.clone(),
            client_redirect_uri,
            return_to: safe_return_to,
            client_kind: client_kind.as_str().to_string(),
            purpose: purpose.clone(),
            invite_id,
            link_user_id: link_user_id.clone(),
            link_device_id,
            link_token_version,
            app_pkce_challenge: app_code_challenge,
            app_state: input.app_state,
            created_at_ms: now,
            expires_at_ms: now + OAUTH_FLOW_TTL_MS,
            consumed_at_ms: None,
        });

        Self::push_audit(
            &mut inner,
            "oauth.started",
            "allow",
            Some(&tenant_id),
            link_user_id.as_deref(),
            None,
            None,
            Some("user"),
            link_user_id.as_deref(),
            Some("OK"),
        );
        self.persist_security_state(&mut inner)?;

        let authorize_url = build_provider_authorize_url(
            provider,
            pcfg,
            &hub_callback_uri,
            &state,
            &pkce_challenge,
            nonce_opt.as_deref(),
        )?;
        let set_cookie_header = build_set_flow_cookie_header(
            &browser_cookie_val,
            self.config.oauth.is_https_public_origin(),
        );

        Ok(OAuthStartResult {
            authorize_url,
            set_cookie_header,
            state,
            provider: provider.as_str().to_string(),
            client_kind: client_kind.as_str().to_string(),
        })
    }

    pub async fn oauth_handle_callback(
        &self,
        provider_raw: &str,
        code: Option<&str>,
        state: Option<&str>,
        flow_cookie: Option<&str>,
    ) -> HubResult<OAuthCallbackOutcome> {
        let (provider, pcfg_ref, _) = self.oauth_require_provider(provider_raw)?;
        let pcfg = pcfg_ref.clone();
        let is_https = self.config.oauth.is_https_public_origin();
        let clear_cookie_header = build_clear_flow_cookie_header(is_https);

        let state_str = state
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| oauth_state_invalid_err("Missing OAuth state parameter"))?;
        let cookie_str = flow_cookie
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| oauth_state_invalid_err("Missing browser OAuth flow cookie"))?;

        let now = now_ms();
        // Step A: Atomic single-use flow validation & consumption under write lock
        let flow = {
            let mut inner = self.inner.write().unwrap();
            let state_hash = sha256_hex(state_str);
            let cookie_hash = sha256_hex(cookie_str);
            let idx = inner
                .security_state
                .oauth_flows
                .iter()
                .position(|f| safe_equal_str(&f.state_hash, &state_hash));
            let Some(i) = idx else {
                Self::push_audit(
                    &mut inner,
                    "oauth.login_denied",
                    "deny",
                    Some(DEFAULT_TENANT_ID),
                    None,
                    None,
                    None,
                    Some("user"),
                    None,
                    Some("OAUTH_STATE_INVALID"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(oauth_state_invalid_err("Unknown or expired OAuth state"));
            };

            let f = &mut inner.security_state.oauth_flows[i];
            let valid = f.consumed_at_ms.is_none()
                && f.expires_at_ms > now
                && f.provider == provider.as_str()
                && safe_equal_str(&f.browser_binding_hash, &cookie_hash);
            // Always burn on first contact if matching state was found (anti-replay)
            if f.consumed_at_ms.is_none() && (valid || f.expires_at_ms <= now) {
                f.consumed_at_ms = Some(now);
            }
            let cloned = f.clone();
            if !valid {
                Self::push_audit(
                    &mut inner,
                    "oauth.login_denied",
                    "deny",
                    Some(&cloned.tenant_id),
                    cloned.link_user_id.as_deref(),
                    None,
                    None,
                    Some("user"),
                    cloned.link_user_id.as_deref(),
                    Some("OAUTH_STATE_INVALID"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(oauth_state_invalid_err(
                    "Invalid, cross-browser, expired, or replayed OAuth state",
                ));
            }
            self.persist_security_state(&mut inner)?;
            cloned
        };

        let make_outcome = |exchange_code: Option<String>,
                            linked_provider: Option<String>,
                            error: Option<HubError>| OAuthCallbackOutcome {
            clear_cookie_header: clear_cookie_header.clone(),
            client_kind: flow.client_kind.clone(),
            client_redirect_uri: flow.client_redirect_uri.clone(),
            return_to: flow.return_to.clone(),
            app_state: flow.app_state.clone(),
            purpose: flow.purpose.clone(),
            provider: flow.provider.clone(),
            exchange_code,
            linked_provider,
            error,
        };

        let Some(auth_code) = code.map(str::trim).filter(|s| !s.is_empty()) else {
            let err = oauth_provider_err("Missing authorization code in OAuth callback");
            return Ok(make_outcome(None, None, Some(err)));
        };

        // Step B: Upstream token exchange & cryptographic/API identity verification (no Hub lock)
        let verified = match self
            .verify_upstream_oauth_identity(provider, &pcfg, auth_code, &flow)
            .await
        {
            Ok(v) => v,
            Err(err) => {
                let mut inner = self.inner.write().unwrap();
                Self::push_audit(
                    &mut inner,
                    "oauth.login_denied",
                    "deny",
                    Some(&flow.tenant_id),
                    flow.link_user_id.as_deref(),
                    None,
                    None,
                    Some("user"),
                    flow.link_user_id.as_deref(),
                    Some(&err.code),
                );
                let _ = self.persist_security_state(&mut inner);
                return Ok(make_outcome(None, None, Some(err)));
            }
        };

        // Step C: Single write-lock 5-step authorization & anti-takeover decision
        match self.commit_oauth_five_step_decision(&flow, &verified) {
            Ok((exchange_code, linked_provider)) => {
                Ok(make_outcome(exchange_code, linked_provider, None))
            }
            Err(err) => Ok(make_outcome(None, None, Some(err))),
        }
    }

    async fn verify_upstream_oauth_identity(
        &self,
        provider: OAuthProvider,
        pcfg: &OAuthProviderConfig,
        auth_code: &str,
        flow: &PersistedOAuthFlow,
    ) -> HubResult<VerifiedExternalIdentity> {
        let http = build_upstream_http_client()?;
        match provider {
            OAuthProvider::Google => {
                let token_url = pcfg
                    .token_url
                    .as_deref()
                    .unwrap_or(GOOGLE_DEFAULT_TOKEN_URL);
                let mut form: HashMap<&str, &str> = HashMap::new();
                form.insert("grant_type", "authorization_code");
                form.insert("code", auth_code);
                form.insert("client_id", &pcfg.client_id);
                form.insert("client_secret", pcfg.client_secret.as_str());
                form.insert("redirect_uri", &flow.hub_callback_uri);
                form.insert("code_verifier", &flow.pkce_verifier);

                let resp = http
                    .post(token_url)
                    .header(reqwest::header::ACCEPT, "application/json")
                    .form(&form)
                    .send()
                    .await
                    .map_err(|_| oauth_provider_err("Google token exchange request failed"))?;
                if resp.status().is_redirection() {
                    return Err(oauth_provider_err(
                        "Refused upstream redirect during Google token exchange",
                    ));
                }
                if !resp.status().is_success() {
                    return Err(oauth_provider_err(format!(
                        "Google token exchange rejected (HTTP {})",
                        resp.status().as_u16()
                    )));
                }
                let body: Value = resp
                    .json()
                    .await
                    .map_err(|_| oauth_provider_err("Invalid Google token response JSON"))?;
                let id_token = body
                    .get("id_token")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| oauth_provider_err("Google token response missing id_token"))?;
                let expected_nonce_hash = flow
                    .nonce_hash
                    .as_deref()
                    .ok_or_else(|| oauth_state_invalid_err("Missing flow nonce hash"))?;
                let jwks_url = pcfg
                    .jwks_url
                    .as_deref()
                    .unwrap_or(GOOGLE_DEFAULT_JWKS_URL);
                let expected_issuer = pcfg
                    .issuer
                    .as_deref()
                    .unwrap_or(GOOGLE_DEFAULT_ISSUER);

                let verified = self
                    .google_jwks
                    .verify_id_token(
                        &http,
                        jwks_url,
                        id_token,
                        expected_issuer,
                        &pcfg.client_id,
                        expected_nonce_hash,
                        now_ms() / 1000,
                    )
                    .await?;
                Ok(VerifiedExternalIdentity {
                    provider: OAuthProvider::Google,
                    subject: verified.subject,
                    email: verified.email,
                    display_name: verified.display_name,
                })
            }
            OAuthProvider::Github => {
                let token_url = pcfg
                    .token_url
                    .as_deref()
                    .unwrap_or(GITHUB_DEFAULT_TOKEN_URL);
                let mut form: HashMap<&str, &str> = HashMap::new();
                form.insert("code", auth_code);
                form.insert("client_id", &pcfg.client_id);
                form.insert("client_secret", pcfg.client_secret.as_str());
                form.insert("redirect_uri", &flow.hub_callback_uri);
                form.insert("code_verifier", &flow.pkce_verifier);

                let resp = http
                    .post(token_url)
                    .header(reqwest::header::ACCEPT, "application/json")
                    .form(&form)
                    .send()
                    .await
                    .map_err(|_| oauth_provider_err("GitHub token exchange request failed"))?;
                if resp.status().is_redirection() {
                    return Err(oauth_provider_err(
                        "Refused upstream redirect during GitHub token exchange",
                    ));
                }
                if !resp.status().is_success() {
                    return Err(oauth_provider_err(format!(
                        "GitHub token exchange rejected (HTTP {})",
                        resp.status().as_u16()
                    )));
                }
                let tok_body: Value = resp
                    .json()
                    .await
                    .map_err(|_| oauth_provider_err("Invalid GitHub token response JSON"))?;
                let access_token = tok_body
                    .get("access_token")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| oauth_provider_err("GitHub token response missing access_token"))?;

                let api_base = pcfg
                    .api_base_url
                    .as_deref()
                    .unwrap_or(GITHUB_DEFAULT_API_BASE_URL)
                    .trim_end_matches('/');

                let user_resp = http
                    .get(format!("{}/user", api_base))
                    .header(reqwest::header::ACCEPT, "application/vnd.github+json")
                    .header(reqwest::header::USER_AGENT, "BotArk-Hub")
                    .bearer_auth(access_token)
                    .send()
                    .await
                    .map_err(|_| oauth_provider_err("GitHub /user request failed"))?;
                if !user_resp.status().is_success() {
                    return Err(oauth_provider_err("GitHub /user rejected"));
                }
                let user_json: Value = user_resp
                    .json()
                    .await
                    .map_err(|_| oauth_provider_err("Invalid GitHub /user JSON"))?;
                let numeric_id = user_json
                    .get("id")
                    .and_then(Value::as_u64)
                    .filter(|id| *id > 0)
                    .ok_or_else(|| oauth_provider_err("GitHub /user missing numeric id"))?;
                let display_name = user_json
                    .get("name")
                    .or_else(|| user_json.get("login"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.chars().take(64).collect());

                let emails_resp = http
                    .get(format!("{}/user/emails", api_base))
                    .header(reqwest::header::ACCEPT, "application/vnd.github+json")
                    .header(reqwest::header::USER_AGENT, "BotArk-Hub")
                    .bearer_auth(access_token)
                    .send()
                    .await
                    .map_err(|_| oauth_provider_err("GitHub /user/emails request failed"))?;
                if !emails_resp.status().is_success() {
                    return Err(oauth_provider_err("GitHub /user/emails rejected"));
                }
                let emails_json: Value = emails_resp
                    .json()
                    .await
                    .map_err(|_| oauth_provider_err("Invalid GitHub /user/emails JSON"))?;
                let verified_primary = emails_json
                    .as_array()
                    .and_then(|arr| {
                        arr.iter().find_map(|item| {
                            let primary = item.get("primary").and_then(Value::as_bool) == Some(true);
                            let verified =
                                item.get("verified").and_then(Value::as_bool) == Some(true);
                            if primary && verified {
                                item.get("email").and_then(Value::as_str)
                            } else {
                                None
                            }
                        })
                    })
                    .ok_or_else(|| {
                        HubError::new(
                            "VERIFIED_EMAIL_REQUIRED",
                            "GitHub account must have a primary verified email",
                            StatusCode::FORBIDDEN,
                        )
                    })?;

                Ok(VerifiedExternalIdentity {
                    provider: OAuthProvider::Github,
                    subject: numeric_id.to_string(),
                    email: normalize_verified_email(verified_primary)?,
                    display_name,
                })
            }
        }
    }

    fn commit_oauth_five_step_decision(
        &self,
        flow: &PersistedOAuthFlow,
        ident: &VerifiedExternalIdentity,
    ) -> HubResult<(Option<String>, Option<String>)> {
        let now = now_ms();
        let verified_email = normalize_verified_email(&ident.email)?;
        let provider_str = ident.provider.as_str();
        let tenant_id = &flow.tenant_id;

        let mut inner = self.inner.write().unwrap();
        let before_users = inner.users_state.clone();

        // -------------------------------------------------------------------
        // Step 1: Explicit Link Flow (purpose == "link")
        // -------------------------------------------------------------------
        if flow.purpose == "link" {
            let link_user_id = flow
                .link_user_id
                .as_deref()
                .ok_or_else(|| HubError::unauthorized("Missing link_user_id"))?;
            let link_device_id = flow
                .link_device_id
                .as_deref()
                .ok_or_else(|| HubError::unauthorized("Missing link_device_id"))?;
            let expected_ver = flow
                .link_token_version
                .ok_or_else(|| HubError::unauthorized("Missing link_token_version"))?;

            if Self::ensure_device_active_locked(&inner, tenant_id, link_device_id, true).is_err() {
                return Err(HubError::unauthorized("Link device revoked"));
            }
            let dev_reauth_ok = inner
                .security_state
                .devices
                .iter()
                .find(|d| d.tenant_id == *tenant_id && d.device_id == link_device_id)
                .and_then(|d| d.last_reauth_at_ms)
                .is_some_and(|t| now.saturating_sub(t) <= OAUTH_REAUTH_WINDOW_MS);
            let user_ok = inner
                .users_state
                .users
                .iter()
                .find(|u| u.tenant_id == *tenant_id && u.user_id == link_user_id)
                .is_some_and(|u| !u.disabled && u.status == "active" && u.token_version == expected_ver);
            if !user_ok || !dev_reauth_ok {
                return Err(HubError::unauthorized("Link session or re-authentication expired"));
            }

            let existing_owner = inner
                .users_state
                .oauth_identities
                .iter()
                .find(|x| {
                    x.tenant_id == *tenant_id
                        && x.provider == provider_str
                        && x.provider_subject == ident.subject
                })
                .map(|x| x.user_id.clone());
            if let Some(existing_uid) = existing_owner {
                if existing_uid != link_user_id {
                    Self::push_audit(
                        &mut inner,
                        "oauth.takeover_blocked",
                        "deny",
                        Some(tenant_id),
                        Some(link_user_id),
                        Some(link_device_id),
                        None,
                        Some("user"),
                        Some(&existing_uid),
                        Some("IDENTITY_IN_USE"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(HubError::conflict(
                        "IDENTITY_IN_USE",
                        "This OAuth identity is already linked to another user",
                    ));
                }
            }

            if inner.users_state.oauth_identities.iter().any(|x| {
                x.tenant_id == *tenant_id
                    && x.user_id == link_user_id
                    && x.provider == provider_str
            }) {
                return Err(HubError::conflict(
                    "PROVIDER_ALREADY_LINKED",
                    "This OAuth provider is already linked to your account",
                ));
            }

            inner
                .users_state
                .oauth_identities
                .push(OAuthIdentityRecord {
                    identity_id: format!("oid_{}", generate_uuid_v7(now)),
                    tenant_id: tenant_id.clone(),
                    user_id: link_user_id.to_string(),
                    provider: provider_str.to_string(),
                    provider_subject: ident.subject.clone(),
                    email: verified_email,
                    email_verified: true,
                    linked_at_ms: now,
                    last_used_at_ms: Some(now),
                });
            Self::push_audit(
                &mut inner,
                "oauth.identity_linked",
                "allow",
                Some(tenant_id),
                Some(link_user_id),
                Some(link_device_id),
                None,
                Some("user"),
                Some(link_user_id),
                Some("OK"),
            );
            if let Err(e) = self.persist_users_state(&mut inner) {
                inner.users_state = before_users;
                return Err(e);
            }
            self.persist_security_state(&mut inner)?;
            return Ok((None, Some(provider_str.to_string())));
        }

        // -------------------------------------------------------------------
        // Step 2: Existing bound (tenant_id, provider, provider_subject) login
        // -------------------------------------------------------------------
        if let Some(id_idx) = inner.users_state.oauth_identities.iter().position(|x| {
            x.tenant_id == *tenant_id
                && x.provider == provider_str
                && x.provider_subject == ident.subject
        }) {
            let bound_user_id = inner.users_state.oauth_identities[id_idx].user_id.clone();
            let user_state = inner
                .users_state
                .users
                .iter()
                .find(|u| u.tenant_id == *tenant_id && u.user_id == bound_user_id)
                .map(|u| (u.user_id.clone(), u.disabled, u.status.clone(), u.token_version));
            let Some((uid, is_disabled, status, user_token_version)) = user_state else {
                Self::push_audit(
                    &mut inner,
                    "oauth.login_denied",
                    "deny",
                    Some(tenant_id),
                    None,
                    None,
                    None,
                    Some("user"),
                    Some(&bound_user_id),
                    Some("INVITATION_REQUIRED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "INVITATION_REQUIRED",
                    "INVITATION_REQUIRED",
                    StatusCode::FORBIDDEN,
                ));
            };
            if is_disabled || status == "disabled" {
                Self::push_audit(
                    &mut inner,
                    "oauth.login_denied",
                    "deny",
                    Some(tenant_id),
                    Some(&uid),
                    None,
                    None,
                    Some("user"),
                    Some(&uid),
                    Some("USER_DISABLED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "USER_DISABLED",
                    "USER_DISABLED",
                    StatusCode::FORBIDDEN,
                ));
            }
            if status != "active" {
                Self::push_audit(
                    &mut inner,
                    "oauth.login_denied",
                    "deny",
                    Some(tenant_id),
                    Some(&uid),
                    None,
                    None,
                    Some("user"),
                    Some(&uid),
                    Some("ACCOUNT_PENDING"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "ACCOUNT_PENDING",
                    "ACCOUNT_PENDING",
                    StatusCode::FORBIDDEN,
                ));
            }
            inner.users_state.oauth_identities[id_idx].last_used_at_ms = Some(now);
            inner.users_state.oauth_identities[id_idx].email = verified_email;
            inner.users_state.oauth_identities[id_idx].email_verified = true;

            let exchange_code =
                issue_exchange_code_locked(&mut inner, flow, &bound_user_id, user_token_version, now);
            Self::push_audit(
                &mut inner,
                "oauth.login_succeeded",
                "allow",
                Some(tenant_id),
                Some(&bound_user_id),
                None,
                None,
                Some("user"),
                Some(&bound_user_id),
                Some("OK"),
            );
            if let Err(e) = self.persist_users_state(&mut inner) {
                inner.users_state = before_users;
                return Err(e);
            }
            self.persist_security_state(&mut inner)?;
            return Ok((Some(exchange_code), None));
        }

        // -------------------------------------------------------------------
        // Step 3: Email Conflict Wall (STRICTLY forbids auto-claim, incl. pending)
        // -------------------------------------------------------------------
        let email_exists_in_users = inner.users_state.users.iter().any(|u| {
            u.tenant_id == *tenant_id
                && u.email
                    .as_deref()
                    .is_some_and(|e| e.eq_ignore_ascii_case(&verified_email))
        });
        let email_exists_in_oauth = inner.users_state.oauth_identities.iter().any(|x| {
            x.tenant_id == *tenant_id && x.email.eq_ignore_ascii_case(&verified_email)
        });
        if email_exists_in_users || email_exists_in_oauth {
            Self::push_audit(
                &mut inner,
                "oauth.takeover_blocked",
                "deny",
                Some(tenant_id),
                None,
                None,
                None,
                Some("user"),
                None,
                Some("ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::conflict(
                "ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED",
                "An account with this email already exists; sign in with your existing method and link OAuth explicitly",
            ));
        }

        // -------------------------------------------------------------------
        // Step 4: Valid Invite-Code Controlled User Creation
        // -------------------------------------------------------------------
        let has_active_admin = inner
            .users_state
            .users
            .iter()
            .any(|u| u.tenant_id == *tenant_id && is_active_admin(u));
        if has_active_admin && inner.users_state.registration_policy != RegistrationPolicy::Closed {
            if let Some(inv_id) = flow.invite_id.as_deref() {
                if let Some(inv_idx) = inner
                    .users_state
                    .invites
                    .iter()
                    .position(|v| v.tenant_id == *tenant_id && v.invite_id == inv_id)
                {
                    let inv = &inner.users_state.invites[inv_idx];
                    let creator_ok = inner.users_state.users.iter().any(|u| {
                        u.tenant_id == inv.tenant_id
                            && u.user_id == inv.created_by
                            && is_active_admin(u)
                    });
                    let target_ok = inv
                        .target_email
                        .as_deref()
                        .is_none_or(|t| safe_equal_str(&t.to_ascii_lowercase(), &verified_email));
                    let valid_inv = inv.revoked_at_ms.is_none()
                        && inv.expires_at_ms > now
                        && inv.uses < inv.max_uses
                        && creator_ok
                        && target_ok;

                    if valid_inv {
                        let assigned_role = inv.role.clone();
                        let user_id = format!("usr_{}", generate_uuid_v7(now));
                        let account_id = format!("acct_{}", generate_uuid_v7(now));
                        let username = format!("u_{}", random_hex(10));
                        if !is_valid_username(&username)
                            || !is_valid_entity_id(&user_id)
                            || !is_valid_entity_id(&account_id)
                        {
                            return Err(HubError::internal("Generated identity failed validation"));
                        }
                        let display_name = ident
                            .display_name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&username)
                            .chars()
                            .take(64)
                            .collect::<String>();
                        let safe_display = if assert_no_secrets(&display_name, None).is_ok() {
                            display_name
                        } else {
                            username.clone()
                        };

                        inner.users_state.invites[inv_idx].uses += 1;
                        inner.users_state.users.push(HubUserRecord {
                            user_id: user_id.clone(),
                            username,
                            display_name: safe_display,
                            tenant_id: tenant_id.clone(),
                            account_id,
                            role: assigned_role,
                            email: Some(verified_email.clone()),
                            email_verified: true,
                            must_change_password: false,
                            status: "active".to_string(),
                            password_hash: None,
                            password_updated_at_ms: None,
                            disabled_at_ms: None,
                            disabled_by: None,
                            token_version: 1,
                            disabled: false,
                            created_at_ms: now,
                            updated_at_ms: now,
                            last_login_at_ms: Some(now),
                        });
                        inner
                            .users_state
                            .oauth_identities
                            .push(OAuthIdentityRecord {
                                identity_id: format!("oid_{}", generate_uuid_v7(now)),
                                tenant_id: tenant_id.clone(),
                                user_id: user_id.clone(),
                                provider: provider_str.to_string(),
                                provider_subject: ident.subject.clone(),
                                email: verified_email,
                                email_verified: true,
                                linked_at_ms: now,
                                last_used_at_ms: Some(now),
                            });

                        let exchange_code =
                            issue_exchange_code_locked(&mut inner, flow, &user_id, 1, now);
                        Self::push_audit(
                            &mut inner,
                            "invite.consumed",
                            "allow",
                            Some(tenant_id),
                            Some(&user_id),
                            None,
                            None,
                            Some("user"),
                            Some(&user_id),
                            Some("OK"),
                        );
                        Self::push_audit(
                            &mut inner,
                            "user.created",
                            "allow",
                            Some(tenant_id),
                            Some(&user_id),
                            None,
                            None,
                            Some("user"),
                            Some(&user_id),
                            Some("OK"),
                        );
                        Self::push_audit(
                            &mut inner,
                            "oauth.login_succeeded",
                            "allow",
                            Some(tenant_id),
                            Some(&user_id),
                            None,
                            None,
                            Some("user"),
                            Some(&user_id),
                            Some("OK"),
                        );
                        if let Err(e) = self.persist_users_state(&mut inner) {
                            inner.users_state = before_users;
                            return Err(e);
                        }
                        self.persist_security_state(&mut inner)?;
                        return Ok((Some(exchange_code), None));
                    }
                }
            }
        }

        // -------------------------------------------------------------------
        // Step 5: Default Deny Unknown User (Zero user/identity/session created)
        // -------------------------------------------------------------------
        Self::push_audit(
            &mut inner,
            "oauth.login_denied",
            "deny",
            Some(tenant_id),
            None,
            None,
            None,
            Some("user"),
            None,
            Some("INVITATION_REQUIRED"),
        );
        let _ = self.persist_security_state(&mut inner);
        Err(HubError::new(
            "INVITATION_REQUIRED",
            "Unknown OAuth user requires an administrator invitation",
            StatusCode::FORBIDDEN,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn oauth_exchange_json(
        &self,
        exchange_code: &str,
        app_code_verifier: Option<&str>,
        device_name_raw: Option<&str>,
        platform_raw: Option<&str>,
        peer_id_raw: Option<&str>,
        requested_scopes: Option<Vec<String>>,
    ) -> HubResult<(HubUserView, IssuedDeviceCredentials)> {
        if !self.config.oauth.enabled {
            return Err(oauth_disabled_err());
        }
        let (user_view, issued, _, _) = self.consume_exchange_and_mint_device(
            exchange_code,
            app_code_verifier,
            device_name_raw,
            platform_raw,
            peer_id_raw,
            requested_scopes,
            None,
        )?;
        Ok((user_view, issued))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn oauth_exchange_cookie(
        &self,
        exchange_code: &str,
        app_code_verifier: Option<&str>,
        device_name_raw: Option<&str>,
        platform_raw: Option<&str>,
        peer_id_raw: Option<&str>,
        requested_scopes: Option<Vec<String>>,
        spec: CookieTransportSpec<'_>,
    ) -> HubResult<CookieIssuedSession> {
        if !self.config.oauth.enabled {
            return Err(oauth_disabled_err());
        }
        if self.config.cookie_refresh_mode != CookieRefreshMode::Enabled {
            self.record_security_audit(
                "auth.cookie_disabled_reauth",
                "deny",
                None,
                None,
                None,
                Some("device"),
                None,
                Some("COOKIE_REFRESH_DISABLED"),
            );
            return Err(HubError::conflict(
                "COOKIE_REFRESH_DISABLED",
                "Cookie refresh login is disabled",
            ));
        }

        let (user_view, issued, csrf_binding_id, ts) = self.consume_exchange_and_mint_device(
            exchange_code,
            app_code_verifier,
            device_name_raw,
            platform_raw,
            peer_id_raw,
            requested_scopes,
            Some(spec.canonical_origin),
        )?;
        let csrf_binding_id = csrf_binding_id
            .ok_or_else(|| HubError::internal("Missing csrf_binding_id for cookie device"))?;
        let csrf_token = sign_web_csrf_token(
            &self.csrf_key,
            &self.config.hub_id,
            &issued.device.tenant_id,
            &issued.device.account_id,
            &issued.device.device_id,
            spec.canonical_origin,
            &csrf_binding_id,
            ts,
        )?;
        let cookie_val = format_refresh_cookie_value(
            &self.cookie_bind_key,
            spec.expected_cookie_name,
            &self.config.hub_id,
            spec.canonical_origin,
            spec.scheme,
            spec.listen_port,
            &issued.device.account_id,
            &issued.device.device_id,
            &issued.refresh_token,
        )?;
        let set_cookie_header =
            build_set_refresh_cookie_header(spec.expected_cookie_name, &cookie_val, spec.scheme);
        Ok(CookieIssuedSession {
            user: Some(user_view),
            issued,
            csrf_token,
            set_cookie_header,
            recovered_from_receipt: false,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn consume_exchange_and_mint_device(
        &self,
        exchange_code: &str,
        app_code_verifier: Option<&str>,
        device_name_raw: Option<&str>,
        platform_raw: Option<&str>,
        peer_id_raw: Option<&str>,
        requested_scopes: Option<Vec<String>>,
        cookie_origin: Option<&str>,
    ) -> HubResult<(HubUserView, IssuedDeviceCredentials, Option<String>, i64)> {
        let code_trimmed = exchange_code.trim();
        if code_trimmed.is_empty() {
            return Err(oauth_state_invalid_err("Missing exchangeCode"));
        }
        let now = now_ms();
        let code_hash = sha256_hex(code_trimmed);
        let mut inner = self.inner.write().unwrap();

        let idx = inner
            .security_state
            .oauth_exchange_codes
            .iter()
            .position(|c| safe_equal_str(&c.code_hash, &code_hash))
            .ok_or_else(|| oauth_state_invalid_err("Invalid or unknown exchangeCode"))?;

        let entry = &mut inner.security_state.oauth_exchange_codes[idx];
        if entry.consumed_at_ms.is_some() || entry.expires_at_ms <= now {
            entry.consumed_at_ms.get_or_insert(now);
            let _ = self.persist_security_state(&mut inner);
            return Err(oauth_state_invalid_err("Exchange code expired or already used"));
        }

        if entry.client_kind != "web" && entry.app_pkce_challenge.is_none() {
            return Err(HubError::new(
                "OAUTH_PKCE_MISMATCH",
                "appCodeChallenge (S256) is required for native clients",
                StatusCode::UNAUTHORIZED,
            ));
        }

        if let Some(expected_challenge) = entry.app_pkce_challenge.as_deref() {
            let verifier = app_code_verifier
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    HubError::new(
                        "OAUTH_PKCE_MISMATCH",
                        "Missing appCodeVerifier for PKCE-bound exchange code",
                        StatusCode::UNAUTHORIZED,
                    )
                })?;
            if !safe_equal_str(&pkce_s256_challenge(verifier), expected_challenge) {
                let tid = entry.tenant_id.clone();
                let uid = entry.user_id.clone();
                Self::push_audit(
                    &mut inner,
                    "oauth.login_denied",
                    "deny",
                    Some(&tid),
                    Some(&uid),
                    None,
                    None,
                    Some("user"),
                    Some(&uid),
                    Some("OAUTH_PKCE_MISMATCH"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "OAUTH_PKCE_MISMATCH",
                    "PKCE appCodeVerifier mismatch",
                    StatusCode::UNAUTHORIZED,
                ));
            }
        }

        // Single-use consume
        entry.consumed_at_ms = Some(now);
        let (tenant_id, user_id, expected_ver, provider_str, client_kind) = (
            entry.tenant_id.clone(),
            entry.user_id.clone(),
            entry.user_token_version,
            entry.provider.clone(),
            entry.client_kind.clone(),
        );

        // Re-verify user active & token_version unchanged
        let user_view = {
            let u = inner
                .users_state
                .users
                .iter_mut()
                .find(|u| u.tenant_id == tenant_id && u.user_id == user_id)
                .ok_or_else(|| HubError::unauthorized("User missing"))?;
            if u.disabled || u.status == "disabled" {
                return Err(HubError::new(
                    "USER_DISABLED",
                    "USER_DISABLED",
                    StatusCode::FORBIDDEN,
                ));
            }
            if u.status != "active" {
                return Err(HubError::new(
                    "ACCOUNT_PENDING",
                    "ACCOUNT_PENDING",
                    StatusCode::FORBIDDEN,
                ));
            }
            if u.token_version != expected_ver {
                return Err(HubError::unauthorized("User session version changed"));
            }
            u.last_login_at_ms = Some(now);
            u.updated_at_ms = now;
            HubUserView::from(&*u)
        };
        self.persist_users_state(&mut inner)?;

        let default_platform = match client_kind.as_str() {
            "ios" => "ios",
            "android" => "android",
            "desktop" => "mac",
            _ => "web",
        };
        let platform = Self::normalize_platform_for_oauth(platform_raw.unwrap_or(default_platform))?;
        let device_name = device_name_raw
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("{}-oauth-client", platform));
        let scopes = Self::resolve_scopes_for_oauth(requested_scopes)?;

        let issued = self.register_device_locked(
            &mut inner,
            &user_view.tenant_id,
            &user_view.account_id,
            &user_view.user_id,
            &device_name,
            &platform,
            peer_id_raw.map(str::trim).filter(|s| !s.is_empty()),
            scopes,
            cookie_origin,
        )?;

        let auth_method = match provider_str.as_str() {
            "google" => "oauth_google",
            "github" => "oauth_github",
            _ => "oauth",
        };
        let mut csrf_binding_id = None;
        if let Some(dev) = inner
            .security_state
            .devices
            .iter_mut()
            .find(|d| d.device_id == issued.device.device_id)
        {
            dev.auth_method = Some(auth_method.to_string());
            dev.last_reauth_at_ms = Some(now);
            csrf_binding_id = dev.csrf_binding_id.clone();
        }

        // Prune consumed/expired codes
        inner
            .security_state
            .oauth_exchange_codes
            .retain(|c| c.expires_at_ms > now && c.consumed_at_ms.is_none());

        Self::push_audit(
            &mut inner,
            "oauth.exchange_completed",
            "allow",
            Some(&user_view.tenant_id),
            Some(&user_view.user_id),
            Some(&issued.device.device_id),
            None,
            Some("user"),
            Some(&user_view.user_id),
            Some("OK"),
        );
        self.persist_security_state(&mut inner)?;
        Ok((user_view, issued, csrf_binding_id, now))
    }

    pub fn oauth_unlink_identity(
        &self,
        ctx: &crate::models::RequestContext,
        provider_raw: &str,
        current_password: Option<&str>,
    ) -> HubResult<Value> {
        if !self.config.oauth.enabled {
            return Err(oauth_disabled_err());
        }
        let provider = OAuthProvider::parse(provider_raw)?;
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();

        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
        verify_recent_reauth_locked(&inner, ctx, current_password, now)?;

        let before = inner.users_state.clone();
        let user_has_password = inner
            .users_state
            .users
            .iter()
            .find(|u| u.tenant_id == ctx.tenant_id && u.user_id == ctx.actor_id)
            .ok_or_else(|| HubError::unauthorized("User not found"))?
            .password_hash
            .is_some();

        let target_idx = inner
            .users_state
            .oauth_identities
            .iter()
            .position(|x| {
                x.tenant_id == ctx.tenant_id
                    && x.user_id == ctx.actor_id
                    && x.provider == provider.as_str()
            })
            .ok_or_else(|| HubError::not_found("OAuth identity not linked"))?;

        let total_oauth_count = inner
            .users_state
            .oauth_identities
            .iter()
            .filter(|x| x.tenant_id == ctx.tenant_id && x.user_id == ctx.actor_id)
            .count();
        let remaining_oauth = total_oauth_count.saturating_sub(1);
        let remaining_methods = (user_has_password as usize) + remaining_oauth;
        if remaining_methods < 1 {
            Self::push_audit(
                &mut inner,
                "oauth.identity_unlinked",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("user"),
                Some(&ctx.actor_id),
                Some("LAST_LOGIN_METHOD"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::conflict(
                "LAST_LOGIN_METHOD",
                "Cannot unlink your last remaining login method",
            ));
        }

        inner.users_state.oauth_identities.remove(target_idx);
        Self::push_audit(
            &mut inner,
            "oauth.identity_unlinked",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("user"),
            Some(&ctx.actor_id),
            Some("OK"),
        );
        if let Err(e) = self.persist_users_state(&mut inner) {
            inner.users_state = before;
            return Err(e);
        }
        self.persist_security_state(&mut inner)?;
        Ok(json!({ "ok": true, "unlinkedProvider": provider.as_str() }))
    }
}

fn issue_exchange_code_locked(
    inner: &mut HubInner,
    flow: &PersistedOAuthFlow,
    user_id: &str,
    user_token_version: u64,
    now: i64,
) -> String {
    let client_kind = OAuthClientKind::parse(Some(&flow.client_kind)).unwrap_or(OAuthClientKind::Web);
    let code = format!("oexch_{}", random_base64url(32));
    inner
        .security_state
        .oauth_exchange_codes
        .retain(|c| c.expires_at_ms > now && c.consumed_at_ms.is_none());
    inner
        .security_state
        .oauth_exchange_codes
        .push(PersistedOAuthExchangeCode {
            code_hash: sha256_hex(&code),
            tenant_id: flow.tenant_id.clone(),
            user_id: user_id.to_string(),
            user_token_version,
            provider: flow.provider.clone(),
            client_kind: flow.client_kind.clone(),
            app_pkce_challenge: flow.app_pkce_challenge.clone(),
            created_at_ms: now,
            expires_at_ms: now + client_kind.exchange_ttl_ms(),
            consumed_at_ms: None,
        });
    code
}

fn build_provider_authorize_url(
    provider: OAuthProvider,
    pcfg: &OAuthProviderConfig,
    hub_callback_uri: &str,
    state: &str,
    pkce_challenge: &str,
    nonce: Option<&str>,
) -> HubResult<String> {
    let base = match provider {
        OAuthProvider::Google => pcfg.auth_url.as_deref().unwrap_or(GOOGLE_DEFAULT_AUTH_URL),
        OAuthProvider::Github => pcfg.auth_url.as_deref().unwrap_or(GITHUB_DEFAULT_AUTH_URL),
    };
    let mut url = Url::parse(base).map_err(|_| HubError::internal("Invalid OAuth authorize URL"))?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("response_type", "code");
        q.append_pair("client_id", &pcfg.client_id);
        q.append_pair("redirect_uri", hub_callback_uri);
        q.append_pair("state", state);
        q.append_pair("code_challenge", pkce_challenge);
        q.append_pair("code_challenge_method", "S256");
        match provider {
            OAuthProvider::Google => {
                q.append_pair("scope", "openid email profile");
                if let Some(n) = nonce {
                    q.append_pair("nonce", n);
                }
            }
            OAuthProvider::Github => {
                q.append_pair("scope", "read:user user:email");
            }
        }
    }
    Ok(url.to_string())
}
