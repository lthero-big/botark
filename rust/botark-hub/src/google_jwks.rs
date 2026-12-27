//! Google OIDC JWKS cache & RS256 `id_token` verifier (RHEA-724).
//!
//! Security invariants:
//! - Strictly accepts `alg == "RS256"` with non-empty `kid` (blocks `alg=none`, `HS256`, etc.).
//! - Verifies RSA PKCS#1 v1.5 SHA-256 signature via `ring::signature::RSA_PKCS1_2048_8192_SHA256`
//!   (rejects moduli < 2048 bits).
//! - Local JWKS cache with rate-limited refresh on unknown `kid` and strict fail-closed on
//!   offline/timeout/non-200/invalid-JSON (NEVER falls back to `/userinfo`).
//! - Constant-time `nonce` hash comparison (`sha256_hex(nonce) == expected_nonce_hash`).
//! - Requires `email_verified == true` and normalized lowercase email.

use axum::http::StatusCode;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ring::signature::{RsaPublicKeyComponents, RSA_PKCS1_2048_8192_SHA256};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

use crate::crypto::{safe_equal_str, sha256_hex};
use crate::error::{HubError, HubResult};

const DEFAULT_JWKS_CACHE_TTL_SECS: u64 = 300;
const MIN_JWKS_CACHE_TTL_SECS: u64 = 60;
const MAX_JWKS_CACHE_TTL_SECS: u64 = 3600;
const MIN_JWKS_REFRESH_INTERVAL_SECS: u64 = 10;
const MAX_CLOCK_SKEW_SECS: i64 = 60;
const MAX_IAT_FUTURE_SKEW_SECS: i64 = 300;
const MIN_RSA_MODULUS_BYTES: usize = 256; // 2048-bit minimum

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JwkRsaKey {
    pub kty: String,
    #[serde(default)]
    pub alg: Option<String>,
    #[serde(default)]
    pub r#use: Option<String>,
    pub kid: String,
    pub n: String,
    pub e: String,
}

