//! RHEA-710 Stage 1 comprehensive server-side & protocol negative test suite covering all
//! RHEA-708 v1 + v2 server/protocol negative vectors:
//! - Opt-in default `disabled` & `drain` / `enabled` tri-state + `DeviceGrantRecord` serde compat
//! - `NV-PORT-01..06`: cross-port cookie isolation, `LocalListenPort`, Cookie-Tossing, MAC envelope, framing ceiling
//! - `NV-TLS-01..07`: single-header loopback `X-Forwarded-Proto` fail-closed & `ORIGIN_SCHEME_MISMATCH`
//! - `NV-CSRF-01..09`: exact `Origin`, RFC 9110 `Host` normalization, `Sec-Fetch-Site: same-origin`,
//!   session-stable signed CSRF, CORS no-credentials, business/WS cookie rejection, anti-downgrade
//! - `NV-REC-01..09`: <=15s single-use in-memory encrypted receipts (`CookieToCookie` & `UpgradeJsonToCookie`),
//!   burn on first access token use / revocation / expiry / second retry, weak `Idempotency-Key` rejection
//! - `NV-ROLL-01,04,05`: `disabled` / `drain`, cookie eviction (`REFRESH_COOKIE_MISSING`), and
//!   offline-revoked priority strictly before `disabled` (never `409 reauth_required`)
//! - `NV-ISO-02,04,05`: remote revoke <1s WS `4401`, cross-account replay/CSRF mix, Cookie logout cleanup & `403` no-clear
//! - `NV-COMPAT-01..06` (server protocol layer): HTTP vs HTTPS cookie attributes, pairing cookie mode, JSON backward compat
//! - `NV-AUDIT-01`: full audit allowlist & deny-path unknown-reason anti-degradation checks

use axum::body::{to_bytes, Body};
use axum::extract::ConnectInfo;
use axum::http::{header, Method, Request, Response};
use axum::Router;
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_base64url, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{
    normalize_audit_action, normalize_audit_reason, normalize_audit_reason_for_outcome, HubConfig,
    HubEngine, PENDING_COOKIE_RECEIPT_TTL_MS,
};
use botark_hub::models::{CookieRefreshMode, DeviceGrantRecord, RefreshTransport};
use botark_hub::security::{
    expected_refresh_cookie_name, BindPolicy, EffectiveScheme, REFRESH_COOKIE_PATH,
};
use botark_hub::server::{build_router_for_port, AppState};
use botark_hub::storage::{InMemoryStorageBackend, StorageBackend};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as TungMsg;
use tower::ServiceExt;

const MASTER_KEY_SEED_USER_PASS: &str = "SynthPass!Rhea710";
const OTHER_USER_PASS: &str = "SynthPass!Other710";

struct CookieSession {
    access_token: String,
    csrf_token: String,
    device_id: String,
    account_id: String,
    device_fp: String,
    cookie_name: String,
    cookie_value: String,
    raw_set_cookie: String,
}

fn build_fixture(
    hub_id: &str,
    mode: CookieRefreshMode,
    trust_proxy: bool,
    bind_policy: BindPolicy,
    allowed_origins: Vec<String>,
    listen_port: u16,
) -> (Router, Arc<HubEngine>, Arc<InMemoryStorageBackend>) {
    let storage = Arc::new(InMemoryStorageBackend::new());
    let cfg = HubConfig {
        hub_id: hub_id.to_string(),
        bootstrap_token: "bootstrap-rhea710-secret-token-123456".to_string(),
        master_key_base64url: generate_master_key_base64url(),
        build_commit: "rhea710test".to_string(),
        bind_policy,
        trust_proxy,
        cookie_refresh_mode: mode,
        allowed_origins,
        require_replay_headers: true,
        pre_auth_max_requests: 10_000,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, Arc::clone(&storage) as _).unwrap();
    hub.seed_synthetic_lab_fixtures(
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "default",
        "usr_alice",
        "acct_alice",
        "Alice Lab",
    )
    .unwrap();
    hub.create_user(
        "bob_lab",
        OTHER_USER_PASS,
        Some("Bob Lab"),
        Some("default"),
        Some("acct_bob"),
        Some("usr_bob"),
        Some("user"),
    )
    .unwrap();
    let app = build_router_for_port(
        AppState {
            hub: Arc::clone(&hub),
            delegation: DelegationEngine::new(),
        },
        listen_port,
    );
    (app, hub, storage)
}

fn rebuild_router_with_mode(
    storage: Arc<InMemoryStorageBackend>,
    orig_hub: &HubEngine,
    mode: CookieRefreshMode,
    listen_port: u16,
) -> (Router, Arc<HubEngine>) {
    let mut cfg = orig_hub.config.clone();
    cfg.cookie_refresh_mode = mode;
    let hub = HubEngine::new(cfg, storage).unwrap();
    let app = build_router_for_port(
        AppState {
            hub: Arc::clone(&hub),
            delegation: DelegationEngine::new(),
        },
        listen_port,
    );
    (app, hub)
}

async fn send_oneshot(app: &Router, req: Request<Body>) -> (u16, axum::http::HeaderMap, Value) {
    let resp: Response<Body> = app.clone().oneshot(req).await.unwrap();
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let bytes = to_bytes(resp.into_body(), 256 * 1024).await.unwrap();
    let json_val: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes) }))
    };
    (status, headers, json_val)
}

fn parse_set_cookie_pair(set_cookie: &str) -> (String, String) {
    let first = set_cookie.split(';').next().unwrap().trim();
    let (k, v) = first.split_once('=').unwrap();
    (k.to_string(), v.to_string())
}

fn all_set_cookies(headers: &axum::http::HeaderMap) -> Vec<String> {
    headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok().map(String::from))
        .collect()
}

fn req_builder(
    method: Method,
    uri: &str,
    peer_ip: &str,
    host: &str,
) -> axum::http::request::Builder {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::HOST, host)
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-hub-timestamp", now_ms().to_string())
        .header("x-hub-nonce", format!("nonce_{}", random_hex(12)))
        .extension(ConnectInfo(SocketAddr::new(peer_ip.parse().unwrap(), 54321)))
}

async fn cookie_login(
    app: &Router,
    peer_ip: &str,
    origin: &str,
    host: &str,
    xfp: Option<&str>,
    username: &str,
    password: &str,
    device_name: &str,
) -> CookieSession {
    let mut b = req_builder(Method::POST, "/api/hub/v1/auth/login", peer_ip, host)
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin");
    if let Some(proto) = xfp {
        b = b.header("x-forwarded-proto", proto);
    }
    let body = json!({
        "username": username,
        "password": password,
        "deviceName": device_name,
        "platform": "web",
        "refreshTransport": "cookie"
    });
    let (status, headers, val) = send_oneshot(app, b.body(Body::from(body.to_string())).unwrap()).await;
    assert_eq!(status, 200, "cookie_login failed: {:?}", val);
    assert_eq!(val["cookieRefreshActive"], true);
    assert!(val.get("refreshToken").is_none(), "Cookie login MUST omit refreshToken from JSON");
    assert!(headers.get("access-control-allow-credentials").is_none());

    let set_cookies = all_set_cookies(&headers);
    assert_eq!(set_cookies.len(), 1);
    let raw_set_cookie = set_cookies[0].clone();
    let (cookie_name, cookie_value) = parse_set_cookie_pair(&raw_set_cookie);

    CookieSession {
        access_token: val["accessToken"].as_str().unwrap().to_string(),
        csrf_token: val["csrfToken"].as_str().unwrap().to_string(),
        device_id: val["device"]["deviceId"].as_str().unwrap().to_string(),
        account_id: val["device"]["accountId"].as_str().unwrap().to_string(),
        device_fp: val["device"]["deviceKeyFingerprint"].as_str().unwrap().to_string(),
        cookie_name,
        cookie_value,
        raw_set_cookie,
    }
}

async fn json_login(
    app: &Router,
    peer_ip: &str,
    host: &str,
    username: &str,
    password: &str,
    device_name: &str,
) -> Value {
    let b = req_builder(Method::POST, "/api/hub/v1/auth/login", peer_ip, host);
    let body = json!({
        "username": username,
        "password": password,
        "deviceName": device_name,
        "platform": "web"
    });
    let (status, headers, val) = send_oneshot(app, b.body(Body::from(body.to_string())).unwrap()).await;
    assert_eq!(status, 200, "json_login failed: {:?}", val);
    assert!(all_set_cookies(&headers).is_empty());
    assert!(val["refreshToken"].is_string());
    val
}

fn has_audit(hub: &HubEngine, action: &str, reason: &str) -> bool {
    hub.list_audit_entries(None)
        .iter()
        .any(|e| e.action == action && e.reason_code == reason)
}

// ---------------------------------------------------------------------------
// 1. Default Opt-In Only (`disabled`), Tri-State & Serde Backward Compatibility
// ---------------------------------------------------------------------------

