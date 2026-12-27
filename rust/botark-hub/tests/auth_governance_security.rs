//! Synthetic-only RHEA-723 negative vectors.
use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::Request,
};
use botark_hub::{
    crypto::{generate_master_key_base64url, now_ms, random_hex},
    delegation::DelegationEngine,
    hub_state::{normalize_audit_reason_for_outcome, HubConfig, HubEngine, WsOutgoingSignal},
    models::*,
    server::{build_router, AppState},
    storage::{InMemoryStorageBackend, StorageBackend},
};
use serde_json::{json, Value};
use std::{net::SocketAddr, sync::Arc};
use tower::ServiceExt;
const PW: &str = "Synthetic723!pw";
fn fixture() -> Arc<HubEngine> {
    HubEngine::new(
        HubConfig {
            master_key_base64url: generate_master_key_base64url(),
            ..Default::default()
        },
        Arc::new(InMemoryStorageBackend::new()),
    )
    .unwrap()
}
fn login(h: &HubEngine, name: &str, pw: &str) -> IssuedDeviceCredentials {
    h.authenticate_password_and_login(
        "127.0.0.1",
        name,
        pw,
        None,
        Some("test"),
        Some("web"),
        None,
        None,
    )
    .unwrap()
    .1
}
fn admin(h: &HubEngine) -> (IssuedDeviceCredentials, RequestContext) {
    h.create_user("admin", PW, None, None, None, None, Some("admin"))
        .unwrap();
    let d = login(h, "admin", PW);
    let c = h
        .authenticate_device_token(&d.access_token, None)
        .unwrap()
        .1;
    (d, c)
}
async fn api(
    h: &Arc<HubEngine>,
    method: &str,
    path: &str,
    tok: &str,
    b: Value,
    status: u16,
) -> Value {
    let app = build_router(AppState {
        hub: h.clone(),
        delegation: DelegationEngine::new(),
    });
    let req = Request::builder()
        .method(method)
        .uri(format!("/api/hub/v1/{path}"))
        .header("host", "127.0.0.1:18851")
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {tok}"))
        .header("x-hub-timestamp", now_ms().to_string())
        .header("x-hub-nonce", format!("nonce_{}", random_hex(16)))
        .extension(ConnectInfo(
            "127.0.0.1:31337".parse::<SocketAddr>().unwrap(),
        ))
        .body(Body::from(b.to_string()))
        .unwrap();
    let resp = app.oneshot(req).await.unwrap();
    let code = resp.status().as_u16();
    let v: Value =
        serde_json::from_slice(&to_bytes(resp.into_body(), 1024 * 1024).await.unwrap()).unwrap();
    assert_eq!(code, status, "{path} {:?}", v["code"]);
    v
}
#[tokio::test]
async fn nv_auth_01_02_bootstrap_race_failure_budget_and_closed_registration() {
    let h = fixture();
    for path in ["health", "auth/methods"] {
        let v = api(&h, "GET", path, "", json!({}), 200).await;
        let a = v.get("auth").unwrap_or(&v);
        assert_eq!(a["selfRegistrationEnabled"], false);
        assert_eq!(a["oauthProviders"], json!([]));
        assert_eq!(a["registrationPolicy"], "invite_only");
    }
    assert_eq!(
        api(
            &h,
            "POST",
            "auth/register",
            &h.config.bootstrap_token,
            json!({"role":"admin"}),
            403
        )
        .await["code"],
        "INVITATION_REQUIRED"
    );
    let expired = h.issue_bootstrap().unwrap();
    for _ in 0..5 {
        assert!(h
            .register_governed(&json!({"bootstrapToken":"bad"}), true)
            .is_err());
    }
    assert!(h
        .register_governed(&json!({"bootstrapToken":expired}), true)
        .is_err());
    let token = h.issue_bootstrap().unwrap();
    let jobs: Vec<_> = (0..2)
        .map(|n| {
            let h = h.clone();
            let b = json!({"bootstrapToken":token,"username":format!("admin{n}"),"password":PW});
            std::thread::spawn(move || h.register_governed(&b, true))
        })
        .collect();
    assert_eq!(
        jobs.into_iter()
            .map(|j| j.join().unwrap())
            .filter(Result::is_ok)
            .count(),
        1
    );
    assert_eq!(
        h.issue_bootstrap().unwrap_err().code,
        "BOOTSTRAP_ALREADY_DONE"
    );
}
#[tokio::test]
async fn nv_auth_03_04_05_invite_bound_identity_and_expiry() {
    let h = fixture();
    let (d, c) = admin(&h);
    let a = &d.access_token;
    let v = api(
        &h,
        "POST",
        "admin/invites",
        a,
        json!({"targetEmail":"Test@Example.Org"}),
        201,
    )
    .await;
    let token = &v["inviteToken"];
    assert!(!v.to_string().contains("tokenHash"));
    let mut b = json!({"inviteToken":token,"email":"wrong@example.org","username":"member","password":PW,"accountId":c.account_id,"userId":c.actor_id,"role":"admin","tenantId":"other"});
    assert_eq!(
        api(&h, "POST", "auth/register", "", b.clone(), 403).await["code"],
        "INVITE_INVALID"
    );
    b["email"] = json!("Test@example.org");
    let u = api(&h, "POST", "auth/register", "", b.clone(), 201).await["user"].clone();
    assert_ne!(u["accountId"], c.account_id);
    assert_ne!(u["userId"], c.actor_id);
    assert_eq!(u["tenantId"], "default");
    assert_eq!(u["role"], "member");
    assert_eq!(u["email"], "test@example.org");
    assert_eq!(
        api(&h, "POST", "auth/register", "", b.clone(), 403).await["code"],
        "INVITE_EXHAUSTED"
    );
    let m = login(&h, "TEST@example.org", PW);
    assert_eq!(m.device.owner_id, u["userId"]);
    let inv = api(&h, "POST", "admin/invites", a, json!({}), 201).await;
    b["inviteToken"] = inv["inviteToken"].clone();
    h.inner.write().unwrap().users_state.invites[1].expires_at_ms = 0;
    assert_eq!(
        h.register_governed(&b, false).unwrap_err().code,
        "INVITE_EXPIRED"
    );
    api(
        &h,
        "DELETE",
        &format!(
            "admin/invites/{}",
            inv["invite"]["inviteId"].as_str().unwrap()
        ),
        a,
        json!({}),
        200,
    )
    .await;
    assert_eq!(
        h.register_governed(&b, false).unwrap_err().code,
        "INVITE_REVOKED"
    );
    api(
        &h,
        "PATCH",
        "admin/auth-policy",
        a,
        json!({"registrationPolicy":"closed"}),
        200,
    )
    .await;
    assert_eq!(
        h.register_governed(&b, false).unwrap_err().code,
        "INVITATION_REQUIRED"
    );
}
#[tokio::test]
async fn nv_auth_06_07_17_18_admin_role_audit_isolation_and_password_gate() {
    let h = fixture();
    let (d, c) = admin(&h);
    let a = &d.access_token;
    let path = format!("admin/users/{}", c.actor_id);
    assert_eq!(
        api(&h, "PATCH", &path, a, json!({"disabled":true}), 409).await["code"],
        "LAST_ADMIN"
    );
    let v = api(
        &h,
        "POST",
        "admin/users",
        a,
        json!({"username":"second","role":"admin"}),
        201,
    )
    .await;
    let pw = v["temporaryPassword"].as_str().unwrap();
    let other = login(&h, "second", pw);
    let m = login(&h, "second", pw);
    assert_eq!(
        api(&h, "GET", "auth/me", &m.access_token, json!({}), 403).await["code"],
        "MUST_CHANGE_PASSWORD"
    );
    api(
        &h,
        "POST",
        "auth/password/change",
        &m.access_token,
        json!({"currentPassword":pw,"newPassword":PW}),
        200,
    )
    .await;
    assert!(h.authenticate_device_token(&m.access_token, None).is_ok());
    assert!(h
        .authenticate_device_token(&other.access_token, None)
        .is_err());
    let m = login(&h, "second", PW);
    api(
        &h,
        "PATCH",
        &path,
        &m.access_token,
        json!({"role":"member"}),
        200,
    )
    .await;
    let devices = api(&h, "GET", "auth/devices", a, json!({}), 200).await;
    let count = h
        .list_audit_entries(Some("default"))
        .iter()
        .filter(|e| e.actor_id.as_ref() == Some(&c.actor_id))
        .count();
    assert_eq!(devices["auditEntryCount"], count);
    for p in [
        "admin/users",
        "admin/auth-policy",
        "admin/invites",
        "admin/audit",
    ] {
        assert_eq!(
            api(&h, "GET", p, a, json!({}), 403).await["code"],
            "ADMIN_REQUIRED"
        );
    }
    let log = api(&h, "GET", "audit", a, json!({}), 200).await;
    let rows = log["entries"].as_array().unwrap();
    assert!(rows.iter().all(|e| e["actorId"] == c.actor_id));
    assert!(rows.iter().any(|e| e["action"] == "admin.access_denied"));
    let all = api(&h, "GET", "admin/audit", &m.access_token, json!({}), 200).await;
    assert!(all["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["targetUserId"] == c.actor_id));
}
#[tokio::test]
async fn nv_auth_19_20_disable_revokes_live_channels_and_pairing() {
    let h = fixture();
    let (d, _) = admin(&h);
    let u = h
        .create_user("member", PW, None, None, None, None, None)
        .unwrap();
    let m = login(&h, "member", PW);
    let (device, c) = h.authenticate_device_token(&m.access_token, None).unwrap();
    use botark_hub::{
        grok_routine::McpCallbackCredentialInput,
        hub_state::{ActiveCollabRunHandle, PendingCookieRefreshReceipt, ReceiptKind},
    };
    let route = BotRouteTuple {
        hub_id: h.config.hub_id.clone(),
        provider_id: "test".into(),
        account_id: c.account_id.clone(),
        bot_id: "test".into(),
    };
    let (collab, cancelled) = tokio::sync::watch::channel(false);
    h.register_collab_cancel_handle(ActiveCollabRunHandle {
        run_id: "run".into(),
        tenant_id: c.tenant_id.clone(),
        collab_thread_id: "thread".into(),
        source_conversation_id: "chat".into(),
        initiated_by_actor_id: c.actor_id.clone(),
        initiated_device_id: c.device_id.clone(),
        caller_route: route.clone(),
        target_route: route,
        caller_connector_id: None,
        target_connector_id: None,
        cancel_tx: collab,
    });
    let (cancel, stopped) = tokio::sync::watch::channel(false);
    let task = tokio::spawn(std::future::pending::<()>());
    h.register_active_run(
        "request".into(),
        &c,
        "chat",
        "connector",
        cancel,
        task.abort_handle(),
    );
    h.grok_routine
        .register_callback_credential_owned(
            McpCallbackCredentialInput {
                token_id: "testcred".into(),
                tenant_id: c.tenant_id.clone(),
                bearer_token: random_hex(32),
                allowed_account_ids: Some(vec![c.account_id.clone()]),
                allowed_routine_ids: None,
            },
            &c.account_id,
            None,
        )
        .unwrap();
    let mut envelope = SignedSyncEnvelope {
        envelope_id: "env".into(),
        tenant_id: c.tenant_id.clone(),
        account_id: c.account_id.clone(),
        device_id: c.device_id.clone(),
        device_key_fingerprint: device.device_key_fingerprint.clone(),
        session_id: device.session_id.clone(),
        nonce: random_hex(16),
        client_seq: 1,
        sent_at_ms: now_ms(),
        resource_type: "message".into(),
        resource_id: "msg".into(),
        action: "send".into(),
        payload_hash: random_hex(32),
        hmac_signature: String::new(),
    };
    botark_hub::crypto::sign_sync_envelope(&mut envelope, &m.signing_key_base64_url).unwrap();
    let self_path = format!("auth/devices/{}/revoke", c.device_id);
    assert_eq!(
        api(
            &h,
            "POST",
            &self_path,
            &m.access_token,
            json!({"forbidSelf":false}),
            400
        )
        .await["code"],
        "CANNOT_REVOKE_CURRENT_DEVICE"
    );
    h.inner.write().unwrap().pending_cookie_receipts.insert(
        c.device_id.clone(),
        PendingCookieRefreshReceipt {
            kind: ReceiptKind::CookieToCookie,
            attempt_id_hash: random_hex(32),
            prev_rt_hash: random_hex(32),
            next_access_token_hash: random_hex(32),
            expected_device_id: c.device_id.clone(),
            expected_device_key_fp: device.device_key_fingerprint.clone(),
            expected_account_id: c.account_id.clone(),
            expected_origin: "http://localhost".into(),
            expires_at_ms: now_ms() + 15000,
            consumed: false,
            sealed_iv: [0; 12],
            sealed_ciphertext: Default::default(),
        },
    );
    let ticket = h.issue_ws_ticket(&c, None).unwrap();
    let ch = h
        .issue_owned_challenge(&c, vec!["sync:read".into()], None, None)
        .unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let (watch, _) = tokio::sync::watch::channel(false);
    h.register_ws_session(&device, tx, watch);
    let token = h
        .friend_mcp_tokens
        .issue_token(
            c.clone(),
            BotRouteTuple {
                hub_id: h.config.hub_id.clone(),
                provider_id: "test".into(),
                account_id: c.account_id.clone(),
                bot_id: "test".into(),
            },
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
    let path = format!("admin/users/{}", u.user_id);
    api(
        &h,
        "PATCH",
        &path,
        &d.access_token,
        json!({"status":"disabled"}),
        200,
    )
    .await;
    assert!(
        matches!(rx.try_recv(),Ok(WsOutgoingSignal::RevokeAndClose{code:4401,reason,..}) if reason=="user_disabled")
    );
    assert!(h
        .friend_mcp_tokens
        .authenticate_scoped_token(&token.access_token, now_ms())
        .is_err());
    assert!(*cancelled.borrow() && *stopped.borrow());
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap_err()
            .is_cancelled()
    );
    assert!(h.inner.read().unwrap().pending_cookie_receipts.is_empty());
    assert!(!h.grok_routine.revoke_callback_credential("testcred"));
    assert_eq!(
        h.verify_signed_envelope(&envelope, None).unwrap_err().code,
        "USER_DISABLED"
    );
    assert!(h.consume_ws_ticket(&ticket.ticket, "sync:read").is_err());
    assert!(h.authenticate_device_token(&m.access_token, None).is_err());
    assert!(h
        .refresh_device_session(&m.refresh_token, None, None)
        .is_err());
    api(
        &h,
        "PATCH",
        &path,
        &d.access_token,
        json!({"status":"active"}),
        200,
    )
    .await;
    assert!(h
        .complete_pairing(&ch.pairing_token, "test", Some("web"), None, None)
        .is_err());
    assert!(h.authenticate_device_token(&m.access_token, None).is_err());
    let fresh = login(&h, "member", PW);
    api(
        &h,
        "POST",
        &format!("{path}/force-logout"),
        &d.access_token,
        json!({}),
        200,
    )
    .await;
    assert!(h
        .authenticate_device_token(&fresh.access_token, None)
        .is_err());
}
#[test]
fn nv_auth_21_unknown_denials() {
    for r in [None, Some("OK"), Some("new_reason")] {
        assert_eq!(
            normalize_audit_reason_for_outcome(r, "deny"),
            "UNKNOWN_DENY"
        );
    }
}
#[test]
fn nv_auth_22_encrypted_v1_backup_device_upgrade_and_vault_identity() {
    use botark_hub::{
        crypto::{decrypt_at_rest, encrypt_at_rest},
        storage::EncryptedFileStorageBackend,
    };
    use std::fs;
    let dir = std::env::temp_dir().join(format!("synthetic723-{}", random_hex(16)));
    let key = generate_master_key_base64url();
    let cfg = HubConfig {
        master_key_base64url: key.clone(),
        ..Default::default()
    };
    let storage = Arc::new(EncryptedFileStorageBackend::new(&dir, &key, &cfg.hub_id).unwrap());
    let h = HubEngine::new(cfg.clone(), storage.clone()).unwrap();
    let u = h
        .create_user("legacy", PW, None, None, None, None, None)
        .unwrap();
    let d = login(&h, "legacy", PW);
    storage
        .save_connectors_vault(&VaultSnapshotFile::empty(&cfg.hub_id))
        .unwrap();
    let vault = fs::read(dir.join("connectors-vault.json")).unwrap();
    drop(h);
    let path = dir.join("users-state.json");
    let mut old: Value =
        serde_json::from_str(&decrypt_at_rest(&fs::read_to_string(&path).unwrap(), &key).unwrap())
            .unwrap();
    old["schemaVersion"] = json!(1);
    old["users"][0]["role"] = json!("user");
    for k in [
        "status",
        "email",
        "emailVerified",
        "tokenVersion",
        "passwordUpdatedAtMs",
        "disabledBy",
        "disabledAtMs",
        "mustChangePassword",
    ] {
        old["users"][0].as_object_mut().unwrap().remove(k);
    }
    let bytes = encrypt_at_rest(&old.to_string(), &key).unwrap();
    fs::write(&path, &bytes).unwrap();
    let mut security = storage.load_security_state().unwrap().unwrap();
    security.devices[0].user_token_version = 0;
    storage.save_security_state(&security).unwrap();
    let h = HubEngine::new(cfg, storage.clone()).unwrap();
    let backup = fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .find(|p| p.extension().is_some_and(|s| s == "bak"))
        .unwrap();
    assert_eq!(fs::read_to_string(&backup).unwrap(), bytes);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(backup).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(
        storage.load_users_state().unwrap().unwrap().schema_version,
        2
    );
    assert_eq!(
        h.get_user_by_id(&u.user_id, "default").unwrap().role,
        "member"
    );
    assert!(h.authenticate_device_token(&d.access_token, None).is_ok());
    h.refresh_device_session(&d.refresh_token, None, None)
        .unwrap();
    assert_eq!(
        storage.load_security_state().unwrap().unwrap().devices[0].user_token_version,
        1
    );
    assert_eq!(login(&h, "legacy", PW).device.account_id, u.account_id);
    assert_eq!(fs::read(dir.join("connectors-vault.json")).unwrap(), vault);
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn nv_auth_03_05_http_bootstrap_and_last_invite_use_race() {
    let h = fixture();
    let bootstrap = h.issue_bootstrap().unwrap();
    let b = json!({"bootstrapToken":bootstrap,"email":"Root@Example.Org","password":PW});
    let user = api(&h, "POST", "auth/bootstrap", "", b.clone(), 201).await;
    assert_eq!(user["user"]["role"], "admin");
    assert_eq!(
        api(&h, "POST", "auth/bootstrap", "", b, 409).await["code"],
        "BOOTSTRAP_ALREADY_DONE"
    );
    let admin = login(&h, "root@example.org", PW);
    let a = &admin.access_token;
    api(
        &h,
        "POST",
        "auth/password/change",
        a,
        json!({"currentPassword":PW,"newPassword":"Updated-synthetic-123!"}),
        200,
    )
    .await;
    for bad in [0, 51] {
        api(&h, "POST", "admin/invites", a, json!({"maxUses":bad}), 400).await;
    }
    let invite = api(&h, "POST", "admin/invites", a, json!({"maxUses":1}), 201).await;
    let gate = Arc::new(std::sync::Barrier::new(2));
    let workers:Vec<_>=(0..2).map(|idx|{
 let gate=gate.clone();let hub=h.clone();
 let b=json!({"inviteToken":invite["inviteToken"],"username":format!("race{idx}"),"password":PW});
 std::thread::spawn(move||{gate.wait();hub.register_governed(&b,false)})
 }).collect();
    let mut results = workers
        .into_iter()
        .map(|w| w.join().unwrap())
        .collect::<Vec<_>>();
    results.sort_by_key(Result::is_err);
    assert!(results[0].is_ok());
    assert_eq!(results[1].as_ref().unwrap_err().code, "INVITE_EXHAUSTED");
    let state = h.inner.read().unwrap();
    assert_eq!(state.users_state.invites[0].uses, 1);
    let snapshot = json!(state.users_state).to_string();
    assert!(!snapshot.contains("hubinv_") && !snapshot.contains("hubboot_"));
}
#[tokio::test]
async fn nv_auth_17_self_pairing_scopes_and_wrong_owner() {
    let h = fixture();
    let (d, c) = admin(&h);
    let challenge = api(
        &h,
        "POST",
        "auth/pairing/challenges",
        &d.access_token,
        json!({"ownerId":"foreign","accountId":"other","allowedScopes":["device:manage"]}),
        201,
    )
    .await;
    let paired = h
        .complete_pairing(
            challenge["challenge"]["pairingToken"].as_str().unwrap(),
            "limited",
            Some("ios"),
            None,
            None,
        )
        .unwrap();
    assert_eq!(paired.device.owner_id, c.actor_id);
    assert_eq!(paired.device.account_id, c.account_id);
    api(
        &h,
        "POST",
        "auth/pairing/challenges",
        &paired.access_token,
        json!({"allowedScopes":["sync:write"]}),
        403,
    )
    .await;
    assert!(h
        .issue_pairing_challenge(None, None, "missing", None, None, None)
        .is_err());
    assert!(h
        .issue_pairing_challenge(None, Some("other"), &c.actor_id, None, None, None)
        .is_err());
}

#[test]
fn sqlite_v1_encrypted_backup_offline_admin_and_device_restart() {
    use botark_hub::{crypto::decrypt_at_rest, storage::SqliteStorageBackend};
    use std::{fs, process::Command};
    let dir = std::env::temp_dir().join(format!("synthetic723-{}", random_hex(16)));
    let key = generate_master_key_base64url();
    let cfg = HubConfig {
        master_key_base64url: key.clone(),
        ..Default::default()
    };
    let open = || Arc::new(SqliteStorageBackend::new(&dir, &key, &cfg.hub_id).unwrap());
    let store = open();
    let h = HubEngine::new(cfg.clone(), store.clone()).unwrap();
    let u = h
        .create_user("legacy", PW, None, None, None, None, None)
        .unwrap();
    let d = login(&h, "legacy", PW);
    drop(h);
    let mut users = store.load_users_state().unwrap().unwrap();
    users.schema_version = 1;
    users.users[0].role = "user".into();
    store.save_users_state(&users).unwrap();
    let mut security = store.load_security_state().unwrap().unwrap();
    security.devices[0].user_token_version = 0;
    store.save_security_state(&security).unwrap();
    drop(store);
    let cli = |op: &str| {
        let output = Command::new(env!("CARGO_BIN_EXE_botark-hub"))
            .env_clear()
            .env("BOTARK_HUB_MASTER_KEY", &key)
            .args([
                "admin",
                op,
                "--storage-backend",
                "sqlite",
                "--hub-id",
                &cfg.hub_id,
                "--user-id",
                &u.user_id,
                "--data-dir",
            ])
            .arg(&dir)
            .output()
            .unwrap();
        assert!(output.status.success());
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    assert_eq!(cli("list-users")[0]["role"], "member");
    let backup = fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .find(|p| p.extension().is_some_and(|s| s == "bak"))
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&backup).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let old: Value =
        serde_json::from_str(&decrypt_at_rest(&fs::read_to_string(backup).unwrap(), &key).unwrap())
            .unwrap();
    assert_eq!(old["schemaVersion"], 1);
    assert_eq!(old["users"][0]["accountId"], u.account_id);
    assert_eq!(
        open().load_users_state().unwrap().unwrap().schema_version,
        2
    );
    assert_eq!(cli("promote")["user"]["role"], "admin");
    let h = HubEngine::new(cfg.clone(), open()).unwrap();
    assert!(h.authenticate_device_token(&d.access_token, None).is_ok());
    let (_, other) = admin(&h);
    h.admin_request(
        &other,
        "PATCH",
        &format!("users/{}", u.user_id),
        &json!({"status":"disabled"}),
        0,
        1,
    )
    .unwrap();
    drop(h);
    let h = HubEngine::new(cfg.clone(), open()).unwrap();
    assert!(h.authenticate_device_token(&d.access_token, None).is_err());
    assert!(h
        .refresh_device_session(&d.refresh_token, None, None)
        .is_err());
    drop(h);
    let reset = cli("reset-password");
    assert_eq!(reset["user"]["mustChangePassword"], true);
    assert_eq!(reset["user"]["disabled"], true);
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn tenant_admin_isolation_over_tcp() {
    let h = fixture();
    let setup = |tenant: &str| {
        let user = h
            .create_user("root", PW, None, Some(tenant), None, None, Some("admin"))
            .unwrap();
        let (_, d) = h
            .authenticate_password_and_login(
                "127.0.0.1",
                "root",
                PW,
                Some(tenant),
                None,
                None,
                None,
                None,
            )
            .unwrap();
        (user, d.access_token)
    };
    let (a, ta) = setup("tenant_a");
    let (_, tb) = setup("tenant_b");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/api/hub/v1/admin", listener.local_addr().unwrap());
    let app = build_router(AppState {
        hub: h,
        delegation: DelegationEngine::new(),
    });
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap()
    });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |method: &str, path: &str, token: &str| {
        client
            .request(method.parse().unwrap(), format!("{base}/{path}"))
            .bearer_auth(token)
            .header("x-hub-timestamp", now_ms())
            .header("x-hub-nonce", random_hex(16))
    };
    let inv: Value = request("POST", "invites", &ta)
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = inv["invite"]["inviteId"].as_str().unwrap();
    for path in ["users", "invites", "audit"] {
        let body = request("GET", path, &tb)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(!body.contains("tenant_a") && !body.contains(&a.user_id) && !body.contains(id));
    }
    for (method, path) in [
        ("PATCH", format!("users/{}", a.user_id)),
        ("POST", format!("users/{}/force-logout", a.user_id)),
        ("POST", format!("users/{}/reset-password", a.user_id)),
        ("DELETE", format!("invites/{id}")),
        ("PATCH", "auth-policy".into()),
    ] {
        let result = request(method, &path, &tb)
            .json(&json!({"status":"disabled","registrationPolicy":"closed"}))
            .send()
            .await
            .unwrap();
        assert!(
            matches!(result.status().as_u16(), 403 | 404),
            "{path} {}",
            result.status()
        );
    }
    task.abort();
}

#[tokio::test]
async fn no_challenge_bootstrap_is_rate_limited_and_audited() {
    let h = fixture();
    for _ in 0..5 {
        api(&h, "POST", "auth/bootstrap", "", json!({}), 403).await;
    }
    api(&h, "POST", "auth/bootstrap", "", json!({}), 429).await;
    let entries = h.list_audit_entries(Some("default"));
    assert_eq!(
        entries
            .iter()
            .filter(|e| e.action == "bootstrap.failed")
            .count(),
        5
    );
    assert!(entries.iter().any(|e| e.action == "rate_limited"));
    api(&h, "POST", "auth/register", "", json!({}), 403).await;
}

#[tokio::test]
async fn anonymous_invite_preview_is_rate_limited_and_avoids_disk_rewrite_amplification() {
    use botark_hub::storage::EncryptedFileStorageBackend;
    use std::fs;

    let dir = std::env::temp_dir().join(format!("synthetic748-inv-{}", random_hex(16)));
    let key = generate_master_key_base64url();
    let cfg = HubConfig {
        master_key_base64url: key.clone(),
        ..Default::default()
    };
    let storage = Arc::new(EncryptedFileStorageBackend::new(&dir, &key, &cfg.hub_id).unwrap());
    let h = HubEngine::new(cfg, storage).unwrap();

    // Bootstrap admin & create one valid invite
    let bootstrap = h.issue_bootstrap().unwrap();
    api(
        &h,
        "POST",
        "auth/bootstrap",
        "",
        json!({"bootstrapToken": bootstrap, "email": "admin748@example.test", "password": PW}),
        201,
    )
    .await;
    let admin = login(&h, "admin748@example.test", PW);
    api(
        &h,
        "POST",
        "auth/password/change",
        &admin.access_token,
        json!({"currentPassword": PW, "newPassword": "Updated-synthetic-748!"}),
        200,
    )
    .await;
    let inv = api(
        &h,
        "POST",
        "admin/invites",
        &admin.access_token,
        json!({"maxUses": 2}),
        201,
    )
    .await;
    let valid_token = inv["inviteToken"].as_str().unwrap().to_string();

    let sec_path = dir.join("security-state.json");
    let before_bytes = fs::read(&sec_path).unwrap();
    let before_modified = fs::metadata(&sec_path).unwrap().modified().unwrap();

    // 1. Valid preview succeeds (200) and consumes 1 of 5 IP tokens
    let ok_preview = api(&h, "GET", &format!("auth/invites/{valid_token}"), "", json!({}), 200).await;
    assert_eq!(ok_preview["valid"], true);
    assert_eq!(ok_preview["status"], "valid");

    // 2. Four invalid anonymous probes from same IP -> 403 INVITE_INVALID
    for idx in 0..4 {
        let err = api(
            &h,
            "GET",
            &format!("auth/invites/nonexistent_probe_{idx}"),
            "",
            json!({}),
            403,
        )
        .await;
        assert_eq!(err["code"], "INVITE_INVALID");
    }

    // 3. Subsequent probes from same IP exceed 5/60s -> 429 RATE_LIMITED (even for valid token!)
    for idx in 0..10 {
        let tok = if idx == 0 {
            valid_token.as_str()
        } else {
            "flood_probe_token"
        };
        let limited = api(&h, "GET", &format!("auth/invites/{tok}"), "", json!({}), 429).await;
        assert_eq!(limited["code"], "RATE_LIMITED");
    }

    // 4. Zero full-file encrypted security-state.json rewrites occurred during all 15 anonymous preview requests
    let after_bytes = fs::read(&sec_path).unwrap();
    let after_modified = fs::metadata(&sec_path).unwrap().modified().unwrap();
    assert_eq!(
        before_bytes, after_bytes,
        "anonymous invite preview probes must not rewrite security-state.json on disk"
    );
    assert_eq!(before_modified, after_modified);

    // 5. Deny audit entries preserve reason_code != "OK" contract and are throttled (not 15x spam)
    let entries = h.list_audit_entries(Some("default"));
    let rejected: Vec<_> = entries
        .iter()
        .filter(|e| e.action == "invite.rejected")
        .collect();
    assert_eq!(rejected.len(), 1, "expected throttled single invite.rejected entry per IP window");
    assert_eq!(rejected[0].outcome, "deny");
    assert_ne!(rejected[0].reason_code, "OK");
    assert_eq!(rejected[0].reason_code, "INVITE_INVALID");
    let rl: Vec<_> = entries
        .iter()
        .filter(|e| e.action == "rate_limited")
        .collect();
    assert_eq!(rl.len(), 1, "expected throttled single rate_limited entry per IP window");
    assert_eq!(rl[0].outcome, "deny");
    assert_eq!(rl[0].reason_code, "RATE_LIMITED");

    // 6. Independent IP is unaffected by 127.0.0.1 rate limit
    let other_ip = h.preview_invite("10.0.0.99", &valid_token).unwrap();
    assert_eq!(other_ip["valid"], true);

    fs::remove_dir_all(dir).unwrap();
}
