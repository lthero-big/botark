//! RHEA-724 Optional Google / GitHub OAuth Security Negative & Positive Test Suite.
//!
//! 100% offline / loopback synthetic Mock OIDC/OAuth IdP only — zero real Client Secrets,
//! zero external network dependencies.
//!
//! Covers:
//! - NV-AUTH-03: Empty DB + OAuth enabled must never bootstrap first admin
//! - NV-AUTH-08: Default-off (`BOTARK_HUB_OAUTH_ENABLED=false`) & per-provider fail-closed (`404 OAUTH_DISABLED`)
//! - NV-AUTH-09: Unknown OAuth user rejected (`403 INVITATION_REQUIRED`, zero user/identity/session)
//! - NV-AUTH-10: Tampered / missing-cookie / cross-browser / provider-mismatch / replayed `state` (`403 OAUTH_STATE_INVALID`)
//! - NV-AUTH-11: Upstream PKCE mismatch, `302` redirect trap (`Redirect::none()`), app PKCE mismatch (`401 OAUTH_PKCE_MISMATCH`), exchange code replay
//! - NV-AUTH-12: All 12 Google OIDC RS256 JWKS vectors + JWKS rotation + offline 503 fail-closed (`ring`)
//! - NV-AUTH-13: GitHub unverified primary, non-primary verified only, empty emails (`403 VERIFIED_EMAIL_REQUIRED`)
//! - NV-AUTH-14: Illegal `redirect_uri`, open redirect `returnTo`, RFC 8252 desktop bounds, spoofed `Host` / `X-Forwarded-Host`
//! - NV-AUTH-15: Same-email takeover blocked for BOTH active local users AND admin-precreated `pending` users (even with valid invite) -> `409 ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED`
//! - NV-AUTH-16: Cross-account link hijack (`409 IDENTITY_IN_USE`), duplicate provider (`409 PROVIDER_ALREADY_LINKED`), stale re-auth (`403 REAUTH_REQUIRED`)
//! - NV-AUTH-17: Unlinking last login method on OAuth-only account blocked (`409 LAST_LOGIN_METHOD`); allowed when password exists
//! - POS-OAUTH & RHEA-710 dual-track exchange: Invite-based OAuth user creation, `target_email` lock, disabled user rejection, and RHEA-710 Cookie-enabled & Cookie-disabled exchange parity.

use axum::http::header;
use botark_hub::google_jwks::{verify_google_id_token_with_keys, GoogleJwksCache, JwkRsaKey};
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::CookieRefreshMode;
use botark_hub::oauth::{
    pkce_s256_challenge, validate_client_redirect_uri, validate_public_origin, OAuthClientKind,
    OAuthConfig, OAuthProvider, OAuthProviderConfig,
};
use botark_hub::crypto::{now_ms, random_base64url};
use botark_hub::delegation::DelegationEngine;
use botark_hub::server::{build_router_for_port, AppState};
use botark_hub::storage::InMemoryStorageBackend;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use zeroize::Zeroizing;

const SYNTH_GOOGLE_CLIENT_ID: &str = "synth-google-client-rhea724.apps.example.test";
const SYNTH_GOOGLE_CLIENT_SECRET: &str = "synth_test_only_google_secret_rhea724_not_real";
const SYNTH_GITHUB_CLIENT_ID: &str = "synth_github_client_rhea724";
const SYNTH_GITHUB_CLIENT_SECRET: &str = "synth_test_only_github_secret_rhea724_not_real";

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

struct SyntheticIdpProcess {
    child: Child,
    base_url: String,
}

impl SyntheticIdpProcess {
    fn spawn() -> Self {
        let script = repo_root().join("docs/architecture/fixtures/rhea-724/synthetic_idp_server.py");
        let mut child = Command::new("python3")
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .arg(&script)
            .arg("--port")
            .arg("0")
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("failed to spawn synthetic_idp_server.py");
        let stdout = child.stdout.take().expect("missing stdout");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader
            .read_line(&mut line)
            .expect("failed reading synthetic_idp_server startup line");
        let info: Value = serde_json::from_str(line.trim())
            .unwrap_or_else(|e| panic!("invalid startup JSON {:?}: {}", line, e));
        let port = info["port"].as_u64().expect("missing port");
        Self {
            child,
            base_url: format!("http://127.0.0.1:{}", port),
        }
    }
}

impl Drop for SyntheticIdpProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct TestHubServer {
    hub: Arc<HubEngine>,
    base_url: String,
    port: u16,
    http: reqwest::Client,
}

impl TestHubServer {
    async fn start(mut config: HubConfig) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let port = addr.port();
        let base_url = format!("http://127.0.0.1:{}", port);

        if config.oauth.enabled && config.oauth.public_origin.is_none() {
            config.oauth.public_origin = Some(base_url.clone());
            config.oauth.allow_loopback_http_origin = true;
        }
        if config.allowed_origins.is_empty() {
            config.allowed_origins = vec![base_url.clone()];
        }

        let storage = Arc::new(InMemoryStorageBackend::default());
        let hub = HubEngine::new(config, storage).unwrap();
        let state = AppState {
            hub: Arc::clone(&hub),
            delegation: DelegationEngine::new(),
        };
        let app = build_router_for_port(state, port);
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });

        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();

        Self {
            hub,
            base_url,
            port,
            http,
        }
    }

    fn replay_headers() -> [(String, String); 2] {
        [
            ("x-hub-timestamp".to_string(), now_ms().to_string()),
            ("x-hub-nonce".to_string(), random_base64url(16)),
        ]
    }
}

fn enabled_oauth_config(idp_base: &str, cookie_mode: CookieRefreshMode) -> HubConfig {
    let mut cfg = HubConfig {
        cookie_refresh_mode: cookie_mode,
        ..HubConfig::default()
    };
    cfg.oauth = OAuthConfig {
        enabled: true,
        public_origin: None, // filled with loopback server origin in TestHubServer::start
        allow_loopback_http_origin: true,
        google: OAuthProviderConfig {
            enabled: true,
            client_id: SYNTH_GOOGLE_CLIENT_ID.to_string(),
            client_secret: Zeroizing::new(SYNTH_GOOGLE_CLIENT_SECRET.to_string()),
            auth_url: Some(format!("{}/google/authorize", idp_base)),
            token_url: Some(format!("{}/google/token", idp_base)),
            jwks_url: Some(format!("{}/google/jwks.json", idp_base)),
            issuer: Some("https://accounts.google.com".to_string()),
            api_base_url: None,
        },
        github: OAuthProviderConfig {
            enabled: true,
            client_id: SYNTH_GITHUB_CLIENT_ID.to_string(),
            client_secret: Zeroizing::new(SYNTH_GITHUB_CLIENT_SECRET.to_string()),
            auth_url: Some(format!("{}/github/login/oauth/authorize", idp_base)),
            token_url: Some(format!("{}/github/login/oauth/access_token", idp_base)),
            jwks_url: None,
            issuer: None,
            api_base_url: Some(format!("{}/github", idp_base)),
        },
    };
    cfg
}

