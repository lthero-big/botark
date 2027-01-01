//! Connects the management base to the chat state: who is still who, which device is still logged
//! in, and every way of taking access away.
//!
//! Requests hold `HubInner` for reading and then the core, revocations hold `HubInner` for
//! writing. So nothing can be published, claimed or permitted while access is being withdrawn.

use super::*;
use crate::manage::*;
use std::sync::MutexGuard;

pub const MANAGE_CAPABILITY: &str = "manage-v1";
const MAX_GRANTEES: usize = 20;
const MAX_DIGESTS: usize = 256;

/// What the caller wants to take away. Any logged-in device of the owner may ask for it.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DisableRequest {
    Scope {
        scope: ScopeRef,
    },
    Bot {
        bot: String,
    },
    #[serde(rename_all = "camelCase")]
    PlatformAccount {
        node_id: String,
        platform_account: String,
    },
    #[serde(rename_all = "camelCase")]
    Grantee {
        scope: ScopeRef,
        device_id: String,
        #[serde(default)]
        action: Option<Action>,
    },
    All,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetGrants {
    /// Either one scope, or several of one bot that change together or not at all.
    #[serde(default)]
    pub scope: Option<ScopeRef>,
    #[serde(default)]
    pub scopes: Vec<ScopeRef>,
    /// The complete list. Whatever is missing is taken away.
    pub grantees: Vec<GranteeSpec>,
}

/// A notice for one viewer, checked again right before it is sent.
#[derive(Debug, Clone)]
pub struct ManageNotice {
    key: ScopeKey,
    epoch: String,
    tenant: String,
    device: String,
    pub frame: String,
}

impl ManageNotice {
    /// Without a frame. For tests.
    pub fn new(key: ScopeKey, epoch: String, device: &str) -> Self {
        Self {
            tenant: key.tenant.clone(),
            device: device.to_string(),
            frame: String::new(),
            key,
            epoch,
        }
    }
}

fn key_of(ctx: &RequestContext, scope: &ScopeRef) -> ScopeKey {
    ScopeKey {
        tenant: ctx.tenant_id.clone(),
        owner: ctx.actor_id.clone(),
        source_node: scope.node_id.clone(),
        platform_account: scope.platform_account.clone(),
        bot: scope.bot.clone(),
        data_type: scope.data_type,
    }
}

/// The device and its user are both still exactly as they were when the grant was made. An expired
/// access token does not matter: a Mac that is switched off stays the source.
fn live_device(inner: &HubInner, tenant: &str, owner: &str, device: &str, version: u64) -> bool {
    let users = &inner.users_state.users;
    let user_ok = users
        .iter()
        .find(|u| u.tenant_id == tenant && u.user_id == owner)
        .is_some_and(|u| check_status(u, false).is_ok() && u.token_version == version);
    user_ok
        && inner.security_state.devices.iter().any(|d| {
            d.device_id == device
                && d.tenant_id == tenant
                && d.owner_id == owner
                && d.revoked_at_ms.is_none()
                && d.user_token_version.max(1) == version
        })
}

/// What the device said it is when it logged in, not what a request claims. Only a Mac can be a
/// source: a browser or phone of the same user must not become one by calling itself a node.
fn is_mac(inner: &HubInner, tenant: &str, owner: &str, device: &str) -> bool {
    inner.security_state.devices.iter().any(|d| {
        d.device_id == device && d.tenant_id == tenant && d.owner_id == owner && d.platform == "mac"
    })
}

fn live_bot<'a>(inner: &'a HubInner, key: &ScopeKey) -> Option<&'a HubBotDirectoryItem> {
    inner.event_log.bots.iter().find(|b| {
        b.tenant_id == key.tenant
            && b.route_key == key.bot
            && b.enabled
            && b.execution_node_id.as_deref() == Some(&key.source_node)
    })
}

fn live_scope(inner: &HubInner, row: &ScopeRow) -> bool {
    let key = &row.key;
    let source = &row.source_device;
    let version = row.user_token_version;
    live_device(inner, &key.tenant, &key.owner, source, version)
        && is_mac(inner, &key.tenant, &key.owner, source)
        && live_bot(inner, key).is_some_and(|b| {
            inner.event_log.execution_nodes.iter().any(|n| {
                n.tenant_id == key.tenant
                    && n.node_id == key.source_node
                    && n.owner_id == key.owner
                    && n.account_id == b.route.account_id
                    && n.device_id == *source
            })
        })
}

fn may<'a>(
    inner: &HubInner,
    core: &'a ManageCore,
    key: &ScopeKey,
    action: Action,
    device: &str,
) -> ManageResult<&'a ScopeRow> {
    core.granted(key, action, device)
        .filter(|s| live_scope(inner, s))
        .filter(|s| live_device(inner, &key.tenant, &key.owner, device, s.user_token_version))
        .ok_or_else(|| ManageCode::NotAuthorized.into())
}

/// The scope, if the caller is the Mac behind it and that still holds.
fn source<'a>(
    inner: &HubInner,
    core: &'a ManageCore,
    key: &ScopeKey,
    ctx: &RequestContext,
) -> ManageResult<&'a ScopeRow> {
    let scope = core.scope(key).ok_or(ManageCode::NotAuthorized)?;
    if scope.source_device != ctx.device_id {
        return Err(ManageCode::SourceOnly.into());
    }
    if !live_scope(inner, scope) {
        return Err(ManageCode::NotAuthorized.into());
    }
    Ok(scope)
}

