//! RHEA-1009: every way of taking management access away, with power cuts in between.
#![cfg(target_os = "linux")]

mod manage_lab;

use axum::body::Body;
use botark_hub::delegation::DelegationEngine;
use botark_hub::manage::Stage;
use botark_hub::server::{build_router_for_port, AppState};
use manage_lab::*;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use tower::ServiceExt;

const OP: &str = "op-revocation-0001";
const NEW_PW: &str = "OwnerPass!1009-new";

#[derive(Clone, Copy, PartialEq, Debug)]
enum Way {
    DisableScope,
    DisableBot,
    PlatformLogout,
    BotRevoked,
    BotsRevoked,
    BotDisabled,
    BotPatchedOff,
    MacLogout,
    MacRevoked,
    MacTokenReused,
    MacExpiredThenBack,
    PasswordChanged,
    ForcedLogout,
    UserDisabled,
    UserPending,
}

impl Way {
    async fn go(self, lab: &Lab) -> (u16, Value) {
        let bot = &lab.bots[0];
        let owner = |lab: &Lab| {
            let hub = lab.hub();
            let inner = hub.inner.read().unwrap();
            let mut users = inner.users_state.users.iter();
            let id = users
                .find(|u| u.account_id == ACCT)
                .unwrap()
                .user_id
                .clone();
            id
        };
        match self {
            Way::DisableScope => {
                let body = json!({ "kind": "scope", "scope": scope_of(bot, "tasks") });
                lab.post(&lab.phone, "/manage/disable", body).await
            }
            Way::DisableBot => {
                let body = json!({ "kind": "bot", "bot": bot });
                lab.post(&lab.phone, "/manage/disable", body).await
            }
            Way::PlatformLogout => {
                let body = json!({
                    "kind": "platformAccount", "nodeId": NODE, "platformAccount": PLATFORM
                });
                lab.post(&lab.mac, "/manage/disable", body).await
            }
            Way::BotRevoked => {
                let path = format!("/directory/bots/{bot}/revoke");
                lab.post(&lab.web, &path, json!({})).await
            }
            Way::BotsRevoked => {
                let body = json!({ "routeKeys": [bot] });
                lab.post(&lab.web, "/directory/bots/batch-revoke", body)
                    .await
            }
            Way::BotDisabled => {
                lab.register_with(false).await;
                (200, Value::Null)
            }
            Way::BotPatchedOff => {
                let path = format!("/directory/bots/{bot}");
                let body = json!({ "enabled": false });
                lab.call("PATCH", &lab.web, &path, body).await
            }
            Way::MacExpiredThenBack => {
                expire(lab, &lab.mac);
                let mac = lab.login("mac").await;
                lab.post(&mac, "/nodes/status", node_report(NODE)).await
            }
            Way::MacLogout => lab.post(&lab.mac, "/auth/logout", json!({})).await,
            Way::MacRevoked => {
                let path = format!("/auth/devices/{}/revoke", lab.mac.device);
                lab.post(&lab.web, &path, json!({})).await
            }
            Way::MacTokenReused => {
                let (st, v) = lab.refresh(&lab.mac).await;
                assert_eq!(st, 200, "{v}");
                lab.refresh(&lab.mac).await
            }
            Way::PasswordChanged => {
                let body = json!({ "currentPassword": OWNER_PW, "newPassword": NEW_PW });
                lab.post(&lab.web, "/auth/password/change", body).await
            }
            Way::ForcedLogout => {
                let path = format!("/admin/users/{}/force-logout", owner(lab));
                lab.post(&lab.admin, &path, json!({})).await
            }
            Way::UserDisabled | Way::UserPending => {
                let status = if self == Way::UserDisabled {
                    "disabled"
                } else {
                    "pending"
                };
                let path = format!("/admin/users/{}", owner(lab));
                lab.call("PATCH", &lab.admin, &path, json!({ "status": status }))
                    .await
            }
        }
    }

    /// Changes the whole user, in several files.
    fn of_user(self) -> bool {
        use Way::*;
        matches!(
            self,
            PasswordChanged | ForcedLogout | UserDisabled | UserPending
        )
    }

    /// The web page itself is still logged in afterwards.
    fn keeps_web(self) -> bool {
        !matches!(
            self,
            Way::ForcedLogout | Way::UserDisabled | Way::UserPending
        )
    }
}