fn extract_cookie_pair(resp: &reqwest::Response, name: &str) -> Option<String> {
    for val in resp.headers().get_all(header::SET_COOKIE) {
        if let Ok(s) = val.to_str() {
            if let Some(first) = s.split(';').next() {
                if first.starts_with(&format!("{}=", name)) {
                    return Some(first.to_string());
                }
            }
        }
    }
    None
}

async fn run_synthetic_idp_authorize(
    http: &reqwest::Client,
    authorize_url: &str,
    extra_params: &[(&str, &str)],
) -> (String, String) {
    let mut u = url::Url::parse(authorize_url).unwrap();
    {
        let mut q = u.query_pairs_mut();
        for (k, v) in extra_params {
            q.append_pair(k, v);
        }
    }
    let resp = http.get(u.as_str()).send().await.unwrap();
    assert_eq!(resp.status().as_u16(), 302);
    let loc = resp
        .headers()
        .get(header::LOCATION)
        .unwrap()
        .to_str()
        .unwrap();
    let parsed = url::Url::parse(loc).unwrap();
    let qp: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
    (
        qp.get("code").cloned().unwrap_or_default(),
        qp.get("state").cloned().unwrap_or_default(),
    )
}

async fn bootstrap_admin(srv: &TestHubServer, email: &str) -> (String, String) {
    let boot = srv.hub.issue_bootstrap().unwrap();
    let user = srv
        .hub
        .register_governed(
            &json!({
                "username": "admin_synth",
                "email": email,
                "password": "StrongAdminPassword!1234",
                "bootstrapToken": boot
            }),
            true,
        )
        .unwrap();
    let (_, temp_issued) = srv
        .hub
        .authenticate_password_and_login(
            "127.0.0.1",
            email,
            "StrongAdminPassword!1234",
            None,
            Some("admin-device-init"),
            Some("web"),
            None,
            Some(vec![
                "sync:read".into(),
                "sync:write".into(),
                "device:manage".into(),
            ]),
        )
        .unwrap();
    let mut ch_req = srv
        .http
        .post(format!("{}/api/hub/v1/auth/password/change", srv.base_url))
        .bearer_auth(&temp_issued.access_token)
        .json(&json!({
            "currentPassword": "StrongAdminPassword!1234",
            "newPassword": "RotatedAdminPassword!5678"
        }));
    for (k, v) in TestHubServer::replay_headers() {
        ch_req = ch_req.header(k, v);
    }
    assert_eq!(ch_req.send().await.unwrap().status().as_u16(), 200);
    let (_, issued) = srv
        .hub
        .authenticate_password_and_login(
            "127.0.0.1",
            email,
            "RotatedAdminPassword!5678",
            None,
            Some("admin-device"),
            Some("web"),
            None,
            Some(vec![
                "sync:read".into(),
                "sync:write".into(),
                "device:manage".into(),
            ]),
        )
        .unwrap();
    (user.user_id, issued.access_token)
}

async fn create_invite(
    srv: &TestHubServer,
    admin_token: &str,
    target_email: Option<&str>,
    max_uses: u64,
) -> (String, String) {
    let mut req = srv
        .http
        .post(format!("{}/api/hub/v1/admin/invites", srv.base_url))
        .bearer_auth(admin_token)
        .json(&json!({
            "role": "member",
            "maxUses": max_uses,
            "targetEmail": target_email
        }));
    for (k, v) in TestHubServer::replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.send().await.unwrap();
    assert_eq!(resp.status().as_u16(), 201);
    let body: Value = resp.json().await.unwrap();
    (
        body["invite"]["inviteId"].as_str().unwrap().to_string(),
        body["inviteToken"].as_str().unwrap().to_string(),
    )
}

// ===========================================================================
// 1. NV-AUTH-08: Default-Off & Config Fail-Closed
// ===========================================================================