/// The Mac behind a node, for calls that name no scope.
fn own_node(inner: &HubInner, ctx: &RequestContext, node: &str) -> ManageResult<()> {
    let own = inner.event_log.execution_nodes.iter().any(|n| {
        n.tenant_id == ctx.tenant_id
            && n.node_id == node
            && n.owner_id == ctx.actor_id
            && n.account_id == ctx.account_id
            && n.device_id == ctx.device_id
            && n.platform == "mac"
    });
    (own && is_mac(inner, &ctx.tenant_id, &ctx.actor_id, &ctx.device_id))
        .then_some(())
        .ok_or_else(|| ManageCode::SourceOnly.into())
}

/// Refusals that are part of normal operation stay out of the audit log.
fn is_backpressure(code: ManageCode) -> bool {
    use ManageCode::*;
    matches!(code, RateLimited | StagingFull | CopyNotFound)
}

impl HubEngine {
    pub(super) fn open_manage(config: &HubConfig, backend: &str) -> Option<Mutex<ManageCore>> {
        let cfg = config.manage.clone()?;
        // Without a separate replay file every request here would rewrite the security state.
        let core = (backend == "encrypted-files")
            .then(|| ManageCore::open(cfg, &config.master_key_base64url, &config.hub_id, true))
            .flatten();
        if core.is_none() {
            tracing::error!("Management stays off: this deployment does not meet its requirements");
        }
        core.map(Mutex::new)
    }