/// As if nobody had used this login for longer than its refresh token lives.
fn expire(lab: &Lab, who: &Login) {
    let hub = lab.hub();
    let mut inner = hub.inner.write().unwrap();
    let mut devices = inner.security_state.devices.iter_mut();
    let d = devices.find(|d| d.device_id == who.device).unwrap();
    d.access_expires_at_ms = 1;
    d.refresh_expires_at_ms = 1;
}

/// Calls itself a Mac, whoever sends it.
fn node_report(node: &str) -> Value {
    json!({ "nodeId": node, "displayName": "Mac", "platform": "mac", "status": "online" })
}

fn node_device(lab: &Lab) -> String {
    let hub = lab.hub();
    let inner = hub.inner.read().unwrap();
    let mut nodes = inner.event_log.execution_nodes.iter();
    let device = nodes.find(|n| n.node_id == NODE).unwrap().device_id.clone();
    device
}

/// A copy, a waiting operation and a complete upload that only needs its last step.
async fn prepared() -> (Lab, Value, String) {
    let lab = Lab::new().await;
    let scope = scope_of(&lab.bots[0], "tasks");
    let epoch = lab.share(&scope, b"first").await;
    lab.assert_readable(&lab.web, &scope, b"first").await;
    let (st, v) = lab.submit(&lab.web, OP, &lab.bots[0], "task-1").await;
    assert_eq!(st, 200, "{v}");
    let upload = lab.stage(&scope, &epoch, 2, b"second").await;
    (lab, scope, upload)
}

fn op_state(lab: &Lab) -> String {
    let view = lab
        .hub()
        .manage_inspect(|core| core.op_view(OP))
        .unwrap()
        .unwrap();
    serde_json::to_value(view.state)
        .unwrap()
        .as_str()
        .unwrap()
        .to_string()
}

async fn assert_gone(lab: &Lab, scope: &Value) {
    for who in [&lab.web, &lab.phone] {
        lab.assert_unreadable(who, scope).await;
    }
    assert_eq!(lab.copy_files(), 0);
    assert_eq!(
        lab.hub()
            .manage_inspect(|c| c.scopes().len() + c.grants().len()),
        Some(0)
    );
}

async fn check(way: Way) {
    let (mut lab, scope, upload) = prepared().await;
    let mut socket = lab.socket(&lab.phone).await;
    let (st, v) = way.go(&lab).await;
    let expected = if way == Way::MacTokenReused { 401 } else { 200 };
    assert_eq!(st, expected, "{way:?} {v}");

    assert_gone(&lab, &scope).await;
    assert_eq!(op_state(&lab), "canceled");
    assert!(lab.claim_status().await >= 400 || lab.claim().await.is_null());
    let (st, _) = lab.commit(&upload).await;
    assert!(st >= 400, "{way:?}: a late upload was published");
    assert_gone(&lab, &scope).await;
    if way.keeps_web() {
        assert_eq!(lab.closed().await, "", "{way:?}: the gate must stay open");
        lab.chat_works(&lab.web).await;
        socket.drain().await;
        let told = socket.count("manage.revoked") + socket.count("session.revoked");
        assert!(told > 0, "{way:?}: the open page was not told");
    }
    lab.chat_works(&lab.admin).await;

    lab.restart().await;
    assert_gone(&lab, &scope).await;
    assert_eq!(op_state(&lab), "canceled");
    assert_eq!(lab.hub().manage_status_code(), "");
}