#[tokio::test]
async fn nv_auth_08_default_off_and_per_provider_fail_closed() {
    let srv = TestHubServer::start(HubConfig::default()).await;

    // /health and /auth/methods advertise empty oauthProviders and never leak secrets
    let health: Value = srv
        .http
        .get(format!("{}/api/hub/v1/health", srv.base_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["auth"]["oauthProviders"], json!([]));

    let methods: Value = srv
        .http
        .get(format!("{}/api/hub/v1/auth/methods", srv.base_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(methods["oauthProviders"], json!([]));

    // Every /api/hub/v1/auth/oauth/* route returns 404 OAUTH_DISABLED when disabled
    let checks = vec![
        srv.http
            .get(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
            .send()
            .await
            .unwrap(),
        srv.http
            .post(format!("{}/api/hub/v1/auth/oauth/github/start", srv.base_url))
            .json(&json!({}))
            .send()
            .await
            .unwrap(),
        srv.http
            .get(format!(
                "{}/api/hub/v1/auth/oauth/google/callback?code=x&state=y",
                srv.base_url
            ))
            .send()
            .await
            .unwrap(),
        srv.http
            .post(format!(
                "{}/api/hub/v1/auth/oauth/google/link/start",
                srv.base_url
            ))
            .json(&json!({}))
            .send()
            .await
            .unwrap(),
        srv.http
            .post(format!("{}/api/hub/v1/auth/oauth/exchange", srv.base_url))
            .json(&json!({"exchangeCode": "abc"}))
            .send()
            .await
            .unwrap(),
        srv.http
            .delete(format!("{}/api/hub/v1/auth/oauth/google", srv.base_url))
            .send()
            .await
            .unwrap(),
    ];
    for resp in checks {
        assert_eq!(resp.status().as_u16(), 404);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["code"], "OAUTH_DISABLED");
    }

    // Config parser fail-closed checks: non-HTTPS public origin, wildcard, non-loopback override
    assert!(validate_public_origin("http://bots.example.test", false).is_err());
    assert!(validate_public_origin("https://*.example.test", false).is_err());
    assert!(validate_public_origin("https://bots.example.test/path", false).is_err());
    assert!(validate_public_origin("https://user:pass@bots.example.test", false).is_err());
    assert!(validate_public_origin("https://bots.example.test", false).is_ok());

    let bad_override = OAuthConfig::from_env_lookup(
        |k| match k {
            "BOTARK_HUB_OAUTH_ENABLED" => Some("true".into()),
            "BOTARK_HUB_OAUTH_GOOGLE_ENABLED" => Some("true".into()),
            "BOTARK_HUB_PUBLIC_ORIGIN" => Some("https://bots.example.test".into()),
            "BOTARK_HUB_OAUTH_GOOGLE_TOKEN_URL" => Some("https://evil.example.test/token".into()),
            _ => None,
        },
        false,
    );
    assert!(
        bad_override.is_err(),
        "non-loopback OAuth endpoint override must fail closed"
    );

    // Enabling global switch without provider client_secret still keeps oauthProviders empty
    let half_cfg = OAuthConfig::from_env_lookup(
        |k| match k {
            "BOTARK_HUB_OAUTH_ENABLED" => Some("true".into()),
            "BOTARK_HUB_OAUTH_GOOGLE_ENABLED" => Some("true".into()),
            "BOTARK_HUB_PUBLIC_ORIGIN" => Some("https://bots.example.test".into()),
            "BOTARK_HUB_OAUTH_GOOGLE_CLIENT_ID" => Some(SYNTH_GOOGLE_CLIENT_ID.into()),
            _ => None,
        },
        false,
    )
    .unwrap();
    assert!(half_cfg.enabled_providers().is_empty());
}

// ===========================================================================
// 2. NV-AUTH-12: All 12 Google OIDC RS256 JWKS Vectors + Rotation + Offline 503
// ===========================================================================

#[tokio::test]
async fn nv_auth_12_google_jwks_rs256_vectors_rotation_and_offline_fail_closed() {
    let fixtures_dir = repo_root().join("docs/architecture/fixtures/rhea-724");
    let jwks_doc: Value = serde_json::from_str(
        &std::fs::read_to_string(fixtures_dir.join("jwks_google_synthetic.json")).unwrap(),
    )
    .unwrap();
    let tokens_doc: Value = serde_json::from_str(
        &std::fs::read_to_string(fixtures_dir.join("google_id_tokens_synthetic.json")).unwrap(),
    )
    .unwrap();

    let active_keys: Vec<JwkRsaKey> = serde_json::from_value(jwks_doc["keys"].clone()).unwrap();
    let rotated_keys: Vec<JwkRsaKey> =
        serde_json::from_value(jwks_doc["rotatedKeysetForRefreshTest"]["keys"].clone()).unwrap();

    let expected_iss = tokens_doc["expectedIssuer"].as_str().unwrap();
    let expected_aud = tokens_doc["expectedAudience"].as_str().unwrap();
    let expected_nonce_hash = tokens_doc["expectedNonceHash"].as_str().unwrap();
    let ref_now = tokens_doc["referenceNowSec"].as_i64().unwrap();

    for case in tokens_doc["cases"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let jwt = case["jwt"].as_str().unwrap();
        if id == "GOOGLE-JWT-ROTATED-KID-PASSES-AFTER-REFRESH" {
            let err = verify_google_id_token_with_keys(
                jwt,
                &active_keys,
                expected_iss,
                expected_aud,
                expected_nonce_hash,
                ref_now,
            )
            .unwrap_err();
            assert_eq!(err.code, "OAUTH_PROVIDER_ERROR");
            let ok = verify_google_id_token_with_keys(
                jwt,
                &rotated_keys,
                expected_iss,
                expected_aud,
                expected_nonce_hash,
                ref_now,
            )
            .unwrap();
            assert_eq!(ok.email, "alice.synth@example.test");
        } else {
            let res = verify_google_id_token_with_keys(
                jwt,
                &active_keys,
                expected_iss,
                expected_aud,
                expected_nonce_hash,
                ref_now,
            );
            if case["expectValid"].as_bool().unwrap() {
                let ident = res.unwrap_or_else(|e| panic!("{} expected valid: {}", id, e));
                assert!(ident.email_verified);
                assert_eq!(ident.subject, "109876543210987654321");
            } else {
                let err = res.unwrap_err();
                assert_eq!(
                    err.code,
                    case["expectedErrorCode"].as_str().unwrap(),
                    "vector {} mismatch",
                    id
                );
            }
        }
    }

    // Live loopback JWKS cache test: offline 503 fails closed, rotation refreshes cleanly
    let idp = SyntheticIdpProcess::spawn();
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let cache = GoogleJwksCache::new_with_refresh_interval(Duration::from_millis(10));
    let jwks_url = format!("{}/google/jwks.json", idp.base_url);

    let valid_jwt = tokens_doc["cases"][0]["jwt"].as_str().unwrap();
    let rotated_jwt = tokens_doc["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "GOOGLE-JWT-ROTATED-KID-PASSES-AFTER-REFRESH")
        .unwrap()["jwt"]
        .as_str()
        .unwrap();

    // Cold fetch succeeds for k1
    let ok1 = cache
        .verify_id_token(
            &http,
            &jwks_url,
            valid_jwt,
            expected_iss,
            expected_aud,
            expected_nonce_hash,
            ref_now,
        )
        .await
        .unwrap();
    assert_eq!(ok1.subject, "109876543210987654321");

    // Put JWKS endpoint offline (503) -> unknown rotated kid must fail closed
    http.post(format!("{}/__control/jwks-mode", idp.base_url))
        .json(&json!({"mode": "offline_503"}))
        .send()
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let offline_err = cache
        .verify_id_token(
            &http,
            &jwks_url,
            rotated_jwt,
            expected_iss,
            expected_aud,
            expected_nonce_hash,
            ref_now,
        )
        .await
        .unwrap_err();
    assert_eq!(offline_err.code, "OAUTH_PROVIDER_ERROR");

    // Enable rotated k1+k2 -> cache refreshes and validates rotated_jwt
    http.post(format!("{}/__control/jwks-mode", idp.base_url))
        .json(&json!({"mode": "rotated_k1_k2"}))
        .send()
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let ok2 = cache
        .verify_id_token(
            &http,
            &jwks_url,
            rotated_jwt,
            expected_iss,
            expected_aud,
            expected_nonce_hash,
            ref_now,
        )
        .await
        .unwrap();
    assert_eq!(ok2.subject, "109876543210987654321");
}

// ===========================================================================
// 3. NV-AUTH-03 & NV-AUTH-09: Empty DB No First-Admin Takeover & Unknown User Denied
// ===========================================================================

#[tokio::test]
async fn nv_auth_03_and_09_empty_db_and_unknown_oauth_user_denied() {
    let idp = SyntheticIdpProcess::spawn();
    let srv =
        TestHubServer::start(enabled_oauth_config(&idp.base_url, CookieRefreshMode::Disabled))
            .await;

    // /health advertises both enabled providers (never leaks client_secret)
    let health_text = srv
        .http
        .get(format!("{}/api/hub/v1/health", srv.base_url))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!health_text.contains(SYNTH_GOOGLE_CLIENT_SECRET));
    assert!(!health_text.contains(SYNTH_GITHUB_CLIENT_SECRET));
    let health_json: Value = serde_json::from_str(&health_text).unwrap();
    assert_eq!(
        health_json["auth"]["oauthProviders"],
        json!(["google", "github"])
    );

    // NV-AUTH-03: Empty DB + Google OAuth callback -> 403 INVITATION_REQUIRED, 0 users created
    let start_resp = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({"clientKind": "web", "mode": "login"}))
        .send()
        .await
        .unwrap();
    assert_eq!(start_resp.status().as_u16(), 200);
    let flow_cookie = extract_cookie_pair(&start_resp, "botark_oauth_flow").unwrap();
    let start_body: Value = start_resp.json().await.unwrap();
    let (code, state) = run_synthetic_idp_authorize(
        &srv.http,
        start_body["authorizeUrl"].as_str().unwrap(),
        &[("email", "attacker.first@example.test")],
    )
    .await;

    let cb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, code, state
        ))
        .header(header::COOKIE, &flow_cookie)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(cb.status().as_u16(), 403);
    let cb_json: Value = cb.json().await.unwrap();
    assert_eq!(cb_json["code"], "INVITATION_REQUIRED");
    assert_eq!(srv.hub.inner.read().unwrap().users_state.users.len(), 0);
    assert_eq!(
        srv.hub
            .inner
            .read()
            .unwrap()
            .users_state
            .oauth_identities
            .len(),
        0
    );

    // Bootstrap an admin, then test NV-AUTH-09 unknown GitHub user
    let _ = bootstrap_admin(&srv, "admin@example.test").await;
    let gh_start = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/github/start", srv.base_url))
        .json(&json!({"clientKind": "web"}))
        .send()
        .await
        .unwrap();
    let gh_cookie = extract_cookie_pair(&gh_start, "botark_oauth_flow").unwrap();
    let gh_start_body: Value = gh_start.json().await.unwrap();
    let (gh_code, gh_state) = run_synthetic_idp_authorize(
        &srv.http,
        gh_start_body["authorizeUrl"].as_str().unwrap(),
        &[("email", "stranger.github@example.test"), ("user_id", "888111")],
    )
    .await;
    let gh_cb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/github/callback?code={}&state={}",
            srv.base_url, gh_code, gh_state
        ))
        .header(header::COOKIE, &gh_cookie)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(gh_cb.status().as_u16(), 403);
    assert_eq!(
        gh_cb.json::<Value>().await.unwrap()["code"],
        "INVITATION_REQUIRED"
    );
    // Only the 1 bootstrapped admin exists; zero stranger accounts/identities
    assert_eq!(srv.hub.inner.read().unwrap().users_state.users.len(), 1);
    assert_eq!(
        srv.hub
            .inner
            .read()
            .unwrap()
            .users_state
            .oauth_identities
            .len(),
        0
    );
}

