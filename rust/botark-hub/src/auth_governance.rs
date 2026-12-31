//! Account lifecycle. All authorization checks and mutations share HubInner's write lock.
use super::*;

fn denied(code: &str) -> HubError {
    HubError::new(code, code, StatusCode::FORBIDDEN)
}
fn conflict(code: &str) -> HubError {
    HubError::conflict(code, code)
}
fn email(raw: Option<&str>) -> HubResult<Option<String>> {
    raw.map(|s| {
        let s = s.trim().to_ascii_lowercase();
        if s.len() > 254
            || !s.is_ascii()
            || s.bytes().any(|b| b <= 32 || b == 127)
            || !s
                .split_once('@')
                .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty() && !b.contains('@'))
        {
            return Err(HubError::invalid_input("Invalid email"));
        }
        Ok(s)
    })
    .transpose()
}
fn admin(u: &HubUserRecord) -> bool {
    u.role == "admin" && u.status == "active" && !u.disabled
}
fn has_admin(s: &UserAuthStateSnapshot) -> bool {
    s.users.iter().any(admin)
}
pub(super) fn upgrade_users(
    s: &mut UserAuthStateSnapshot,
    storage: &dyn StorageBackend,
) -> HubResult<()> {
    if !matches!(s.schema_version, 1 | 2) {
        return Err(HubError::internal("Unsupported user schema"));
    }
    for u in &mut s.users {
        if u.disabled {
            u.status = "disabled".into()
        }
        u.disabled = u.status == "disabled";
        if u.token_version == 0 || u.token_version == u64::MAX {
            return Err(HubError::internal("Invalid user token version"));
        }
        if u.role == "user" {
            u.role = "member".into()
        }
        u.email = email(u.email.as_deref())?;
    }
    s.validate_ownership()?;
    if !s.users.is_empty() && !has_admin(s) {
        tracing::warn!("No active administrator. Run botark-hub admin promote offline");
    }
    if s.schema_version == 1 {
        storage.backup_users_v1()?;
        s.schema_version = 2;
        storage.save_users_state(s)?;
    }
    Ok(())
}
impl UserAuthStateSnapshot {
    pub(crate) fn validate_ownership(&self) -> HubResult<()> {
        let mut accounts = HashSet::new();
        let mut emails = HashSet::new();
        let mut ids = HashSet::new();
        for u in &self.users {
            if !ids.insert((&u.tenant_id, &u.user_id))
                || !accounts.insert((&u.tenant_id, &u.account_id))
                || u.email
                    .as_ref()
                    .is_some_and(|e| !emails.insert((&u.tenant_id, e.to_ascii_lowercase())))
            {
                return Err(conflict("CONFLICT"));
            }
        }
        Ok(())
    }
}
pub(crate) fn check_status(u: &HubUserRecord, allow_change: bool) -> HubResult<()> {
    if u.disabled || u.status == "disabled" {
        return Err(denied("USER_DISABLED"));
    }
    if u.status != "active" {
        return Err(denied("ACCOUNT_PENDING"));
    }
    if u.must_change_password && !allow_change {
        return Err(denied("MUST_CHANGE_PASSWORD"));
    }
    Ok(())
}
pub(super) fn principal<'a>(
    i: &'a HubInner,
    t: &str,
    id: &str,
    account: &str,
    allow_change: bool,
) -> HubResult<&'a HubUserRecord> {
    let u = i
        .users_state
        .users
        .iter()
        .find(|u| u.tenant_id == t && u.user_id == id && u.account_id == account)
        .ok_or_else(|| HubError::unauthorized("Invalid principal"))?;
    check_status(u, allow_change)?;
    Ok(u)
}
pub(super) fn ensure_principal_active_locked(
    i: &HubInner,
    d: &DeviceGrantRecord,
    allow_change: bool,
) -> HubResult<()> {
    let u = principal(i, &d.tenant_id, &d.owner_id, &d.account_id, allow_change)?;
    if u.token_version != d.user_token_version.max(1) {
        return Err(HubError::unauthorized("Session expired"));
    }
    Ok(())
}
pub(super) fn upgrade_device(i: &mut HubInner, idx: usize) -> HubResult<()> {
    ensure_principal_active_locked(i, &i.security_state.devices[idx], false)?;
    let d = &mut i.security_state.devices[idx];
    d.user_token_version = d.user_token_version.max(1);
    d.auth_method.get_or_insert_with(|| "local".into());
    Ok(())
}
fn role(r: Option<&str>) -> HubResult<String> {
    match r.unwrap_or("member") {
        "user" | "member" => Ok("member".into()),
        "admin" => Ok("admin".into()),
        _ => Err(HubError::invalid_input("Invalid role")),
    }
}
pub(super) fn prepare_user(
    name: &str,
    password: &str,
    display: Option<&str>,
    tenant: Option<&str>,
    account: Option<&str>,
    id: Option<&str>,
    r: Option<&str>,
    mail: Option<&str>,
) -> HubResult<HubUserRecord> {
    let ts = now_ms();
    let email = email(mail)?;
    let username = if name.is_empty() && email.is_some() {
        format!("u_{}", random_hex(10))
    } else {
        name.trim().to_ascii_lowercase()
    };
    let tenant_id = normalize_tenant(tenant);
    let user_id = id
        .map(String::from)
        .unwrap_or_else(|| format!("usr_{}", generate_uuid_v7(ts)));
    let account_id = account
        .map(String::from)
        .unwrap_or_else(|| format!("acct_{}", generate_uuid_v7(ts)));
    if !is_valid_username(&username)
        || ![&tenant_id, &user_id, &account_id]
            .iter()
            .all(|v| is_valid_entity_id(v))
    {
        return Err(HubError::invalid_input("Invalid username or identity"));
    }
    let display_name: String = display
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or(&username)
        .chars()
        .take(64)
        .collect();
    assert_no_secrets(
        &display_name,
        Some(&json!({"username":username,"email":email})),
    )?;
    Ok(HubUserRecord {
        user_id,
        account_id,
        tenant_id,
        username,
        display_name,
        email,
        email_verified: false,
        role: role(r)?,
        password_hash: Some(hash_password_scrypt(password)?),
        disabled: false,
        status: "active".into(),
        must_change_password: false,
        password_updated_at_ms: Some(ts),
        token_version: 1,
        disabled_at_ms: None,
        disabled_by: None,
        created_at_ms: ts,
        updated_at_ms: ts,
        last_login_at_ms: None,
    })
}
fn audit(
    i: &mut HubInner,
    action: &str,
    t: &str,
    actor: Option<&str>,
    target: Option<&str>,
    error: Option<&str>,
) {
    HubEngine::push_audit(
        i,
        action,
        if error.is_some() { "deny" } else { "allow" },
        Some(t),
        actor,
        None,
        None,
        Some("user"),
        target,
        error,
    )
}
pub(super) fn insert_user(
    i: &mut HubInner,
    u: HubUserRecord,
    actor: Option<&str>,
) -> HubResult<HubUserView> {
    if i.users_state.users.iter().any(|x| {
        x.tenant_id == u.tenant_id
            && (x.user_id == u.user_id
                || x.account_id == u.account_id
                || x.username == u.username
                || (u.email.is_some() && u.email == x.email))
    }) {
        return Err(conflict("CONFLICT"));
    }
    let view = HubUserView::from(&u);
    audit(
        i,
        "user.created",
        &u.tenant_id,
        actor,
        Some(&u.user_id),
        None,
    );
    i.users_state.users.push(u);
    Ok(view)
}
fn field<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}
fn public_invite(inv: &InviteRecord) -> Value {
    let mut v = json!(inv);
    v.as_object_mut().unwrap().remove("tokenHash");
    v
}
fn invite_index(s: &UserAuthStateSnapshot, b: &Value, now: i64, preview: bool) -> HubResult<usize> {
    if s.registration_policy == RegistrationPolicy::Closed {
        return Err(denied("INVITATION_REQUIRED"));
    }
    let hash = sha256_hex(field(b, "inviteToken").ok_or_else(|| denied("INVITATION_REQUIRED"))?);
    let idx = s
        .invites
        .iter()
        .position(|v| safe_equal_str(&v.token_hash, &hash))
        .ok_or_else(|| denied("INVITE_INVALID"))?;
    let v = &s.invites[idx];
    if v.revoked_at_ms.is_some() {
        return Err(denied("INVITE_REVOKED"));
    }
    if v.expires_at_ms <= now {
        return Err(denied("INVITE_EXPIRED"));
    }
    if v.uses >= v.max_uses {
        return Err(denied("INVITE_EXHAUSTED"));
    }
    if (!preview && v.target_email.is_some() && v.target_email != email(field(b, "email"))?)
        || !s
            .users
            .iter()
            .any(|u| u.tenant_id == v.tenant_id && u.user_id == v.created_by && admin(u))
    {
        return Err(denied("INVITE_INVALID"));
    }
    Ok(idx)
}