#[tokio::test]
async fn default_opt_in_disabled_tristate_and_legacy_serde_compat() {
    // 1. Default HubConfig MUST strictly default to `disabled`
    let default_cfg = HubConfig::default();
    assert_eq!(default_cfg.cookie_refresh_mode, CookieRefreshMode::Disabled);
    assert_eq!(CookieRefreshMode::parse("disabled").unwrap(), CookieRefreshMode::Disabled);
    assert_eq!(CookieRefreshMode::parse("DRAIN").unwrap(), CookieRefreshMode::Drain);
    assert_eq!(CookieRefreshMode::parse("Enabled").unwrap(), CookieRefreshMode::Enabled);
    assert!(CookieRefreshMode::parse("true").is_err());

    // 2. Legacy DeviceGrantRecord JSON (without new fields) deserializes with defaults
    let legacy_json = json!({
        "deviceId": "dev_legacy_1",
        "tenantId": "default",
        "accountId": "acct_alice",
        "ownerId": "usr_alice",
        "deviceName": "Legacy iPhone",
        "platform": "ios",
        "deviceKeyFingerprint": "abcdef0123456789",
        "accessTokenHash": "hash_a",
        "accessExpiresAtMs": 9999999999999i64,
        "refreshTokenHash": "hash_r",
        "refreshExpiresAtMs": 9999999999999i64,
        "signingKeyBase64Url": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "sessionId": "sess_legacy_1",
        "scopes": ["sync:read", "sync:write"],
        "createdAtMs": 1000i64,
        "lastSeenAtMs": 1000i64
    });
    let rec: DeviceGrantRecord = serde_json::from_value(legacy_json).unwrap();
    assert_eq!(rec.refresh_transport, RefreshTransport::Json);
    assert!(rec.csrf_binding_id.is_none());
    assert!(rec.cookie_origin.is_none());

    // 3. Health capability advertisement across `disabled` / `drain` / `enabled`
    let origin = "http://127.0.0.1:18852";
    for (mode, expect_cap) in [
        (CookieRefreshMode::Disabled, false),
        (CookieRefreshMode::Drain, false),
        (CookieRefreshMode::Enabled, true),
    ] {
        let (app, _, _) = build_fixture(
            "hub-mode-test",
            mode,
            false,
            BindPolicy::Loopback,
            vec![origin.into()],
            18852,
        );
        let req = Request::builder()
            .method(Method::GET)
            .uri("/api/hub/v1/health")
            .header(header::HOST, "127.0.0.1:18852")
            .extension(ConnectInfo(SocketAddr::new("127.0.0.1".parse().unwrap(), 40000)))
            .body(Body::empty())
            .unwrap();
        let (status, _, body) = send_oneshot(&app, req).await;
        assert_eq!(status, 200);
        let caps: Vec<&str> = body["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(caps.contains(&"auth-cookie-refresh-v1"), expect_cap);
    }

    // 4. Under `disabled` and `drain`, new Cookie login returns 409 COOKIE_REFRESH_DISABLED without Set-Cookie
    for mode in [CookieRefreshMode::Disabled, CookieRefreshMode::Drain] {
        let (app, hub, _) = build_fixture(
            "hub-disabled-login",
            mode,
            false,
            BindPolicy::Loopback,
            vec![origin.into()],
            18852,
        );
        let req = req_builder(Method::POST, "/api/hub/v1/auth/login", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, origin)
            .header("sec-fetch-site", "same-origin")
            .body(Body::from(
                json!({
                    "username": "alice_lab",
                    "password": MASTER_KEY_SEED_USER_PASS,
                    "deviceName": "Web",
                    "platform": "web",
                    "refreshTransport": "cookie"
                })
                .to_string(),
            ))
            .unwrap();
        let (status, headers, val) = send_oneshot(&app, req).await;
        assert_eq!(status, 409);
        assert_eq!(val["code"], "COOKIE_REFRESH_DISABLED");
        assert!(all_set_cookies(&headers).is_empty());
        assert!(has_audit(&hub, "auth.cookie_disabled_reauth", "COOKIE_REFRESH_DISABLED"));
    }
}

// ---------------------------------------------------------------------------
// 2. NV-PORT-01..06: Cross-Port Isolation, LocalListenPort, Cookie-Tossing, MAC, Framing
// ---------------------------------------------------------------------------

#[tokio::test]
async fn nv_port_01_to_06_cross_port_tossing_mac_and_cookie_size() {
    let origin_18852 = "http://127.0.0.1:18852";
    let origin_18851 = "http://127.0.0.1:18851";
    let (app_18852, hub, _) = build_fixture(
        "hub-port-a",
        CookieRefreshMode::Enabled,
        false,
        BindPolicy::Loopback,
        vec![origin_18852.into(), origin_18851.into()],
        18852,
    );
    // Secondary listener on 18851 sharing the SAME HubEngine (simulating --port 18851 --web-port 18852)
    let app_18851 = build_router_for_port(
        AppState {
            hub: Arc::clone(&hub),
            delegation: DelegationEngine::new(),
        },
        18851,
    );

    let sess = cookie_login(
        &app_18852,
        "127.0.0.1",
        origin_18852,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "Chrome 18852",
    )
    .await;
    let expected_name = expected_refresh_cookie_name("hub-port-a", origin_18852, EffectiveScheme::Http, 18852);
    assert_eq!(sess.cookie_name, expected_name);
    assert!(sess.raw_set_cookie.contains("HttpOnly"));
    assert!(sess.raw_set_cookie.contains("SameSite=Strict"));
    assert!(sess.raw_set_cookie.contains(&format!("Path={}", REFRESH_COOKIE_PATH)));
    assert!(!sess.raw_set_cookie.contains("Secure"));
    assert!(!sess.raw_set_cookie.contains("Domain="));
    assert!(sess.raw_set_cookie.len() < 220);

    // NV-PORT-01: Cross-port Origin 18842 / 9999 -> 403, no Set-Cookie, no ACAO, device unrotated
    for evil_origin in ["http://127.0.0.1:18842", "http://127.0.0.1:9999"] {
        let req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, evil_origin)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, format!("{}={}", sess.cookie_name, sess.cookie_value))
            .header("x-hub-csrf-token", &sess.csrf_token)
            .header("x-hub-account-id", &sess.account_id)
            .header("x-hub-device-id", &sess.device_id)
            .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
            .unwrap();
        let (status, headers, _) = send_oneshot(&app_18852, req).await;
        assert_eq!(status, 403);
        assert!(all_set_cookies(&headers).is_empty());
        assert!(headers.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    }

    // NV-PORT-02: Same-process secondary port 18851 rejects 18852 cookie even with spoofed Host: 127.0.0.1:18852
    let spoof_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", sess.cookie_name, sess.cookie_value))
        .header("x-hub-csrf-token", &sess.csrf_token)
        .header("x-hub-account-id", &sess.account_id)
        .header("x-hub-device-id", &sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (status, headers, _) = send_oneshot(&app_18851, spoof_req).await;
    assert_eq!(status, 403);
    assert!(all_set_cookies(&headers).is_empty());

    // NV-PORT-02b: Sending 18852 cookie to 18851 with 18851 Origin+Host -> 401 REFRESH_COOKIE_MISSING + COOKIE_INSTANCE_MISMATCH
    let p1_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18851")
        .header(header::ORIGIN, origin_18851)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", sess.cookie_name, sess.cookie_value))
        .header("x-hub-csrf-token", &sess.csrf_token)
        .header("x-hub-account-id", &sess.account_id)
        .header("x-hub-device-id", &sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (status, headers, val) = send_oneshot(&app_18851, p1_req).await;
    assert_eq!(status, 401);
    assert_eq!(val["code"], "REFRESH_COOKIE_MISSING");
    assert!(all_set_cookies(&headers).is_empty());
    assert!(has_audit(&hub, "auth.failed", "COOKIE_INSTANCE_MISMATCH"));

    // NV-PORT-03: Foreign instance cookie on 18852 -> 401 REFRESH_COOKIE_MISSING + COOKIE_INSTANCE_MISMATCH
    let foreign_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, "botark_rt_deadbeef_p18842=rt1.AAAAAAAAAAAAAAAAAAAAAA.hubref_foreign1234567890")
        .header("x-hub-csrf-token", &sess.csrf_token)
        .header("x-hub-account-id", &sess.account_id)
        .header("x-hub-device-id", &sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (status, headers, val) = send_oneshot(&app_18852, foreign_req).await;
    assert_eq!(status, 401);
    assert_eq!(val["code"], "REFRESH_COOKIE_MISSING");
    assert!(all_set_cookies(&headers).is_empty());

    // NV-PORT-04: Cookie-Tossing duplicate same-name cookie -> 403 COOKIE_TOSSING_DETECTED, NO Max-Age=0, device NOT revoked!
    let toss_cookie = format!(
        "{}=rt1.EVILMAC000000000000000.hubref_evil1234567890123; {}={}",
        sess.cookie_name, sess.cookie_name, sess.cookie_value
    );
    let toss_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, toss_cookie)
        .header("x-hub-csrf-token", &sess.csrf_token)
        .header("x-hub-account-id", &sess.account_id)
        .header("x-hub-device-id", &sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (status, headers, val) = send_oneshot(&app_18852, toss_req).await;
    assert_eq!(status, 403);
    assert_eq!(val["code"], "COOKIE_TOSSING_DETECTED");
    assert!(all_set_cookies(&headers).is_empty(), "403 COOKIE_TOSSING_DETECTED MUST NEVER emit Set-Cookie");
    assert!(has_audit(&hub, "auth.failed", "COOKIE_TOSSING_DETECTED"));
    // Verify real device was NOT revoked (zero DoS)!
    assert!(hub.check_device_active("default", &sess.device_id, true).is_ok());

    // NV-PORT-06 (part 1): Coexistence with unrelated local dev cookie `dev_tool_sid=abc` -> 200 OK
    let raw_rt_first = sess.cookie_value.split('.').nth(2).unwrap().to_string();
    let coexist_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(
            header::COOKIE,
            format!("dev_tool_sid=abc; {}={}", sess.cookie_name, sess.cookie_value),
        )
        .header("x-hub-csrf-token", &sess.csrf_token)
        .header("x-hub-account-id", &sess.account_id)
        .header("x-hub-device-id", &sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (status, headers, val) = send_oneshot(&app_18852, coexist_req).await;
    assert_eq!(status, 200, "Unrelated dev cookie must not break refresh: {:?}", val);
    assert!(val.get("refreshToken").is_none());
    let (_, next_cookie_val) = parse_set_cookie_pair(&all_set_cookies(&headers)[0]);

    // NV-PORT-05: Tampered MAC (using ALREADY-USED `raw_rt_first`!) & bare token -> 401 UNAUTHORIZED
    // MUST be blocked at MAC layer BEFORE Reuse Detection, so device stays active!
    for forged in [
        format!("{}=rt1.AAAAAAAAAAAAAAAAAAAAAA.{}", sess.cookie_name, raw_rt_first),
        format!("{}=hubref_raw_forged_token_123456", sess.cookie_name),
    ] {
        let req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, origin_18852)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, forged)
            .header("x-hub-csrf-token", &sess.csrf_token)
            .header("x-hub-account-id", &sess.account_id)
            .header("x-hub-device-id", &sess.device_id)
            .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
            .unwrap();
        let (status, headers, val) = send_oneshot(&app_18852, req).await;
        assert_eq!(status, 401);
        assert_eq!(val["code"], "UNAUTHORIZED");
        assert!(all_set_cookies(&headers).is_empty(), "MAC failure MUST NOT emit Set-Cookie: Max-Age=0");
    }
    assert!(has_audit(&hub, "auth.failed", "COOKIE_BINDING_MISMATCH"));
    assert!(hub.check_device_active("default", &sess.device_id, true).is_ok());

    // NV-PORT-06 (part 2): Oversized 9KB Cookie header -> 431 rejected
    let big_cookie = format!("junk={}; {}={}", "x".repeat(9000), sess.cookie_name, next_cookie_val);
    let big_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, big_cookie)
        .header("x-hub-csrf-token", &sess.csrf_token)
        .header("x-hub-account-id", &sess.account_id)
        .header("x-hub-device-id", &sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (status, headers, _) = send_oneshot(&app_18852, big_req).await;
    assert_eq!(status, 431);
    assert!(all_set_cookies(&headers).is_empty());
}

// ---------------------------------------------------------------------------
// 3. NV-TLS-01..07: Single-Header Loopback X-Forwarded-Proto & Scheme Matching
// ---------------------------------------------------------------------------

#[tokio::test]
async fn nv_tls_01_to_07_single_header_loopback_proxy_and_scheme_match() {
    // NV-TLS-01 & NV-TLS-02: trust_proxy = false
    {
        let (app, hub, _) = build_fixture(
            "hub-tls-off",
            CookieRefreshMode::Enabled,
            false,
            BindPolicy::Loopback,
            vec![
                "http://127.0.0.1:18852".into(),
                "https://hub.example.com".into(),
            ],
            18852,
        );
        // NV-TLS-01: X-Forwarded-Proto: https ignored; /health tlsEnabled=false; HTTP cookie without Secure
        let h_req = Request::builder()
            .method(Method::GET)
            .uri("/api/hub/v1/health")
            .header(header::HOST, "127.0.0.1:18852")
            .header("x-forwarded-proto", "https")
            .extension(ConnectInfo(SocketAddr::new("127.0.0.1".parse().unwrap(), 41000)))
            .body(Body::empty())
            .unwrap();
        let (hs, _, hb) = send_oneshot(&app, h_req).await;
        assert_eq!(hs, 200);
        assert_eq!(hb["tlsEnabled"], false);

        let sess = cookie_login(
            &app,
            "127.0.0.1",
            "http://127.0.0.1:18852",
            "127.0.0.1:18852",
            Some("https"),
            "alice_lab",
            MASTER_KEY_SEED_USER_PASS,
            "TLS-01",
        )
        .await;
        assert!(sess.cookie_name.starts_with("botark_rt_"));
        assert!(!sess.raw_set_cookie.contains("Secure"));

        // NV-TLS-02: Origin https://hub.example.com when trust_proxy=false -> 403 ORIGIN_SCHEME_MISMATCH
        let bad_req = req_builder(Method::POST, "/api/hub/v1/auth/login", "127.0.0.1", "hub.example.com")
            .header(header::ORIGIN, "https://hub.example.com")
            .header("x-forwarded-proto", "https")
            .header("sec-fetch-site", "same-origin")
            .body(Body::from(
                json!({
                    "username": "alice_lab",
                    "password": MASTER_KEY_SEED_USER_PASS,
                    "deviceName": "TLS-02",
                    "platform": "web",
                    "refreshTransport": "cookie"
                })
                .to_string(),
            ))
            .unwrap();
        let (st, hdrs, val) = send_oneshot(&app, bad_req).await;
        assert_eq!(st, 403);
        assert_eq!(val["code"], "ORIGIN_SCHEME_MISMATCH");
        assert!(all_set_cookies(&hdrs).is_empty());
        assert!(has_audit(&hub, "auth.failed", "ORIGIN_SCHEME_MISMATCH"));
    }

    // NV-TLS-03..07: trust_proxy = true, BindPolicy::All (to exercise Tailscale / public / ::ffff:127.0.0.1 peers)
    {
        let (app, hub, _) = build_fixture(
            "hub-tls-on",
            CookieRefreshMode::Enabled,
            true,
            BindPolicy::All,
            vec![
                "https://hub.example.com:8443".into(),
                "http://hub.example.com:8443".into(),
                "https://hub.example.com".into(),
            ],
            18852,
        );

        // NV-TLS-03: Non-loopback peers (100.64.1.20 & 203.0.113.5) with X-Forwarded-Proto: https -> ignored, audited, 403 ORIGIN_SCHEME_MISMATCH
        for remote_peer in ["100.64.1.20", "203.0.113.5"] {
            let req = req_builder(Method::POST, "/api/hub/v1/auth/login", remote_peer, "hub.example.com:8443")
                .header(header::ORIGIN, "https://hub.example.com:8443")
                .header("x-forwarded-proto", "https")
                .header("sec-fetch-site", "same-origin")
                .body(Body::from(
                    json!({
                        "username": "alice_lab",
                        "password": MASTER_KEY_SEED_USER_PASS,
                        "deviceName": "TLS-03",
                        "platform": "web",
                        "refreshTransport": "cookie"
                    })
                    .to_string(),
                ))
                .unwrap();
            let (st, hdrs, val) = send_oneshot(&app, req).await;
            assert_eq!(st, 403);
            assert_eq!(val["code"], "ORIGIN_SCHEME_MISMATCH");
            assert!(all_set_cookies(&hdrs).is_empty());
        }
        assert!(has_audit(&hub, "auth.failed", "PROXY_HEADER_UNTRUSTED_PEER"));

        // NV-TLS-04: Duplicate X-Forwarded-Proto headers (`https`+`http` AND `https`+`https`) -> 400 INVALID_PROXY_HEADER
        for pair in [vec!["https", "http"], vec!["https", "https"]] {
            let mut b = req_builder(Method::POST, "/api/hub/v1/auth/login", "127.0.0.1", "hub.example.com:8443")
                .header(header::ORIGIN, "https://hub.example.com:8443")
                .header("sec-fetch-site", "same-origin");
            for p in &pair {
                b = b.header("x-forwarded-proto", *p);
            }
            let (st, hdrs, val) = send_oneshot(
                &app,
                b.body(Body::from(
                    json!({
                        "username": "alice_lab",
                        "password": MASTER_KEY_SEED_USER_PASS,
                        "refreshTransport": "cookie"
                    })
                    .to_string(),
                ))
                .unwrap(),
            )
            .await;
            assert_eq!(st, 400);
            assert_eq!(val["code"], "INVALID_PROXY_HEADER");
            assert!(all_set_cookies(&hdrs).is_empty());

            // /health also fails closed (never returns tlsEnabled=true)
            let mut hb = Request::builder()
                .method(Method::GET)
                .uri("/api/hub/v1/health")
                .header(header::HOST, "hub.example.com:8443")
                .extension(ConnectInfo(SocketAddr::new("127.0.0.1".parse().unwrap(), 41001)));
            for p in &pair {
                hb = hb.header("x-forwarded-proto", *p);
            }
            let (hst, _, hval) = send_oneshot(&app, hb.body(Body::empty()).unwrap()).await;
            assert_eq!(hst, 400);
            assert_ne!(hval["tlsEnabled"], true);
        }

        // NV-TLS-05: Comma-joined / empty / invalid values -> 400 INVALID_PROXY_HEADER
        for bad_val in ["https, http", "http, https", "https,https", "", "wss", "https;proto=1"] {
            let req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "hub.example.com:8443")
                .header(header::ORIGIN, "https://hub.example.com:8443")
                .header("x-forwarded-proto", bad_val)
                .header("sec-fetch-site", "same-origin")
                .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
                .unwrap();
            let (st, hdrs, val) = send_oneshot(&app, req).await;
            assert_eq!(st, 400, "bad_val={:?}", bad_val);
            assert_eq!(val["code"], "INVALID_PROXY_HEADER");
            assert!(all_set_cookies(&hdrs).is_empty());
        }

        // NV-TLS-06: Alternative proxy headers (Forwarded, X-Forwarded-Ssl) ignored -> effective=http
        for (hdr_name, hdr_val) in [("forwarded", "proto=https"), ("x-forwarded-ssl", "on")] {
            let h_req = Request::builder()
                .method(Method::GET)
                .uri("/api/hub/v1/health")
                .header(header::HOST, "hub.example.com:8443")
                .header(hdr_name, hdr_val)
                .extension(ConnectInfo(SocketAddr::new("127.0.0.1".parse().unwrap(), 41002)))
                .body(Body::empty())
                .unwrap();
            let (hst, _, hval) = send_oneshot(&app, h_req).await;
            assert_eq!(hst, 200);
            assert_eq!(hval["tlsEnabled"], false);

            let l_req = req_builder(Method::POST, "/api/hub/v1/auth/login", "127.0.0.1", "hub.example.com:8443")
                .header(header::ORIGIN, "https://hub.example.com:8443")
                .header(hdr_name, hdr_val)
                .header("sec-fetch-site", "same-origin")
                .body(Body::from(
                    json!({
                        "username": "alice_lab",
                        "password": MASTER_KEY_SEED_USER_PASS,
                        "refreshTransport": "cookie"
                    })
                    .to_string(),
                ))
                .unwrap();
            let (lst, lhdrs, lval) = send_oneshot(&app, l_req).await;
            assert_eq!(lst, 403);
            assert_eq!(lval["code"], "ORIGIN_SCHEME_MISMATCH");
            assert!(all_set_cookies(&lhdrs).is_empty());
        }

        // NV-TLS-07: Single X-Forwarded-Proto: https from 127.0.0.1, ::1, and ::ffff:127.0.0.1 -> 200 OK + __Secure-
        let expected_https_name = expected_refresh_cookie_name(
            "hub-tls-on",
            "https://hub.example.com:8443",
            EffectiveScheme::Https,
            18852,
        );
        assert!(expected_https_name.starts_with("__Secure-botark_rt_"));
        for loopback_peer in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            let h_req = Request::builder()
                .method(Method::GET)
                .uri("/api/hub/v1/health")
                .header(header::HOST, "hub.example.com:8443")
                .header("x-forwarded-proto", "https")
                .extension(ConnectInfo(SocketAddr::new(loopback_peer.parse().unwrap(), 41003)))
                .body(Body::empty())
                .unwrap();
            let (hst, _, hval) = send_oneshot(&app, h_req).await;
            assert_eq!(hst, 200);
            assert_eq!(hval["tlsEnabled"], true);

            let sess = cookie_login(
                &app,
                loopback_peer,
                "https://hub.example.com:8443",
                "hub.example.com:8443",
                Some("https"),
                "alice_lab",
                MASTER_KEY_SEED_USER_PASS,
                &format!("TLS-07-{}", loopback_peer),
            )
            .await;
            assert_eq!(sess.cookie_name, expected_https_name);
            assert!(sess.raw_set_cookie.contains("HttpOnly"));
            assert!(sess.raw_set_cookie.contains("Secure"));
            assert!(sess.raw_set_cookie.contains("SameSite=Strict"));
            assert!(sess.raw_set_cookie.contains("Path=/api/hub/v1/auth/refresh"));
            assert!(sess.raw_set_cookie.contains("Max-Age=604800"));
            assert!(!sess.raw_set_cookie.contains("Domain="));
        }

        // NV-TLS-07 negative: Origin downgraded to http:// while X-Forwarded-Proto: https -> 403 ORIGIN_SCHEME_MISMATCH
        let mismatch_req = req_builder(Method::POST, "/api/hub/v1/auth/login", "127.0.0.1", "hub.example.com:8443")
            .header(header::ORIGIN, "http://hub.example.com:8443")
            .header("x-forwarded-proto", "https")
            .header("sec-fetch-site", "same-origin")
            .body(Body::from(
                json!({
                    "username": "alice_lab",
                    "password": MASTER_KEY_SEED_USER_PASS,
                    "refreshTransport": "cookie"
                })
                .to_string(),
            ))
            .unwrap();
        let (mst, mhdrs, mval) = send_oneshot(&app, mismatch_req).await;
        assert_eq!(mst, 403);
        assert_eq!(mval["code"], "ORIGIN_SCHEME_MISMATCH");
        assert!(all_set_cookies(&mhdrs).is_empty());
    }
}