// ===========================================================================
// 4. NV-AUTH-10 & NV-AUTH-11 & NV-AUTH-13 & NV-AUTH-14:
//    State/CSRF/Replay, PKCE/302 Trap, GitHub Emails, Redirect URI & Host Spoof
// ===========================================================================

#[tokio::test]
async fn nv_auth_10_11_13_14_state_pkce_github_emails_and_redirect_guards() {
    let idp = SyntheticIdpProcess::spawn();
    let srv =
        TestHubServer::start(enabled_oauth_config(&idp.base_url, CookieRefreshMode::Disabled))
            .await;
    let (_, admin_token) = bootstrap_admin(&srv, "admin@example.test").await;

    // --- NV-AUTH-14: Redirect URI allowlist + spoofed Host header ---
    assert!(validate_client_redirect_uri(
        OAuthClientKind::Desktop,
        OAuthProvider::Google,
        "https://bots.example.test",
        Some("http://127.0.0.1:49152/botark-oauth/callback"),
        None,
    )
    .is_ok());
    assert!(validate_client_redirect_uri(
        OAuthClientKind::Desktop,
        OAuthProvider::Google,
        "https://bots.example.test",
        Some("http://127.0.0.1:80/botark-oauth/callback"),
        None,
    )
    .is_err());
    assert!(validate_client_redirect_uri(
        OAuthClientKind::Desktop,
        OAuthProvider::Google,
        "https://bots.example.test",
        Some("http://127.0.0.1.evil.test:49152/botark-oauth/callback"),
        None,
    )
    .is_err());
    assert!(validate_client_redirect_uri(
        OAuthClientKind::Ios,
        OAuthProvider::Google,
        "https://bots.example.test",
        Some("botark://auth/callback"),
        None,
    )
    .is_ok());
    assert!(validate_client_redirect_uri(
        OAuthClientKind::Ios,
        OAuthProvider::Google,
        "https://bots.example.test",
        Some("botark://evil/callback"),
        None,
    )
    .is_err());
    assert!(validate_client_redirect_uri(
        OAuthClientKind::Web,
        OAuthProvider::Google,
        "https://bots.example.test",
        None,
        Some("//evil.example.test/phish"),
    )
    .is_err());

    // Spoofed X-Forwarded-Host must NEVER influence callback redirect_uri in authorizeUrl
    let spoof_start = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .header("x-forwarded-host", "evil.attacker.test")
        .json(&json!({"clientKind": "web", "returnTo": "/settings"}))
        .send()
        .await
        .unwrap();
    assert_eq!(spoof_start.status().as_u16(), 200);
    let spoof_body: Value = spoof_start.json().await.unwrap();
    let auth_url = spoof_body["authorizeUrl"].as_str().unwrap();
    assert!(!auth_url.contains("evil.attacker.test"));
    assert!(auth_url.contains(&url::form_urlencoded::byte_serialize(
        format!("{}/api/hub/v1/auth/oauth/google/callback", srv.base_url).as_bytes()
    )
    .collect::<String>()));

    // Open redirect attempt via /start HTTP endpoint -> 400 OAUTH_REDIRECT_INVALID
    let bad_redir = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({"clientKind": "web", "redirectUri": "https://evil.example.test/cb"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_redir.status().as_u16(), 400);
    assert_eq!(
        bad_redir.json::<Value>().await.unwrap()["code"],
        "OAUTH_REDIRECT_INVALID"
    );

    // --- NV-AUTH-10: Missing cookie / cross-browser cookie / tampered state / replay ---
    let s1 = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({"clientKind": "web"}))
        .send()
        .await
        .unwrap();
    let cookie1 = extract_cookie_pair(&s1, "botark_oauth_flow").unwrap();
    let state1 = s1.json::<Value>().await.unwrap()["state"]
        .as_str()
        .unwrap()
        .to_string();

    // Missing cookie -> 403 OAUTH_STATE_INVALID
    let no_cookie = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code=c1&state={}",
            srv.base_url, state1
        ))
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(no_cookie.status().as_u16(), 403);
    assert_eq!(
        no_cookie.json::<Value>().await.unwrap()["code"],
        "OAUTH_STATE_INVALID"
    );

    // Cross-browser wrong cookie -> 403 OAUTH_STATE_INVALID
    let wrong_cookie = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code=c1&state={}",
            srv.base_url, state1
        ))
        .header(header::COOKIE, "botark_oauth_flow=wrong_browser_cookie_val")
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_cookie.status().as_u16(), 403);
    assert_eq!(
        wrong_cookie.json::<Value>().await.unwrap()["code"],
        "OAUTH_STATE_INVALID"
    );

    // Provider mismatch (google state sent to github callback) -> 403 OAUTH_STATE_INVALID
    let wrong_provider = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/github/callback?code=c1&state={}",
            srv.base_url, state1
        ))
        .header(header::COOKIE, &cookie1)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_provider.status().as_u16(), 403);
    assert_eq!(
        wrong_provider.json::<Value>().await.unwrap()["code"],
        "OAUTH_STATE_INVALID"
    );

    // --- NV-AUTH-11: Upstream 302 redirect trap & upstream PKCE mismatch ---
    let trap_start = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({"clientKind": "web"}))
        .send()
        .await
        .unwrap();
    let trap_cookie = extract_cookie_pair(&trap_start, "botark_oauth_flow").unwrap();
    let trap_auth = trap_start.json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let (trap_code, trap_state) =
        run_synthetic_idp_authorize(&srv.http, &trap_auth, &[("scenario", "token_redirect_302")])
            .await;
    let trap_cb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, trap_code, trap_state
        ))
        .header(header::COOKIE, &trap_cookie)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(trap_cb.status().as_u16(), 403);
    assert_eq!(
        trap_cb.json::<Value>().await.unwrap()["code"],
        "OAUTH_PROVIDER_ERROR"
    );

    // Replay same consumed state -> 403 OAUTH_STATE_INVALID
    let replay_cb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, trap_code, trap_state
        ))
        .header(header::COOKIE, &trap_cookie)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(replay_cb.status().as_u16(), 403);
    assert_eq!(
        replay_cb.json::<Value>().await.unwrap()["code"],
        "OAUTH_STATE_INVALID"
    );

    // --- NV-AUTH-13: GitHub unverified primary, non-primary verified only, empty emails ---
    let (_, open_invite) = create_invite(&srv, &admin_token, None, 5).await;
    for scenario in [
        "unverified_primary_email",
        "non_primary_verified_only",
        "empty_emails",
    ] {
        let gs = srv
            .http
            .post(format!("{}/api/hub/v1/auth/oauth/github/start", srv.base_url))
            .json(&json!({"clientKind": "web", "inviteToken": open_invite}))
            .send()
            .await
            .unwrap();
        let gc = extract_cookie_pair(&gs, "botark_oauth_flow").unwrap();
        let gurl = gs.json::<Value>().await.unwrap()["authorizeUrl"]
            .as_str()
            .unwrap()
            .to_string();
        let (code, state) =
            run_synthetic_idp_authorize(&srv.http, &gurl, &[("scenario", scenario)]).await;
        let gcb = srv
            .http
            .get(format!(
                "{}/api/hub/v1/auth/oauth/github/callback?code={}&state={}",
                srv.base_url, code, state
            ))
            .header(header::COOKIE, &gc)
            .header(header::ACCEPT, "application/json")
            .send()
            .await
            .unwrap();
        assert_eq!(gcb.status().as_u16(), 403, "GitHub scenario {}", scenario);
        assert_eq!(
            gcb.json::<Value>().await.unwrap()["code"],
            "VERIFIED_EMAIL_REQUIRED",
            "GitHub scenario {}",
            scenario
        );
    }

    // --- NV-AUTH-11 (App PKCE): Electron RFC 8252 exchange wrong appCodeVerifier vs valid + replay ---
    let app_verifier = "rhea724_electron_app_code_verifier_0123456789ABCDEF";
    let app_challenge = pkce_s256_challenge(app_verifier);
    let (_, d_inv) = create_invite(&srv, &admin_token, Some("desktop.user@example.test"), 1).await;

    let ds = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({
            "clientKind": "desktop",
            "redirectUri": "http://127.0.0.1:49152/botark-oauth/callback",
            "inviteToken": d_inv,
            "appCodeChallenge": app_challenge,
            "appCodeChallengeMethod": "S256",
            "appState": "app_st_42"
        }))
        .send()
        .await
        .unwrap();
    let dc = extract_cookie_pair(&ds, "botark_oauth_flow").unwrap();
    let durl = ds.json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let (dcode, dstate) = run_synthetic_idp_authorize(
        &srv.http,
        &durl,
        &[("email", "desktop.user@example.test"), ("sub", "700001")],
    )
    .await;
    // Browser redirect mode (no Accept: application/json) -> 302 to 127.0.0.1:49152 with exchange_code & app_state
    let dcb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, dcode, dstate
        ))
        .header(header::COOKIE, &dc)
        .send()
        .await
        .unwrap();
    assert_eq!(dcb.status().as_u16(), 302);
    let loc = dcb
        .headers()
        .get(header::LOCATION)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(loc.starts_with("http://127.0.0.1:49152/botark-oauth/callback?"));
    assert!(!loc.contains("hubacc_") && !loc.contains("hubref_"));
    let loc_url = url::Url::parse(loc).unwrap();
    let lq: HashMap<String, String> = loc_url.query_pairs().into_owned().collect();
    assert_eq!(lq.get("app_state").map(String::as_str), Some("app_st_42"));
    let exch_code = lq.get("exchange_code").unwrap().clone();

    // Wrong appCodeVerifier -> 401 OAUTH_PKCE_MISMATCH
    let mut bad_ex = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/exchange", srv.base_url))
        .json(&json!({
            "exchangeCode": exch_code,
            "appCodeVerifier": "wrong_app_verifier_00000000000000000000000"
        }));
    for (k, v) in TestHubServer::replay_headers() {
        bad_ex = bad_ex.header(k, v);
    }
    let bad_ex_resp = bad_ex.send().await.unwrap();
    assert_eq!(bad_ex_resp.status().as_u16(), 401);
    assert_eq!(
        bad_ex_resp.json::<Value>().await.unwrap()["code"],
        "OAUTH_PKCE_MISMATCH"
    );

    // Correct appCodeVerifier -> 200 OK
    let mut ok_ex = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/exchange", srv.base_url))
        .json(&json!({
            "exchangeCode": exch_code,
            "appCodeVerifier": app_verifier,
            "platform": "mac"
        }));
    for (k, v) in TestHubServer::replay_headers() {
        ok_ex = ok_ex.header(k, v);
    }
    let ok_ex_resp = ok_ex.send().await.unwrap();
    assert_eq!(ok_ex_resp.status().as_u16(), 200);
    let ok_body: Value = ok_ex_resp.json().await.unwrap();
    assert!(ok_body["accessToken"].as_str().unwrap().starts_with("hubacc_"));
    assert!(ok_body["refreshToken"].as_str().unwrap().starts_with("hubref_"));

    // Replay same exchange_code -> 403 OAUTH_STATE_INVALID
    let mut rep_ex = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/exchange", srv.base_url))
        .json(&json!({
            "exchangeCode": exch_code,
            "appCodeVerifier": app_verifier
        }));
    for (k, v) in TestHubServer::replay_headers() {
        rep_ex = rep_ex.header(k, v);
    }
    let rep_resp = rep_ex.send().await.unwrap();
    assert_eq!(rep_resp.status().as_u16(), 403);
    assert_eq!(
        rep_resp.json::<Value>().await.unwrap()["code"],
        "OAUTH_STATE_INVALID"
    );
}