/// Cuts the power at every single write of one revocation, one after the other.
async fn check_crashes(way: Way) {
    // What is written, in which order?
    let steps = {
        let (lab, _, _) = prepared().await;
        lab.crash.steps.lock().unwrap().clear();
        way.go(&lab).await;
        let steps = lab.crash.steps.lock().unwrap().clone();
        steps
    };
    let first = |name: &str| steps.iter().position(|s| s == name).unwrap_or(usize::MAX);
    assert!(
        first("watermark:Synced") < first("copy-remove:Before"),
        "{steps:?}"
    );
    if way.of_user() {
        // The first one only saves the nonce of the request.
        let last = |name: &str| steps.iter().rposition(|s| s == name).unwrap_or(0);
        assert!(
            first("watermark:Synced") < last("users:Before"),
            "{steps:?}"
        );
        assert!(last("users:Synced") < first("security:Before"), "{steps:?}");
        assert!(
            first("security:Synced") < first("copy-remove:Before"),
            "{steps:?}"
        );
    }

    // The four positions of the design, plus the ones between table, anchor and watermark.
    let mut cuts = vec![
        ("grants", Stage::Before),
        ("grants", Stage::Synced),
        ("anchor", Stage::Synced),
        ("watermark", Stage::Synced),
        ("security", Stage::Synced),
    ];
    if way.of_user() {
        cuts.push(("users", Stage::Synced));
    }
    for (kind, stage) in cuts {
        let (mut lab, scope, _) = prepared().await;
        let started = AtomicBool::new(false);
        lab.crash.when(move |k, s| {
            started.fetch_or(k == "grants", Ordering::SeqCst);
            // Some files are also written before the revocation starts, by a login for example.
            let before = matches!(k, "users" | "security") && !started.load(Ordering::SeqCst);
            k == kind && s == stage && !before
        });
        let (st, _) = way.go(&lab).await;
        assert!(
            lab.crash.happened(),
            "{way:?} never reached {kind} {stage:?}"
        );
        assert!(st >= 400, "{way:?} at {kind} {stage:?}: reported success");
        let before = kind == "grants" && stage == Stage::Before;
        // Refused at once, also while nothing can be saved.
        for who in [&lab.web, &lab.phone] {
            lab.assert_unreadable(who, &scope).await;
        }
        let changed = lab.owner_changed();

        lab.restart().await;
        assert_eq!(
            lab.hub().manage_status_code(),
            "",
            "{way:?} at {kind} {stage:?}"
        );
        if before {
            // Nothing reached the disk: neither the user nor the grants changed.
            assert!(!lab.owner_changed());
            let logged_in = lab.get(&lab.web, "/directory/bots").await.0 == 200;
            if logged_in {
                lab.assert_readable(&lab.web, &scope, b"first").await;
            }
            continue;
        }
        assert_gone(&lab, &scope).await;
        if way.of_user() {
            assert_eq!(lab.owner_changed(), kind == "users" || kind == "security");
            assert!(!changed || lab.owner_changed());
            if lab.owner_changed() {
                // Finished at start: the devices of the old login are logged out for good.
                let hub = lab.hub();
                let inner = hub.inner.read().unwrap();
                let mac = inner
                    .security_state
                    .devices
                    .iter()
                    .find(|d| d.device_id == lab.mac.device);
                assert!(mac.unwrap().revoked_at_ms.is_some());
            }
        }
        // Still consistent after one more start.
        lab.restart().await;
        assert_eq!(lab.hub().manage_status_code(), "");
        assert_gone(&lab, &scope).await;
    }
}

macro_rules! ways {
    ($check:ident: $($name:ident $way:ident,)*) => {
        $(#[tokio::test]
        async fn $name() {
            $check(Way::$way).await;
        })*
    };
}

ways! { check:
    disable_scope DisableScope,
    disable_bot DisableBot,
    platform_logout PlatformLogout,
    bot_revoked BotRevoked,
    bots_batch_revoked BotsRevoked,
    bot_registered_as_disabled BotDisabled,
    bot_patched_as_disabled BotPatchedOff,
    mac_logout MacLogout,
    mac_revoked MacRevoked,
    mac_refresh_token_reused MacTokenReused,
    mac_expired_then_logged_in_again MacExpiredThenBack,
    password_changed_keeping_this_device PasswordChanged,
    forced_logout ForcedLogout,
    user_disabled UserDisabled,
    user_pending UserPending,
}

ways! { check_crashes:
    crash_disable_scope DisableScope,
    crash_bot_patched_as_disabled BotPatchedOff,
    crash_mac_logout MacLogout,
    crash_mac_refresh_token_reused MacTokenReused,
    crash_mac_expired_then_logged_in_again MacExpiredThenBack,
    crash_password_changed PasswordChanged,
    crash_user_disabled UserDisabled,
}

/// Removing a viewer keeps the copy for the others.
#[tokio::test]
async fn viewer_revoked() {
    let (lab, scope, _) = prepared().await;
    let path = format!("/auth/devices/{}/revoke", lab.web.device);
    let (st, v) = lab.post(&lab.phone, &path, json!({})).await;
    assert_eq!(st, 200, "{v}");
    lab.assert_unreadable(&lab.web, &scope).await;
    lab.assert_readable(&lab.phone, &scope, b"first").await;
    assert_eq!(op_state(&lab), "canceled");
    assert!(lab.claim().await.is_null());
}