// ---------------------------------------------------------------------------
// 4. NV-CSRF-01..09: Origin, Fetch Metadata, CSRF, CORS, Business/WS Cookie Ban, Downgrade, RFC 9110
// ---------------------------------------------------------------------------

#[tokio::test]
async fn nv_csrf_01_to_09_origin_fetch_metadata_csrf_route_isolation_and_downgrade() {
    let origin = "http://127.0.0.1:18852";
    let (app, hub, _) = build_fixture(
        "hub-csrf-test",
        CookieRefreshMode::Enabled,
        true,
        BindPolicy::Loopback,
        vec![
            origin.into(),
            "https://hub.example.com".into(),
            "https://hub.example.com:8443".into(),
            "http://[::1]:18852".into(),
        ],
        18852,
    );

    let alice_a = cookie_login(
        &app,
        "127.0.0.1",
        origin,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "Alice Device A",
    )
    .await;
    let alice_b = cookie_login(
        &app,
        "127.0.0.1",
        origin,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "Alice Device B",
    )
    .await;
    let bob = cookie_login(
        &app,
        "127.0.0.1",
        origin,
        "127.0.0.1:18852",
        None,
        "bob_lab",
        OTHER_USER_PASS,
        "Bob Device",
    )
    .await;
    // Revoke Alice Device A so we can test mixing revoked device A's CSRF with active device B's Cookie
    hub.revoke_device("usr_alice", &alice_a.device_id, &alice_b.device_id, "default", true)
        .unwrap();

    // NV-CSRF-01: Missing Origin, Origin: null, Origin: https://evil.example -> 403
    for opt_origin in [None, Some("null"), Some("https://evil.example")] {
        let mut b = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, format!("{}={}", alice_b.cookie_name, alice_b.cookie_value))
            .header("x-hub-csrf-token", &alice_b.csrf_token)
            .header("x-hub-account-id", &alice_b.account_id)
            .header("x-hub-device-id", &alice_b.device_id);
        if let Some(o) = opt_origin {
            b = b.header(header::ORIGIN, o);
        }
        let (st, hdrs, val) = send_oneshot(&app, b.body(Body::from(json!({ "refreshTransport": "cookie" }).to_string())).unwrap()).await;
        assert_eq!(st, 403);
        assert!(matches!(val["code"].as_str(), Some("ORIGIN_REQUIRED") | Some("FORBIDDEN")));
        assert!(all_set_cookies(&hdrs).is_empty());
    }

    // NV-CSRF-02: Sec-Fetch-Site = cross-site, same-site, none, missing, duplicate -> 403
    for sfs_list in [
        vec!["cross-site"],
        vec!["same-site"],
        vec!["none"],
        vec![],
        vec!["same-origin", "cross-site"],
    ] {
        let mut b = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, origin)
            .header(header::COOKIE, format!("{}={}", alice_b.cookie_name, alice_b.cookie_value))
            .header("x-hub-csrf-token", &alice_b.csrf_token)
            .header("x-hub-account-id", &alice_b.account_id)
            .header("x-hub-device-id", &alice_b.device_id);
        for s in sfs_list {
            b = b.header("sec-fetch-site", s);
        }
        let (st, hdrs, val) = send_oneshot(&app, b.body(Body::from(json!({ "refreshTransport": "cookie" }).to_string())).unwrap()).await;
        assert_eq!(st, 403);
        assert!(matches!(
            val["code"].as_str(),
            Some("CROSS_SITE_FORBIDDEN") | Some("FETCH_METADATA_REQUIRED")
        ));
        assert!(all_set_cookies(&hdrs).is_empty());
    }

    // NV-CSRF-03 (calibrated v2): Active device B valid Cookie + ① missing CSRF, ② 1-byte tampered sig, ③ revoked device A's CSRF -> 403 CSRF_INVALID, NO Set-Cookie
    let mut tampered_csrf = alice_b.csrf_token.clone();
    let last_char = tampered_csrf.pop().unwrap();
    tampered_csrf.push(if last_char == 'A' { 'B' } else { 'A' });
    for bad_csrf in [None, Some(tampered_csrf.as_str()), Some(alice_a.csrf_token.as_str())] {
        let mut b = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, origin)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, format!("{}={}", alice_b.cookie_name, alice_b.cookie_value))
            .header("x-hub-account-id", &alice_b.account_id)
            .header("x-hub-device-id", &alice_b.device_id);
        if let Some(c) = bad_csrf {
            b = b.header("x-hub-csrf-token", c);
        }
        let (st, hdrs, val) = send_oneshot(&app, b.body(Body::from(json!({ "refreshTransport": "cookie" }).to_string())).unwrap()).await;
        assert_eq!(st, 403);
        assert_eq!(val["code"], "CSRF_INVALID");
        assert!(all_set_cookies(&hdrs).is_empty(), "403 CSRF_INVALID MUST NEVER emit Max-Age=0");
    }

    // NV-CSRF-04: Account B valid Cookie + Account A headers/CSRF -> rejected, zero contamination
    // 4a: Bob Cookie + Alice X-Hub-Account-Id -> 401 COOKIE_BINDING_MISMATCH
    let cross_acc_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", bob.cookie_name, bob.cookie_value))
        .header("x-hub-csrf-token", &bob.csrf_token)
        .header("x-hub-account-id", &alice_b.account_id)
        .header("x-hub-device-id", &bob.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app, cross_acc_req).await;
    assert_eq!(st, 401);
    assert_eq!(val["code"], "UNAUTHORIZED");
    assert!(all_set_cookies(&hdrs).is_empty());

    // 4b: Bob Cookie + Bob account/device + Alice CSRF -> 403 CSRF_INVALID
    let cross_csrf_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", bob.cookie_name, bob.cookie_value))
        .header("x-hub-csrf-token", &alice_b.csrf_token)
        .header("x-hub-account-id", &bob.account_id)
        .header("x-hub-device-id", &bob.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app, cross_csrf_req).await;
    assert_eq!(st, 403);
    assert_eq!(val["code"], "CSRF_INVALID");
    assert!(all_set_cookies(&hdrs).is_empty());

    // NV-CSRF-05: OPTIONS preflight -> illegal Origin 403; legal Origin 204 WITHOUT Access-Control-Allow-Credentials
    let opt_bad = Request::builder()
        .method(Method::OPTIONS)
        .uri("/api/hub/v1/auth/refresh")
        .header(header::HOST, "127.0.0.1:18852")
        .header(header::ORIGIN, "https://evil.example")
        .extension(ConnectInfo(SocketAddr::new("127.0.0.1".parse().unwrap(), 41004)))
        .body(Body::empty())
        .unwrap();
    let (st, hdrs, _) = send_oneshot(&app, opt_bad).await;
    assert_eq!(st, 403);
    assert!(hdrs.get("access-control-allow-credentials").is_none());

    let opt_ok = Request::builder()
        .method(Method::OPTIONS)
        .uri("/api/hub/v1/auth/refresh")
        .header(header::HOST, "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .extension(ConnectInfo(SocketAddr::new("127.0.0.1".parse().unwrap(), 41004)))
        .body(Body::empty())
        .unwrap();
    let (st, hdrs, _) = send_oneshot(&app, opt_ok).await;
    assert_eq!(st, 204);
    assert!(hdrs.get("access-control-allow-credentials").is_none());
    let allow_hdrs = hdrs.get(header::ACCESS_CONTROL_ALLOW_HEADERS).unwrap().to_str().unwrap();
    assert!(allow_hdrs.contains("X-Hub-Csrf-Token"));
    assert!(allow_hdrs.contains("X-Hub-Account-Id"));
    assert!(allow_hdrs.contains("X-Hub-Device-Id"));

    // NV-CSRF-06: Business APIs & /auth/me & /sessions/refresh reject botark_rt_* Cookie with 403 COOKIE_NOT_ALLOWED_ON_ROUTE
    for (method, path, body_opt) in [
        (Method::GET, "/api/hub/v1/conversations/previews", None),
        (Method::POST, "/api/hub/v1/conversations/conv_lab_welcome_dm/messages", Some(json!({"text": "hi"}))),
        (Method::GET, "/api/hub/v1/auth/me", None),
        (Method::POST, "/api/hub/v1/sessions/refresh", Some(json!({"refreshToken": "hubref_fake"}))),
    ] {
        for with_bearer in [false, true] {
            let mut b = req_builder(method.clone(), path, "127.0.0.1", "127.0.0.1:18852")
                .header(header::COOKIE, format!("{}={}", alice_b.cookie_name, alice_b.cookie_value));
            if with_bearer {
                b = b.header(header::AUTHORIZATION, format!("Bearer {}", alice_b.access_token));
            }
            let body = body_opt
                .as_ref()
                .map(|v| Body::from(v.to_string()))
                .unwrap_or_else(Body::empty);
            let (st, hdrs, val) = send_oneshot(&app, b.body(body).unwrap()).await;
            assert_eq!(st, 403, "path={} with_bearer={}", path, with_bearer);
            assert_eq!(val["code"], "COOKIE_NOT_ALLOWED_ON_ROUTE");
            assert!(all_set_cookies(&hdrs).is_empty());
        }
    }

    // NV-CSRF-07: WS upgrade rejects botark_rt_* Cookie with 403 COOKIE_NOT_ALLOWED_ON_ROUTE,
    // while unrelated local Cookie `dev_theme=dark` + valid ws_ticket upgrades with 101!
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_addr = listener.local_addr().unwrap();
    let ws_app = build_router_for_port(
        AppState {
            hub: Arc::clone(&hub),
            delegation: DelegationEngine::new(),
        },
        ws_addr.port(),
    );
    let srv = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            ws_app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    let (_, ctx_b) = hub.authenticate_device_token(&alice_b.access_token, Some("sync:read")).unwrap();
    let ticket1 = hub.issue_ws_ticket(&ctx_b, None).unwrap();
    for ws_path in ["/api/hub/v1/ws", "/ws/hub/v1"] {
        let mut ws_req = format!("ws://{}{}", ws_addr, ws_path).into_client_request().unwrap();
        ws_req.headers_mut().insert(
            header::COOKIE,
            format!("{}={}", alice_b.cookie_name, alice_b.cookie_value).parse().unwrap(),
        );
        ws_req
            .headers_mut()
            .insert("x-hub-ws-ticket", ticket1.ticket.parse().unwrap());
        let err = tokio_tungstenite::connect_async(ws_req).await.unwrap_err();
        let err_str = format!("{:?}", err);
        assert!(err_str.contains("403"), "Expected 403 on {} with botark_rt_ cookie, got {}", ws_path, err_str);
    }
    // Unrelated local dev cookie `dev_theme=dark` + valid ws_ticket MUST succeed (101)
    let ticket2 = hub.issue_ws_ticket(&ctx_b, None).unwrap();
    let mut ok_ws_req = format!("ws://{}/api/hub/v1/ws", ws_addr).into_client_request().unwrap();
    ok_ws_req.headers_mut().insert(header::COOKIE, "dev_theme=dark".parse().unwrap());
    ok_ws_req.headers_mut().insert("x-hub-ws-ticket", ticket2.ticket.parse().unwrap());
    let (mut ws_stream, resp) = tokio_tungstenite::connect_async(ok_ws_req).await.unwrap();
    assert_eq!(resp.status(), 101);
    let _ = ws_stream.close(None).await;
    srv.abort();

    // NV-CSRF-08: Anti-downgrade on /auth/refresh and /sessions/refresh -> 403 DOWNGRADE_FORBIDDEN, NO refreshToken
    let raw_rt_b = alice_b.cookie_value.split('.').nth(2).unwrap().to_string();
    for (path, with_cookie) in [
        ("/api/hub/v1/auth/refresh", true),
        ("/api/hub/v1/auth/refresh", false),
        ("/api/hub/v1/sessions/refresh", true),
        ("/api/hub/v1/sessions/refresh", false),
    ] {
        let mut b = req_builder(Method::POST, path, "127.0.0.1", "127.0.0.1:18852");
        if with_cookie {
            b = b.header(header::COOKIE, format!("{}={}", alice_b.cookie_name, alice_b.cookie_value));
        }
        let body = json!({
            "refreshTransport": "json",
            "refreshToken": raw_rt_b,
            "deviceId": alice_b.device_id
        });
        let (st, hdrs, val) = send_oneshot(&app, b.body(Body::from(body.to_string())).unwrap()).await;
        assert_eq!(st, 403, "path={} with_cookie={}", path, with_cookie);
        assert_eq!(val["code"], "DOWNGRADE_FORBIDDEN");
        assert!(val.get("refreshToken").is_none());
        assert!(all_set_cookies(&hdrs).is_empty());
    }

    // NV-CSRF-09: RFC 9110 Host vs Origin default port (:443) & IPv6 [::1] normalization
    // ① Origin: https://hub.example.com + Host: hub.example.com:443 -> 200 OK
    let https_norm_sess = cookie_login(
        &app,
        "127.0.0.1",
        "https://hub.example.com",
        "hub.example.com:443",
        Some("https"),
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "RFC9110-HTTPS",
    )
    .await;
    let https_ref = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "hub.example.com:443")
        .header(header::ORIGIN, "https://hub.example.com")
        .header("x-forwarded-proto", "https")
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", https_norm_sess.cookie_name, https_norm_sess.cookie_value))
        .header("x-hub-csrf-token", &https_norm_sess.csrf_token)
        .header("x-hub-account-id", &https_norm_sess.account_id)
        .header("x-hub-device-id", &https_norm_sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, _, _) = send_oneshot(&app, https_ref).await;
    assert_eq!(st, 200);

    // ② HTTP loopback IPv6 [::1]:18852 -> 200 OK
    let ipv6_sess = cookie_login(
        &app,
        "::1",
        "http://[::1]:18852",
        "[::1]:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "RFC9110-IPv6",
    )
    .await;
    assert!(ipv6_sess.cookie_name.ends_with("_p18852"));

    // ③ Origin: https://hub.example.com:8443 + Host: hub.example.com:443 -> 403 FORBIDDEN; dual Host -> 400 INVALID_INPUT
    let port_mismatch_req = req_builder(Method::POST, "/api/hub/v1/auth/login", "127.0.0.1", "hub.example.com:443")
        .header(header::ORIGIN, "https://hub.example.com:8443")
        .header("x-forwarded-proto", "https")
        .header("sec-fetch-site", "same-origin")
        .body(Body::from(
            json!({
                "username": "alice_lab",
                "password": MASTER_KEY_SEED_USER_PASS,
                "refreshTransport": "cookie"
            })
            .to_string(),
        ))
        .unwrap();
    let (st, _, val) = send_oneshot(&app, port_mismatch_req).await;
    assert_eq!(st, 403);
    assert_eq!(val["code"], "FORBIDDEN");

    let dual_host_req = req_builder(Method::POST, "/api/hub/v1/auth/login", "127.0.0.1", "hub.example.com:443")
        .header(header::HOST, "hub.example.com:8443")
        .header(header::ORIGIN, "https://hub.example.com")
        .header("x-forwarded-proto", "https")
        .header("sec-fetch-site", "same-origin")
        .body(Body::from(
            json!({
                "username": "alice_lab",
                "password": MASTER_KEY_SEED_USER_PASS,
                "refreshTransport": "cookie"
            })
            .to_string(),
        ))
        .unwrap();
    let (st, _, val) = send_oneshot(&app, dual_host_req).await;
    assert_eq!(st, 400);
    assert_eq!(val["code"], "INVALID_INPUT");
}