#[derive(Debug, Clone)]
pub struct CachedRsaKey {
    pub n_bytes: Vec<u8>,
    pub e_bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct VerifiedGoogleIdentity {
    pub subject: String,
    pub email: String,
    pub email_verified: bool,
    pub display_name: Option<String>,
}

#[derive(Debug, Default)]
struct JwksCacheInner {
    keys: HashMap<String, CachedRsaKey>,
    fetched_at: Option<Instant>,
    expires_at: Option<Instant>,
    last_refresh_attempt: Option<Instant>,
}

pub struct GoogleJwksCache {
    inner: RwLock<JwksCacheInner>,
    min_refresh_interval: Duration,
}

impl Default for GoogleJwksCache {
    fn default() -> Self {
        Self::new()
    }
}

impl GoogleJwksCache {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(JwksCacheInner::default()),
            min_refresh_interval: Duration::from_secs(MIN_JWKS_REFRESH_INTERVAL_SECS),
        }
    }

    pub fn new_with_refresh_interval(min_refresh_interval: Duration) -> Self {
        Self {
            inner: RwLock::new(JwksCacheInner::default()),
            min_refresh_interval,
        }
    }

    /// Clears cached JWKS entries (primarily for tests).
    pub async fn clear(&self) {
        let mut guard = self.inner.write().await;
        guard.keys.clear();
        guard.fetched_at = None;
        guard.expires_at = None;
        guard.last_refresh_attempt = None;
    }

    /// Fetches and verifies a Google OIDC `id_token` against the JWKS endpoint with caching
    /// and rate-limited refresh on unknown `kid`. Strictly fail-closed on network/JWKS failure.
    #[allow(clippy::too_many_arguments)]
    pub async fn verify_id_token(
        &self,
        http: &reqwest::Client,
        jwks_url: &str,
        id_token: &str,
        expected_issuer: &str,
        expected_audience: &str,
        expected_nonce_hash: &str,
        now_sec: i64,
    ) -> HubResult<VerifiedGoogleIdentity> {
        let (header, claims, signing_input, sig_bytes) = parse_jwt_parts(id_token)?;
        let kid = validate_jwt_header(&header)?;

        let key = self.resolve_key(http, jwks_url, &kid).await?;
        verify_rs256_with_key(&key, signing_input.as_bytes(), &sig_bytes)?;
        validate_google_claims(
            &claims,
            expected_issuer,
            expected_audience,
            expected_nonce_hash,
            now_sec,
        )
    }

    async fn resolve_key(
        &self,
        http: &reqwest::Client,
        jwks_url: &str,
        kid: &str,
    ) -> HubResult<CachedRsaKey> {
        let now = Instant::now();
        {
            let guard = self.inner.read().await;
            let not_expired = guard.expires_at.is_some_and(|exp| exp > now);
            if not_expired {
                if let Some(k) = guard.keys.get(kid) {
                    return Ok(k.clone());
                }
            }
        }

        // Single-flight write lock refresh (rate-limited for unknown kids to prevent JWKS DoS).
        let mut guard = self.inner.write().await;
        let now = Instant::now();
        let not_expired = guard.expires_at.is_some_and(|exp| exp > now);
        if not_expired {
            if let Some(k) = guard.keys.get(kid) {
                return Ok(k.clone());
            }
        }

        let can_refresh = match guard.last_refresh_attempt {
            None => true,
            Some(last) => !not_expired || now.duration_since(last) >= self.min_refresh_interval,
        };
        if !can_refresh {
            return Err(oauth_provider_error(
                "Unknown Google OIDC signing key and JWKS refresh is rate-limited",
            ));
        }

        guard.last_refresh_attempt = Some(now);
        let (parsed_keys, ttl_secs) = fetch_jwks(http, jwks_url).await?;
        guard.keys = parsed_keys;
        guard.fetched_at = Some(now);
        guard.expires_at = Some(now + Duration::from_secs(ttl_secs));

        guard
            .keys
            .get(kid)
            .cloned()
            .ok_or_else(|| oauth_provider_error("Google OIDC signing key id not found in JWKS"))
    }
}

/// Pure offline verification against an explicit JWKS key slice (used by unit & vector tests).
pub fn verify_google_id_token_with_keys(
    id_token: &str,
    keys: &[JwkRsaKey],
    expected_issuer: &str,
    expected_audience: &str,
    expected_nonce_hash: &str,
    now_sec: i64,
) -> HubResult<VerifiedGoogleIdentity> {
    let (header, claims, signing_input, sig_bytes) = parse_jwt_parts(id_token)?;
    let kid = validate_jwt_header(&header)?;
    let jwk = keys
        .iter()
        .find(|k| k.kty == "RSA" && k.kid == kid)
        .ok_or_else(|| oauth_provider_error("Google OIDC signing key id not found"))?;
    let cached = decode_jwk_rsa_key(jwk)?;
    verify_rs256_with_key(&cached, signing_input.as_bytes(), &sig_bytes)?;
    validate_google_claims(
        &claims,
        expected_issuer,
        expected_audience,
        expected_nonce_hash,
        now_sec,
    )
}

fn oauth_provider_error(msg: impl Into<String>) -> HubError {
    HubError::new("OAUTH_PROVIDER_ERROR", msg, StatusCode::FORBIDDEN)
}