// ===========================================================================
// 5. NV-AUTH-15 / NV-AUTH-16 / NV-AUTH-17:
//    Anti-Takeover (incl. Pending), Explicit Link, Cross-Account Hijack, Unlink Guard
// ===========================================================================

#[tokio::test]
async fn nv_auth_15_16_17_anti_takeover_explicit_link_and_last_method_guard() {
    let idp = SyntheticIdpProcess::spawn();
    let srv =
        TestHubServer::start(enabled_oauth_config(&idp.base_url, CookieRefreshMode::Disabled))
            .await;
    let (_, admin_token) = bootstrap_admin(&srv, "admin@example.test").await;

    // Create active local user Alice & Mallory
    let (_, inv_a) = create_invite(&srv, &admin_token, Some("alice.local@example.test"), 1).await;
    srv.hub
        .register_governed(
            &json!({
                "username": "alice_local",
                "email": "alice.local@example.test",
                "password": "AliceStrongPassword!1234",
                "inviteToken": inv_a
            }),
            false,
        )
        .unwrap();
    let (_, alice_issued) = srv
        .hub
        .authenticate_password_and_login(
            "127.0.0.1",
            "alice.local@example.test",
            "AliceStrongPassword!1234",
            None,
            Some("alice-web"),
            Some("web"),
            None,
            Some(vec![
                "sync:read".into(),
                "sync:write".into(),
                "device:manage".into(),
            ]),
        )
        .unwrap();

    let (_, inv_m) = create_invite(&srv, &admin_token, Some("mallory@example.test"), 1).await;
    srv.hub
        .register_governed(
            &json!({
                "username": "mallory_local",
                "email": "mallory@example.test",
                "password": "MalloryStrongPassword!123",
                "inviteToken": inv_m
            }),
            false,
        )
        .unwrap();
    let (_, mallory_issued) = srv
        .hub
        .authenticate_password_and_login(
            "127.0.0.1",
            "mallory@example.test",
            "MalloryStrongPassword!123",
            None,
            Some("mallory-web"),
            Some("web"),
            None,
            Some(vec![
                "sync:read".into(),
                "sync:write".into(),
                "device:manage".into(),
            ]),
        )
        .unwrap();

    // Admin pre-creates a `pending` user bob.pending@example.test
    let mut precreate = srv
        .http
        .post(format!("{}/api/hub/v1/admin/users", srv.base_url))
        .bearer_auth(&admin_token)
        .json(&json!({
            "username": "bob_pending",
            "email": "bob.pending@example.test",
            "role": "member"
        }));
    for (k, v) in TestHubServer::replay_headers() {
        precreate = precreate.header(k, v);
    }
    let pre_resp = precreate.send().await.unwrap();
    assert_eq!(pre_resp.status().as_u16(), 201);
    let bob_uid = pre_resp.json::<Value>().await.unwrap()["user"]["userId"]
        .as_str()
        .unwrap()
        .to_string();
    // Mark bob status = pending
    let mut patch_bob = srv
        .http
        .patch(format!("{}/api/hub/v1/admin/users/{}", srv.base_url, bob_uid))
        .bearer_auth(&admin_token)
        .json(&json!({"status": "pending"}));
    for (k, v) in TestHubServer::replay_headers() {
        patch_bob = patch_bob.header(k, v);
    }
    assert_eq!(patch_bob.send().await.unwrap().status().as_u16(), 200);

    // --- NV-AUTH-15a: Same-email takeover on ACTIVE local user blocked ---
    let s_alice = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({"clientKind": "web"}))
        .send()
        .await
        .unwrap();
    let c_alice = extract_cookie_pair(&s_alice, "botark_oauth_flow").unwrap();
    let u_alice = s_alice.json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let (code, state) = run_synthetic_idp_authorize(
        &srv.http,
        &u_alice,
        &[("email", "alice.local@example.test"), ("sub", "500100")],
    )
    .await;
    let cb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, code, state
        ))
        .header(header::COOKIE, &c_alice)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(cb.status().as_u16(), 409);
    assert_eq!(
        cb.json::<Value>().await.unwrap()["code"],
        "ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED"
    );

    // --- NV-AUTH-15b: Same-email takeover on admin-precreated PENDING user blocked EVEN WITH valid invite ---
    let (inv_bob_id, inv_bob_tok) =
        create_invite(&srv, &admin_token, Some("bob.pending@example.test"), 1).await;
    let s_bob = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({"clientKind": "web", "inviteToken": inv_bob_tok}))
        .send()
        .await
        .unwrap();
    let c_bob = extract_cookie_pair(&s_bob, "botark_oauth_flow").unwrap();
    let u_bob = s_bob.json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let (bcode, bstate) = run_synthetic_idp_authorize(
        &srv.http,
        &u_bob,
        &[("email", "bob.pending@example.test"), ("sub", "500200")],
    )
    .await;
    let bcb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, bcode, bstate
        ))
        .header(header::COOKIE, &c_bob)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(bcb.status().as_u16(), 409);
    assert_eq!(
        bcb.json::<Value>().await.unwrap()["code"],
        "ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED"
    );
    // Invite must NOT have been consumed
    let inv_uses = srv
        .hub
        .inner
        .read()
        .unwrap()
        .users_state
        .invites
        .iter()
        .find(|v| v.invite_id == inv_bob_id)
        .unwrap()
        .uses;
    assert_eq!(inv_uses, 0);

    // --- Explicit Link Flow (Alice links Google) ---
    let mut link_start = srv
        .http
        .post(format!(
            "{}/api/hub/v1/auth/oauth/google/link/start",
            srv.base_url
        ))
        .bearer_auth(&alice_issued.access_token)
        .json(&json!({}));
    for (k, v) in TestHubServer::replay_headers() {
        link_start = link_start.header(k, v);
    }
    let link_resp = link_start.send().await.unwrap();
    assert_eq!(link_resp.status().as_u16(), 200);
    let link_body: Value = link_resp.json().await.unwrap();
    let hub_start_url = link_body["authorizeUrl"].as_str().unwrap();
    assert!(hub_start_url.starts_with(&srv.base_url));

    let flow_resp = srv
        .http
        .get(hub_start_url)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(flow_resp.status().as_u16(), 200);
    let link_cookie = extract_cookie_pair(&flow_resp, "botark_oauth_flow").unwrap();
    let idp_url = flow_resp.json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let (lcode, lstate) = run_synthetic_idp_authorize(
        &srv.http,
        &idp_url,
        &[("email", "alice.local@example.test"), ("sub", "500100")],
    )
    .await;
    let lcb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, lcode, lstate
        ))
        .header(header::COOKIE, &link_cookie)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(lcb.status().as_u16(), 200);
    assert_eq!(lcb.json::<Value>().await.unwrap()["linked"], "google");

    // GET /api/hub/v1/auth/identities confirms Google is linked & hasPassword == true
    let idents: Value = srv
        .http
        .get(format!("{}/api/hub/v1/auth/identities", srv.base_url))
        .bearer_auth(&alice_issued.access_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(idents["hasPassword"], true);
    assert_eq!(idents["identities"].as_array().unwrap().len(), 1);
    assert_eq!(idents["identities"][0]["provider"], "google");

    // --- NV-AUTH-16a: Mallory tries to hijack Alice's Google subject -> 409 IDENTITY_IN_USE ---
    let mut m_link = srv
        .http
        .post(format!(
            "{}/api/hub/v1/auth/oauth/google/link/start",
            srv.base_url
        ))
        .bearer_auth(&mallory_issued.access_token)
        .json(&json!({}));
    for (k, v) in TestHubServer::replay_headers() {
        m_link = m_link.header(k, v);
    }
    let m_url = m_link.send().await.unwrap().json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let m_flow = srv
        .http
        .get(&m_url)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    let m_cookie = extract_cookie_pair(&m_flow, "botark_oauth_flow").unwrap();
    let m_idp = m_flow.json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let (mcode, mstate) = run_synthetic_idp_authorize(
        &srv.http,
        &m_idp,
        &[("email", "mallory@example.test"), ("sub", "500100")],
    )
    .await;
    let mcb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, mcode, mstate
        ))
        .header(header::COOKIE, &m_cookie)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(mcb.status().as_u16(), 409);
    assert_eq!(mcb.json::<Value>().await.unwrap()["code"], "IDENTITY_IN_USE");

    // --- NV-AUTH-16b: Alice tries to link Google again -> 409 PROVIDER_ALREADY_LINKED ---
    let mut dup_link = srv
        .http
        .post(format!(
            "{}/api/hub/v1/auth/oauth/google/link/start",
            srv.base_url
        ))
        .bearer_auth(&alice_issued.access_token)
        .json(&json!({}));
    for (k, v) in TestHubServer::replay_headers() {
        dup_link = dup_link.header(k, v);
    }
    let dup_resp = dup_link.send().await.unwrap();
    assert_eq!(dup_resp.status().as_u16(), 409);
    assert_eq!(
        dup_resp.json::<Value>().await.unwrap()["code"],
        "PROVIDER_ALREADY_LINKED"
    );

    // --- NV-AUTH-17a: OAuth-only user Carol cannot unlink her sole GitHub method -> 409 LAST_LOGIN_METHOD ---
    let (_, inv_carol) =
        create_invite(&srv, &admin_token, Some("carol.oauth@example.test"), 1).await;
    let cs = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/github/start", srv.base_url))
        .json(&json!({"clientKind": "web", "inviteToken": inv_carol}))
        .send()
        .await
        .unwrap();
    let cc = extract_cookie_pair(&cs, "botark_oauth_flow").unwrap();
    let curl = cs.json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let (ccode, cstate) = run_synthetic_idp_authorize(
        &srv.http,
        &curl,
        &[("email", "carol.oauth@example.test"), ("user_id", "909090")],
    )
    .await;
    let ccb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/github/callback?code={}&state={}",
            srv.base_url, ccode, cstate
        ))
        .header(header::COOKIE, &cc)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(ccb.status().as_u16(), 200);
    let carol_exch = ccb.json::<Value>().await.unwrap()["exchangeCode"]
        .as_str()
        .unwrap()
        .to_string();

    let mut cex = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/exchange", srv.base_url))
        .json(&json!({
            "exchangeCode": carol_exch,
            "requestedScopes": ["sync:read", "sync:write", "device:manage"]
        }));
    for (k, v) in TestHubServer::replay_headers() {
        cex = cex.header(k, v);
    }
    let carol_tok = cex.send().await.unwrap().json::<Value>().await.unwrap()["accessToken"]
        .as_str()
        .unwrap()
        .to_string();

    // Carol (password_hash == None, 1 OAuth identity) tries to unlink GitHub -> 409 LAST_LOGIN_METHOD
    let mut carol_unlink = srv
        .http
        .delete(format!("{}/api/hub/v1/auth/oauth/github", srv.base_url))
        .bearer_auth(&carol_tok)
        .json(&json!({}));
    for (k, v) in TestHubServer::replay_headers() {
        carol_unlink = carol_unlink.header(k, v);
    }
    let cu_resp = carol_unlink.send().await.unwrap();
    assert_eq!(cu_resp.status().as_u16(), 409);
    assert_eq!(
        cu_resp.json::<Value>().await.unwrap()["code"],
        "LAST_LOGIN_METHOD"
    );

    // --- NV-AUTH-17b: Alice (has password + Google) CAN unlink Google -> 200 OK ---
    let mut alice_unlink = srv
        .http
        .delete(format!("{}/api/hub/v1/auth/oauth/google", srv.base_url))
        .bearer_auth(&alice_issued.access_token)
        .json(&json!({}));
    for (k, v) in TestHubServer::replay_headers() {
        alice_unlink = alice_unlink.header(k, v);
    }
    assert_eq!(alice_unlink.send().await.unwrap().status().as_u16(), 200);

    // --- Stale re-auth (> 5m) rejected with 403 REAUTH_REQUIRED ---
    {
        let mut inner = srv.hub.inner.write().unwrap();
        if let Some(d) = inner
            .security_state
            .devices
            .iter_mut()
            .find(|d| d.device_id == alice_issued.device.device_id)
        {
            d.last_reauth_at_ms = Some(now_ms() - 10 * 60 * 1000);
        }
    }
    let mut stale_link = srv
        .http
        .post(format!(
            "{}/api/hub/v1/auth/oauth/google/link/start",
            srv.base_url
        ))
        .bearer_auth(&alice_issued.access_token)
        .json(&json!({}));
    for (k, v) in TestHubServer::replay_headers() {
        stale_link = stale_link.header(k, v);
    }
    let stale_resp = stale_link.send().await.unwrap();
    assert_eq!(stale_resp.status().as_u16(), 403);
    assert_eq!(
        stale_resp.json::<Value>().await.unwrap()["code"],
        "REAUTH_REQUIRED"
    );
}