// ---------------------------------------------------------------------------
// 5. NV-REC-01..09: <=15s Single-Use Recovery Receipts (CookieToCookie & UpgradeJsonToCookie)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn nv_rec_01_to_09_idempotent_receipts_upgrade_and_strict_reuse_detection() {
    let origin = "http://127.0.0.1:18852";
    let (app, hub, storage) = build_fixture(
        "hub-rec-test",
        CookieRefreshMode::Enabled,
        false,
        BindPolicy::Loopback,
        vec![origin.into()],
        18852,
    );

    // --- NV-REC-01 & NV-REC-02: CookieToCookie lost-response single recovery + 2nd retry -> REPLAY_DETECTED ---
    let s1 = cookie_login(
        &app,
        "127.0.0.1",
        origin,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "Rec-01",
    )
    .await;
    let att_1 = random_base64url(16); // 22 chars CSPRNG
    assert!(att_1.len() >= 22);

    // First refresh commits RT_1 -> RT_2 (simulate dropped response)
    let first_ref = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", s1.cookie_name, s1.cookie_value))
        .header("x-hub-csrf-token", &s1.csrf_token)
        .header("x-hub-account-id", &s1.account_id)
        .header("x-hub-device-id", &s1.device_id)
        .header("idempotency-key", &att_1)
        .body(Body::from(json!({ "refreshTransport": "cookie", "publicKeyFingerprint": s1.device_fp }).to_string()))
        .unwrap();
    let (st1, hdrs1, val1) = send_oneshot(&app, first_ref).await;
    assert_eq!(st1, 200);
    let set_cookie_rt2 = all_set_cookies(&hdrs1)[0].clone();
    let access_2 = val1["accessToken"].as_str().unwrap().to_string();

    // Verify receipt TTL hard cap <= 15s and NOT persisted to security-state storage
    {
        let inner = hub.inner.read().unwrap();
        let receipt = inner.pending_cookie_receipts.get(&s1.device_id).unwrap();
        assert!(receipt.expires_at_ms - now_ms() <= PENDING_COOKIE_RECEIPT_TTL_MS);
    }
    let persisted_sec = serde_json::to_string(&storage.load_security_state().unwrap().unwrap()).unwrap();
    assert!(!persisted_sec.contains(&att_1));
    assert!(!persisted_sec.contains(&access_2));

    // NV-REC-01: Retry with same Cookie(RT_1) + same Idempotency-Key + NEW nonce -> 200 OK exact replay
    let retry1 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", s1.cookie_name, s1.cookie_value))
        .header("x-hub-csrf-token", &s1.csrf_token)
        .header("x-hub-account-id", &s1.account_id)
        .header("x-hub-device-id", &s1.device_id)
        .header("idempotency-key", &att_1)
        .body(Body::from(json!({ "refreshTransport": "cookie", "publicKeyFingerprint": s1.device_fp }).to_string()))
        .unwrap();
    let (st_r1, hdrs_r1, val_r1) = send_oneshot(&app, retry1).await;
    assert_eq!(st_r1, 200);
    assert_eq!(all_set_cookies(&hdrs_r1)[0], set_cookie_rt2);
    assert_eq!(val_r1["accessToken"].as_str().unwrap(), access_2);
    assert!(val_r1.get("refreshToken").is_none());
    assert!(has_audit(&hub, "session.refresh_idempotent_recovered", "OK"));
    assert!(!has_audit(&hub, "session.replay_revoked", "REPLAY_DETECTED"));

    // NV-REC-02: Second retry with RT_1 + att_1 -> receipt burned -> 401 REPLAY_DETECTED + revoked + Max-Age=0
    let retry2 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", s1.cookie_name, s1.cookie_value))
        .header("x-hub-csrf-token", &s1.csrf_token)
        .header("x-hub-account-id", &s1.account_id)
        .header("x-hub-device-id", &s1.device_id)
        .header("idempotency-key", &att_1)
        .body(Body::from(json!({ "refreshTransport": "cookie", "publicKeyFingerprint": s1.device_fp }).to_string()))
        .unwrap();
    let (st_r2, hdrs_r2, val_r2) = send_oneshot(&app, retry2).await;
    assert_eq!(st_r2, 401);
    assert_eq!(val_r2["code"], "REPLAY_DETECTED");
    assert!(all_set_cookies(&hdrs_r2)[0].contains("Max-Age=0"));
    assert!(hub.check_device_active("default", &s1.device_id, true).is_err());

    // --- NV-REC-03: First use of new accessToken burns receipt immediately ---
    let s3 = cookie_login(&app, "127.0.0.1", origin, "127.0.0.1:18852", None, "alice_lab", MASTER_KEY_SEED_USER_PASS, "Rec-03").await;
    let att_3 = random_base64url(16);
    let r3 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", s3.cookie_name, s3.cookie_value))
        .header("x-hub-csrf-token", &s3.csrf_token)
        .header("x-hub-account-id", &s3.account_id)
        .header("x-hub-device-id", &s3.device_id)
        .header("idempotency-key", &att_3)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, _, v3) = send_oneshot(&app, r3).await;
    assert_eq!(st, 200);
    let s3_access2 = v3["accessToken"].as_str().unwrap();
    // Use s3_access2 on GET /api/hub/v1/auth/me -> burns receipt
    let me_req = Request::builder()
        .method(Method::GET)
        .uri("/api/hub/v1/auth/me")
        .header(header::HOST, "127.0.0.1:18852")
        .header(header::AUTHORIZATION, format!("Bearer {}", s3_access2))
        .extension(ConnectInfo(SocketAddr::new("127.0.0.1".parse().unwrap(), 41005)))
        .body(Body::empty())
        .unwrap();
    assert_eq!(send_oneshot(&app, me_req).await.0, 200);
    assert!(!hub.inner.read().unwrap().pending_cookie_receipts.contains_key(&s3.device_id));

    let r3_replay = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", s3.cookie_name, s3.cookie_value))
        .header("x-hub-csrf-token", &s3.csrf_token)
        .header("x-hub-account-id", &s3.account_id)
        .header("x-hub-device-id", &s3.device_id)
        .header("idempotency-key", &att_3)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app, r3_replay).await;
    assert_eq!(st, 401);
    assert_eq!(val["code"], "REPLAY_DETECTED");
    assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));

    // --- NV-REC-04: Replay without or with wrong Idempotency-Key -> immediate 401 REPLAY_DETECTED + revoke ---
    for wrong_key in [None, Some(random_base64url(16))] {
        let s4 = cookie_login(&app, "127.0.0.1", origin, "127.0.0.1:18852", None, "alice_lab", MASTER_KEY_SEED_USER_PASS, "Rec-04").await;
        let att_4 = random_base64url(16);
        let r4 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, origin)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, format!("{}={}", s4.cookie_name, s4.cookie_value))
            .header("x-hub-csrf-token", &s4.csrf_token)
            .header("x-hub-account-id", &s4.account_id)
            .header("x-hub-device-id", &s4.device_id)
            .header("idempotency-key", &att_4)
            .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
            .unwrap();
        assert_eq!(send_oneshot(&app, r4).await.0, 200);

        let mut b = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, origin)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, format!("{}={}", s4.cookie_name, s4.cookie_value))
            .header("x-hub-csrf-token", &s4.csrf_token)
            .header("x-hub-account-id", &s4.account_id)
            .header("x-hub-device-id", &s4.device_id);
        if let Some(ref wk) = wrong_key {
            b = b.header("idempotency-key", wk);
        }
        let (st, hdrs, val) = send_oneshot(&app, b.body(Body::from(json!({ "refreshTransport": "cookie" }).to_string())).unwrap()).await;
        assert_eq!(st, 401);
        assert_eq!(val["code"], "REPLAY_DETECTED");
        assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));
        assert!(hub.check_device_active("default", &s4.device_id, true).is_err());
    }

    // --- NV-REC-05: Receipt expired (>15s) -> 401 REPLAY_DETECTED + revoke ---
    let s5 = cookie_login(&app, "127.0.0.1", origin, "127.0.0.1:18852", None, "alice_lab", MASTER_KEY_SEED_USER_PASS, "Rec-05").await;
    let att_5 = random_base64url(16);
    let r5 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", s5.cookie_name, s5.cookie_value))
        .header("x-hub-csrf-token", &s5.csrf_token)
        .header("x-hub-account-id", &s5.account_id)
        .header("x-hub-device-id", &s5.device_id)
        .header("idempotency-key", &att_5)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    assert_eq!(send_oneshot(&app, r5).await.0, 200);
    // Simulate 16s sleep by expiring receipt deterministically
    hub.inner
        .write()
        .unwrap()
        .pending_cookie_receipts
        .get_mut(&s5.device_id)
        .unwrap()
        .expires_at_ms = now_ms() - 1_000;
    let r5_late = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", s5.cookie_name, s5.cookie_value))
        .header("x-hub-csrf-token", &s5.csrf_token)
        .header("x-hub-account-id", &s5.account_id)
        .header("x-hub-device-id", &s5.device_id)
        .header("idempotency-key", &att_5)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app, r5_late).await;
    assert_eq!(st, 401);
    assert_eq!(val["code"], "REPLAY_DETECTED");
    assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));

    // --- NV-REC-06 (calibrated v2): Lost response -> Device B revokes Device A -> Device A retries RT_1 + att_1 -> Step 8 opaque 401 UNAUTHORIZED (audit DEVICE_REVOKED) + Max-Age=0 ---
    let s6_a = cookie_login(&app, "127.0.0.1", origin, "127.0.0.1:18852", None, "alice_lab", MASTER_KEY_SEED_USER_PASS, "Rec-06-A").await;
    let s6_b = cookie_login(&app, "127.0.0.1", origin, "127.0.0.1:18852", None, "alice_lab", MASTER_KEY_SEED_USER_PASS, "Rec-06-B").await;
    let att_6 = random_base64url(16);
    let r6 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", s6_a.cookie_name, s6_a.cookie_value))
        .header("x-hub-csrf-token", &s6_a.csrf_token)
        .header("x-hub-account-id", &s6_a.account_id)
        .header("x-hub-device-id", &s6_a.device_id)
        .header("idempotency-key", &att_6)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    assert_eq!(send_oneshot(&app, r6).await.0, 200);
    // Device B revokes Device A -> burns receipt, preserves csrf_binding_id
    hub.revoke_device("usr_alice", &s6_a.device_id, &s6_b.device_id, "default", true).unwrap();
    assert!(!hub.inner.read().unwrap().pending_cookie_receipts.contains_key(&s6_a.device_id));
    let r6_retry = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", s6_a.cookie_name, s6_a.cookie_value))
        .header("x-hub-csrf-token", &s6_a.csrf_token)
        .header("x-hub-account-id", &s6_a.account_id)
        .header("x-hub-device-id", &s6_a.device_id)
        .header("idempotency-key", &att_6)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app, r6_retry).await;
    assert_eq!(st, 401);
    assert_eq!(val["code"], "UNAUTHORIZED", "Step 8 MUST return opaque 401 UNAUTHORIZED, NOT REPLAY_DETECTED");
    assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));
    assert!(has_audit(&hub, "auth.revoked", "DEVICE_REVOKED"));

    // --- NV-REC-08: JSON -> Cookie one-way hot migration + UpgradeJsonToCookie lost-response recovery + drain/disabled preservation ---
    // ③ First test `drain` and `disabled` do NOT rotate RT_0!
    let legacy_drain = json_login(&app, "127.0.0.1", "127.0.0.1:18852", "alice_lab", MASTER_KEY_SEED_USER_PASS, "Legacy-Drain").await;
    let legacy_rt0 = legacy_drain["refreshToken"].as_str().unwrap().to_string();
    let legacy_dev_id = legacy_drain["device"]["deviceId"].as_str().unwrap().to_string();
    for mode in [CookieRefreshMode::Drain, CookieRefreshMode::Disabled] {
        let (mode_app, _) = rebuild_router_with_mode(Arc::clone(&storage), &hub, mode, 18852);
        let up_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, origin)
            .header("sec-fetch-site", "same-origin")
            .header("x-hub-account-id", "acct_alice")
            .header("x-hub-device-id", &legacy_dev_id)
            .header("idempotency-key", random_base64url(16))
            .body(Body::from(
                json!({
                    "refreshTransport": "cookie",
                    "refreshToken": legacy_rt0,
                    "deviceId": legacy_dev_id
                })
                .to_string(),
            ))
            .unwrap();
        let (st, hdrs, val) = send_oneshot(&mode_app, up_req).await;
        assert_eq!(st, 409);
        assert_eq!(val["code"], "COOKIE_REFRESH_DISABLED");
        assert!(all_set_cookies(&hdrs).is_empty());
    }
    // Verify RT_0 was NOT rotated and still works in plain JSON refresh!
    let json_still_ok = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .body(Body::from(json!({ "refreshToken": legacy_rt0, "deviceId": legacy_dev_id }).to_string()))
        .unwrap();
    let (st, _, rotated_json) = send_oneshot(&app, json_still_ok).await;
    assert_eq!(st, 200);
    assert!(rotated_json["refreshToken"].is_string());

    // ① Enabled mode: JSON -> Cookie upgrade + lost-response single recovery via UpgradeJsonToCookie receipt
    let legacy_up = json_login(&app, "127.0.0.1", "127.0.0.1:18852", "alice_lab", MASTER_KEY_SEED_USER_PASS, "Legacy-Up").await;
    let rt0 = legacy_up["refreshToken"].as_str().unwrap().to_string();
    let up_dev_id = legacy_up["device"]["deviceId"].as_str().unwrap().to_string();
    let up_fp = legacy_up["device"]["deviceKeyFingerprint"].as_str().unwrap().to_string();
    let att_up = random_base64url(16);

    let up_req1 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header("x-hub-account-id", "acct_alice")
        .header("x-hub-device-id", &up_dev_id)
        .header("idempotency-key", &att_up)
        .body(Body::from(
            json!({
                "refreshTransport": "cookie",
                "refreshToken": rt0,
                "deviceId": up_dev_id,
                "publicKeyFingerprint": up_fp
            })
            .to_string(),
        ))
        .unwrap();
    let (st_u1, hdrs_u1, val_u1) = send_oneshot(&app, up_req1).await;
    assert_eq!(st_u1, 200);
    assert_eq!(val_u1["cookieRefreshActive"], true);
    assert!(val_u1["csrfToken"].is_string());
    assert!(val_u1.get("refreshToken").is_none());
    let up_cookie_1 = all_set_cookies(&hdrs_u1)[0].clone();
    assert!(has_audit(&hub, "session.cookie_upgraded", "OK"));

    // Lost-response retry with same RT_0 + same att_up (no Cookie, no CSRF) -> 200 OK exact same response
    let up_retry1 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header("x-hub-account-id", "acct_alice")
        .header("x-hub-device-id", &up_dev_id)
        .header("idempotency-key", &att_up)
        .body(Body::from(
            json!({
                "refreshTransport": "cookie",
                "refreshToken": rt0,
                "deviceId": up_dev_id,
                "publicKeyFingerprint": up_fp
            })
            .to_string(),
        ))
        .unwrap();
    let (st_ur1, hdrs_ur1, val_ur1) = send_oneshot(&app, up_retry1).await;
    assert_eq!(st_ur1, 200);
    assert_eq!(all_set_cookies(&hdrs_ur1)[0], up_cookie_1);
    assert_eq!(val_ur1["csrfToken"], val_u1["csrfToken"]);
    assert_eq!(val_ur1["accessToken"], val_u1["accessToken"]);
    assert!(val_ur1.get("refreshToken").is_none());

    // ② Second retry after UpgradeJsonToCookie receipt burned -> 401 REPLAY_DETECTED + revoke
    let up_retry2 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header("x-hub-account-id", "acct_alice")
        .header("x-hub-device-id", &up_dev_id)
        .header("idempotency-key", &att_up)
        .body(Body::from(
            json!({
                "refreshTransport": "cookie",
                "refreshToken": rt0,
                "deviceId": up_dev_id,
                "publicKeyFingerprint": up_fp
            })
            .to_string(),
        ))
        .unwrap();
    let (st_ur2, hdrs_ur2, val_ur2) = send_oneshot(&app, up_retry2).await;
    assert_eq!(st_ur2, 401);
    assert_eq!(val_ur2["code"], "REPLAY_DETECTED");
    assert!(all_set_cookies(&hdrs_ur2)[0].contains("Max-Age=0"));
    assert!(hub.check_device_active("default", &up_dev_id, true).is_err());

    // --- NV-REC-09: Weak Idempotency-Key refuses to create receipt slot -> retry triggers REPLAY_DETECTED ---
    for weak_key in ["short123", "bad key with spaces and !@#"] {
        let s9 = cookie_login(&app, "127.0.0.1", origin, "127.0.0.1:18852", None, "alice_lab", MASTER_KEY_SEED_USER_PASS, "Rec-09").await;
        let r9_1 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, origin)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, format!("{}={}", s9.cookie_name, s9.cookie_value))
            .header("x-hub-csrf-token", &s9.csrf_token)
            .header("x-hub-account-id", &s9.account_id)
            .header("x-hub-device-id", &s9.device_id)
            .header("idempotency-key", weak_key)
            .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
            .unwrap();
        assert_eq!(send_oneshot(&app, r9_1).await.0, 200);
        assert!(
            !hub.inner.read().unwrap().pending_cookie_receipts.contains_key(&s9.device_id),
            "Weak key {:?} MUST NOT create receipt slot",
            weak_key
        );

        let r9_2 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, origin)
            .header("sec-fetch-site", "same-origin")
            .header(header::COOKIE, format!("{}={}", s9.cookie_name, s9.cookie_value))
            .header("x-hub-csrf-token", &s9.csrf_token)
            .header("x-hub-account-id", &s9.account_id)
            .header("x-hub-device-id", &s9.device_id)
            .header("idempotency-key", weak_key)
            .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
            .unwrap();
        let (st, hdrs, val) = send_oneshot(&app, r9_2).await;
        assert_eq!(st, 401);
        assert_eq!(val["code"], "REPLAY_DETECTED");
        assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));
    }
}