/// The browser variant of refresh token reuse does not go through `revoke_device`.
#[tokio::test]
async fn viewer_refresh_cookie_reused() {
    let lab = Lab::new().await;
    let hub = lab.hub();
    let state = AppState {
        hub,
        delegation: DelegationEngine::new(),
    };
    let app = build_router_for_port(state, 18852);
    let send = |path: &str, cookie: Option<String>, headers: Vec<(&str, String)>, body: Value| {
        let mut r = axum::http::Request::post(format!("/api/hub/v1{path}"))
            .header("host", "127.0.0.1:18852")
            .header("origin", ORIGIN)
            .header("sec-fetch-site", "same-origin")
            .header("content-type", "application/json")
            .header("x-hub-timestamp", botark_hub::crypto::now_ms().to_string())
            .header(
                "x-hub-nonce",
                format!("nonce_{}", botark_hub::crypto::random_hex(12)),
            );
        for (k, v) in headers {
            r = r.header(k, v);
        }
        if let Some(c) = cookie {
            r = r.header("cookie", c);
        }
        let mut r = r.body(Body::from(body.to_string())).unwrap();
        let peer: std::net::SocketAddr = "127.0.0.1:40000".parse().unwrap();
        r.extensions_mut().insert(axum::extract::ConnectInfo(peer));
        let app = app.clone();
        async move {
            let r = app.oneshot(r).await.unwrap();
            let status = r.status().as_u16();
            let cookie = r
                .headers()
                .get("set-cookie")
                .map(|c| c.to_str().unwrap().split(';').next().unwrap().to_string());
            let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
            (
                status,
                cookie,
                serde_json::from_slice::<Value>(&bytes).unwrap_or_default(),
            )
        }
    };
    let login = json!({
        "username": "owner_r1009", "password": OWNER_PW, "deviceName": "browser",
        "platform": "web", "refreshTransport": "cookie"
    });
    let (st, cookie, v) = send("/auth/login", None, vec![], login).await;
    assert_eq!(st, 200, "{v}");
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let browser = Login {
        token: text(&v["accessToken"]),
        refresh: String::new(),
        device: text(&v["device"]["deviceId"]),
    };
    let scope = scope_of(&lab.bots[0], "tasks");
    let (st, granted) = lab.grant(&scope, &[(&browser, &["read"])]).await;
    assert_eq!(st, 200, "{granted}");
    lab.publish(&scope, granted["epoch"].as_str().unwrap(), 1, b"first")
        .await;
    lab.assert_readable(&browser, &scope, b"first").await;

    let fp = v["device"]["deviceKeyFingerprint"].clone();
    let refresh = |key: &str| {
        let headers = vec![
            ("x-hub-csrf-token", text(&v["csrfToken"])),
            ("x-hub-account-id", ACCT.to_string()),
            ("x-hub-device-id", browser.device.clone()),
            ("idempotency-key", key.to_string()),
        ];
        let body = json!({ "refreshTransport": "cookie", "publicKeyFingerprint": fp });
        send("/auth/refresh", cookie.clone(), headers, body)
    };
    let attempt = || format!("rt_attempt_{}", botark_hub::crypto::random_hex(16));
    let (st, _, v1) = refresh(&attempt()).await;
    assert_eq!(st, 200, "{v1}");
    let (st, _, v2) = refresh(&attempt()).await;
    assert_eq!((st, code(&v2)), (401, "REPLAY_DETECTED"));
    let left = lab.hub().manage_inspect(|c| c.grants().len());
    assert_eq!(left, Some(0));
}

