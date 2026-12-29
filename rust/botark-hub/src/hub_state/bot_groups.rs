//! RHEA-791: account Bot groups shared by all of the owner's clients.
//!
//! Desktop clients released before `bot-group-sync-v1` push their local group ID (`g-work`) for
//! every Bot. Only a client that declares the capability may change which group a Bot is in. The
//! Hub remembers what an old client reported and shows it back to that device only, so that it
//! stops pushing. Group IDs always come from the Hub.

use super::*;

/// Advertised by the Hub, and sent in `X-Hub-Capabilities` by clients that use Hub group IDs.
/// It never replaces the ownership checks.
pub const BOT_GROUP_SYNC_CAPABILITY: &str = "bot-group-sync-v1";
/// Same limit as one reorder request.
pub const MAX_BOT_GROUPS_PER_ACCOUNT: usize = 128;

/// True when a parsed `X-Hub-Capabilities` list contains [`BOT_GROUP_SYNC_CAPABILITY`].
pub fn supports_group_sync(client_capabilities: &[String]) -> bool {
    client_capabilities
        .iter()
        .any(|c| c == BOT_GROUP_SYNC_CAPABILITY)
}

/// The group an old client believes one Bot is in. `None` means no group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedBotGroup {
    pub tenant_id: String,
    pub account_id: String,
    pub route_key: String,
    pub device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
}

/// Ignored group reports, at most one per Bot and device. Persisted as a plain list.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ReportedBotGroups(Vec<ReportedBotGroup>);