// ---------------------------------------------------------------------------
// 6. NV-ROLL-01/04/05, NV-ISO-02/04/05, NV-COMPAT (Server), NV-AUDIT-01
// ---------------------------------------------------------------------------

#[tokio::test]
async fn nv_roll_iso_compat_and_audit_allowlist() {
    let origin = "http://127.0.0.1:18852";
    let (app_enabled, hub_enabled, storage) = build_fixture(
        "hub-roll-iso",
        CookieRefreshMode::Enabled,
        false,
        BindPolicy::Loopback,
        vec![origin.into()],
        18852,
    );

    // Active cookie session + offline-revoked cookie session
    let active_sess = cookie_login(
        &app_enabled,
        "127.0.0.1",
        origin,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "Active Cookie",
    )
    .await;
    let offline_revoked_sess = cookie_login(
        &app_enabled,
        "127.0.0.1",
        origin,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "Offline Revoked",
    )
    .await;

    // NV-ROLL-04: Evicted cookie (no Cookie header, valid CSRF) while enabled -> 401 REFRESH_COOKIE_MISSING (NO Max-Age=0)
    let evicted_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header("x-hub-csrf-token", &active_sess.csrf_token)
        .header("x-hub-account-id", &active_sess.account_id)
        .header("x-hub-device-id", &active_sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_enabled, evicted_req).await;
    assert_eq!(st, 401);
    assert_eq!(val["code"], "REFRESH_COOKIE_MISSING");
    assert!(all_set_cookies(&hdrs).is_empty());
    assert!(has_audit(&hub_enabled, "auth.failed", "REFRESH_COOKIE_MISSING"));

    // Drain mode: existing active Cookie device continues refreshing seamlessly!
    let (app_drain, hub_drain) =
        rebuild_router_with_mode(Arc::clone(&storage), &hub_enabled, CookieRefreshMode::Drain, 18852);
    let drain_ref = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", active_sess.cookie_name, active_sess.cookie_value))
        .header("x-hub-csrf-token", &active_sess.csrf_token)
        .header("x-hub-account-id", &active_sess.account_id)
        .header("x-hub-device-id", &active_sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st_d, hdrs_d, _) = send_oneshot(&app_drain, drain_ref).await;
    assert_eq!(st_d, 200);
    let (_, active_cookie_v2) = parse_set_cookie_pair(&all_set_cookies(&hdrs_d)[0]);

    // Revoke `offline_revoked_sess` on `hub_drain` (latest state) before switching mode to `disabled`
    hub_drain
        .revoke_device("usr_alice", &offline_revoked_sess.device_id, &active_sess.device_id, "default", true)
        .unwrap();
    // Rebuild disabled hub from latest persisted storage
    let (app_disabled, hub_disabled) =
        rebuild_router_with_mode(Arc::clone(&storage), &hub_drain, CookieRefreshMode::Disabled, 18852);

    // NV-ROLL-01 (server): Active unrevoked device under `disabled` -> 409 COOKIE_REFRESH_DISABLED + Max-Age=0
    let dis_active_req = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", active_sess.cookie_name, active_cookie_v2))
        .header("x-hub-csrf-token", &active_sess.csrf_token)
        .header("x-hub-account-id", &active_sess.account_id)
        .header("x-hub-device-id", &active_sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_disabled, dis_active_req).await;
    assert_eq!(st, 409);
    assert_eq!(val["code"], "COOKIE_REFRESH_DISABLED");
    assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));
    assert!(all_set_cookies(&hdrs)[0].contains(&format!("Path={}", REFRESH_COOKIE_PATH)));
    assert!(has_audit(&hub_disabled, "auth.cookie_disabled_reauth", "COOKIE_REFRESH_DISABLED"));

    // NV-ROLL-05 (CRITICAL): Offline-revoked device under `disabled` MUST hit Step 8 / Step 5
    // -> opaque 401 UNAUTHORIZED (audit DEVICE_REVOKED) + Max-Age=0, NEVER 409 COOKIE_REFRESH_DISABLED!
    for include_cookie in [true, false] {
        let mut b = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
            .header(header::ORIGIN, origin)
            .header("sec-fetch-site", "same-origin")
            .header("x-hub-csrf-token", &offline_revoked_sess.csrf_token)
            .header("x-hub-account-id", &offline_revoked_sess.account_id)
            .header("x-hub-device-id", &offline_revoked_sess.device_id);
        if include_cookie {
            b = b.header(
                header::COOKIE,
                format!("{}={}", offline_revoked_sess.cookie_name, offline_revoked_sess.cookie_value),
            );
        }
        let (st, hdrs, val) = send_oneshot(&app_disabled, b.body(Body::from(json!({ "refreshTransport": "cookie" }).to_string())).unwrap()).await;
        assert_eq!(st, 401, "include_cookie={}", include_cookie);
        assert_eq!(val["code"], "UNAUTHORIZED");
        assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));
    }
    assert!(has_audit(&hub_disabled, "auth.revoked", "DEVICE_REVOKED"));

    // --- NV-ISO-02: Remote revoke Web Cookie device -> WS receives 4401 in <1s + subsequent Cookie refresh returns 401 + Max-Age=0 ---
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let live_addr = listener.local_addr().unwrap();
    let live_origin = format!("http://127.0.0.1:{}", live_addr.port());
    let (live_app, live_hub, _) = build_fixture(
        "hub-iso-ws",
        CookieRefreshMode::Enabled,
        false,
        BindPolicy::Loopback,
        vec![live_origin.clone()],
        live_addr.port(),
    );
    let live_app_srv = live_app.clone();
    let srv_handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            live_app_srv.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    let dev_a = cookie_login(
        &live_app,
        "127.0.0.1",
        &live_origin,
        &live_addr.to_string(),
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "WS Cookie A",
    )
    .await;
    let dev_b = cookie_login(
        &live_app,
        "127.0.0.1",
        &live_origin,
        &live_addr.to_string(),
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "Revoker B",
    )
    .await;
    let (_, ctx_a) = live_hub.authenticate_device_token(&dev_a.access_token, Some("sync:read")).unwrap();
    let wst = live_hub.issue_ws_ticket(&ctx_a, None).unwrap();
    let mut ws_req = format!("ws://{}/api/hub/v1/ws", live_addr).into_client_request().unwrap();
    ws_req.headers_mut().insert("x-hub-ws-ticket", wst.ticket.parse().unwrap());
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    // Consume ws.ready
    let ready_msg = ws_stream.next().await.unwrap().unwrap();
    assert!(ready_msg.to_text().unwrap().contains("ws.ready"));

    let t0 = Instant::now();
    live_hub
        .revoke_device("usr_alice", &dev_a.device_id, &dev_b.device_id, "default", true)
        .unwrap();
    let mut saw_revoked_frame = false;
    let mut saw_4401 = false;
    let deadline = tokio::time::timeout(Duration::from_secs(1), async {
        while let Some(Ok(frame)) = ws_stream.next().await {
            match frame {
                TungMsg::Text(t) if t.contains("session.revoked") => saw_revoked_frame = true,
                TungMsg::Close(Some(cf)) if u16::from(cf.code) == 4401 => {
                    saw_4401 = true;
                    break;
                }
                _ => {}
            }
        }
    })
    .await;
    assert!(deadline.is_ok(), "WS revocation did not complete within 1s");
    assert!(t0.elapsed() < Duration::from_secs(1));
    assert!(saw_revoked_frame && saw_4401);
    srv_handle.abort();

    // --- NV-ISO-04 & NV-ISO-05: Cookie logout (with CSRF enforcement + Max-Age=0) & account switch isolation ---
    let acct_a = cookie_login(
        &app_enabled,
        "127.0.0.1",
        origin,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "Logout A",
    )
    .await;
    // Cookie logout WITHOUT CSRF -> 403 CSRF_INVALID, NO Max-Age=0, device NOT revoked!
    let bad_logout = req_builder(Method::POST, "/api/hub/v1/auth/logout", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::AUTHORIZATION, format!("Bearer {}", acct_a.access_token))
        .header("x-hub-account-id", &acct_a.account_id)
        .header("x-hub-device-id", &acct_a.device_id)
        .body(Body::empty())
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_enabled, bad_logout).await;
    assert_eq!(st, 403);
    assert_eq!(val["code"], "CSRF_INVALID");
    assert!(all_set_cookies(&hdrs).is_empty());
    assert!(hub_enabled.check_device_active("default", &acct_a.device_id, true).is_ok());

    // Valid Cookie logout -> 200 OK + Set-Cookie: Max-Age=0 matching Path=/api/hub/v1/auth/refresh
    let ok_logout = req_builder(Method::POST, "/api/hub/v1/auth/logout", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::AUTHORIZATION, format!("Bearer {}", acct_a.access_token))
        .header("x-hub-csrf-token", &acct_a.csrf_token)
        .header("x-hub-account-id", &acct_a.account_id)
        .header("x-hub-device-id", &acct_a.device_id)
        .body(Body::empty())
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_enabled, ok_logout).await;
    assert_eq!(st, 200);
    assert_eq!(val["loggedOut"], true);
    let clear_sc = &all_set_cookies(&hdrs)[0];
    assert!(clear_sc.starts_with(&format!("{}=", acct_a.cookie_name)));
    assert!(clear_sc.contains("Max-Age=0"));
    assert!(clear_sc.contains(&format!("Path={}", REFRESH_COOKIE_PATH)));
    assert!(clear_sc.contains("SameSite=Strict"));

    // Login Account B, then test replay of A's cookie (401) and mix A's CSRF + B's cookie (403 CSRF_INVALID)
    let acct_b = cookie_login(
        &app_enabled,
        "127.0.0.1",
        origin,
        "127.0.0.1:18852",
        None,
        "bob_lab",
        OTHER_USER_PASS,
        "Bob B",
    )
    .await;
    let replay_a = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", acct_a.cookie_name, acct_a.cookie_value))
        .header("x-hub-csrf-token", &acct_a.csrf_token)
        .header("x-hub-account-id", &acct_a.account_id)
        .header("x-hub-device-id", &acct_a.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_enabled, replay_a).await;
    assert_eq!(st, 401);
    assert_eq!(val["code"], "UNAUTHORIZED");
    assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));

    let mix_a_csrf_b_cookie = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", acct_b.cookie_name, acct_b.cookie_value))
        .header("x-hub-csrf-token", &acct_a.csrf_token)
        .header("x-hub-account-id", &acct_b.account_id)
        .header("x-hub-device-id", &acct_b.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_enabled, mix_a_csrf_b_cookie).await;
    assert_eq!(st, 403);
    assert_eq!(val["code"], "CSRF_INVALID");
    assert!(all_set_cookies(&hdrs).is_empty());

    // --- Pairing complete in Cookie mode + omit-unused-signing-key-v1 compat ---
    let ch = hub_enabled
        .issue_pairing_challenge(
            Some("default"),
            Some("acct_alice"),
            "usr_alice",
            None,
            Some(vec!["sync:read".into()]),
            None,
        )
        .unwrap();
    let pair_req = req_builder(Method::POST, "/api/hub/v1/pairing/complete", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin)
        .header("sec-fetch-site", "same-origin")
        .header("x-hub-capabilities", "omit-unused-signing-key-v1")
        .body(Body::from(
            json!({
                "pairingToken": ch.pairing_token,
                "deviceName": "Paired Web Cookie",
                "platform": "web",
                "refreshTransport": "cookie"
            })
            .to_string(),
        ))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_enabled, pair_req).await;
    assert_eq!(st, 201);
    assert_eq!(val["cookieRefreshActive"], true);
    assert!(val["csrfToken"].is_string());
    assert!(val.get("refreshToken").is_none());
    assert!(val.get("signingKeyBase64Url").is_none());
    assert_eq!(all_set_cookies(&hdrs).len(), 1);

    // --- NV-AUDIT-01: All 3 new ALLOWED_AUDIT_ACTIONS + 14 new ALLOWED_AUDIT_REASONS + anti-degradation ---
    let new_actions = [
        "session.cookie_upgraded",
        "session.refresh_idempotent_recovered",
        "auth.cookie_disabled_reauth",
    ];
    for act in new_actions {
        assert_eq!(
            normalize_audit_action(act),
            act,
            "Audit action {} was folded to unknown",
            act
        );
    }
    assert_eq!(normalize_audit_action("unregistered.action"), "unknown");

    let new_reasons = [
        "COOKIE_TOSSING_DETECTED",
        "COOKIE_INSTANCE_MISMATCH",
        "COOKIE_BINDING_MISMATCH",
        "PROXY_HEADER_UNTRUSTED_PEER",
        "INVALID_PROXY_HEADER",
        "ORIGIN_REQUIRED",
        "ORIGIN_SCHEME_MISMATCH",
        "CROSS_SITE_FORBIDDEN",
        "FETCH_METADATA_REQUIRED",
        "CSRF_INVALID",
        "DOWNGRADE_FORBIDDEN",
        "COOKIE_NOT_ALLOWED_ON_ROUTE",
        "REFRESH_COOKIE_MISSING",
        "COOKIE_REFRESH_DISABLED",
    ];
    for reason in new_reasons {
        assert_eq!(
            normalize_audit_reason(Some(reason)),
            reason,
            "Audit reason {} was silently normalized",
            reason
        );
        assert_eq!(
            normalize_audit_reason_for_outcome(Some(reason), "deny"),
            reason
        );
    }
    // Anti-degradation: unknown reasons MUST NEVER silently collapse to "OK" on deny!
    assert_ne!(normalize_audit_reason(Some("SOME_NEW_UNREGISTERED_DENY_REASON")), "OK");
    assert_ne!(
        normalize_audit_reason_for_outcome(Some("SOME_NEW_UNREGISTERED_DENY_REASON"), "deny"),
        "OK"
    );
    assert_ne!(normalize_audit_reason_for_outcome(None, "deny"), "OK");
}