fn parse_jwt_parts(id_token: &str) -> HubResult<(Value, Value, String, Vec<u8>)> {
    let parts: Vec<&str> = id_token.split('.').collect();
    if parts.len() != 3 || parts[0].is_empty() || parts[1].is_empty() || parts[2].is_empty() {
        return Err(oauth_provider_error("Malformed Google id_token"));
    }
    let header_bytes = URL_SAFE_NO_PAD
        .decode(parts[0])
        .map_err(|_| oauth_provider_error("Invalid Google id_token header encoding"))?;
    let payload_bytes = URL_SAFE_NO_PAD
        .decode(parts[1])
        .map_err(|_| oauth_provider_error("Invalid Google id_token payload encoding"))?;
    let sig_bytes = URL_SAFE_NO_PAD
        .decode(parts[2])
        .map_err(|_| oauth_provider_error("Invalid Google id_token signature encoding"))?;
    let header: Value = serde_json::from_slice(&header_bytes)
        .map_err(|_| oauth_provider_error("Invalid Google id_token header JSON"))?;
    let claims: Value = serde_json::from_slice(&payload_bytes)
        .map_err(|_| oauth_provider_error("Invalid Google id_token claims JSON"))?;
    Ok((header, claims, format!("{}.{}", parts[0], parts[1]), sig_bytes))
}

fn validate_jwt_header(header: &Value) -> HubResult<String> {
    let alg = header.get("alg").and_then(Value::as_str).unwrap_or("");
    if alg != "RS256" {
        return Err(oauth_provider_error(
            "Unsupported Google id_token signing algorithm (RS256 required)",
        ));
    }
    let kid = header
        .get("kid")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| oauth_provider_error("Missing Google id_token kid header"))?;
    Ok(kid.to_string())
}

fn decode_jwk_rsa_key(jwk: &JwkRsaKey) -> HubResult<CachedRsaKey> {
    if jwk.kty != "RSA" {
        return Err(oauth_provider_error("Non-RSA JWK rejected"));
    }
    if let Some(alg) = jwk.alg.as_deref() {
        if alg != "RS256" {
            return Err(oauth_provider_error("Non-RS256 JWK rejected"));
        }
    }
    let n_bytes = URL_SAFE_NO_PAD
        .decode(&jwk.n)
        .map_err(|_| oauth_provider_error("Invalid JWK RSA modulus"))?;
    let e_bytes = URL_SAFE_NO_PAD
        .decode(&jwk.e)
        .map_err(|_| oauth_provider_error("Invalid JWK RSA exponent"))?;
    if n_bytes.len() < MIN_RSA_MODULUS_BYTES || e_bytes.is_empty() {
        return Err(oauth_provider_error("Weak or malformed RSA JWK"));
    }
    Ok(CachedRsaKey { n_bytes, e_bytes })
}

fn verify_rs256_with_key(
    key: &CachedRsaKey,
    signing_input: &[u8],
    sig_bytes: &[u8],
) -> HubResult<()> {
    let public_key = RsaPublicKeyComponents {
        n: key.n_bytes.as_slice(),
        e: key.e_bytes.as_slice(),
    };
    public_key
        .verify(&RSA_PKCS1_2048_8192_SHA256, signing_input, sig_bytes)
        .map_err(|_| oauth_provider_error("Google id_token RS256 signature verification failed"))
}