impl ReportedBotGroups {
    pub(super) fn restore(
        &mut self,
        ctx: &RequestContext,
        route: &str,
        old: Option<ReportedBotGroup>,
    ) {
        if let Some(i) = self.0.iter().position(|r| r.is_for(ctx, route)) {
            if let Some(value) = old {
                self.0[i] = value;
            } else {
                self.0.remove(i);
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Returns whether anything changed.
    pub fn record(
        &mut self,
        ctx: &RequestContext,
        route_key: &str,
        group_id: Option<String>,
    ) -> bool {
        match self.0.iter_mut().find(|r| r.is_for(ctx, route_key)) {
            Some(r) if r.group_id == group_id => return false,
            Some(r) => r.group_id = group_id,
            None => self.0.push(ReportedBotGroup {
                tenant_id: ctx.tenant_id.clone(),
                account_id: ctx.account_id.clone(),
                route_key: route_key.to_string(),
                device_id: ctx.device_id.clone(),
                group_id,
            }),
        }
        true
    }

    /// What the caller's device reported for one of its own account's Bots.
    pub fn find(&self, ctx: &RequestContext, route_key: &str) -> Option<&ReportedBotGroup> {
        self.0.iter().find(|r| r.is_for(ctx, route_key))
    }

    pub fn forget_device(&mut self, tenant_id: &str, device_id: &str) {
        self.0
            .retain(|r| r.tenant_id != tenant_id || r.device_id != device_id);
    }
}

impl ReportedBotGroup {
    fn is_for(&self, ctx: &RequestContext, route_key: &str) -> bool {
        self.route_key == route_key
            && self.device_id == ctx.device_id
            && self.account_id == ctx.account_id
            && self.tenant_id == ctx.tenant_id
    }
}

/// Kept after a group is deleted, so that retrying its creation cannot bring it back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedBotGroup {
    pub tenant_id: String,
    pub account_id: String,
    pub group_id: String,
    pub creation_key: String,
    pub deleted_at_ms: i64,
}

#[derive(Debug, Clone)]
pub struct BotGroupDeletion {
    pub config_seq: u64,
    /// Group that received the deleted group's Bots.
    pub moved_to_group_id: String,
    pub moved_route_keys: Vec<String>,
}

impl BotGroupRecord {
    /// The one order used for listing groups and for choosing the first remaining one.
    pub(crate) fn display_order(&self, other: &Self) -> std::cmp::Ordering {
        (self.sort_order, &self.name, &self.group_id).cmp(&(
            other.sort_order,
            &other.name,
            &other.group_id,
        ))
    }
}

fn parse_group_name(raw: &str) -> HubResult<String> {
    let clean = raw.trim();
    if clean.is_empty() || clean.len() > 80 {
        return Err(HubError::invalid_input(
            "Bot group name must be 1-80 characters",
        ));
    }
    assert_no_secrets(clean, None)?;
    Ok(clean.to_string())
}

fn check_route_keys(keys: Option<&[String]>) -> HubResult<()> {
    for key in keys.unwrap_or_default() {
        assert_no_secrets(key, None)?;
    }
    Ok(())
}

/// Reads a `groupId` sent for a Bot. A blank value means no group.
pub(crate) fn parse_bot_group_id(raw: Option<&str>) -> HubResult<Option<String>> {
    let Some(clean) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    assert_no_secrets(clean, None)?;
    Ok(Some(clean.chars().take(128).collect()))
}

impl HubEngine {
    /// `group_id` when it is an existing group of this account. Stored IDs can be outdated.
    pub(crate) fn existing_bot_group_locked(
        inner: &HubInner,
        tenant_id: &str,
        account_id: &str,
        group_id: Option<&str>,
    ) -> Option<String> {
        let group_id = group_id?;
        inner
            .event_log
            .bot_groups
            .iter()
            .any(|g| {
                g.group_id == group_id && g.account_id == account_id && g.tenant_id == tenant_id
            })
            .then(|| group_id.to_string())
    }

    /// The group change to store, or `None` when the request may not change the group.
    pub(crate) fn accepted_bot_group_locked(
        inner: &HubInner,
        ctx: &RequestContext,
        client_syncs_groups: bool,
        requested: &Option<String>,
    ) -> Option<Option<String>> {
        if !client_syncs_groups {
            return None;
        }
        let existing = Self::existing_bot_group_locked(
            inner,
            &ctx.tenant_id,
            &ctx.account_id,
            requested.as_deref(),
        );
        (existing == *requested).then_some(existing)
    }

    fn owned_bot_group_index_locked(
        inner: &HubInner,
        ctx: &RequestContext,
        group_id: &str,
    ) -> HubResult<usize> {
        let groups = &inner.event_log.bot_groups;
        let in_tenant = |g: &BotGroupRecord| g.tenant_id == ctx.tenant_id && g.group_id == group_id;
        if let Some(idx) = groups
            .iter()
            .position(|g| in_tenant(g) && g.account_id == ctx.account_id)
        {
            return Ok(idx);
        }
        if groups.iter().any(in_tenant) {
            return Err(HubError::forbidden(
                "Cannot modify a bot group owned by another account",
            ));
        }
        Err(HubError::not_found("Bot group not found"))
    }

    /// Creates a group with a Hub-generated ID. Repeating a request with the same `creation_key`
    /// returns the first group, however long ago it was created. The flag is true for a new group.
    pub fn create_bot_group(
        &self,
        ctx: &RequestContext,
        name: &str,
        sort_order: Option<i32>,
        bot_route_keys: Option<Vec<String>>,
        creation_key: Option<&str>,
    ) -> HubResult<(BotGroupRecord, u64, bool)> {
        let name = parse_group_name(name)?;
        check_route_keys(bot_route_keys.as_deref())?;
        if let Some(key) = creation_key {
            if !is_valid_idempotency_key(key) {
                return Err(HubError::invalid_input("Invalid creationKey"));
            }
            assert_no_secrets(key, None)?;
        }

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let own = |tenant_id: &str, account_id: &str| {
            tenant_id == ctx.tenant_id && account_id == ctx.account_id
        };
        if let Some(key) = creation_key {
            if let Some(group) = inner.event_log.bot_groups.iter().find(|g| {
                own(&g.tenant_id, &g.account_id) && g.creation_key.as_deref() == Some(key)
            }) {
                return Ok((group.clone(), group.config_version, false));
            }
            if let Some(gone) = inner
                .event_log
                .deleted_bot_groups
                .iter()
                .find(|d| own(&d.tenant_id, &d.account_id) && d.creation_key == key)
            {
                return Err(HubError::with_details(
                    "BOT_GROUP_DELETED",
                    "The bot group created with this key was deleted",
                    StatusCode::GONE,
                    json!({ "groupId": gone.group_id, "creationKey": key }),
                ));
            }
        }

        let (count, last_order) = inner
            .event_log
            .bot_groups
            .iter()
            .filter(|g| own(&g.tenant_id, &g.account_id))
            .fold((0usize, None::<i32>), |(count, last), g| {
                (count + 1, last.max(Some(g.sort_order)))
            });
        if count >= MAX_BOT_GROUPS_PER_ACCOUNT {
            return Err(HubError::conflict(
                "BOT_GROUP_LIMIT_REACHED",
                format!("An account can have at most {MAX_BOT_GROUPS_PER_ACCOUNT} bot groups"),
            ));
        }
        inner.event_log.bot_groups.push(BotGroupRecord {
            group_id: format!("bgrp_{}", random_hex(12)),
            tenant_id: ctx.tenant_id.clone(),
            account_id: ctx.account_id.clone(),
            name,
            sort_order: sort_order
                .unwrap_or_else(|| last_order.map_or(0, |last| last.saturating_add(1))),
            bot_route_keys: bot_route_keys.unwrap_or_default(),
            creation_key: creation_key.map(String::from),
            config_version: 0,
            created_at_ms: now,
            updated_at_ms: now,
        });
        let idx = inner.event_log.bot_groups.len() - 1;
        let (group, config_seq) = self.publish_bot_group_locked(&mut inner, ctx, idx, now)?;
        Ok((group, config_seq, true))
    }

    /// Partial update. Never creates a group: renaming a deleted one must not bring it back.
    pub fn update_bot_group(
        &self,
        ctx: &RequestContext,
        group_id: &str,
        name: Option<&str>,
        sort_order: Option<i32>,
        bot_route_keys: Option<Vec<String>>,
        expected_config_version: Option<u64>,
    ) -> HubResult<(BotGroupRecord, u64)> {
        let name = name.map(parse_group_name).transpose()?;
        check_route_keys(bot_route_keys.as_deref())?;

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let idx = Self::owned_bot_group_index_locked(&inner, ctx, group_id)?;

        let group = &mut inner.event_log.bot_groups[idx];
        if let Some(expected) = expected_config_version.filter(|e| group.config_version > *e) {
            return Err(HubError::with_details(
                "CONFIG_VERSION_CONFLICT",
                format!(
                    "Stale configVersion {} cannot overwrite newer bot group configVersion {}",
                    expected, group.config_version
                ),
                StatusCode::CONFLICT,
                json!({
                    "groupId": group_id,
                    "expectedConfigVersion": expected,
                    "currentConfigVersion": group.config_version
                }),
            ));
        }
        if let Some(name) = name {
            group.name = name;
        }
        if let Some(sort_order) = sort_order {
            group.sort_order = sort_order;
        }
        if let Some(keys) = bot_route_keys {
            group.bot_route_keys = keys;
        }
        group.updated_at_ms = now;
        self.publish_bot_group_locked(&mut inner, ctx, idx, now)
    }

    /// Broadcasts and saves a group that was just created or changed.
    fn publish_bot_group_locked(
        &self,
        inner: &mut HubInner,
        ctx: &RequestContext,
        idx: usize,
        now: i64,
    ) -> HubResult<(BotGroupRecord, u64)> {
        let group = &inner.event_log.bot_groups[idx];
        let group_id = group.group_id.clone();
        let mut payload = serde_json::Map::new();
        payload.insert("groupId".into(), json!(group_id));
        payload.insert("name".into(), json!(group.name));
        payload.insert("sortOrder".into(), json!(group.sort_order));
        let config_seq = self.broadcast_bot_group_locked(inner, ctx, &group_id, now, payload);
        inner.event_log.bot_groups[idx].config_version = config_seq;
        let record = inner.event_log.bot_groups[idx].clone();
        Self::push_audit(
            inner,
            "bot_group.updated",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("bot_group"),
            Some(&group_id),
            Some("OK"),
        );
        self.persist_event_log(inner)?;
        self.persist_security_state(inner)?;
        Ok((record, config_seq))
    }

    fn broadcast_bot_group_locked(
        &self,
        inner: &mut HubInner,
        ctx: &RequestContext,
        group_id: &str,
        now: i64,
        payload: serde_json::Map<String, Value>,
    ) -> u64 {
        self.record_and_broadcast_config_event_locked(
            inner,
            &ctx.tenant_id,
            &ctx.account_id,
            "account_only",
            None,
            "bot_group",
            "config.changed",
            &format!("bot_group:{group_id}"),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            payload,
            None,
        )
    }

    /// Deletes a group and moves its Bots to the first remaining one, all in one save.
    pub fn delete_bot_group(
        &self,
        ctx: &RequestContext,
        group_id: &str,
    ) -> HubResult<BotGroupDeletion> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let idx = Self::owned_bot_group_index_locked(&inner, ctx, group_id)?;
        let moved_to_group_id = inner
            .event_log
            .bot_groups
            .iter()
            .filter(|g| {
                g.tenant_id == ctx.tenant_id
                    && g.account_id == ctx.account_id
                    && g.group_id != group_id
            })
            .min_by(|a, b| a.display_order(b))
            .map(|g| g.group_id.clone())
            .ok_or_else(|| {
                HubError::conflict("LAST_BOT_GROUP", "The last bot group cannot be deleted")
            })?;

        let removed = inner.event_log.bot_groups.remove(idx);
        if let Some(creation_key) = removed.creation_key {
            inner.event_log.deleted_bot_groups.push(DeletedBotGroup {
                tenant_id: removed.tenant_id,
                account_id: removed.account_id,
                group_id: removed.group_id,
                creation_key,
                deleted_at_ms: now,
            });
        }

        let mut moved = Vec::new();
        for (pos, bot) in inner.event_log.bots.iter_mut().enumerate() {
            if bot.tenant_id == ctx.tenant_id
                && bot.route.account_id == ctx.account_id
                && bot.group_id.as_deref() == Some(group_id)
            {
                bot.group_id = Some(moved_to_group_id.clone());
                moved.push(pos);
            }
        }
        // Clients learn where the Bots went before the group disappears.
        for &pos in &moved {
            if !inner.event_log.bots[pos].enabled {
                continue;
            }
            let bot = Self::hydrate_bot_directory_item_locked(
                &inner,
                &ctx.tenant_id,
                &inner.event_log.bots[pos],
            );
            let version = self.project_bot_update_and_broadcast_locked(
                &mut inner, ctx, &bot, None, None, false, now,
            );
            inner.event_log.bots[pos].config_version = version;
        }

        let mut payload = serde_json::Map::new();
        payload.insert("groupId".into(), json!(group_id));
        payload.insert("deleted".into(), json!(true));
        payload.insert("movedToGroupId".into(), json!(moved_to_group_id));
        let config_seq = self.broadcast_bot_group_locked(&mut inner, ctx, group_id, now, payload);

        let mut moved_route_keys = Vec::with_capacity(moved.len());
        for pos in moved {
            let bot = &mut inner.event_log.bots[pos];
            // Disabled Bots are not in the directory, so they only get the new version.
            if !bot.enabled {
                bot.config_version = config_seq;
            }
            moved_route_keys.push(bot.route_key.clone());
        }
        Self::push_audit(
            &mut inner,
            "bot_group.deleted",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("bot_group"),
            Some(group_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok(BotGroupDeletion {
            config_seq,
            moved_to_group_id,
            moved_route_keys,
        })
    }
}