/// Taking away one right works at once, without touching the login or the chat.
#[tokio::test]
async fn downgrade_is_immediate_everywhere() {
    let (lab, scope, _) = prepared().await;
    let mut socket = lab.socket(&lab.web).await;
    let tasks = |web: &'static [&'static str]| web;

    // Read only: the waiting operation is withdrawn, a new one refused.
    let (st, v) = lab.grant(&scope, &[(&lab.web, tasks(&["read"]))]).await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(op_state(&lab), "canceled");
    let (st, v) = lab
        .submit(&lab.web, "op-revocation-0002", &lab.bots[0], "task-2")
        .await;
    assert_eq!((st, code(&v)), (403, "manage_not_authorized"));
    lab.assert_readable(&lab.web, &scope, b"first").await;
    lab.assert_unreadable(&lab.phone, &scope).await;

    // Nothing left: the old access token, a refreshed one and the open socket get nothing.
    let (st, v) = lab.grant(&scope, &[(&lab.phone, tasks(&["read"]))]).await;
    assert_eq!(st, 200, "{v}");
    let epoch = v["epoch"].as_str().unwrap().to_string();
    assert!(socket.wait_for("manage.revoked").await);
    lab.assert_unreadable(&lab.web, &scope).await;
    let (st, v) = lab.refresh(&lab.web).await;
    assert_eq!(st, 200, "{v}");
    let fresh = Login {
        token: v["accessToken"].as_str().unwrap().into(),
        ..lab.web.clone()
    };
    lab.assert_unreadable(&fresh, &scope).await;
    lab.chat_works(&fresh).await;
    lab.publish(&scope, &epoch, 3, b"third").await;
    socket.drain().await;
    assert_eq!(socket.count("manage.changed"), 0, "{:?}", socket.seen);
    lab.assert_readable(&lab.phone, &scope, b"third").await;
}

/// The notice was queued while the grant existed and must still not be sent.
#[tokio::test]
async fn socket_checks_right_before_sending() {
    let lab = Lab::new().await;
    let scope = scope_of(&lab.bots[0], "tasks");
    let epoch = lab.allow(&scope).await;
    let mut socket = lab.socket(&lab.web).await;
    lab.publish(&scope, &epoch, 1, b"first").await;
    assert!(socket.wait_for("manage.changed").await);
    assert!(
        !socket.seen.last().unwrap().contains(&lab.bots[0]),
        "ids are not needed there"
    );

    let hub = lab.hub();
    let key = hub.manage_inspect(|c| c.scopes()[0].key.clone()).unwrap();
    let notice = hub.manage_inspect(|c| c.scopes()[0].epoch.clone()).unwrap();
    let notice = botark_hub::hub_state::manage::ManageNotice::new(key, notice, &lab.web.device);
    assert!(hub.manage_notice_allowed(&notice));
    let (st, _) = lab.grant(&scope, &[(&lab.phone, &["read"])]).await;
    assert_eq!(st, 200);
    assert!(!hub.manage_notice_allowed(&notice));
}

/// A Mac that waits for work and is logged out meanwhile gets an error, not an operation.
#[tokio::test]
async fn waiting_claim_is_checked_again() {
    let lab = Lab::new().await;
    lab.allow(&scope_of(&lab.bots[0], "tasks")).await;
    let wait = json!({ "nodeId": NODE, "waitMs": 20_000 });
    let started = std::time::Instant::now();
    let claim = lab.post(&lab.mac, "/manage/ops/claim", wait.clone());
    let logout = async {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let path = format!("/auth/devices/{}/revoke", lab.mac.device);
        lab.post(&lab.web, &path, json!({})).await
    };
    let ((st, v), (revoked, _)) = tokio::join!(claim, logout);
    assert_eq!(revoked, 200);
    assert_eq!(st, 401, "{v}");
    assert!(
        started.elapsed().as_secs() < 10,
        "the wait was not interrupted"
    );

    // And the normal case: a new operation wakes it up.
    let lab = Lab::new().await;
    lab.allow(&scope_of(&lab.bots[0], "tasks")).await;
    let claim = lab.post(&lab.mac, "/manage/ops/claim", wait);
    let submit = async {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        lab.submit(&lab.web, OP, &lab.bots[0], "task-1").await
    };
    let ((st, v), (submitted, _)) = tokio::join!(claim, submit);
    assert_eq!((st, submitted), (200, 200));
    assert_eq!(v["op"]["opId"], OP);
}

/// Access is withdrawn after the content was decrypted and before it is returned.
#[tokio::test]
async fn download_is_checked_again() {
    let (lab, scope, _) = prepared().await;
    let hub = lab.hub();
    let phone = hub
        .authenticate_device_token(&lab.phone.token, None)
        .unwrap()
        .1;
    let once = std::sync::atomic::AtomicBool::new(false);
    let target = botark_hub::hub_state::manage::DisableRequest::All;
    let weak = std::sync::Arc::downgrade(&hub);
    lab.crash.when(move |kind, stage| {
        if kind == "copy" && stage == Stage::Decrypted && !once.swap(true, Ordering::SeqCst) {
            weak.upgrade()
                .unwrap()
                .manage_disable(&phone, &target)
                .unwrap();
        }
        false
    });
    let (st, v) = lab.read(&lab.web, &scope).await;
    assert_eq!((st, code(&v)), (403, "manage_not_authorized"));
    assert!(v.get("contentBase64").is_none());
}