// ===========================================================================
// 6. RHEA-710 Cookie Dual-Track Exchange & Disabled User Login Rejection
// ===========================================================================

#[tokio::test]
async fn pos_oauth_rhea710_cookie_dual_track_and_disabled_user_rejected() {
    let idp = SyntheticIdpProcess::spawn();
    let srv =
        TestHubServer::start(enabled_oauth_config(&idp.base_url, CookieRefreshMode::Enabled))
            .await;
    let (_, admin_token) = bootstrap_admin(&srv, "admin@example.test").await;
    let (_, inv_tok) = create_invite(&srv, &admin_token, Some("cookie.user@example.test"), 1).await;

    // Invite target_email mismatch rejected without consuming invite
    let bad_s = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({"clientKind": "web", "inviteToken": inv_tok}))
        .send()
        .await
        .unwrap();
    let bad_c = extract_cookie_pair(&bad_s, "botark_oauth_flow").unwrap();
    let bad_u = bad_s.json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let (bc, bs) = run_synthetic_idp_authorize(
        &srv.http,
        &bad_u,
        &[("email", "other.person@example.test"), ("sub", "800001")],
    )
    .await;
    let bad_cb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, bc, bs
        ))
        .header(header::COOKIE, &bad_c)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_cb.status().as_u16(), 403);
    assert_eq!(
        bad_cb.json::<Value>().await.unwrap()["code"],
        "INVITATION_REQUIRED"
    );

    // Matching target_email creates passwordless active user and returns exchangeCode
    let ok_s = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({"clientKind": "web", "inviteToken": inv_tok}))
        .send()
        .await
        .unwrap();
    let ok_c = extract_cookie_pair(&ok_s, "botark_oauth_flow").unwrap();
    let ok_u = ok_s.json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let (oc, os) = run_synthetic_idp_authorize(
        &srv.http,
        &ok_u,
        &[("email", "cookie.user@example.test"), ("sub", "800002")],
    )
    .await;
    let ok_cb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, oc, os
        ))
        .header(header::COOKIE, &ok_c)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(ok_cb.status().as_u16(), 200);
    let exch_code = ok_cb.json::<Value>().await.unwrap()["exchangeCode"]
        .as_str()
        .unwrap()
        .to_string();

    // Exchange via RHEA-710 Cookie dual-track mode
    let mut ex = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/exchange", srv.base_url))
        .header(header::ORIGIN, &srv.base_url)
        .header("sec-fetch-site", "same-origin")
        .json(&json!({
            "exchangeCode": exch_code,
            "refreshTransport": "cookie",
            "platform": "web"
        }));
    for (k, v) in TestHubServer::replay_headers() {
        ex = ex.header(k, v);
    }
    let ex_resp = ex.send().await.unwrap();
    assert_eq!(ex_resp.status().as_u16(), 200);

    // Must set botark_rt_* HttpOnly cookie and omit refreshToken from JSON body
    let rt_cookie = ex_resp
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find(|s| s.starts_with("botark_rt_") && s.contains("HttpOnly"))
        .expect("missing HttpOnly botark_rt_* cookie")
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let ex_body: Value = ex_resp.json().await.unwrap();
    assert_eq!(ex_body["cookieRefreshActive"], true);
    assert!(ex_body.get("refreshToken").is_none());
    let csrf = ex_body["csrfToken"].as_str().unwrap().to_string();
    let account_id = ex_body["device"]["accountId"].as_str().unwrap().to_string();
    let device_id = ex_body["device"]["deviceId"].as_str().unwrap().to_string();
    let user_id = ex_body["user"]["userId"].as_str().unwrap().to_string();

    // Sending botark_rt_* cookie on /auth/oauth/* is strictly blocked by RHEA-710 middleware
    let bad_rt_on_oauth = srv
        .http
        .get(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .header(header::COOKIE, &rt_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_rt_on_oauth.status().as_u16(), 403);

    // Cookie issued by OAuth exchange works cleanly on POST /api/hub/v1/auth/refresh
    let mut rf = srv
        .http
        .post(format!("{}/api/hub/v1/auth/refresh", srv.base_url))
        .header(header::ORIGIN, &srv.base_url)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, &rt_cookie)
        .header("x-hub-csrf-token", &csrf)
        .header("x-hub-account-id", &account_id)
        .header("x-hub-device-id", &device_id)
        .json(&json!({"refreshTransport": "cookie"}));
    for (k, v) in TestHubServer::replay_headers() {
        rf = rf.header(k, v);
    }
    let rf_resp = rf.send().await.unwrap();
    assert_eq!(rf_resp.status().as_u16(), 200);

    // Disable user -> subsequent OAuth login with bound Google subject returns 403 USER_DISABLED
    let mut disable_req = srv
        .http
        .patch(format!(
            "{}/api/hub/v1/admin/users/{}",
            srv.base_url, user_id
        ))
        .bearer_auth(&admin_token)
        .json(&json!({"status": "disabled"}));
    for (k, v) in TestHubServer::replay_headers() {
        disable_req = disable_req.header(k, v);
    }
    assert_eq!(disable_req.send().await.unwrap().status().as_u16(), 200);

    let dis_s = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({"clientKind": "web"}))
        .send()
        .await
        .unwrap();
    let dis_c = extract_cookie_pair(&dis_s, "botark_oauth_flow").unwrap();
    let dis_u = dis_s.json::<Value>().await.unwrap()["authorizeUrl"]
        .as_str()
        .unwrap()
        .to_string();
    let (dc2, ds2) = run_synthetic_idp_authorize(
        &srv.http,
        &dis_u,
        &[("email", "cookie.user@example.test"), ("sub", "800002")],
    )
    .await;
    let dis_cb = srv
        .http
        .get(format!(
            "{}/api/hub/v1/auth/oauth/google/callback?code={}&state={}",
            srv.base_url, dc2, ds2
        ))
        .header(header::COOKIE, &dis_c)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(dis_cb.status().as_u16(), 403);
    assert_eq!(
        dis_cb.json::<Value>().await.unwrap()["code"],
        "USER_DISABLED"
    );

    // Ensure port field used cleanly
    assert!(srv.port > 0);
}