    fn manage_core(&self) -> Option<MutexGuard<'_, ManageCore>> {
        self.manage.as_ref().map(|m| m.lock().unwrap())
    }

    pub fn manage_enabled(&self) -> bool {
        self.manage.is_some()
    }

    /// Every login gets a new device id, and a node keeps the one it was reported with. A Mac that
    /// has to log in again before it can approve anything takes its node over, provided the old
    /// login can never come back. Only with management on; otherwise nodes behave as before.
    pub(super) fn manage_may_take_over(
        &self,
        inner: &HubInner,
        ctx: &RequestContext,
        node: &HubExecutionNodeStatus,
        reported_platform: &str,
    ) -> bool {
        self.manage_enabled()
            && node.platform == "mac"
            && reported_platform == "mac"
            && is_mac(inner, &ctx.tenant_id, &ctx.actor_id, &ctx.device_id)
            && Self::manage_login_ended(inner, &ctx.tenant_id, &ctx.actor_id, &node.device_id)
    }

    /// A device of somebody else never counts as ended.
    fn manage_login_ended(inner: &HubInner, tenant: &str, owner: &str, device: &str) -> bool {
        let now = now_ms();
        let mut devices = inner.security_state.devices.iter();
        !devices.any(|d| {
            let version = d.user_token_version.max(1);
            d.device_id == device
                && (d.tenant_id != tenant
                    || d.owner_id != owner
                    || (d.refresh_expires_at_ms.max(d.access_expires_at_ms) > now
                        && live_device(inner, tenant, owner, device, version)))
        })
    }

    /// The counter to save with the security state while a revocation is open.
    pub(super) fn manage_open_fence(&self) -> Option<u64> {
        self.manage_core()?.open_fence()
    }

    // --- taking access away ----------------------------------------------

    /// First half of every revocation: the access is refused from now on and, once this returns
    /// Ok, also after a crash. Every path that takes access away goes through here.
    pub(super) fn manage_begin(
        &self,
        inner: &mut HubInner,
        specs: Vec<RevokeSpec>,
    ) -> HubResult<()> {
        let Some(mut core) = self.manage_core() else {
            return Ok(());
        };
        let done = core.revoke(specs, inner.security_state.manage_fence);
        drop(core);
        self.manage_signal.notify_waiters();
        Self::manage_tell(inner, done.map_err(HubError::from)?);
        Ok(())
    }

    pub(super) fn manage_begin_device(
        &self,
        inner: &mut HubInner,
        tenant: &str,
        device: &str,
    ) -> HubResult<()> {
        let (tenant, device) = (tenant.to_owned(), device.to_owned());
        self.manage_begin(inner, vec![RevokeSpec::Device { tenant, device }])
    }

    pub(super) fn manage_begin_bot(
        &self,
        inner: &mut HubInner,
        tenant: &str,
        bot: &str,
    ) -> HubResult<()> {
        let (tenant, bot) = (tenant.to_owned(), bot.to_owned());
        self.manage_begin(inner, vec![RevokeSpec::Bot { tenant, bot }])
    }

    /// Second half, after the chat state was saved: repeats a failed first half, makes sure the
    /// fence is saved, deletes the copies and closes the revocation. Safe to call at any time.
    pub(super) fn manage_end(&self, inner: &mut HubInner) -> HubResult<()> {
        let (fence, intents) = {
            let Some(mut core) = self.manage_core() else {
                return Ok(());
            };
            if !core.needs_resume() {
                return Ok(());
            }
            let lost = core.flush_pending(inner.security_state.manage_fence)?;
            Self::manage_tell(inner, lost);
            match core.open_fence() {
                Some(fence) => (fence, core.open_intents()),
                None => return Ok(()),
            }
        };
        // Normally all of this is saved already. After a crash it is what did not get that far.
        let mut changed = inner.security_state.manage_fence != fence;
        for (tenant, device) in Self::manage_overdue_devices(inner, &intents) {
            changed = true;
            let now = now_ms();
            for d in &mut inner.security_state.devices {
                if d.tenant_id == tenant && d.device_id == device {
                    d.revoked_at_ms.get_or_insert(now);
                }
            }
            Self::disconnect_device_ws_locked(inner, &tenant, &device, "device_revoked", now);
        }
        if changed {
            self.persist_security_state(inner)?;
        }
        if let Some(mut core) = self.manage_core() {
            core.finish_intents()?;
        }
        Ok(())
    }

    /// Devices an open revocation meant to log out that still look logged in.
    fn manage_overdue_devices(inner: &HubInner, intents: &[Intent]) -> Vec<(String, String)> {
        let version = |tenant: &str, owner: &str| {
            let mut users = inner.users_state.users.iter();
            users
                .find(|u| u.tenant_id == tenant && u.user_id == owner)
                .map(|u| u.token_version)
        };
        inner
            .security_state
            .devices
            .iter()
            .filter(|d| d.revoked_at_ms.is_none())
            .filter(|d| {
                intents.iter().any(|i| match i {
                    Intent::Device { tenant, device } => {
                        d.tenant_id == *tenant && d.device_id == *device
                    }
                    Intent::User { tenant, owner } => {
                        d.tenant_id == *tenant
                            && d.owner_id == *owner
                            && version(tenant, owner) != Some(d.user_token_version.max(1))
                    }
                    Intent::Reset | Intent::Management => false,
                })
            })
            .map(|d| (d.tenant_id.clone(), d.device_id.clone()))
            .collect()
    }

    /// Tells open pages that lost something to empty themselves. Carries nothing but the time.
    fn manage_tell(inner: &HubInner, lost: Vec<(String, String)>) {
        let frame = json!({ "type": "manage.revoked", "atMs": now_ms() }).to_string();
        for s in inner.ws_sessions.values() {
            let hit = lost
                .iter()
                .any(|(t, d)| *t == s.tenant_id && *d == s.device_id);
            if hit && s.client_capabilities.contains(MANAGE_CAPABILITY) {
                let _ = s.tx.send(WsOutgoingSignal::Text(frame.clone()));
            }
        }
    }

    fn manage_settle(&self) {
        let needed = self.manage_core().is_some_and(|core| core.needs_resume());
        if needed {
            let mut inner = self.inner.write().unwrap();
            if self.manage_end(&mut inner).is_err() {
                tracing::warn!("Management revocation not saved yet, access stays refused");
            }
        }
    }

    /// At start and once a minute: finishes what a crash left open, and withdraws what other code
    /// made invalid without saying so, such as an offline password reset.
    pub fn manage_tick(&self) {
        if self.manage.is_none() {
            return;
        }
        self.manage_settle();
        let dead = {
            let inner = self.inner.read().unwrap();
            self.manage_core()
                .map(|core| Self::manage_dead(&inner, &core))
                .unwrap_or_default()
        };
        if !dead.is_empty() {
            let mut inner = self.inner.write().unwrap();
            let done = self
                .manage_begin(&mut inner, dead)
                .and_then(|_| self.manage_end(&mut inner));
            if done.is_err() {
                tracing::warn!("Management cleanup not saved yet, access stays refused");
            }
        }
        let inner = self.inner.read().unwrap();
        if let Some(mut core) = self.manage_core() {
            core.tick(inner.security_state.manage_fence);
        }
    }

    fn manage_dead(inner: &HubInner, core: &ManageCore) -> Vec<RevokeSpec> {
        let mut dead = Vec::new();
        for s in core.scopes() {
            let k = &s.key;
            // A node that is only missing may be reported again; reading is refused meanwhile.
            let moved = inner.event_log.execution_nodes.iter().any(|n| {
                n.tenant_id == k.tenant
                    && n.node_id == k.source_node
                    && n.device_id != s.source_device
            });
            let version = s.user_token_version;
            if moved
                || live_bot(inner, k).is_none()
                || !live_device(inner, &k.tenant, &k.owner, &s.source_device, version)
                || !is_mac(inner, &k.tenant, &k.owner, &s.source_device)
            {
                dead.push(RevokeSpec::Scope(k.clone()));
            }
        }
        for g in core.grants() {
            let (k, device) = (&g.key, &g.grantee_device);
            if !live_device(inner, &k.tenant, &k.owner, device, g.user_token_version) {
                dead.push(RevokeSpec::Grantee {
                    key: k.clone(),
                    device: device.clone(),
                    action: None,
                });
            }
        }
        dead
    }

    // --- requests --------------------------------------------------------

    /// Runs one request behind the gate. Refusals are always audited, successes if they `change`
    /// something.
    fn with_manage<T>(
        &self,
        ctx: &RequestContext,
        event: &'static str,
        bot: Option<&str>,
        change: bool,
        f: impl FnOnce(&HubInner, &mut ManageCore) -> ManageResult<T>,
    ) -> HubResult<T> {
        self.manage_settle();
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
        let mut core = self.manage_core().ok_or(ManageCode::Unsupported)?;
        let result = core
            .ensure_open(inner.security_state.manage_fence)
            .and_then(|_| f(&inner, &mut core));
        Self::manage_note(&inner, &mut core, ctx, event, bot, change, &result);
        Ok(result?)
    }

    fn manage_note<T>(
        inner: &HubInner,
        core: &mut ManageCore,
        ctx: &RequestContext,
        event: &'static str,
        bot: Option<&str>,
        change: bool,
        result: &ManageResult<T>,
    ) {
        let outcome = match result {
            Ok(_) if !change => return,
            Err(e) if is_backpressure(e.code) => return,
            Ok(_) => Ok(()),
            Err(e) => Err(e.code),
        };
        // The caller chose this string. Only one the directory knows is an id for sure.
        let bot = bot.filter(|b| {
            let mut bots = inner.event_log.bots.iter();
            bots.any(|x| x.tenant_id == ctx.tenant_id && x.route_key == *b)
        });
        core.note(ctx, bot, event, outcome);
    }

    /// Answers also while the gate is closed, so that a page can say why nothing is shown.
    pub fn manage_status(&self, ctx: &RequestContext) -> HubResult<Value> {
        self.manage_settle();
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
        let mut core = self.manage_core().ok_or(ManageCode::Unsupported)?;
        let open = core.ensure_open(inner.security_state.manage_fence);
        let mut out = json!({
            "ok": true,
            "open": open.is_ok(),
            "code": open.err().map(|e| e.code.as_str()),
            // A Mac shares only with a Hub it can still withdraw from after a logout.
            "withdrawTicket": true,
        });
        // Tells a Mac that logged in before the platform was reported correctly from any other.
        out["macLogin"] = json!(is_mac(
            &inner,
            &ctx.tenant_id,
            &ctx.actor_id,
            &ctx.device_id
        ));
        out["nodes"] = json!(Self::manage_nodes(&inner, &core, ctx));
        if open.is_ok() {
            out["startGeneration"] = json!(core.start_generation());
            out["recoveryGeneration"] = json!(core.recovery_generation());
            out["reloginRequired"] = json!(!Self::manage_fresh_login(&inner, &core, ctx));
        }
        Ok(out)
    }

    fn manage_node_online(node: &HubExecutionNodeStatus) -> bool {
        node.status == "online" && now_ms() - node.heartbeat_ms() <= DEFAULT_DESKTOP_NODE_TTL_MS
    }

    /// The owner's computers and what each lacks to share anything.
    fn manage_nodes(inner: &HubInner, core: &ManageCore, ctx: &RequestContext) -> Vec<Value> {
        let nodes = inner.event_log.execution_nodes.iter();
        nodes
            .filter(|n| n.tenant_id == ctx.tenant_id && n.owner_id == ctx.actor_id)
            .map(|n| {
                json!({
                    "nodeId": n.node_id,
                    "platform": n.platform,
                    "online": Self::manage_node_online(n),
                    "macLogin": is_mac(inner, &n.tenant_id, &n.owner_id, &n.device_id),
                    "supported": core.node_capable(&n.tenant_id, &n.node_id, &n.device_id),
                })
            })
            .collect()
    }

    /// Logged in with a password or a provider after the last reset. Refreshing does not count, so
    /// a token that came back with a backup cannot approve anything.
    fn manage_fresh_login(inner: &HubInner, core: &ManageCore, ctx: &RequestContext) -> bool {
        inner.security_state.devices.iter().any(|d| {
            d.device_id == ctx.device_id
                && d.tenant_id == ctx.tenant_id
                && d.last_reauth_at_ms
                    .is_some_and(|at| at > core.reset_at_ms())
        })
    }

    /// Everything the owner has enabled. All devices of the owner may see it to switch it off.
    pub fn manage_list_grants(&self, ctx: &RequestContext) -> HubResult<Value> {
        self.with_manage(ctx, "grants.list", None, false, |_, core| {
            let mine = |k: &ScopeKey| k.tenant == ctx.tenant_id && k.owner == ctx.actor_id;
            let scopes: Vec<Value> = core
                .scopes()
                .iter()
                .filter(|s| mine(&s.key))
                .map(|s| {
                    let grantees: Vec<Value> = core
                        .grants()
                        .iter()
                        .filter(|g| g.key == s.key)
                        .map(|g| json!({ "deviceId": g.grantee_device, "action": g.action }))
                        .collect();
                    let is_source = s.source_device == ctx.device_id;
                    json!({
                        "scope": s.key.reference(),
                        "isSource": is_source,
                        "epoch": is_source.then_some(&s.epoch),
                        "enabledAtMs": s.enabled_at_ms,
                        "grantees": grantees,
                    })
                })
                .collect();
            Ok(json!({ "ok": true, "scopes": scopes }))
        })
    }

    /// Only the Mac behind the bot can give access, and only to devices of the same owner.
    pub fn manage_set_grants(&self, ctx: &RequestContext, request: &SetGrants) -> HubResult<Value> {
        let scopes = request.scope.iter().chain(&request.scopes);
        let keys: Vec<ScopeKey> = scopes.map(|scope| key_of(ctx, scope)).collect();
        let mut types = HashSet::new();
        let fits = |k: &ScopeKey| {
            types.insert(k.data_type)
                && (&k.source_node, &k.platform_account, &k.bot)
                    == (
                        &keys[0].source_node,
                        &keys[0].platform_account,
                        &keys[0].bot,
                    )
        };
        if keys.is_empty()
            || request.scope.is_some() != request.scopes.is_empty()
            || !keys.iter().all(fits)
        {
            return Err(ManageCode::InvalidRequest.into());
        }
        let bot = Some(keys[0].bot.as_str());
        let mut inner = self.inner.write().unwrap();
        self.manage_end(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
        let checked = {
            let mut core = self.manage_core().ok_or(ManageCode::Unsupported)?;
            let checked = core
                .ensure_open(inner.security_state.manage_fence)
                .and_then(|_| {
                    let mut all = (0, Vec::new());
                    for key in &keys {
                        let (version, outdated) =
                            Self::manage_check_grants(&inner, &core, ctx, key, request)?;
                        all.0 = version;
                        all.1.extend(outdated);
                    }
                    Ok(all)
                });
            Self::manage_note(&inner, &mut core, ctx, "grants.set", bot, false, &checked);
            checked
        };
        let (version, outdated) = checked?;
        // Taking away comes first, for all scopes at once; then one write adds the rest. So this
        // is not all or nothing: stopping in between leaves every scope with the same list, which
        // holds only the devices that were allowed before and still are to be. The Mac compares it
        // with what it asked for and tells the user to repeat the change.
        if !outdated.is_empty() {
            self.manage_begin(&mut inner, outdated)?;
            self.manage_end(&mut inner)?;
        }
        let mut core = self.manage_core().ok_or(ManageCode::Unsupported)?;
        let epochs = core
            .ensure_open(inner.security_state.manage_fence)
            .and_then(|_| core.allow(&keys, &ctx.device_id, version, &request.grantees));
        Self::manage_note(&inner, &mut core, ctx, "grants.set", bot, true, &epochs);
        let epochs = epochs?;
        Ok(json!({ "ok": true, "epoch": epochs[0], "epochs": epochs }))
    }

    /// For the calling Mac only. See `ManageCore::withdraw_ticket`.
    pub fn manage_withdraw_ticket(&self, ctx: &RequestContext) -> HubResult<String> {
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
        if !is_mac(&inner, &ctx.tenant_id, &ctx.actor_id, &ctx.device_id) {
            return Err(ManageCode::SourceOnly.into());
        }
        let core = self.manage_core().ok_or(ManageCode::Unsupported)?;
        Ok(core.withdraw_ticket(&ctx.tenant_id, &ctx.device_id)?)
    }

    /// Ends the login the ticket names, as its own logout would. Can be repeated. `Ok` means that
    /// nothing this login shared is left; `WithdrawInvalid` that the ticket names no login and
    /// nothing was withdrawn. Anything else says neither.
    pub fn manage_withdraw(&self, hub_id: &str, ticket: &str) -> HubResult<()> {
        if hub_id != self.config.hub_id {
            return Err(ManageCode::InvalidRequest.into());
        }
        let (tenant, device) = self
            .manage_core()
            .ok_or(ManageCode::Unsupported)?
            .open_withdraw_ticket(ticket)?;
        let owner = {
            let inner = self.inner.read().unwrap();
            let mut devices = inner.security_state.devices.iter();
            devices
                .find(|d| d.tenant_id == tenant && d.device_id == device)
                .map(|d| d.owner_id.clone())
        };
        // A login that is not even listed any more has ended as well.
        if let Some(owner) = owner {
            self.revoke_device(&owner, &device, &device, &tenant, false)?;
        }
        let mut inner = self.inner.write().unwrap();
        self.manage_end(&mut inner)?;
        let left = {
            let mut core = self.manage_core().ok_or(ManageCode::Unsupported)?;
            // While closed nobody can tell what is still shared.
            core.ensure_open(inner.security_state.manage_fence)?;
            let mut scopes = core.scopes().iter();
            scopes.any(|s| s.key.tenant == tenant && s.source_device == device)
        };
        if left {
            self.manage_begin_device(&mut inner, &tenant, &device)?;
            self.manage_end(&mut inner)?;
        }
        Ok(())
    }

    /// The user's token version and what has to be withdrawn before anything is added.
    fn manage_check_grants(
        inner: &HubInner,
        core: &ManageCore,
        ctx: &RequestContext,
        key: &ScopeKey,
        request: &SetGrants,
    ) -> ManageResult<(u64, Vec<RevokeSpec>)> {
        own_node(inner, ctx, &key.source_node)?;
        if !Self::manage_fresh_login(inner, core, ctx) {
            return Err(ManageCode::ReloginRequired.into());
        }
        let mut wanted = request.grantees.iter().flat_map(|g| &g.actions);
        wanted.try_for_each(|a| core.may_offer(*a))?;
        let bot = live_bot(inner, key).filter(|b| b.route.account_id == ctx.account_id);
        let mut users = inner.users_state.users.iter();
        let version = users
            .find(|u| u.tenant_id == ctx.tenant_id && u.user_id == ctx.actor_id)
            .map(|u| u.token_version)
            .ok_or(ManageCode::NotAuthorized)?;
        let mut devices = HashSet::new();
        let grantees_ok = request.grantees.len() <= MAX_GRANTEES
            && request.grantees.iter().all(|g| {
                devices.insert(&g.device_id)
                    && g.device_id != ctx.device_id
                    && !g.actions.is_empty()
                    && g.actions.iter().all(|a| a.fits(key.data_type))
                    && live_device(inner, &key.tenant, &key.owner, &g.device_id, version)
            });
        if bot.is_none() || !grantees_ok || !is_valid_entity_id(&key.platform_account) {
            return Err(ManageCode::InvalidRequest.into());
        }

        let Some(current) = core.scope(key) else {
            return Ok((version, Vec::new()));
        };
        if current.source_device != ctx.device_id || current.user_token_version != version {
            // Another login of this Mac made it. Start over with a new epoch.
            return Ok((version, vec![RevokeSpec::Scope(key.clone())]));
        }
        let wanted = |g: &GrantRow| {
            request
                .grantees
                .iter()
                .any(|w| w.device_id == g.grantee_device && w.actions.contains(&g.action))
        };
        let outdated = core
            .grants()
            .iter()
            .filter(|g| g.key == *key && !wanted(g))
            .map(|g| RevokeSpec::Grantee {
                key: key.clone(),
                device: g.grantee_device.clone(),
                action: Some(g.action),
            })
            .collect();
        Ok((version, outdated))
    }

    /// Reports success only after the revocation is saved and the copies are gone.
    pub fn manage_disable(
        &self,
        ctx: &RequestContext,
        request: &DisableRequest,
    ) -> HubResult<Value> {
        let mut inner = self.inner.write().unwrap();
        self.manage_end(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
        let specs = {
            let mut core = self.manage_core().ok_or(ManageCode::Unsupported)?;
            core.ensure_open(inner.security_state.manage_fence)?;
            let (tenant, owner) = (ctx.tenant_id.clone(), ctx.actor_id.clone());
            match request {
                DisableRequest::Scope { scope } => vec![RevokeSpec::Scope(key_of(ctx, scope))],
                DisableRequest::Bot { bot } => core
                    .scopes()
                    .iter()
                    .filter(|s| s.key.tenant == tenant && s.key.owner == owner && s.key.bot == *bot)
                    .map(|s| RevokeSpec::Scope(s.key.clone()))
                    .collect(),
                DisableRequest::PlatformAccount {
                    node_id,
                    platform_account,
                } => vec![RevokeSpec::PlatformAccount {
                    tenant,
                    owner,
                    source_node: node_id.clone(),
                    platform_account: platform_account.clone(),
                }],
                DisableRequest::Grantee {
                    scope,
                    device_id,
                    action,
                } => vec![RevokeSpec::Grantee {
                    key: key_of(ctx, scope),
                    device: device_id.clone(),
                    action: *action,
                }],
                DisableRequest::All => vec![RevokeSpec::User { tenant, owner }],
            }
        };
        let done = self
            .manage_begin(&mut inner, specs)
            .and_then(|_| self.manage_end(&mut inner));
        if let Some(mut core) = self.manage_core() {
            let outcome = done.as_ref().map_err(|_| ManageCode::StorageFailed);
            core.note(ctx, None, "disable", outcome.map(|_| ()));
        }
        done?;
        Ok(json!({ "ok": true, "disabled": true }))
    }

    // --- copies ----------------------------------------------------------

    pub fn manage_begin_upload(
        &self,
        ctx: &RequestContext,
        request: BeginUpload,
    ) -> HubResult<UploadStatus> {
        let key = key_of(ctx, &request.scope);
        let bot = key.bot.clone();
        self.with_manage(ctx, "upload.begin", Some(&bot), false, |inner, core| {
            source(inner, core, &key, ctx)?;
            if let Some(device) = &request.requested_by {
                may(inner, core, &key, Action::Read, device)?;
            }
            core.begin_upload(key, request, &ctx.device_id)
        })
    }

    pub fn manage_put_chunk(
        &self,
        ctx: &RequestContext,
        upload: &str,
        n: usize,
        bytes: &[u8],
    ) -> HubResult<UploadStatus> {
        self.with_manage(ctx, "upload.chunk", None, false, |inner, core| {
            let (key, _) = core
                .upload_scope(upload)
                .ok_or(ManageCode::UploadNotFound)?;
            source(inner, core, &key, ctx)?;
            core.put_chunk(upload, n, bytes, &ctx.device_id)
        })
    }

    pub fn manage_commit_upload(&self, ctx: &RequestContext, upload: &str) -> HubResult<Committed> {
        let mut notices = Vec::new();
        let info = self.with_manage(ctx, "upload.publish", None, true, |inner, core| {
            let (key, requested_by) = core
                .upload_scope(upload)
                .ok_or(ManageCode::UploadNotFound)?;
            source(inner, core, &key, ctx)?;
            if let Some(device) = requested_by {
                if let Err(e) = may(inner, core, &key, Action::Read, &device) {
                    core.discard_upload(upload);
                    return Err(e);
                }
            }
            let done = core.commit_upload(upload, &ctx.device_id)?;
            if let Committed::Published(info) = &done {
                notices = Self::manage_notices(core, &key, info.snapshot_seq, info.published_at_ms);
            }
            Ok(done)
        })?;
        self.manage_send(notices);
        Ok(info)
    }

    fn manage_send(&self, notices: Vec<ManageNotice>) {
        let inner = self.inner.read().unwrap();
        for notice in notices {
            for s in inner.ws_sessions.values() {
                if s.tenant_id == notice.tenant
                    && s.device_id == notice.device
                    && s.client_capabilities.contains(MANAGE_CAPABILITY)
                {
                    let _ = s.tx.send(WsOutgoingSignal::Manage(notice.clone()));
                }
            }
        }
    }

    fn manage_notices(core: &ManageCore, key: &ScopeKey, seq: u64, at: i64) -> Vec<ManageNotice> {
        let Some(scope) = core.scope(key) else {
            return Vec::new();
        };
        let frame = json!({
            "type": "manage.changed",
            "snapshotSeq": seq,
            "atMs": at,
        })
        .to_string();
        core.grants()
            .iter()
            .filter(|g| g.key == *key && g.action == Action::Read)
            .map(|g| ManageNotice {
                key: key.clone(),
                epoch: scope.epoch.clone(),
                tenant: key.tenant.clone(),
                device: g.grantee_device.clone(),
                frame: frame.clone(),
            })
            .collect()
    }

    /// Asked by the socket task right before it writes the frame.
    pub fn manage_notice_allowed(&self, notice: &ManageNotice) -> bool {
        let inner = self.inner.read().unwrap();
        let Some(mut core) = self.manage_core() else {
            return false;
        };
        core.ensure_open(inner.security_state.manage_fence).is_ok()
            && may(&inner, &core, &notice.key, Action::Read, &notice.device)
                .is_ok_and(|s| s.epoch == notice.epoch)
    }

    pub fn manage_compare_digests(
        &self,
        ctx: &RequestContext,
        items: &[DigestItem],
    ) -> HubResult<Vec<&'static str>> {
        self.with_manage(ctx, "digests", None, false, |inner, core| {
            if items.len() > MAX_DIGESTS {
                return Err(ManageCode::InvalidRequest.into());
            }
            let keyed: Vec<(ScopeKey, &DigestItem)> =
                items.iter().map(|i| (key_of(ctx, &i.scope), i)).collect();
            let mut result = core.compare_digests(&keyed, &ctx.device_id);
            for ((key, _), status) in keyed.iter().zip(&mut result) {
                if source(inner, core, key, ctx).is_err() {
                    *status = "disabled";
                }
            }
            Ok(result)
        })
    }

    /// Metadata of every copy this device may read.
    pub fn manage_list_copies(&self, ctx: &RequestContext) -> HubResult<Value> {
        self.with_manage(ctx, "copies.list", None, false, |inner, core| {
            let copies: Vec<Value> = core
                .scopes()
                .iter()
                .filter(|s| s.key.tenant == ctx.tenant_id && s.key.owner == ctx.actor_id)
                .filter(|s| may(inner, core, &s.key, Action::Read, &ctx.device_id).is_ok())
                .map(|s| {
                    json!({
                        "scope": s.key.reference(),
                        "copy": core.copy_info(&s.key).ok(),
                        "refresh": core.refresh_view(&s.key),
                    })
                })
                .collect();
            Ok(json!({
                "ok": true,
                "startGeneration": core.start_generation(),
                "copies": copies,
            }))
        })
    }

    pub fn manage_read_copy(
        &self,
        ctx: &RequestContext,
        scope: &ScopeRef,
    ) -> HubResult<(CopyInfo, Vec<u8>)> {
        let key = key_of(ctx, scope);
        let bot = Some(scope.bot.as_str());
        let (info, epoch, content) =
            self.with_manage(ctx, "copies.read", bot, false, |inner, core| {
                may(inner, core, &key, Action::Read, &ctx.device_id)?;
                core.read_copy(&key)
            })?;
        if let Some(hook) = self
            .config
            .manage
            .as_ref()
            .and_then(|m| m.test.fault.0.as_ref())
        {
            hook("copy", Stage::Decrypted);
        }
        // Access may have been withdrawn while the content was being decrypted.
        self.with_manage(ctx, "copies.read", bot, false, |inner, core| {
            may(inner, core, &key, Action::Read, &ctx.device_id)
                .ok()
                .filter(|s| s.epoch == epoch)
                .map(|_| ())
                .ok_or_else(|| ManageCode::NotAuthorized.into())
        })?;
        Ok((info, content))
    }

    // --- refresh ---------------------------------------------------------

    /// A page wants newer content. Several pages asking at once are one request.
    pub fn manage_ask_refresh(
        &self,
        ctx: &RequestContext,
        scope: &ScopeRef,
    ) -> HubResult<RefreshState> {
        let key = key_of(ctx, scope);
        let bot = Some(scope.bot.as_str());
        let state = self.with_manage(ctx, "refresh.ask", bot, false, |inner, core| {
            may(inner, core, &key, Action::Read, &ctx.device_id)?;
            let mut nodes = inner.event_log.execution_nodes.iter();
            let online = nodes.any(|n| {
                n.tenant_id == key.tenant
                    && n.node_id == key.source_node
                    && Self::manage_node_online(n)
                    && core.node_capable(&n.tenant_id, &n.node_id, &n.device_id) == Some(true)
            });
            if !online {
                return Ok(RefreshState::Offline);
            }
            core.ask_refresh(&key, &ctx.device_id)
        })?;
        if state == RefreshState::Requested {
            self.manage_signal.notify_waiters();
        }
        Ok(state)
    }

    pub fn manage_take_refreshes(
        &self,
        ctx: &RequestContext,
        node: &str,
    ) -> HubResult<Vec<RefreshJob>> {
        self.with_manage(ctx, "refresh.claim", None, false, |inner, core| {
            own_node(inner, ctx, node)?;
            Ok(
                core.take_refreshes(&ctx.tenant_id, node, &ctx.device_id, |core, key, by| {
                    may(inner, core, key, Action::Read, by).is_ok()
                }),
            )
        })
    }

    pub fn manage_refresh_failed(
        &self,
        ctx: &RequestContext,
        scope: &ScopeRef,
        epoch: &str,
        failure: ReadFailure,
    ) -> HubResult<()> {
        let key = key_of(ctx, scope);
        let bot = Some(scope.bot.as_str());
        let mut notices = Vec::new();
        self.with_manage(ctx, "refresh.failed", bot, false, |inner, core| {
            source(inner, core, &key, ctx)?;
            core.refresh_failed(&key, epoch, &ctx.device_id, failure)?;
            let seq = core.copy_info(&key).map_or(0, |c| c.snapshot_seq);
            notices = Self::manage_notices(core, &key, seq, now_ms());
            Ok(())
        })?;
        self.manage_send(notices);
        Ok(())
    }

    /// For the calls every node makes anyway. `capable` is what this one declares. The answer goes
    /// into the response only for a Mac that declares support; every other node sees no difference.
    /// What counts here is the system the node reports: a Mac whose login was recorded as Linux
    /// must learn that it has to log in again. It gets nothing from this, `own_node` decides.
    pub fn manage_pending(
        &self,
        ctx: &RequestContext,
        node: &str,
        capable: bool,
        once: bool,
    ) -> Option<bool> {
        let inner = self.inner.read().unwrap();
        let mut core = self.manage_core()?;
        let mut nodes = inner.event_log.execution_nodes.iter();
        let own = nodes.find(|n| {
            n.tenant_id == ctx.tenant_id && n.node_id == node && n.device_id == ctx.device_id
        })?;
        core.node_seen(&ctx.tenant_id, node, &ctx.device_id, capable);
        (capable && own.platform == "mac").then(|| {
            core.ensure_open(inner.security_state.manage_fence).is_ok()
                && own_node(&inner, ctx, node).is_ok()
                && core.refresh_waiting(&ctx.tenant_id, node, &ctx.device_id, once)
        })
    }

    // --- operations ------------------------------------------------------

    pub fn manage_submit_op(&self, ctx: &RequestContext, request: &SubmitOp) -> HubResult<OpView> {
        let key = key_of(ctx, &request.scope);
        let bot = Some(request.scope.bot.as_str());
        let view = self.with_manage(ctx, "op.submit", bot, true, |inner, core| {
            core.may_offer(request.action.action())?;
            may(inner, core, &key, request.action.action(), &ctx.device_id)?;
            if live_bot(inner, &key).is_none_or(|b| b.provider_id != "grok") {
                return Err(ManageCode::InvalidRequest.into());
            }
            core.submit_op(key.clone(), request, &ctx.device_id)
        })?;
        self.manage_signal.notify_waiters();
        Ok(view)
    }

    /// The Mac behind the target, or a device that may currently do the same thing.
    fn manage_sees_op(
        inner: &HubInner,
        core: &ManageCore,
        ctx: &RequestContext,
        op_id: &str,
    ) -> bool {
        core.op_scopes(op_id).iter().any(|(scope, action)| {
            source(inner, core, &scope.key, ctx).is_ok()
                || may(inner, core, &scope.key, *action, &ctx.device_id).is_ok()
        })
    }

    pub fn manage_list_ops(&self, ctx: &RequestContext) -> HubResult<Vec<OpView>> {
        self.with_manage(ctx, "op.list", None, false, |inner, core| {
            Ok(core.list_ops(|id| Self::manage_sees_op(inner, core, ctx, id)))
        })
    }

    /// One operation: look it up, close it as "not sent", or give up waiting for it.
    pub fn manage_op(&self, ctx: &RequestContext, op_id: &str, verb: &str) -> HubResult<OpView> {
        let (event, change) = match verb {
            "get" => ("op.get", false),
            "forbid" => ("op.forbid", true),
            "release" => ("op.release", true),
            _ => return Err(ManageCode::InvalidRequest.into()),
        };
        self.with_manage(ctx, event, None, change, |inner, core| {
            if !Self::manage_sees_op(inner, core, ctx, op_id) {
                return Err(ManageCode::OpNotFound.into());
            }
            match verb {
                "forbid" => core.forbid_op(op_id),
                "release" => core.release_op(op_id),
                _ => core.op_view(op_id),
            }
        })
    }

    pub fn manage_claim_op(
        &self,
        ctx: &RequestContext,
        node: &str,
    ) -> HubResult<Option<ClaimedOp>> {
        self.with_manage(ctx, "op.claim", None, false, |inner, core| {
            own_node(inner, ctx, node)?;
            core.claim_op(node, &ctx.device_id, Self::manage_requester_live(inner))
        })
    }

    fn manage_requester_live(inner: &HubInner) -> impl Fn(&ScopeRow, &str) -> bool + '_ {
        move |scope, requester| {
            let (key, version) = (&scope.key, scope.user_token_version);
            live_scope(inner, scope)
                && live_device(inner, &key.tenant, &key.owner, requester, version)
        }
    }

    pub fn manage_permit_op(
        &self,
        ctx: &RequestContext,
        op_id: &str,
        lease_id: &str,
        request_digest: &str,
    ) -> HubResult<PermitView> {
        self.with_manage(ctx, "op.permit", None, true, |inner, core| {
            let live = Self::manage_requester_live(inner);
            core.permit_op(op_id, lease_id, request_digest, &ctx.device_id, live)
        })
    }

    pub fn manage_complete_op(
        &self,
        ctx: &RequestContext,
        node: &str,
        op_id: &str,
        lease_id: &str,
        epoch: &str,
        outcome: OpOutcome,
    ) -> HubResult<OpView> {
        self.with_manage(ctx, "op.complete", None, true, |inner, core| {
            // The scope may be gone by now. The result code is still wanted, a copy is not.
            own_node(inner, ctx, node)?;
            let who = (ctx.tenant_id.as_str(), ctx.actor_id.as_str());
            core.complete_op(op_id, lease_id, epoch, outcome, node, who)
        })
    }

    pub fn manage_reconcile_op(
        &self,
        ctx: &RequestContext,
        op_id: &str,
        target_reached: bool,
    ) -> HubResult<OpView> {
        self.with_manage(ctx, "op.reconcile", None, true, |inner, core| {
            let mut scopes = core.op_scopes(op_id).into_iter();
            if !scopes.any(|(s, _)| source(inner, core, &s.key, ctx).is_ok()) {
                return Err(ManageCode::OpNotFound.into());
            }
            core.reconcile_op(op_id, target_reached)
        })
    }

    /// Why the gate is closed, or nothing. For tests that have no logged-in device left.
    pub fn manage_status_code(&self) -> &'static str {
        self.manage_settle();
        let fence = self.inner.read().unwrap().security_state.manage_fence;
        let open = self.manage_core().map(|mut core| core.ensure_open(fence));
        match open {
            Some(Ok(())) => "",
            Some(Err(e)) => e.code.as_str(),
            None => ManageCode::Unsupported.as_str(),
        }
    }

    /// Counters and stored state for the integration tests.
    pub fn manage_inspect<T>(&self, f: impl FnOnce(&mut ManageCore) -> T) -> Option<T> {
        self.manage_core().map(|mut core| f(&mut core))
    }
}