/// A second revocation of the same device, a new login and a new pairing give nothing back.
#[tokio::test]
async fn only_the_mac_can_give_access() {
    let mut lab = Lab::new().await;
    let scope = scope_of(&lab.bots[0], "tasks");
    lab.share(&scope, b"first").await;
    let tablet = lab.login("ios").await;
    lab.assert_unreadable(&tablet, &scope).await;
    lab.assert_unreadable(&lab.admin, &scope).await;
    // Neither a viewer nor an admin nor another device that claims to be the node.
    for who in [&lab.web, &lab.admin, &tablet] {
        let body = json!({
            "scope": scope, "grantees": [{ "deviceId": tablet.device, "actions": ["read"] }]
        });
        let (st, v) = lab.post(who, "/manage/grants", body).await;
        assert_eq!((st, code(&v)), (403, "manage_source_only"));
    }
    // No wildcard, no foreign device, no action of another type, no unknown field.
    for (device, action) in [
        (&lab.web, "*"),
        (&lab.admin, "read"),
        (&lab.mac, "read"),
        (&lab.web, "automation.set_enabled"),
    ] {
        let (st, v) = lab.grant(&scope, &[(device, &[action])]).await;
        assert_eq!((st, code(&v)), (400, "manage_invalid_request"), "{action}");
    }
    // A new login of the same Mac is another device: the old grants are gone, not taken over.
    // It cannot push the old login aside while that one is alive.
    let new_mac = lab.login("mac").await;
    let body = json!({
        "nodeId": NODE, "displayName": "Mac", "platform": "mac", "status": "online",
        "exposedBotKeys": lab.bots
    });
    assert_eq!(lab.post(&new_mac, "/nodes/status", body).await.0, 403);
    lab.assert_readable(&lab.web, &scope, b"first").await;
    lab.relogin_mac().await;
    lab.assert_unreadable(&lab.web, &scope).await;
    lab.hub().manage_tick();
    assert_gone(&lab, &scope).await;
}

/// Once the login of the Mac has ended, no other kind of device gets its place by calling itself a
/// Mac. A real one does, and starts with nothing.
#[tokio::test]
async fn only_a_mac_login_takes_the_node_over() {
    for expired in [false, true] {
        let (mut lab, scope, upload) = prepared().await;
        let mut others = vec![lab.web.clone(), lab.phone.clone()];
        for platform in ["ios", "cli", "windows", "linux"] {
            others.push(lab.login(platform).await);
        }
        let old = lab.mac.clone();
        if expired {
            expire(&lab, &old);
        } else {
            let (st, v) = lab.post(&old, "/auth/logout", json!({})).await;
            assert_eq!(st, 200, "{v}");
            assert_gone(&lab, &scope).await;
        }
        let grants = |scope: &Value| {
            let to = json!([{ "deviceId": lab.web.device, "actions": ["read"] }]);
            json!({ "scope": scope, "grantees": to })
        };
        for (i, who) in others.iter().enumerate() {
            let (st, v) = lab.post(who, "/nodes/status", node_report(NODE)).await;
            assert_eq!(st, 403, "{v}");
            let (st, v) = lab.post(who, "/manage/grants", grants(&scope)).await;
            assert_eq!((st, code(&v)), (403, "manage_source_only"));
            // The chat still accepts a node of its own, which is no source either.
            let own = format!("node-r1009-other-{i}");
            let (st, v) = lab.post(who, "/nodes/status", node_report(&own)).await;
            assert_eq!(st, 200, "{v}");
            let mut elsewhere = scope.clone();
            elsewhere["nodeId"] = json!(own);
            let (st, v) = lab.post(who, "/manage/grants", grants(&elsewhere)).await;
            assert_eq!((st, code(&v)), (403, "manage_source_only"));
            let (st, v) = lab
                .post(who, "/manage/ops/claim", json!({ "nodeId": own }))
                .await;
            assert_eq!((st, code(&v)), (403, "manage_source_only"));
        }
        assert_eq!(node_device(&lab), old.device);
        if expired {
            // A Mac that is only away stays the source.
            lab.assert_readable(&lab.web, &scope, b"first").await;
        }

        // Back on the Mac. No `manage_tick` here: it has to be gone when the report is answered.
        let mut socket = lab.socket(&lab.web).await;
        lab.mac = lab.login("mac").await;
        lab.report_node(&lab.mac).await;
        assert_eq!(node_device(&lab), lab.mac.device);
        assert_gone(&lab, &scope).await;
        assert_eq!(op_state(&lab), "canceled");
        assert!(lab.commit(&upload).await.0 >= 400);
        if expired {
            assert!(socket.wait_for("manage.revoked").await);
        }
        lab.share(&scope, b"second").await;
        lab.assert_readable(&lab.web, &scope, b"second").await;
    }
}