impl HubEngine {
    pub(super) fn commit_users(
        &self,
        i: &mut HubInner,
        before: UserAuthStateSnapshot,
    ) -> HubResult<()> {
        if let Err(e) = self.persist_users_state(i) {
            i.users_state = before;
            return Err(e);
        }
        self.persist_security_state(i)
    }
    pub fn issue_bootstrap(&self) -> HubResult<String> {
        let mut i = self.inner.write().unwrap();
        if has_admin(&i.users_state) {
            return Err(conflict("BOOTSTRAP_ALREADY_DONE"));
        }
        let before = i.users_state.clone();
        let token = format!("hubboot_{}", random_base64url(32));
        i.users_state.bootstrap = Some(BootstrapChallengeRecord {
            token_hash: sha256_hex(&token),
            expires_at_ms: now_ms() + 900000,
            failures: 0,
        });
        audit(
            &mut i,
            "bootstrap.issued",
            DEFAULT_TENANT_ID,
            Some("offline"),
            None,
            None,
        );
        self.commit_users(&mut i, before)?;
        Ok(token)
    }
    pub fn limit_bootstrap(&self, ip: &str) -> HubResult<()> {
        let mut i = self.inner.write().unwrap();
        if let Err(e) = i.bootstrap_limiter.consume(ip, now_ms()) {
            audit(
                &mut i,
                "rate_limited",
                DEFAULT_TENANT_ID,
                None,
                None,
                Some("RATE_LIMITED"),
            );
            self.persist_security_state(&mut i)?;
            return Err(e);
        }
        Ok(())
    }
    fn verify_bootstrap(&self, i: &mut HubInner, b: &Value) -> HubResult<()> {
        if has_admin(&i.users_state) {
            audit(
                i,
                "bootstrap.failed",
                DEFAULT_TENANT_ID,
                None,
                None,
                Some("BOOTSTRAP_ALREADY_DONE"),
            );
            self.persist_security_state(i)?;
            return Err(conflict("BOOTSTRAP_ALREADY_DONE"));
        }
        let hash = sha256_hex(field(b, "bootstrapToken").unwrap_or_default());
        if let Some(ch) = i.users_state.bootstrap.as_mut() {
            if ch.expires_at_ms > now_ms()
                && ch.failures < 5
                && safe_equal_str(&hash, &ch.token_hash)
            {
                return Ok(());
            }
            ch.failures += 1;
            if ch.failures >= 5 || ch.expires_at_ms <= now_ms() {
                i.users_state.bootstrap = None
            }
            self.persist_users_state(i)?;
        }
        audit(
            i,
            "bootstrap.failed",
            DEFAULT_TENANT_ID,
            None,
            None,
            Some("BOOTSTRAP_INVALID"),
        );
        self.persist_security_state(i)?;
        Err(denied("BOOTSTRAP_INVALID"))
    }
    fn checked_invite(&self, i: &mut HubInner, b: &Value, preview: bool) -> HubResult<usize> {
        match invite_index(&i.users_state, b, now_ms(), preview) {
            Ok(idx) => Ok(idx),
            Err(e) => {
                let hash = sha256_hex(field(b, "inviteToken").unwrap_or_default());
                let tenant = i
                    .users_state
                    .invites
                    .iter()
                    .find(|v| safe_equal_str(&v.token_hash, &hash))
                    .map(|v| v.tenant_id.clone())
                    .unwrap_or_else(|| DEFAULT_TENANT_ID.into());
                audit(i, "invite.rejected", &tenant, None, None, Some(&e.code));
                self.persist_security_state(i)?;
                Err(e)
            }
        }
    }
    fn should_record_preview_audit(&self, bucket_key: &str, now: i64) -> bool {
        let mut guard = self.invite_preview_audit_throttle.lock().unwrap();
        guard.retain(|_, ts| now - *ts < 60_000);
        if guard.len() >= 4096 {
            guard.clear();
        }
        if guard.contains_key(bucket_key) {
            return false;
        }
        guard.insert(bucket_key.to_string(), now);
        true
    }
    pub fn preview_invite(&self, ip: &str, token: &str) -> HubResult<Value> {
        let now = now_ms();
        if let Err(e) = self.invite_preview_limiter.lock().unwrap().consume(ip, now) {
            tracing::warn!(
                ip = %ip,
                reason_code = "RATE_LIMITED",
                "Anonymous invite preview rate-limited"
            );
            if self.should_record_preview_audit(&format!("rl:{ip}"), now) {
                if let Ok(mut i) = self.inner.try_write() {
                    audit(
                        &mut i,
                        "rate_limited",
                        DEFAULT_TENANT_ID,
                        None,
                        None,
                        Some("RATE_LIMITED"),
                    );
                }
            }
            return Err(e);
        }

        let body = json!({"inviteToken": token});
        let outcome = {
            let i = self.inner.read().unwrap();
            match invite_index(&i.users_state, &body, now, true) {
                Ok(idx) => {
                    let v = &i.users_state.invites[idx];
                    let oauth_providers = self.oauth_enabled_providers();
                    Ok(json!({
                        "ok": true,
                        "valid": true,
                        "status": "valid",
                        "role": v.role,
                        "uses": v.uses,
                        "maxUses": v.max_uses,
                        "expiresAtMs": v.expires_at_ms,
                        "oauthProviders": oauth_providers
                    }))
                }
                Err(e) => {
                    let hash = sha256_hex(token);
                    let tenant = i
                        .users_state
                        .invites
                        .iter()
                        .find(|v| safe_equal_str(&v.token_hash, &hash))
                        .map(|v| v.tenant_id.clone())
                        .unwrap_or_else(|| DEFAULT_TENANT_ID.into());
                    Err((e, tenant))
                }
            }
        };

        match outcome {
            Ok(resp) => Ok(resp),
            Err((e, tenant)) => {
                tracing::warn!(
                    ip = %ip,
                    tenant_id = %tenant,
                    reason_code = %e.code,
                    "Anonymous invite preview rejected"
                );
                // Throttled in-memory deny audit (reason_code != "OK"): never triggers synchronous
                // full-file encrypted security-state.json rewrite on anonymous invalid probes.
                if self.should_record_preview_audit(&format!("deny:{ip}:{}", e.code), now) {
                    if let Ok(mut i) = self.inner.try_write() {
                        audit(&mut i, "invite.rejected", &tenant, None, None, Some(&e.code));
                    }
                }
                Err(e)
            }
        }
    }
    pub fn register_governed(&self, b: &Value, bootstrap: bool) -> HubResult<HubUserView> {
        {
            let mut i = self.inner.write().unwrap();
            if bootstrap {
                self.verify_bootstrap(&mut i, b)?;
            } else {
                self.checked_invite(&mut i, b, false)?;
            }
        }
        let mut u = prepare_user(
            field(b, "username").unwrap_or_default(),
            field(b, "password").unwrap_or_default(),
            field(b, "displayName"),
            None,
            None,
            None,
            None,
            field(b, "email"),
        )?;
        let mut i = self.inner.write().unwrap();
        let before = i.users_state.clone();
        if bootstrap {
            self.verify_bootstrap(&mut i, b)?;
            u.role = "admin".into();
            u.must_change_password = true;
        } else {
            let idx = self.checked_invite(&mut i, b, false)?;
            let v = &i.users_state.invites[idx];
            u.tenant_id = v.tenant_id.clone();
            u.role = v.role.clone();
            let view = insert_user(&mut i, u, None)?;
            i.users_state.invites[idx].uses += 1;
            audit(
                &mut i,
                "invite.consumed",
                &view.tenant_id,
                Some(&view.user_id),
                Some(&view.user_id),
                None,
            );
            self.commit_users(&mut i, before)?;
            return Ok(view);
        }
        let view = insert_user(&mut i, u, None)?;
        i.users_state.bootstrap = None;
        audit(
            &mut i,
            "admin.bootstrap_completed",
            &view.tenant_id,
            Some(&view.user_id),
            Some(&view.user_id),
            None,
        );
        self.commit_users(&mut i, before)?;
        Ok(view)
    }
    pub(crate) fn require_admin(&self, i: &mut HubInner, c: &RequestContext) -> HubResult<()> {
        Self::ensure_device_active_locked(i, &c.tenant_id, &c.device_id, true)?;
        if !i.security_state.devices.iter().any(|d| {
            d.device_id == c.device_id
                && d.owner_id == c.actor_id
                && d.tenant_id == c.tenant_id
                && d.scopes.iter().any(|s| s == "device:manage")
        }) || !admin(principal(
            i,
            &c.tenant_id,
            &c.actor_id,
            &c.account_id,
            false,
        )?) {
            audit(
                i,
                "admin.access_denied",
                &c.tenant_id,
                Some(&c.actor_id),
                None,
                Some("ADMIN_REQUIRED"),
            );
            self.persist_security_state(i)?;
            return Err(denied("ADMIN_REQUIRED"));
        }
        Ok(())
    }
    fn invalidate(
        &self,
        i: &mut HubInner,
        t: &str,
        id: &str,
        account: &str,
        reason: &str,
        keep: Option<(&str, u64)>,
    ) {
        let ts = now_ms();
        let mut ids = Vec::new();
        for d in &mut i.security_state.devices {
            if d.tenant_id == t && d.owner_id == id {
                if let Some((_, version)) = keep.filter(|(device, _)| *device == d.device_id) {
                    d.user_token_version = version;
                    continue;
                }
                d.revoked_at_ms.get_or_insert(ts);
                ids.push(d.device_id.clone());
            }
        }
        for device in ids {
            i.pending_cookie_receipts.remove(&device);
            Self::disconnect_device_ws_locked(i, t, &device, reason, ts);
            i.event_log.forget_device_reports(t, &device);
        }
        i.security_state
            .pairing_challenges
            .retain(|p| p.tenant_id != t || p.owner_id != id);
        for r in self
            .active_runs
            .read()
            .unwrap()
            .values()
            .filter(|r| r.tenant_id == t && r.actor_id == id)
        {
            r.abort_reason.store(
                crate::hub_state::connector_dedup::ABORT_REASON_REVOKED,
                std::sync::atomic::Ordering::SeqCst,
            );
            r.cancel_tx.send_replace(true);
            r.abort_handle.abort();
        }
        for r in self
            .collab_cancel_tokens
            .read()
            .unwrap()
            .values()
            .filter(|r| r.tenant_id == t && r.initiated_by_actor_id == id)
        {
            r.cancel_tx.send_replace(true);
        }
        self.friend_mcp_tokens.revoke_actor(t, id);
        self.grok_routine.revoke_account(t, account);
    }
    fn update_user(
        &self,
        i: &mut HubInner,
        t: &str,
        actor: &str,
        id: &str,
        b: &Value,
        password: Option<String>,
        force: bool,
        keep: Option<&str>,
    ) -> HubResult<Value> {
        let before = i.users_state.clone();
        let u = i
            .users_state
            .users
            .iter_mut()
            .find(|u| u.tenant_id == t && u.user_id == id)
            .ok_or_else(|| HubError::not_found("User"))?;
        let was_admin = admin(u);
        let new_role = role(field(b, "role").or(Some(&u.role)))?;
        let status = field(b, "status")
            .or_else(|| {
                b["disabled"]
                    .as_bool()
                    .map(|d| if d { "disabled" } else { "active" })
            })
            .unwrap_or(&u.status)
            .to_owned();
        if !matches!(status.as_str(), "active" | "disabled" | "pending") {
            return Err(HubError::invalid_input("Invalid status"));
        }
        let ts = now_ms();
        let kick = force || password.is_some() || status != "active";
        let role_changed = u.role != new_role;
        let status_changed = u.status != status;
        u.role = new_role;
        u.status = status;
        if u.disabled != (u.status == "disabled") {
            u.disabled = u.status == "disabled";
            u.disabled_by = u.disabled.then(|| actor.to_owned());
            u.disabled_at_ms = u.disabled.then_some(ts);
        }
        u.updated_at_ms = ts;
        let action = if let Some(hash) = password {
            u.password_hash = Some(hash);
            u.password_updated_at_ms = Some(ts);
            u.must_change_password = keep.is_none();
            if u.must_change_password {
                "user.password_reset"
            } else {
                "user.password_changed"
            }
        } else if force {
            "user.force_logout"
        } else {
            "user.updated"
        };
        if kick {
            u.token_version += 1
        }
        let version = u.token_version;
        let view = HubUserView::from(&*u);
        if was_admin
            && !i
                .users_state
                .users
                .iter()
                .any(|x| x.tenant_id == t && admin(x))
        {
            i.users_state = before;
            return Err(conflict("LAST_ADMIN"));
        }
        if was_admin && (view.role != "admin" || view.status != "active") {
            for v in i
                .users_state
                .invites
                .iter_mut()
                .filter(|v| v.tenant_id == t && v.created_by == id && v.revoked_at_ms.is_none())
            {
                v.revoked_at_ms = Some(ts);
                v.revoked_by = Some(actor.into());
            }
        }
        if role_changed {
            audit(i, "user.role_changed", t, Some(actor), Some(id), None);
        }
        if status_changed {
            audit(
                i,
                match view.status.as_str() {
                    "disabled" => "user.disabled",
                    "active" => "user.enabled",
                    _ => "user.updated",
                },
                t,
                Some(actor),
                Some(id),
                None,
            );
        }
        if !role_changed && !status_changed {
            audit(i, action, t, Some(actor), Some(id), None);
        }
        if kick {
            // Management access goes first: if that cannot be saved, the user is not changed.
            let user = crate::manage::RevokeSpec::User {
                tenant: t.to_owned(),
                owner: id.to_owned(),
            };
            if let Err(e) = self.manage_begin(i, vec![user]) {
                i.users_state = before;
                return Err(e);
            }
        }
        if let Err(e) = self.persist_users_state(i) {
            i.users_state = before;
            // What was withdrawn stays withdrawn.
            let _ = self.manage_end(i);
            return Err(e);
        }
        if kick {
            self.invalidate(
                i,
                t,
                id,
                &view.account_id,
                if view.disabled {
                    "user_disabled"
                } else {
                    "force_logout"
                },
                keep.map(|device| (device, version)),
            )
        }
        self.persist_security_state(i)?;
        self.manage_end(i)?;
        Ok(json!({"ok":true,"user":view}))
    }
    pub fn change_password(&self, c: &RequestContext, b: &Value) -> HubResult<Value> {
        let old = {
            let i = self.inner.read().unwrap();
            principal(&i, &c.tenant_id, &c.actor_id, &c.account_id, true)?
                .password_hash
                .clone()
                .ok_or_else(|| conflict("LAST_LOGIN_METHOD"))?
        };
        if !verify_password_scrypt(field(b, "currentPassword").unwrap_or_default(), &old) {
            return Err(HubError::unauthorized("Invalid password"));
        }
        let new = field(b, "newPassword").unwrap_or_default();
        if Some(new) == field(b, "currentPassword") {
            return Err(HubError::invalid_input("Choose a different password"));
        }
        let hash = hash_password_scrypt(new)?;
        let mut i = self.inner.write().unwrap();
        let u = principal(&i, &c.tenant_id, &c.actor_id, &c.account_id, true)?;
        if u.password_hash.as_ref() != Some(&old)
            || !i.security_state.devices.iter().any(|d| {
                d.device_id == c.device_id
                    && d.owner_id == c.actor_id
                    && d.tenant_id == c.tenant_id
                    && d.revoked_at_ms.is_none()
                    && d.access_expires_at_ms > now_ms()
                    && u.token_version == d.user_token_version.max(1)
            })
        {
            return Err(HubError::unauthorized("Expired"));
        }
        self.update_user(
            &mut i,
            &c.tenant_id,
            &c.actor_id,
            &c.actor_id,
            &Value::Null,
            Some(hash),
            false,
            Some(&c.device_id),
        )
    }
    pub fn offline_admin(&self, op: &str, t: &str, id: &str) -> HubResult<Value> {
        let mut i = self.inner.write().unwrap();
        match op {
            "list-users" => Ok(json!(i
                .users_state
                .users
                .iter()
                .filter(|u| u.tenant_id == t)
                .map(HubUserView::from)
                .collect::<Vec<_>>())),
            "promote" => self.update_user(
                &mut i,
                t,
                "offline",
                id,
                &json!({"role":"admin","status":"active"}),
                None,
                false,
                None,
            ),
            "reset-password" => {
                let temp = random_base64url(24);
                let mut v = self.update_user(
                    &mut i,
                    t,
                    "offline",
                    id,
                    &Value::Null,
                    Some(hash_password_scrypt(&temp)?),
                    false,
                    None,
                )?;
                v["temporaryPassword"] = json!(temp);
                Ok(v)
            }
            _ => Err(HubError::invalid_input("Invalid operation")),
        }
    }
    pub fn admin_request(
        &self,
        c: &RequestContext,
        method: &str,
        path: &str,
        b: &Value,
        offset: usize,
        limit: usize,
    ) -> HubResult<Value> {
        let t = &c.tenant_id;
        let actor = &c.actor_id;
        let mut i = self.inner.write().unwrap();
        self.require_admin(&mut i, c)?;
        let now = now_ms();
        let parts: Vec<_> = path.split('/').collect();
        let mut out = json!({"ok":true});
        let before = (method != "GET").then(|| i.users_state.clone());
        let action = match (method, parts.as_slice()) {
            ("GET", ["users"]) => {
                out["users"] = json!(i
                    .users_state
                    .users
                    .iter()
                    .filter(|u| u.tenant_id == *t)
                    .map(HubUserView::from)
                    .collect::<Vec<_>>());
                "admin.read"
            }
            ("POST", ["users"]) => {
                drop(i);
                let temp = random_base64url(24);
                let mut u = prepare_user(
                    field(b, "username").unwrap_or_default(),
                    &temp,
                    field(b, "displayName"),
                    Some(t),
                    None,
                    None,
                    field(b, "role"),
                    field(b, "email"),
                )?;
                let generate = b
                    .get("generateTemporaryPassword")
                    .map_or(Some(true), Value::as_bool)
                    .ok_or_else(|| HubError::invalid_input("Invalid generateTemporaryPassword"))?;
                u.must_change_password = generate;
                if !generate {
                    u.status = "pending".into();
                    u.password_hash = None;
                    u.password_updated_at_ms = None;
                }
                let mut i = self.inner.write().unwrap();
                self.require_admin(&mut i, c)?;
                let before = i.users_state.clone();
                let view = insert_user(&mut i, u, Some(actor))?;
                self.commit_users(&mut i, before)?;
                return Ok(
                    json!({"ok":true,"user":view,"temporaryPassword":generate.then_some(temp)}),
                );
            }
            ("PATCH", ["users", id]) => {
                return self.update_user(&mut i, t, actor, id, b, None, false, None)
            }
            ("PATCH", ["users"]) => {
                return self.update_user(
                    &mut i,
                    t,
                    actor,
                    field(b, "userId").unwrap_or_default(),
                    b,
                    None,
                    false,
                    None,
                )
            }
            ("POST", ["users", id, "reset-password"]) => {
                drop(i);
                let temp = random_base64url(24);
                let hash = hash_password_scrypt(&temp)?;
                let mut i = self.inner.write().unwrap();
                self.require_admin(&mut i, c)?;
                let mut out =
                    self.update_user(&mut i, t, actor, id, &Value::Null, Some(hash), false, None)?;
                out["temporaryPassword"] = json!(temp);
                out["mustChangePassword"] = json!(true);
                return Ok(out);
            }
            ("POST", ["users", id, "force-logout"]) => {
                return self.update_user(&mut i, t, actor, id, &Value::Null, None, true, None)
            }
            ("GET", ["invites"]) => {
                out["invites"] = json!(i
                    .users_state
                    .invites
                    .iter()
                    .filter(|v| v.tenant_id == *t)
                    .map(public_invite)
                    .collect::<Vec<_>>());
                "admin.read"
            }
            ("POST", ["invites"]) => {
                let max = b
                    .get("maxUses")
                    .map_or(Some(1), Value::as_u64)
                    .filter(|n| (1..=50).contains(n))
                    .ok_or_else(|| HubError::invalid_input("Invalid maxUses"))?;
                let expiry = b
                    .get("expiresAtMs")
                    .map_or_else(
                        || {
                            b.get("expiresInHours")
                                .map_or(Some(24), Value::as_i64)
                                .and_then(|h| h.checked_mul(3600000))
                                .and_then(|ms| now.checked_add(ms))
                        },
                        Value::as_i64,
                    )
                    .filter(|e| *e > now)
                    .ok_or_else(|| HubError::invalid_input("Invalid expiry"))?;
                let token = format!("hubinv_{}", random_base64url(32));
                let note = field(b, "note");
                assert_no_secrets(note.unwrap_or_default(), None)?;
                if note.is_some_and(|s| {
                    s.len() > 512 || s.contains("hubinv_") || s.contains("hubboot_")
                }) {
                    return Err(HubError::invalid_input("Invalid note"));
                }
                if b.get("targetEmail")
                    .is_some_and(|e| !e.is_null() && !e.is_string())
                {
                    return Err(HubError::invalid_input("Invalid email"));
                }
                let inv = InviteRecord {
                    invite_id: format!("inv_{}", generate_uuid_v7(now)),
                    tenant_id: t.clone(),
                    token_hash: sha256_hex(&token),
                    role: role(field(b, "role"))?,
                    target_email: email(field(b, "targetEmail"))?,
                    max_uses: max,
                    uses: 0,
                    expires_at_ms: expiry,
                    revoked_at_ms: None,
                    revoked_by: None,
                    created_by: actor.clone(),
                    created_at_ms: now,
                    note: note.map(String::from),
                };
                out["invite"] = public_invite(&inv);
                out["token"] = json!(token);
                out["inviteToken"] = json!(token);
                i.users_state.invites.push(inv);
                "invite.created"
            }
            ("DELETE", ["invites", ..]) if parts.len() <= 2 => {
                let id = parts
                    .get(1)
                    .copied()
                    .or_else(|| field(b, "inviteId"))
                    .unwrap_or_default();
                let inv = i
                    .users_state
                    .invites
                    .iter_mut()
                    .find(|v| v.tenant_id == *t && v.invite_id == id)
                    .ok_or_else(|| denied("INVITE_INVALID"))?;
                inv.revoked_at_ms = Some(now);
                inv.revoked_by = Some(actor.clone());
                "invite.revoked"
            }
            ("GET", ["auth-policy"]) | ("PATCH", ["auth-policy"]) => {
                if method == "PATCH" {
                    if t != DEFAULT_TENANT_ID {
                        return Err(denied("ADMIN_REQUIRED"));
                    }
                    i.users_state.registration_policy =
                        serde_json::from_value(b["registrationPolicy"].clone())
                            .map_err(|_| HubError::invalid_input("Invalid policy"))?;
                }
                out["registrationPolicy"] = json!(i.users_state.registration_policy);
                out["selfRegistrationEnabled"] = json!(false);
                out["oauthProviders"] = json!(self.oauth_enabled_providers());
                if method == "GET" {
                    "admin.read"
                } else {
                    "policy.updated"
                }
            }
            ("GET", ["audit"]) => {
                let category = field(b, "category").unwrap_or("all");
                let action = field(b, "action");
                let actor_id = field(b, "actorId");
                let outcome = field(b, "outcome");
                if !matches!(
                    category,
                    "all" | "auth" | "invite" | "admin" | "oauth" | "revocation"
                ) || action.is_some_and(|s| !ALLOWED_AUDIT_ACTIONS.contains(&s))
                    || actor_id.is_some_and(|s| !is_valid_entity_id(s))
                    || outcome.is_some_and(|s| !matches!(s, "allow" | "deny" | "error"))
                {
                    return Err(HubError::invalid_input("Invalid audit filter"));
                }
                let mut entries = Vec::new();
                let mut total = 0usize;
                for e in i
                    .security_state
                    .audit_log
                    .iter()
                    .rev()
                    .filter(|e| e.tenant_id.as_ref() == Some(t))
                {
                    let cat = match e.action.split('.').next() {
                        Some("invite") => "invite",
                        Some("oauth") => "oauth",
                        _ if e.action.contains("revok") || e.action == "user.force_logout" => {
                            "revocation"
                        }
                        Some("user" | "admin" | "policy" | "bootstrap") => "admin",
                        _ => "auth",
                    };
                    if (category != "all" && category != cat)
                        || action.is_some_and(|s| s != e.action)
                        || actor_id.is_some_and(|s| Some(s) != e.actor_id.as_deref())
                        || outcome.is_some_and(|s| s != e.outcome)
                    {
                        continue;
                    }
                    if total >= offset && entries.len() < limit.clamp(1, 200) {
                        let mut v = json!(e);
                        v["category"] = json!(cat);
                        entries.push(v);
                    }
                    total += 1;
                }
                out["total"] = json!(total);
                out["hasMore"] = json!(offset.saturating_add(entries.len()) < total);
                out["entries"] = Value::Array(entries);
                "admin.read"
            }
            _ => return Err(HubError::not_found("Unknown admin route")),
        };
        audit(&mut i, action, t, Some(actor), None, None);
        if let Some(before) = before {
            self.commit_users(&mut i, before)?
        } else {
            self.persist_security_state(&mut i)?
        }
        Ok(out)
    }
}