// ---------------------------------------------------------------------------
// 7. Phase B Hardening: Sub-branch 5b Evicted-Cookie + Foreign Cookie Precedence
//    & Mandatory `publicKeyFingerprint` Binding on Idempotent Recovery Receipts
// ---------------------------------------------------------------------------

#[tokio::test]
async fn phase_b_evicted_cookie_other_port_priority_and_receipt_fp_required() {
    let origin_18852 = "http://127.0.0.1:18852";
    let origin_18851 = "http://127.0.0.1:18851";
    let (app_enabled, hub_enabled, storage) = build_fixture(
        "hub-phase-b",
        CookieRefreshMode::Enabled,
        false,
        BindPolicy::Loopback,
        vec![origin_18852.into(), origin_18851.into()],
        18852,
    );
    let app_18851 = build_router_for_port(
        AppState {
            hub: Arc::clone(&hub_enabled),
            delegation: DelegationEngine::new(),
        },
        18851,
    );

    let active_sess = cookie_login(
        &app_enabled,
        "127.0.0.1",
        origin_18852,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "PhaseB-Active",
    )
    .await;
    let revoked_sess = cookie_login(
        &app_enabled,
        "127.0.0.1",
        origin_18852,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "PhaseB-Revoked",
    )
    .await;
    let revoker_sess = cookie_login(
        &app_enabled,
        "127.0.0.1",
        origin_18852,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "PhaseB-Revoker",
    )
    .await;

    // Seed a pending receipt on `revoked_sess` before revoking to ensure cleanup too, then revoke offline
    let foreign_port_cookie = "botark_rt_deadbeef_p18851=rt1.AAAAAAAAAAAAAAAAAAAAAA.hubref_otherport1234567890";
    hub_enabled
        .revoke_device("usr_alice", &revoked_sess.device_id, &revoker_sess.device_id, "default", true)
        .unwrap();

    // 1. NV-ROLL-05b-ENABLED: `enabled` + offline-revoked device + evicted cookie + foreign-port `botark_rt_*` + valid CSRF
    //    -> opaque 401 UNAUTHORIZED + Set-Cookie: Max-Age=0 + audit auth.revoked / DEVICE_REVOKED
    let req_5b_en = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, foreign_port_cookie)
        .header("x-hub-csrf-token", &revoked_sess.csrf_token)
        .header("x-hub-account-id", &revoked_sess.account_id)
        .header("x-hub-device-id", &revoked_sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_enabled, req_5b_en).await;
    assert_eq!(st, 401, "NV-ROLL-05b-ENABLED failed: {:?}", val);
    assert_eq!(val["code"], "UNAUTHORIZED", "Must return opaque UNAUTHORIZED, got {:?}", val);
    assert_eq!(all_set_cookies(&hdrs).len(), 1);
    assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));
    assert!(all_set_cookies(&hdrs)[0].contains(&format!("Path={}", REFRESH_COOKIE_PATH)));
    assert!(has_audit(&hub_enabled, "auth.revoked", "DEVICE_REVOKED"));

    // 2. NV-PORT-02b & NV-PORT-03 regression confirmation:
    //    - Cross-port invalid CSRF (`18852` cookie + `18852` CSRF on `18851`) -> 401 REFRESH_COOKIE_MISSING + COOKIE_INSTANCE_MISMATCH + NO Max-Age=0
    let req_port_02b = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18851")
        .header(header::ORIGIN, origin_18851)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", active_sess.cookie_name, active_sess.cookie_value))
        .header("x-hub-csrf-token", &active_sess.csrf_token)
        .header("x-hub-account-id", &active_sess.account_id)
        .header("x-hub-device-id", &active_sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_18851, req_port_02b).await;
    assert_eq!(st, 401);
    assert_eq!(val["code"], "REFRESH_COOKIE_MISSING");
    assert!(all_set_cookies(&hdrs).is_empty(), "NV-PORT-02b MUST NOT emit Max-Age=0");
    assert!(has_audit(&hub_enabled, "auth.failed", "COOKIE_INSTANCE_MISMATCH"));

    //    - Active device under `enabled` + foreign instance `botark_rt_*` + own valid CSRF -> 401 REFRESH_COOKIE_MISSING + COOKIE_INSTANCE_MISMATCH + NO Max-Age=0
    let req_port_03 = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, foreign_port_cookie)
        .header("x-hub-csrf-token", &active_sess.csrf_token)
        .header("x-hub-account-id", &active_sess.account_id)
        .header("x-hub-device-id", &active_sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_enabled, req_port_03).await;
    assert_eq!(st, 401);
    assert_eq!(val["code"], "REFRESH_COOKIE_MISSING");
    assert!(all_set_cookies(&hdrs).is_empty(), "NV-PORT-03 MUST NOT emit Max-Age=0");
    assert!(has_audit(&hub_enabled, "auth.failed", "COOKIE_INSTANCE_MISMATCH"));

    // Rebuild Hub in `disabled` mode sharing the exact persisted storage
    let (app_disabled, hub_disabled) =
        rebuild_router_with_mode(Arc::clone(&storage), &hub_enabled, CookieRefreshMode::Disabled, 18852);

    // 3. NV-ROLL-05b-DISABLED: `disabled` + offline-revoked device + evicted cookie + foreign-port `botark_rt_*` + valid CSRF
    //    -> MUST still return opaque 401 UNAUTHORIZED + Max-Age=0 + audit DEVICE_REVOKED (NEVER 409 or REFRESH_COOKIE_MISSING!)
    let req_5b_dis = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, foreign_port_cookie)
        .header("x-hub-csrf-token", &revoked_sess.csrf_token)
        .header("x-hub-account-id", &revoked_sess.account_id)
        .header("x-hub-device-id", &revoked_sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_disabled, req_5b_dis).await;
    assert_eq!(st, 401, "NV-ROLL-05b-DISABLED failed: {:?}", val);
    assert_eq!(val["code"], "UNAUTHORIZED");
    assert_eq!(all_set_cookies(&hdrs).len(), 1);
    assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));
    assert!(has_audit(&hub_disabled, "auth.revoked", "DEVICE_REVOKED"));

    // 4. NV-ROLL-01b-DISABLED-OTHER: `disabled` + active unrevoked device + evicted cookie + foreign-port `botark_rt_*` + valid CSRF
    //    -> 409 COOKIE_REFRESH_DISABLED + Set-Cookie: Max-Age=0 + audit COOKIE_REFRESH_DISABLED
    let req_01b_dis = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, foreign_port_cookie)
        .header("x-hub-csrf-token", &active_sess.csrf_token)
        .header("x-hub-account-id", &active_sess.account_id)
        .header("x-hub-device-id", &active_sess.device_id)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_disabled, req_01b_dis).await;
    assert_eq!(st, 409, "NV-ROLL-01b-DISABLED-OTHER failed: {:?}", val);
    assert_eq!(val["code"], "COOKIE_REFRESH_DISABLED");
    assert_eq!(all_set_cookies(&hdrs).len(), 1);
    assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));
    assert!(has_audit(&hub_disabled, "auth.cookie_disabled_reauth", "COOKIE_REFRESH_DISABLED"));

    // 5. NV-REC-FP-OMIT (dual path): Omitting `publicKeyFingerprint` during <=15s idempotent receipt retry
    //    MUST burn receipt, trigger 401 REPLAY_DETECTED + Max-Age=0, and revoke the device!
    // 5a. Step 5a (`UpgradeJsonToCookie` path)
    let legacy_up = json_login(
        &app_enabled,
        "127.0.0.1",
        "127.0.0.1:18852",
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "PhaseB-FpOmit-Upgrade",
    )
    .await;
    let up_rt0 = legacy_up["refreshToken"].as_str().unwrap().to_string();
    let up_dev_id = legacy_up["device"]["deviceId"].as_str().unwrap().to_string();
    let up_fp = legacy_up["device"]["deviceKeyFingerprint"].as_str().unwrap().to_string();
    let att_up = random_base64url(16);

    let up_first = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header("x-hub-account-id", "acct_alice")
        .header("x-hub-device-id", &up_dev_id)
        .header("idempotency-key", &att_up)
        .body(Body::from(
            json!({
                "refreshTransport": "cookie",
                "refreshToken": up_rt0,
                "deviceId": up_dev_id,
                "publicKeyFingerprint": up_fp
            })
            .to_string(),
        ))
        .unwrap();
    assert_eq!(send_oneshot(&app_enabled, up_first).await.0, 200);
    assert!(hub_enabled.inner.read().unwrap().pending_cookie_receipts.contains_key(&up_dev_id));

    // Retry within <=15s OMITTING `publicKeyFingerprint` -> MUST fail binding, burn receipt, return 401 REPLAY_DETECTED + Max-Age=0 & revoke!
    let up_omit_fp = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header("x-hub-account-id", "acct_alice")
        .header("x-hub-device-id", &up_dev_id)
        .header("idempotency-key", &att_up)
        .body(Body::from(
            json!({
                "refreshTransport": "cookie",
                "refreshToken": up_rt0,
                "deviceId": up_dev_id
            })
            .to_string(),
        ))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_enabled, up_omit_fp).await;
    assert_eq!(st, 401, "Step 5a NV-REC-FP-OMIT failed: {:?}", val);
    assert_eq!(val["code"], "REPLAY_DETECTED");
    assert_eq!(all_set_cookies(&hdrs).len(), 1);
    assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));
    assert!(!hub_enabled.inner.read().unwrap().pending_cookie_receipts.contains_key(&up_dev_id));
    assert!(hub_enabled.check_device_active("default", &up_dev_id, true).is_err());

    // 5b. Step 10 (`CookieToCookie` path)
    let cookie_fp_sess = cookie_login(
        &app_enabled,
        "127.0.0.1",
        origin_18852,
        "127.0.0.1:18852",
        None,
        "alice_lab",
        MASTER_KEY_SEED_USER_PASS,
        "PhaseB-FpOmit-Cookie",
    )
    .await;
    let att_ck = random_base64url(16);
    let ck_first = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", cookie_fp_sess.cookie_name, cookie_fp_sess.cookie_value))
        .header("x-hub-csrf-token", &cookie_fp_sess.csrf_token)
        .header("x-hub-account-id", &cookie_fp_sess.account_id)
        .header("x-hub-device-id", &cookie_fp_sess.device_id)
        .header("idempotency-key", &att_ck)
        .body(Body::from(
            json!({ "refreshTransport": "cookie", "publicKeyFingerprint": cookie_fp_sess.device_fp }).to_string(),
        ))
        .unwrap();
    assert_eq!(send_oneshot(&app_enabled, ck_first).await.0, 200);
    assert!(hub_enabled.inner.read().unwrap().pending_cookie_receipts.contains_key(&cookie_fp_sess.device_id));

    // Retry within <=15s OMITTING `publicKeyFingerprint` -> MUST burn receipt, return 401 REPLAY_DETECTED + Max-Age=0 & revoke!
    let ck_omit_fp = req_builder(Method::POST, "/api/hub/v1/auth/refresh", "127.0.0.1", "127.0.0.1:18852")
        .header(header::ORIGIN, origin_18852)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, format!("{}={}", cookie_fp_sess.cookie_name, cookie_fp_sess.cookie_value))
        .header("x-hub-csrf-token", &cookie_fp_sess.csrf_token)
        .header("x-hub-account-id", &cookie_fp_sess.account_id)
        .header("x-hub-device-id", &cookie_fp_sess.device_id)
        .header("idempotency-key", &att_ck)
        .body(Body::from(json!({ "refreshTransport": "cookie" }).to_string()))
        .unwrap();
    let (st, hdrs, val) = send_oneshot(&app_enabled, ck_omit_fp).await;
    assert_eq!(st, 401, "Step 10 NV-REC-FP-OMIT failed: {:?}", val);
    assert_eq!(val["code"], "REPLAY_DETECTED");
    assert_eq!(all_set_cookies(&hdrs).len(), 1);
    assert!(all_set_cookies(&hdrs)[0].contains("Max-Age=0"));
    assert!(!hub_enabled.inner.read().unwrap().pending_cookie_receipts.contains_key(&cookie_fp_sess.device_id));
    assert!(hub_enabled.check_device_active("default", &cookie_fp_sess.device_id, true).is_err());
}