/// Switching a bot off and on again, faster than the cleanup every minute, brings nothing back.
#[tokio::test]
async fn bot_switched_off_and_on_again() {
    let (lab, scope, upload) = prepared().await;
    let old = lab.hub().manage_inspect(|c| c.scopes()[0].epoch.clone());
    let path = format!("/directory/bots/{}", lab.bots[0]);
    for enabled in [false, true] {
        let body = json!({ "enabled": enabled });
        let (st, v) = lab.call("PATCH", &lab.mac, &path, body).await;
        assert_eq!(st, 200, "{v}");
        assert_eq!(v["bot"]["enabled"], enabled, "{v}");
        assert_gone(&lab, &scope).await;
    }
    assert_eq!(op_state(&lab), "canceled");
    assert!(lab.commit(&upload).await.0 >= 400);
    let (st, v) = lab
        .submit(&lab.web, "op-revocation-0002", &lab.bots[0], "task-2")
        .await;
    assert_eq!((st, code(&v)), (403, "manage_not_authorized"));

    // Only the Mac brings it back, under a new epoch and with new content.
    let epoch = lab.allow(&scope).await;
    assert_ne!(Some(&epoch), old.as_ref());
    lab.assert_unreadable(&lab.web, &scope).await;
    lab.publish(&scope, &epoch, 3, b"third").await;
    lab.assert_readable(&lab.web, &scope, b"third").await;
}

/// Off means off: no routes, no capability, no directories.
#[tokio::test]
async fn off_by_default() {
    use botark_hub::hub_state::{HubConfig, HubEngine};
    use botark_hub::storage::InMemoryStorageBackend;
    use botark_hub::storage::StorageBackend;
    use std::sync::Arc;
    let hub_with = |manage, storage: Arc<dyn StorageBackend>| {
        HubEngine::new(
            HubConfig {
                manage,
                ..HubConfig::default()
            },
            storage,
        )
        .unwrap()
    };
    let probe = |hub: Arc<HubEngine>| async move {
        assert!(!hub
            .handshake_info()
            .capabilities
            .iter()
            .any(|c| c.contains("manage")));
        let state = AppState {
            hub,
            delegation: DelegationEngine::new(),
        };
        let mut r = axum::http::Request::get("/api/hub/v1/manage/status")
            .body(Body::empty())
            .unwrap();
        let peer: std::net::SocketAddr = "127.0.0.1:40000".parse().unwrap();
        r.extensions_mut().insert(axum::extract::ConnectInfo(peer));
        let r = botark_hub::server::build_router(state)
            .oneshot(r)
            .await
            .unwrap();
        assert_eq!(r.status(), 404);
    };
    probe(hub_with(None, Arc::new(InMemoryStorageBackend::new()))).await;

    // A backend without a separate replay file, or no tmpfs: off, and the chat still starts.
    let mut lab = Lab::new().await;
    lab.stop().await;
    probe(hub_with(
        Some(lab.config()),
        Arc::new(InMemoryStorageBackend::new()),
    ))
    .await;
    let mut cfg = lab.config();
    cfg.runtime_dir = lab.dir("anchor");
    cfg.anchor_dir = lab.disk.join("other");
    assert!(botark_hub::manage::ManageCore::open(cfg, &lab.master, HUB, true).is_none());
    let mut cfg = lab.config();
    cfg.manage_dir = lab.dir("data").join("manage");
    assert!(botark_hub::manage::ManageCore::open(cfg, &lab.master, HUB, true).is_none());
}