fn validate_google_claims(
    claims: &Value,
    expected_issuer: &str,
    expected_audience: &str,
    expected_nonce_hash: &str,
    now_sec: i64,
) -> HubResult<VerifiedGoogleIdentity> {
    let iss = claims.get("iss").and_then(Value::as_str).unwrap_or("");
    let iss_ok = iss == expected_issuer
        || (expected_issuer == "https://accounts.google.com" && iss == "accounts.google.com");
    if !iss_ok {
        return Err(oauth_provider_error("Google id_token issuer mismatch"));
    }

    let aud_ok = match claims.get("aud") {
        Some(Value::String(s)) => safe_equal_str(s, expected_audience),
        Some(Value::Array(arr)) => {
            let contains = arr
                .iter()
                .filter_map(Value::as_str)
                .any(|s| safe_equal_str(s, expected_audience));
            let azp_ok = claims
                .get("azp")
                .and_then(Value::as_str)
                .is_some_and(|azp| safe_equal_str(azp, expected_audience));
            contains && azp_ok
        }
        _ => false,
    };
    if !aud_ok {
        return Err(oauth_provider_error("Google id_token audience mismatch"));
    }

    let exp = claims
        .get("exp")
        .and_then(Value::as_i64)
        .ok_or_else(|| oauth_provider_error("Missing Google id_token exp claim"))?;
    if exp <= now_sec - MAX_CLOCK_SKEW_SECS {
        return Err(oauth_provider_error("Google id_token expired"));
    }
    if let Some(iat) = claims.get("iat").and_then(Value::as_i64) {
        if iat > now_sec + MAX_IAT_FUTURE_SKEW_SECS {
            return Err(oauth_provider_error("Google id_token iat is in the future"));
        }
    }

    let nonce = claims
        .get("nonce")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            HubError::new(
                "OAUTH_NONCE_MISMATCH",
                "Missing Google id_token nonce",
                StatusCode::FORBIDDEN,
            )
        })?;
    if !safe_equal_str(&sha256_hex(nonce), expected_nonce_hash) {
        return Err(HubError::new(
            "OAUTH_NONCE_MISMATCH",
            "Google id_token nonce mismatch",
            StatusCode::FORBIDDEN,
        ));
    }

    let subject = claims
        .get("sub")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 255)
        .ok_or_else(|| oauth_provider_error("Missing Google id_token sub claim"))?
        .to_string();

    let email_verified = claims
        .get("email_verified")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let email = claims
        .get("email")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && s.contains('@') && s.len() <= 254);

    let verified_email = match (email_verified, email) {
        (true, Some(addr)) => addr,
        _ => {
            return Err(HubError::new(
                "VERIFIED_EMAIL_REQUIRED",
                "Verified email is required for OAuth authentication",
                StatusCode::FORBIDDEN,
            ))
        }
    };

    let display_name = claims
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(64).collect());

    Ok(VerifiedGoogleIdentity {
        subject,
        email: verified_email,
        email_verified: true,
        display_name,
    })
}

async fn fetch_jwks(
    http: &reqwest::Client,
    jwks_url: &str,
) -> HubResult<(HashMap<String, CachedRsaKey>, u64)> {
    let resp = http
        .get(jwks_url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| oauth_provider_error("Failed to fetch Google JWKS (fail-closed)"))?;

    if !resp.status().is_success() {
        return Err(oauth_provider_error(format!(
            "Google JWKS endpoint returned HTTP {}",
            resp.status().as_u16()
        )));
    }

    let ttl_secs = resp
        .headers()
        .get(reqwest::header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_cache_control_max_age)
        .unwrap_or(DEFAULT_JWKS_CACHE_TTL_SECS)
        .clamp(MIN_JWKS_CACHE_TTL_SECS, MAX_JWKS_CACHE_TTL_SECS);

    let body: Value = resp
        .json()
        .await
        .map_err(|_| oauth_provider_error("Invalid Google JWKS JSON payload"))?;
    let raw_keys = body
        .get("keys")
        .and_then(Value::as_array)
        .ok_or_else(|| oauth_provider_error("Google JWKS missing keys array"))?;

    let mut map = HashMap::new();
    for item in raw_keys {
        if let Ok(jwk) = serde_json::from_value::<JwkRsaKey>(item.clone()) {
            if let Ok(cached) = decode_jwk_rsa_key(&jwk) {
                map.insert(jwk.kid, cached);
            }
        }
    }
    if map.is_empty() {
        return Err(oauth_provider_error("Google JWKS contained no valid RSA keys"));
    }
    Ok((map, ttl_secs))
}

fn parse_cache_control_max_age(header_val: &str) -> Option<u64> {
    for part in header_val.split(',') {
        let trimmed = part.trim().to_ascii_lowercase();
        if let Some(rest) = trimmed.strip_prefix("max-age=") {
            if let Ok(secs) = rest.trim().parse::<u64>() {
                return Some(secs);
            }
        }
    }
    None
}