// ===========================================================================
// 7. RHEA-748: Native clients (desktop/ios/android) MUST provide S256 appCodeChallenge
// ===========================================================================

#[tokio::test]
async fn native_oauth_clients_require_pkce_app_code_challenge() {
    let idp = SyntheticIdpProcess::spawn();
    let srv =
        TestHubServer::start(enabled_oauth_config(&idp.base_url, CookieRefreshMode::Disabled))
            .await;

    let native_cases = [
        ("desktop", "http://127.0.0.1:49152/botark-oauth/callback"),
        ("ios", "botark://auth/callback"),
        ("android", "botark://auth/callback"),
    ];

    for (client_kind, redirect_uri) in native_cases {
        // Omitted appCodeChallenge -> 400 OAUTH_PKCE_MISMATCH
        let resp = srv
            .http
            .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
            .json(&json!({
                "clientKind": client_kind,
                "redirectUri": redirect_uri
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status().as_u16(),
            400,
            "{client_kind} without appCodeChallenge must be rejected with 400"
        );
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["code"], "OAUTH_PKCE_MISMATCH");
        assert!(
            body["message"]
                .as_str()
                .unwrap_or("")
                .contains("appCodeChallenge (S256) is required for native clients"),
            "unexpected error for {client_kind}: {body}"
        );

        // Blank/whitespace appCodeChallenge -> 400 OAUTH_PKCE_MISMATCH
        let blank_resp = srv
            .http
            .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
            .json(&json!({
                "clientKind": client_kind,
                "redirectUri": redirect_uri,
                "appCodeChallenge": "   "
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(blank_resp.status().as_u16(), 400);
        assert_eq!(
            blank_resp.json::<Value>().await.unwrap()["code"],
            "OAUTH_PKCE_MISMATCH"
        );

        // Supplying a valid S256 appCodeChallenge succeeds (200)
        let verifier = format!("rhea748_valid_verifier_{client_kind}_0123456789ABCDEF");
        let challenge = pkce_s256_challenge(&verifier);
        let ok_resp = srv
            .http
            .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
            .json(&json!({
                "clientKind": client_kind,
                "redirectUri": redirect_uri,
                "appCodeChallenge": challenge,
                "appCodeChallengeMethod": "S256"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            ok_resp.status().as_u16(),
            200,
            "{client_kind} with valid S256 appCodeChallenge must succeed"
        );
    }

    // Web client continues to work without appCodeChallenge
    let web_resp = srv
        .http
        .post(format!("{}/api/hub/v1/auth/oauth/google/start", srv.base_url))
        .json(&json!({"clientKind": "web"}))
        .send()
        .await
        .unwrap();
    assert_eq!(web_resp.status().as_u16(), 200);
}
