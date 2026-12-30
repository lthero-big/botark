//! Server-authoritative Shared Workspaces (`RHEA-760` / `RHEA-763` P0 fix) and
//! Batch Local Bot Directory Opt-In / Atomic Revocation.
//!
//! Guarantees:
//! - Workspace IDs are generated exclusively server-side (`ws_<24 hex>`).
//! - Arbitrary `workspaceId` join attempts fail closed with `403 WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED`.
//! - `GET /api/hub/v1/workspaces` strictly prevents enumeration by non-members.
//! - Member revocation & leave trigger the full 5-point atomic cascade while preserving
//!   `owner_only` local directory entries, private DMs, and local credentials.
//! - Batch opt-in and batch revoke enforce minimal metadata, zero secrets, and strict
//!   `account_only` vs `collaborators` WS broadcast scoping.

use super::*;

pub const DEFAULT_WORKSPACE_INVITE_TTL_MS: i64 = 24 * 60 * 60 * 1000;
pub const MIN_WORKSPACE_INVITE_TTL_MS: i64 = 60 * 1000;
pub const MAX_WORKSPACE_INVITE_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub const MAX_BOT_DIRECTORY_BATCH_SIZE: usize = 64;

impl HubEngine {
    /// Returns `true` iff `account_id` is an active member of `workspace_id` in `tenant_id`.
    pub(crate) fn is_active_workspace_member_locked(
        inner: &HubInner,
        tenant_id: &str,
        workspace_id: &str,
        account_id: &str,
    ) -> bool {
        inner.event_log.shared_workspaces.iter().any(|w| {
            w.tenant_id == tenant_id
                && w.workspace_id == workspace_id
                && w.members
                    .iter()
                    .any(|m| m.account_id == account_id && m.status == "active")
        })
    }

    pub(crate) fn find_workspace_member_role_locked<'a>(
        ws: &'a HubWorkspaceRecord,
        account_id: &str,
    ) -> Option<&'a str> {
        ws.members
            .iter()
            .find(|m| m.account_id == account_id && m.status == "active")
            .map(|m| m.role.as_str())
    }

    pub(crate) fn workspace_active_member_accounts_locked(
        inner: &HubInner,
        tenant_id: &str,
        workspace_id: &str,
        exclude_account_id: Option<&str>,
    ) -> Vec<String> {
        inner
            .event_log
            .shared_workspaces
            .iter()
            .find(|w| w.tenant_id == tenant_id && w.workspace_id == workspace_id)
            .map(|w| {
                w.members
                    .iter()
                    .filter(|m| {
                        m.status == "active"
                            && exclude_account_id.is_none_or(|ex| m.account_id != ex)
                    })
                    .map(|m| m.account_id.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn resolve_user_profile_for_account_locked(
        inner: &HubInner,
        tenant_id: &str,
        account_id: &str,
    ) -> (Option<String>, Option<String>, Option<String>) {
        if let Some(u) = inner
            .users_state
            .users
            .iter()
            .find(|u| u.tenant_id == tenant_id && u.account_id == account_id)
        {
            return (
                Some(u.user_id.clone()),
                Some(u.username.clone()),
                Some(u.display_name.clone()),
            );
        }
        let alias = Self::find_account_policy(inner, tenant_id, account_id)
            .map(|p| p.account_alias.clone());
        (None, None, alias)
    }

    fn project_workspace_view_locked(
        inner: &HubInner,
        ws: &HubWorkspaceRecord,
        viewer_account_id: &str,
        active_ws_id: Option<&str>,
        now: i64,
    ) -> Value {
        let my_role = Self::find_workspace_member_role_locked(ws, viewer_account_id)
            .unwrap_or("member");
        let active_members: Vec<Value> = ws
            .members
            .iter()
            .filter(|m| m.status == "active")
            .map(|m| {
                json!({
                    "accountId": m.account_id,
                    "actorId": m.actor_id,
                    "username": m.username,
                    "displayName": m.display_name,
                    "role": m.role,
                    "status": m.status,
                    "joinedAtMs": m.joined_at_ms
                })
            })
            .collect();
        let is_manager = matches!(my_role, "owner" | "admin");
        let pending_invites: Vec<Value> = if is_manager {
            inner
                .event_log
                .workspace_invites
                .iter()
                .filter(|inv| {
                    inv.tenant_id == ws.tenant_id
                        && inv.workspace_id == ws.workspace_id
                        && inv.status == "pending"
                        && inv.expires_at_ms > now
                })
                .map(Self::project_workspace_invite_view)
                .collect()
        } else {
            Vec::new()
        };
        json!({
            "workspaceId": ws.workspace_id,
            "name": ws.name,
            "description": ws.description,
            "ownerAccountId": ws.owner_account_id,
            "myRole": my_role,
            "isActive": active_ws_id == Some(ws.workspace_id.as_str()),
            "memberCount": active_members.len(),
            "members": active_members,
            "pendingInvites": pending_invites,
            "createdAtMs": ws.created_at_ms,
            "updatedAtMs": ws.updated_at_ms
        })
    }

    fn project_workspace_invite_view(inv: &HubWorkspaceInviteRecord) -> Value {
        json!({
            "inviteId": inv.invite_id,
            "workspaceId": inv.workspace_id,
            "workspaceName": inv.workspace_name,
            "inviterAccountId": inv.inviter_account_id,
            "inviterDisplayName": inv.inviter_display_name,
            "targetAccountId": inv.target_account_id,
            "targetUsername": inv.target_username,
            "role": inv.role,
            "hasInviteCode": inv.invite_code_sha256.is_some(),
            "status": inv.status,
            "createdAtMs": inv.created_at_ms,
            "expiresAtMs": inv.expires_at_ms,
            "acceptedByAccountId": inv.accepted_by_account_id,
            "respondedAtMs": inv.responded_at_ms
        })
    }

    /// `POST /api/hub/v1/workspaces`
    /// Creates a new shared workspace with server-generated unpredictable `ws_...` ID.
    /// Creator becomes active `owner` member and optionally activates `shared_workspace`.
    pub fn create_shared_workspace(
        &self,
        ctx: &RequestContext,
        name: &str,
        description_opt: Option<&str>,
        activate: bool,
        account_alias_opt: Option<&str>,
    ) -> HubResult<Value> {
        let clean_name = name.trim();
        if clean_name.is_empty() || clean_name.len() > 80 {
            return Err(HubError::invalid_input(
                "Workspace name must be 1-80 characters",
            ));
        }
        assert_no_secrets(clean_name, None)?;
        let clean_desc = match description_opt.map(str::trim).filter(|s| !s.is_empty()) {
            Some(d) => {
                if d.len() > 240 {
                    return Err(HubError::invalid_input(
                        "Workspace description must be at most 240 characters",
                    ));
                }
                assert_no_secrets(d, None)?;
                Some(d.to_string())
            }
            None => None,
        };
        if let Some(al) = account_alias_opt {
            assert_no_secrets(al, None)?;
        }

        let now = now_ms();
        let workspace_id = format!("ws_{}", random_hex(12));
        {
            let mut inner = self.inner.write().unwrap();
            self.reconcile_pending_compensation_locked(&mut inner)?;
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
            let (actor_opt, uname_opt, dname_opt) = Self::resolve_user_profile_for_account_locked(
                &inner,
                &ctx.tenant_id,
                &ctx.account_id,
            );
            let owner_member = HubWorkspaceMemberRecord {
                account_id: ctx.account_id.clone(),
                actor_id: actor_opt.or_else(|| Some(ctx.actor_id.clone())),
                username: uname_opt,
                display_name: account_alias_opt
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .or(dname_opt),
                role: "owner".to_string(),
                status: "active".to_string(),
                joined_at_ms: now,
                invited_by_account_id: None,
                revoked_at_ms: None,
                revoked_by_account_id: None,
                left_at_ms: None,
            };
            let record = HubWorkspaceRecord {
                workspace_id: workspace_id.clone(),
                tenant_id: ctx.tenant_id.clone(),
                name: clean_name.to_string(),
                description: clean_desc,
                owner_account_id: ctx.account_id.clone(),
                created_by_actor_id: ctx.actor_id.clone(),
                created_at_ms: now,
                updated_at_ms: now,
                members: vec![owner_member],
            };
            inner.event_log.shared_workspaces.push(record);

            let mut ws_payload = serde_json::Map::new();
            ws_payload.insert("workspaceId".into(), json!(workspace_id));
            ws_payload.insert("name".into(), json!(clean_name));
            ws_payload.insert("action".into(), json!("created"));
            self.record_and_broadcast_config_event_locked(
                &mut inner,
                &ctx.tenant_id,
                &ctx.account_id,
                "account_only",
                None,
                "workspace",
                "config.changed",
                &format!("workspace:{}", workspace_id),
                &ctx.actor_id,
                &ctx.device_id,
                now,
                ws_payload,
                None,
            );
            Self::push_audit(
                &mut inner,
                "workspace.created",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("workspace"),
                Some(&workspace_id),
                Some("OK"),
            );
            self.persist_event_log(&inner)?;
            self.persist_security_state(&mut inner)?;
        }

        let policy_opt = if activate {
            let (pol, _, _) = self.set_account_collaboration_policy(
                ctx,
                None,
                account_alias_opt,
                None,
                "shared_workspace",
                Some(&workspace_id),
                None,
            )?;
            Some(pol)
        } else {
            None
        };

        let ws_view = {
            let inner = self.inner.read().unwrap();
            let active_ws = Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id)
                .filter(|p| p.collaboration_mode == "shared_workspace")
                .and_then(|p| p.workspace_id.as_deref());
            let ws = inner
                .event_log
                .shared_workspaces
                .iter()
                .find(|w| w.tenant_id == ctx.tenant_id && w.workspace_id == workspace_id)
                .unwrap();
            Self::project_workspace_view_locked(&inner, ws, &ctx.account_id, active_ws, now)
        };

        Ok(json!({
            "ok": true,
            "workspace": ws_view,
            "activated": activate,
            "policy": policy_opt
        }))
    }

    /// `GET /api/hub/v1/workspaces`
    /// Strict anti-enumeration: returns ONLY workspaces where caller is an active member
    /// and non-expired pending invites explicitly addressed to caller.
    pub fn list_my_workspaces(&self, ctx: &RequestContext) -> HubResult<Value> {
        let now = now_ms();
        let inner = self.inner.read().unwrap();
        let policy = Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id);
        let collab_mode = policy
            .map(|p| p.collaboration_mode.as_str())
            .unwrap_or("isolated_account");
        let active_ws_id = policy
            .filter(|p| p.collaboration_mode == "shared_workspace")
            .and_then(|p| p.workspace_id.as_deref());

        let workspaces: Vec<Value> = inner
            .event_log
            .shared_workspaces
            .iter()
            .filter(|w| {
                w.tenant_id == ctx.tenant_id
                    && w.members
                        .iter()
                        .any(|m| m.account_id == ctx.account_id && m.status == "active")
            })
            .map(|w| {
                Self::project_workspace_view_locked(&inner, w, &ctx.account_id, active_ws_id, now)
            })
            .collect();

        let pending_invites: Vec<Value> = inner
            .event_log
            .workspace_invites
            .iter()
            .filter(|inv| {
                inv.tenant_id == ctx.tenant_id
                    && inv.status == "pending"
                    && inv.expires_at_ms > now
                    && inv.target_account_id.as_deref() == Some(ctx.account_id.as_str())
            })
            .map(Self::project_workspace_invite_view)
            .collect();

        Ok(json!({
            "ok": true,
            "collaborationMode": collab_mode,
            "activeWorkspaceId": active_ws_id,
            "workspaces": workspaces,
            "pendingInvites": pending_invites
        }))
    }

    /// `POST /api/hub/v1/workspaces/{workspace_id}/invites`
    /// Only active `owner` / `admin` may invite. Supports directed invite (`targetAccountId` /
    /// `targetUsername`) within the same tenant, or a single-use time-bounded invite code.
    #[allow(clippy::too_many_arguments)]
    pub fn create_workspace_invite(
        &self,
        ctx: &RequestContext,
        workspace_id: &str,
        target_account_id_opt: Option<&str>,
        target_username_opt: Option<&str>,
        role_opt: Option<&str>,
        single_use_code_opt: Option<bool>,
        ttl_ms_opt: Option<i64>,
    ) -> HubResult<Value> {
        let role = match role_opt.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("member") => "member",
            Some("admin") => "admin",
            Some(other) => {
                return Err(HubError::invalid_input(format!(
                    "Unsupported workspace invite role: {} (allowed: member, admin)",
                    other
                )));
            }
        };
        let ttl_ms = ttl_ms_opt
            .unwrap_or(DEFAULT_WORKSPACE_INVITE_TTL_MS)
            .clamp(MIN_WORKSPACE_INVITE_TTL_MS, MAX_WORKSPACE_INVITE_TTL_MS);

        if let Some(ta) = target_account_id_opt {
            assert_no_secrets(ta, None)?;
        }
        if let Some(tu) = target_username_opt {
            assert_no_secrets(tu, None)?;
        }

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let ws_opt = inner
            .event_log
            .shared_workspaces
            .iter()
            .find(|w| w.tenant_id == ctx.tenant_id && w.workspace_id == workspace_id)
            .cloned();
        let Some(ws) = ws_opt else {
            Self::push_audit(
                &mut inner,
                "acl.denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("workspace"),
                Some(workspace_id),
                Some("WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                "Account is not an authorized active member of this workspace",
                StatusCode::FORBIDDEN,
            ));
        };

        let Some(caller_role) = Self::find_workspace_member_role_locked(&ws, &ctx.account_id)
        else {
            Self::push_audit(
                &mut inner,
                "acl.denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("workspace"),
                Some(workspace_id),
                Some("WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                "Account is not an authorized active member of this workspace",
                StatusCode::FORBIDDEN,
            ));
        };
        if !matches!(caller_role, "owner" | "admin") {
            Self::push_audit(
                &mut inner,
                "acl.denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("workspace"),
                Some(workspace_id),
                Some("FORBIDDEN"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::forbidden(
                "Only workspace owner or admin may create invites",
            ));
        }

        // Resolve optional directed target strictly within `ctx.tenant_id`
        let req_target_acc = target_account_id_opt
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let req_target_uname = target_username_opt
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let (resolved_target_acc, resolved_target_uname): (Option<String>, Option<String>) =
            if req_target_acc.is_some() || req_target_uname.is_some() {
                let matched_user = inner.users_state.users.iter().find(|u| {
                    u.tenant_id == ctx.tenant_id
                        && !u.disabled
                        && (req_target_acc.is_some_and(|a| u.account_id == a)
                            || req_target_uname
                                .is_some_and(|un| u.username.eq_ignore_ascii_case(un)))
                });
                let (t_acc, t_uname) = if let Some(u) = matched_user {
                    if let (Some(ra), Some(ru)) = (req_target_acc, req_target_uname) {
                        if u.account_id != ra || !u.username.eq_ignore_ascii_case(ru) {
                            return Err(HubError::invalid_input(
                                "targetAccountId and targetUsername do not refer to the same user",
                            ));
                        }
                    }
                    (u.account_id.clone(), Some(u.username.clone()))
                } else if let Some(ra) = req_target_acc {
                    // Also allow targeting an account known via device/policy/seed within the SAME tenant
                    let known_in_tenant = inner
                        .event_log
                        .account_policies
                        .iter()
                        .any(|p| p.tenant_id == ctx.tenant_id && p.account_id == ra)
                        || inner
                            .security_state
                            .devices
                            .iter()
                            .any(|d| d.tenant_id == ctx.tenant_id && d.account_id == ra)
                        || inner
                            .event_log
                            .bots
                            .iter()
                            .any(|b| b.tenant_id == ctx.tenant_id && b.route.account_id == ra);
                    if !known_in_tenant {
                        return Err(HubError::not_found(
                            "Target account not found in this tenant",
                        ));
                    }
                    (ra.to_string(), None)
                } else {
                    return Err(HubError::not_found(
                        "Target user not found in this tenant",
                    ));
                };

                if ws
                    .members
                    .iter()
                    .any(|m| m.account_id == t_acc && m.status == "active")
                {
                    return Err(HubError::conflict(
                        "CONFLICT",
                        "Target account is already an active member of this workspace",
                    ));
                }
                (Some(t_acc), t_uname)
            } else {
                (None, None)
            };

        let issue_code = single_use_code_opt.unwrap_or(resolved_target_acc.is_none());
        let (plain_code, code_hash) = if issue_code {
            let code = format!("wsinv_{}", random_hex(16));
            let hash = sha256_hex(&code);
            (Some(code), Some(hash))
        } else {
            (None, None)
        };

        let (_, _, inviter_dname) =
            Self::resolve_user_profile_for_account_locked(&inner, &ctx.tenant_id, &ctx.account_id);
        let invite_id = format!("wsi_{}", generate_uuid_v7(now));
        let invite = HubWorkspaceInviteRecord {
            invite_id: invite_id.clone(),
            workspace_id: ws.workspace_id.clone(),
            workspace_name: ws.name.clone(),
            tenant_id: ctx.tenant_id.clone(),
            inviter_account_id: ctx.account_id.clone(),
            inviter_actor_id: ctx.actor_id.clone(),
            inviter_display_name: inviter_dname,
            target_account_id: resolved_target_acc.clone(),
            target_username: resolved_target_uname,
            role: role.to_string(),
            invite_code_sha256: code_hash,
            status: "pending".to_string(),
            created_at_ms: now,
            expires_at_ms: now + ttl_ms,
            accepted_by_account_id: None,
            responded_at_ms: None,
            revoked_by_account_id: None,
        };
        let invite_view = Self::project_workspace_invite_view(&invite);
        inner.event_log.workspace_invites.push(invite);

        if let Some(ref target_acc) = resolved_target_acc {
            let mut inv_payload = serde_json::Map::new();
            inv_payload.insert("invite".into(), invite_view.clone());
            inv_payload.insert("workspaceId".into(), json!(ws.workspace_id));
            inv_payload.insert("action".into(), json!("invite_created"));
            self.record_and_broadcast_config_event_locked(
                &mut inner,
                &ctx.tenant_id,
                target_acc,
                "account_only",
                None,
                "workspace",
                "config.changed",
                &format!("workspace_invite:{}", invite_id),
                &ctx.actor_id,
                &ctx.device_id,
                now,
                inv_payload,
                None,
            );
        }

        Self::push_audit(
            &mut inner,
            "workspace.invite_created",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("workspace"),
            Some(&ws.workspace_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;

        let mut resp = json!({
            "ok": true,
            "invite": invite_view
        });
        if let Some(code) = plain_code {
            resp["inviteCode"] = json!(code);
        }
        Ok(resp)
    }

    /// `POST /api/hub/v1/workspaces/invites/{invite_id}/accept`
    /// Accepts a directed invite (only by `target_account_id`) or a single-use code invite
    /// (`invite_id` or `"by-code"` with valid `inviteCode`).
    pub fn accept_workspace_invite(
        &self,
        ctx: &RequestContext,
        invite_id_param: &str,
        invite_code_opt: Option<&str>,
        activate: bool,
        account_alias_opt: Option<&str>,
    ) -> HubResult<Value> {
        if let Some(al) = account_alias_opt {
            assert_no_secrets(al, None)?;
        }
        let clean_code = invite_code_opt.map(str::trim).filter(|s| !s.is_empty());
        let now = now_ms();

        let (workspace_id, invite_view) = {
            let mut inner = self.inner.write().unwrap();
            self.reconcile_pending_compensation_locked(&mut inner)?;
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

            let inv_idx_opt = if invite_id_param == "by-code" || invite_id_param == "code" {
                let code = clean_code.ok_or_else(|| {
                    HubError::new(
                        "WORKSPACE_INVITE_INVALID",
                        "inviteCode is required when accepting by code",
                        StatusCode::BAD_REQUEST,
                    )
                })?;
                let hash = sha256_hex(code);
                inner.event_log.workspace_invites.iter().position(|inv| {
                    inv.tenant_id == ctx.tenant_id
                        && inv
                            .invite_code_sha256
                            .as_deref()
                            .is_some_and(|h| safe_equal_str(h, &hash))
                })
            } else {
                inner.event_log.workspace_invites.iter().position(|inv| {
                    inv.tenant_id == ctx.tenant_id && inv.invite_id == invite_id_param
                })
            };

            let Some(inv_idx) = inv_idx_opt else {
                Self::push_audit(
                    &mut inner,
                    "acl.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    None,
                    Some("workspace"),
                    Some(invite_id_param),
                    Some("WORKSPACE_INVITE_INVALID"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "WORKSPACE_INVITE_INVALID",
                    "Workspace invite not found or invalid",
                    StatusCode::NOT_FOUND,
                ));
            };

            let inv_snap = inner.event_log.workspace_invites[inv_idx].clone();
            if inv_snap.status != "pending" {
                Self::push_audit(
                    &mut inner,
                    "acl.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    None,
                    Some("workspace"),
                    Some(&inv_snap.workspace_id),
                    Some("WORKSPACE_INVITE_INVALID"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::conflict(
                    "WORKSPACE_INVITE_INVALID",
                    format!("Workspace invite is no longer pending (status: {})", inv_snap.status),
                ));
            }
            if inv_snap.expires_at_ms <= now {
                inner.event_log.workspace_invites[inv_idx].status = "expired".to_string();
                let _ = self.persist_event_log(&inner);
                Self::push_audit(
                    &mut inner,
                    "acl.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    None,
                    Some("workspace"),
                    Some(&inv_snap.workspace_id),
                    Some("INVITE_EXPIRED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "INVITE_EXPIRED",
                    "Workspace invite has expired",
                    StatusCode::GONE,
                ));
            }

            // Authorization check: directed invite MUST match `ctx.account_id`;
            // undirected code invite MUST supply the valid single-use `inviteCode`.
            if let Some(ref target_acc) = inv_snap.target_account_id {
                if target_acc != &ctx.account_id {
                    Self::push_audit(
                        &mut inner,
                        "acl.denied",
                        "deny",
                        Some(&ctx.tenant_id),
                        Some(&ctx.actor_id),
                        Some(&ctx.device_id),
                        None,
                        Some("workspace"),
                        Some(&inv_snap.workspace_id),
                        Some("FORBIDDEN"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(HubError::forbidden(
                        "This workspace invite is addressed to another account",
                    ));
                }
            } else {
                let Some(expected_hash) = inv_snap.invite_code_sha256.as_deref() else {
                    return Err(HubError::new(
                        "WORKSPACE_INVITE_INVALID",
                        "Invite lacks a valid verification token",
                        StatusCode::FORBIDDEN,
                    ));
                };
                let provided_hash = clean_code.map(sha256_hex).unwrap_or_default();
                if provided_hash.is_empty() || !safe_equal_str(expected_hash, &provided_hash) {
                    Self::push_audit(
                        &mut inner,
                        "acl.denied",
                        "deny",
                        Some(&ctx.tenant_id),
                        Some(&ctx.actor_id),
                        Some(&ctx.device_id),
                        None,
                        Some("workspace"),
                        Some(&inv_snap.workspace_id),
                        Some("WORKSPACE_INVITE_INVALID"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(HubError::new(
                        "WORKSPACE_INVITE_INVALID",
                        "Valid single-use inviteCode is required to accept this workspace invite",
                        StatusCode::FORBIDDEN,
                    ));
                }
            }

            let ws_pos = inner
                .event_log
                .shared_workspaces
                .iter()
                .position(|w| {
                    w.tenant_id == ctx.tenant_id && w.workspace_id == inv_snap.workspace_id
                })
                .ok_or_else(|| HubError::not_found("Workspace no longer exists"))?;

            // Anti-TOCTOU: verify inviter is still an active owner/admin
            let inviter_still_authorized = Self::find_workspace_member_role_locked(
                &inner.event_log.shared_workspaces[ws_pos],
                &inv_snap.inviter_account_id,
            )
            .is_some_and(|r| matches!(r, "owner" | "admin"));
            if !inviter_still_authorized {
                inner.event_log.workspace_invites[inv_idx].status = "revoked".to_string();
                let _ = self.persist_event_log(&inner);
                return Err(HubError::new(
                    "WORKSPACE_INVITE_INVALID",
                    "Inviter is no longer authorized to invite members to this workspace",
                    StatusCode::FORBIDDEN,
                ));
            }

            let (actor_opt, uname_opt, dname_opt) = Self::resolve_user_profile_for_account_locked(
                &inner,
                &ctx.tenant_id,
                &ctx.account_id,
            );
            let display_name = account_alias_opt
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or(dname_opt);

            let ws_mut = &mut inner.event_log.shared_workspaces[ws_pos];
            if let Some(existing_member) = ws_mut
                .members
                .iter_mut()
                .find(|m| m.account_id == ctx.account_id)
            {
                existing_member.status = "active".to_string();
                existing_member.role = inv_snap.role.clone();
                existing_member.joined_at_ms = now;
                existing_member.invited_by_account_id = Some(inv_snap.inviter_account_id.clone());
                existing_member.revoked_at_ms = None;
                existing_member.revoked_by_account_id = None;
                existing_member.left_at_ms = None;
                if actor_opt.is_some() {
                    existing_member.actor_id = actor_opt;
                }
                if uname_opt.is_some() {
                    existing_member.username = uname_opt;
                }
                if display_name.is_some() {
                    existing_member.display_name = display_name;
                }
            } else {
                ws_mut.members.push(HubWorkspaceMemberRecord {
                    account_id: ctx.account_id.clone(),
                    actor_id: actor_opt.or_else(|| Some(ctx.actor_id.clone())),
                    username: uname_opt,
                    display_name,
                    role: inv_snap.role.clone(),
                    status: "active".to_string(),
                    joined_at_ms: now,
                    invited_by_account_id: Some(inv_snap.inviter_account_id.clone()),
                    revoked_at_ms: None,
                    revoked_by_account_id: None,
                    left_at_ms: None,
                });
            }
            ws_mut.updated_at_ms = now;

            let inv_mut = &mut inner.event_log.workspace_invites[inv_idx];
            inv_mut.status = "accepted".to_string();
            inv_mut.accepted_by_account_id = Some(ctx.account_id.clone());
            inv_mut.responded_at_ms = Some(now);
            let inv_view = Self::project_workspace_invite_view(inv_mut);

            let mut ws_payload = serde_json::Map::new();
            ws_payload.insert("workspaceId".into(), json!(inv_snap.workspace_id));
            ws_payload.insert("accountId".into(), json!(ctx.account_id));
            ws_payload.insert("action".into(), json!("member_joined"));
            let collab_ws_payload = ws_payload.clone();
            self.record_and_broadcast_config_event_locked(
                &mut inner,
                &ctx.tenant_id,
                &ctx.account_id,
                "collaborators",
                None,
                "workspace",
                "config.changed",
                &format!("workspace:{}", inv_snap.workspace_id),
                &ctx.actor_id,
                &ctx.device_id,
                now,
                ws_payload,
                Some(collab_ws_payload),
            );
            Self::push_audit(
                &mut inner,
                "workspace.invite_accepted",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("workspace"),
                Some(&inv_snap.workspace_id),
                Some("OK"),
            );
            self.persist_event_log(&inner)?;
            self.persist_security_state(&mut inner)?;
            (inv_snap.workspace_id, inv_view)
        };

        let policy_opt = if activate {
            let (pol, _, _) = self.set_account_collaboration_policy(
                ctx,
                None,
                account_alias_opt,
                None,
                "shared_workspace",
                Some(&workspace_id),
                None,
            )?;
            Some(pol)
        } else {
            None
        };

        let ws_view = {
            let inner = self.inner.read().unwrap();
            let active_ws = Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id)
                .filter(|p| p.collaboration_mode == "shared_workspace")
                .and_then(|p| p.workspace_id.as_deref());
            let ws = inner
                .event_log
                .shared_workspaces
                .iter()
                .find(|w| w.tenant_id == ctx.tenant_id && w.workspace_id == workspace_id)
                .unwrap();
            Self::project_workspace_view_locked(&inner, ws, &ctx.account_id, active_ws, now)
        };

        Ok(json!({
            "ok": true,
            "workspace": ws_view,
            "invite": invite_view,
            "activated": activate,
            "policy": policy_opt
        }))
    }

    /// `POST /api/hub/v1/workspaces/invites/{invite_id}/decline`
    pub fn decline_workspace_invite(
        &self,
        ctx: &RequestContext,
        invite_id: &str,
    ) -> HubResult<Value> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let inv_idx = inner
            .event_log
            .workspace_invites
            .iter()
            .position(|inv| inv.tenant_id == ctx.tenant_id && inv.invite_id == invite_id)
            .ok_or_else(|| HubError::not_found("Workspace invite not found"))?;
        if inner.event_log.workspace_invites[inv_idx]
            .target_account_id
            .as_deref()
            != Some(ctx.account_id.as_str())
        {
            return Err(HubError::forbidden(
                "Only the invited account may decline this workspace invite",
            ));
        }
        if inner.event_log.workspace_invites[inv_idx].status != "pending" {
            return Err(HubError::conflict(
                "WORKSPACE_INVITE_INVALID",
                "Workspace invite is no longer pending",
            ));
        }
        let ws_id = inner.event_log.workspace_invites[inv_idx]
            .workspace_id
            .clone();
        inner.event_log.workspace_invites[inv_idx].status = "declined".to_string();
        inner.event_log.workspace_invites[inv_idx].responded_at_ms = Some(now);
        let view = Self::project_workspace_invite_view(&inner.event_log.workspace_invites[inv_idx]);
        Self::push_audit(
            &mut inner,
            "workspace.invite_declined",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("workspace"),
            Some(&ws_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok(json!({ "ok": true, "invite": view }))
    }

    /// `POST /api/hub/v1/workspaces/invites/{invite_id}/revoke`
    pub fn revoke_workspace_invite(
        &self,
        ctx: &RequestContext,
        invite_id: &str,
    ) -> HubResult<Value> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let inv_idx = inner
            .event_log
            .workspace_invites
            .iter()
            .position(|inv| inv.tenant_id == ctx.tenant_id && inv.invite_id == invite_id)
            .ok_or_else(|| HubError::not_found("Workspace invite not found"))?;
        let ws_id = inner.event_log.workspace_invites[inv_idx]
            .workspace_id
            .clone();
        let inviter_acc = inner.event_log.workspace_invites[inv_idx]
            .inviter_account_id
            .clone();

        let caller_role = inner
            .event_log
            .shared_workspaces
            .iter()
            .find(|w| w.tenant_id == ctx.tenant_id && w.workspace_id == ws_id)
            .and_then(|w| Self::find_workspace_member_role_locked(w, &ctx.account_id));
        let allowed = caller_role
            .is_some_and(|r| matches!(r, "owner" | "admin") || inviter_acc == ctx.account_id);
        if !allowed {
            return Err(HubError::new(
                "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                "Only workspace owner, admin, or active inviter may revoke this invite",
                StatusCode::FORBIDDEN,
            ));
        }
        if inner.event_log.workspace_invites[inv_idx].status != "pending" {
            return Err(HubError::conflict(
                "WORKSPACE_INVITE_INVALID",
                "Workspace invite is no longer pending",
            ));
        }
        inner.event_log.workspace_invites[inv_idx].status = "revoked".to_string();
        inner.event_log.workspace_invites[inv_idx].revoked_by_account_id =
            Some(ctx.account_id.clone());
        inner.event_log.workspace_invites[inv_idx].responded_at_ms = Some(now);
        let view = Self::project_workspace_invite_view(&inner.event_log.workspace_invites[inv_idx]);
        Self::push_audit(
            &mut inner,
            "workspace.invite_revoked",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("workspace"),
            Some(&ws_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok(json!({ "ok": true, "invite": view }))
    }

    /// `POST /api/hub/v1/workspaces/{workspace_id}/members/{account_id}/revoke`
    /// Immediately revokes member authorization and triggers the full 5-point atomic cascade
    /// while preserving the revoked user's `owner_only` local catalog, private DMs, and credentials.
    pub fn revoke_workspace_member(
        &self,
        ctx: &RequestContext,
        workspace_id: &str,
        target_account_id: &str,
        reason_opt: Option<&str>,
    ) -> HubResult<Value> {
        let target = target_account_id.trim();
        if target.is_empty() {
            return Err(HubError::invalid_input("target account_id is required"));
        }
        if let Some(r) = reason_opt {
            assert_no_secrets(r, None)?;
        }
        let now = now_ms();

        let (needs_isolation_cascade, former_collaborators) = {
            let mut inner = self.inner.write().unwrap();
            self.reconcile_pending_compensation_locked(&mut inner)?;
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

            let ws_pos = inner
                .event_log
                .shared_workspaces
                .iter()
                .position(|w| w.tenant_id == ctx.tenant_id && w.workspace_id == workspace_id);
            let Some(ws_pos) = ws_pos else {
                Self::push_audit(
                    &mut inner,
                    "acl.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    None,
                    Some("workspace"),
                    Some(workspace_id),
                    Some("WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                    "Account is not an authorized active member of this workspace",
                    StatusCode::FORBIDDEN,
                ));
            };

            let caller_role = Self::find_workspace_member_role_locked(
                &inner.event_log.shared_workspaces[ws_pos],
                &ctx.account_id,
            )
            .map(String::from);
            let Some(caller_role) = caller_role else {
                return Err(HubError::new(
                    "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                    "Account is not an authorized active member of this workspace",
                    StatusCode::FORBIDDEN,
                ));
            };
            if !matches!(caller_role.as_str(), "owner" | "admin") {
                return Err(HubError::forbidden(
                    "Only workspace owner or admin may revoke members",
                ));
            }
            if target == ctx.account_id {
                return Err(HubError::invalid_input(
                    "Use POST /workspaces/{workspace_id}/leave to leave a workspace yourself",
                ));
            }

            let target_role = Self::find_workspace_member_role_locked(
                &inner.event_log.shared_workspaces[ws_pos],
                target,
            )
            .map(String::from);
            let Some(target_role) = target_role else {
                return Err(HubError::not_found(
                    "Target account is not an active member of this workspace",
                ));
            };
            if target_role == "owner" {
                return Err(HubError::forbidden(
                    "Cannot revoke the workspace owner",
                ));
            }
            if caller_role == "admin" && target_role == "admin" {
                return Err(HubError::forbidden(
                    "Only the workspace owner may revoke another admin",
                ));
            }

            let former_collabs = Self::workspace_active_member_accounts_locked(
                &inner,
                &ctx.tenant_id,
                workspace_id,
                Some(target),
            );

            let ws_mut = &mut inner.event_log.shared_workspaces[ws_pos];
            if let Some(m) = ws_mut.members.iter_mut().find(|m| m.account_id == target) {
                m.status = "revoked".to_string();
                m.revoked_at_ms = Some(now);
                m.revoked_by_account_id = Some(ctx.account_id.clone());
            }
            ws_mut.updated_at_ms = now;

            let target_active_in_ws = Self::find_account_policy(&inner, &ctx.tenant_id, target)
                .is_some_and(|p| {
                    p.collaboration_mode == "shared_workspace"
                        && p.workspace_id.as_deref() == Some(workspace_id)
                });

            Self::push_audit(
                &mut inner,
                "workspace.member_revoked",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("workspace"),
                Some(workspace_id),
                Some("MEMBERSHIP_REVOKED"),
            );
            self.persist_event_log(&inner)?;
            self.persist_security_state(&mut inner)?;
            (target_active_in_ws, former_collabs)
        };

        let impact_opt = if needs_isolation_cascade {
            let (_, impact, _) = self.transition_account_collaboration_policy_internal(
                &ctx.tenant_id,
                &ctx.actor_id,
                &ctx.device_id,
                target,
                None,
                None,
                "isolated_account",
                None,
                None,
                former_collaborators,
            )?;
            Some(impact)
        } else {
            None
        };

        Ok(json!({
            "ok": true,
            "workspaceId": workspace_id,
            "revokedAccountId": target,
            "impact": impact_opt,
            "dmHistoryPreserved": true,
            "credentialsIsolated": true
        }))
    }

    /// `POST /api/hub/v1/workspaces/{workspace_id}/leave`
    /// Voluntarily leaves the workspace and triggers the 5-point atomic revocation cascade
    /// while preserving the caller's `owner_only` local catalog, private DMs, and credentials.
    pub fn leave_workspace(
        &self,
        ctx: &RequestContext,
        workspace_id: &str,
    ) -> HubResult<Value> {
        let now = now_ms();
        let (needs_isolation_cascade, former_collaborators) = {
            let mut inner = self.inner.write().unwrap();
            self.reconcile_pending_compensation_locked(&mut inner)?;
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

            let ws_pos = inner
                .event_log
                .shared_workspaces
                .iter()
                .position(|w| w.tenant_id == ctx.tenant_id && w.workspace_id == workspace_id);
            let Some(ws_pos) = ws_pos else {
                return Err(HubError::new(
                    "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                    "Account is not an authorized active member of this workspace",
                    StatusCode::FORBIDDEN,
                ));
            };
            let caller_role = Self::find_workspace_member_role_locked(
                &inner.event_log.shared_workspaces[ws_pos],
                &ctx.account_id,
            )
            .map(String::from);
            let Some(caller_role) = caller_role else {
                return Err(HubError::new(
                    "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                    "Account is not an authorized active member of this workspace",
                    StatusCode::FORBIDDEN,
                ));
            };

            let former_collabs = Self::workspace_active_member_accounts_locked(
                &inner,
                &ctx.tenant_id,
                workspace_id,
                Some(&ctx.account_id),
            );

            let ws_mut = &mut inner.event_log.shared_workspaces[ws_pos];
            if let Some(m) = ws_mut
                .members
                .iter_mut()
                .find(|m| m.account_id == ctx.account_id)
            {
                m.status = "left".to_string();
                m.left_at_ms = Some(now);
            }
            if caller_role == "owner" {
                // Promote earliest remaining active admin, or earliest active member if any remain
                let next_owner_idx = ws_mut
                    .members
                    .iter()
                    .position(|m| m.status == "active" && m.role == "admin")
                    .or_else(|| ws_mut.members.iter().position(|m| m.status == "active"));
                if let Some(nidx) = next_owner_idx {
                    ws_mut.members[nidx].role = "owner".to_string();
                    ws_mut.owner_account_id = ws_mut.members[nidx].account_id.clone();
                }
            }
            ws_mut.updated_at_ms = now;

            let caller_active_in_ws =
                Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id).is_some_and(
                    |p| {
                        p.collaboration_mode == "shared_workspace"
                            && p.workspace_id.as_deref() == Some(workspace_id)
                    },
                );

            Self::push_audit(
                &mut inner,
                "workspace.member_left",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("workspace"),
                Some(workspace_id),
                Some("OK"),
            );
            self.persist_event_log(&inner)?;
            self.persist_security_state(&mut inner)?;
            (caller_active_in_ws, former_collabs)
        };

        let impact_opt = if needs_isolation_cascade {
            let (_, impact, _) = self.transition_account_collaboration_policy_internal(
                &ctx.tenant_id,
                &ctx.actor_id,
                &ctx.device_id,
                &ctx.account_id,
                None,
                None,
                "isolated_account",
                None,
                None,
                former_collaborators,
            )?;
            Some(impact)
        } else {
            None
        };

        Ok(json!({
            "ok": true,
            "workspaceId": workspace_id,
            "accountId": ctx.account_id,
            "impact": impact_opt,
            "dmHistoryPreserved": true,
            "credentialsIsolated": true
        }))
    }

    /// `POST /api/hub/v1/directory/bots/batch`
    /// Registers/updates multiple local or cloud Bots in one explicit opt-in request.
    /// When `atomic == true` (default), all entries are pre-validated before any mutation occurs.
    pub fn batch_register_bots(
        &self,
        ctx: &RequestContext,
        items: &[Value],
        atomic: bool,
        client_syncs_groups: bool,
    ) -> HubResult<Value> {
        if items.is_empty() {
            return Err(HubError::invalid_input(
                "bots array must contain at least 1 entry",
            ));
        }
        if items.len() > MAX_BOT_DIRECTORY_BATCH_SIZE {
            return Err(HubError::invalid_input(format!(
                "bots batch exceeds maximum size ({})",
                MAX_BOT_DIRECTORY_BATCH_SIZE
            )));
        }

        // Strict minimal-metadata scan on every item first
        for item in items {
            if !item.is_object() {
                return Err(HubError::invalid_input("Each item in bots must be a JSON object"));
            }
            crate::security::assert_directory_minimal_metadata(item)?;
        }

        // Pre-validate every item in atomic mode before any state mutation
        if atomic {
            let inner = self.inner.read().unwrap();
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
            let policy = Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id);
            let collab_mode = policy
                .map(|p| p.collaboration_mode.as_str())
                .unwrap_or("isolated_account");
            let policy_ws = policy.and_then(|p| p.workspace_id.as_deref());

            for (idx, item) in items.iter().enumerate() {
                let provider_id = item
                    .get("providerId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let bot_id = item.get("botId").and_then(|v| v.as_str()).unwrap_or("");
                let display_name = item
                    .get("displayName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let locality = item
                    .get("locality")
                    .and_then(|v| v.as_str())
                    .unwrap_or("cloud_bot");
                let exec_node_id = item
                    .get("executionNodeId")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let vis_scope = item
                    .get("visibilityScope")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let req_ws = item
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let conn_state = item.get("connectorState").and_then(|v| v.as_str());
                let req_cap = item
                    .get("executionCapability")
                    .or_else(|| item.get("channelMode"))
                    .and_then(|v| v.as_str());

                let wrap_err = |e: HubError| -> HubError {
                    HubError::with_details(
                        e.code,
                        format!("Batch item [{}] ({}): {}", idx, bot_id, e.message),
                        e.status,
                        json!({ "itemIndex": idx, "botId": bot_id }),
                    )
                };

                // P1-1: POST /bots/batch MUST NEVER enable mainSessionDirectDmAuthorized.
                if item
                    .get("mainSessionDirectDmAuthorized")
                    .and_then(|v| v.as_bool())
                    == Some(true)
                {
                    return Err(wrap_err(HubError::new(
                        "MAIN_SESSION_NOT_AUTHORIZED",
                        "mainSessionDirectDmAuthorized cannot be enabled via bot registration; use device-bound PATCH",
                        StatusCode::FORBIDDEN,
                    )));
                }

                let dn = display_name.trim();
                if dn.is_empty() || dn.len() > 120 {
                    return Err(wrap_err(HubError::invalid_input(
                        "Bot displayName must be 1-120 characters",
                    )));
                }
                if !ALLOWED_BOT_PLATFORMS.contains(&provider_id) {
                    return Err(wrap_err(HubError::invalid_input(format!(
                        "Unsupported providerId: {}",
                        provider_id
                    ))));
                }
                let bid = bot_id.trim();
                if bid.is_empty() || bid.contains("::") || bid.len() > 128 {
                    return Err(wrap_err(HubError::invalid_input("Invalid botId")));
                }
                if locality != "cloud_bot" && locality != "desktop_local_node" {
                    return Err(wrap_err(HubError::invalid_input(format!(
                        "Unsupported bot locality: {}",
                        locality
                    ))));
                }
                if locality == "desktop_local_node" {
                    let Some(nid) = exec_node_id else {
                        return Err(wrap_err(HubError::invalid_input(
                            "executionNodeId is required for desktop_local_node bots",
                        )));
                    };
                    if !is_valid_entity_id(nid) {
                        return Err(wrap_err(HubError::invalid_input("Invalid executionNodeId")));
                    }
                    if let Some(existing_node) = inner
                        .event_log
                        .execution_nodes
                        .iter()
                        .find(|n| n.tenant_id == ctx.tenant_id && n.node_id == nid)
                    {
                        if existing_node.account_id != ctx.account_id
                            || existing_node.owner_id != ctx.actor_id
                        {
                            return Err(wrap_err(HubError::forbidden(
                                "Cannot bind bot to an execution node owned by another account",
                            )));
                        }
                    }
                }
                crate::availability::normalize_connector_state(conn_state).map_err(&wrap_err)?;
                crate::availability::validate_requested_execution_capability(req_cap)
                    .map_err(&wrap_err)?;
                if let Some(av) = item.get("avatar") {
                    crate::connectors::parse_and_validate_bot_avatar(av).map_err(&wrap_err)?;
                }
                if let Some(rv) = item.get("role") {
                    if !rv.is_null() {
                        let Some(s) = rv.as_str() else {
                            return Err(wrap_err(HubError::invalid_input(
                                "role must be a string or null",
                            )));
                        };
                        assert_no_secrets(s, None).map_err(&wrap_err)?;
                    }
                }
                if let Some(gv) = item.get("groupId") {
                    if !gv.is_null() {
                        let Some(s) = gv.as_str() else {
                            return Err(wrap_err(HubError::invalid_input(
                                "groupId must be a string or null",
                            )));
                        };
                        assert_no_secrets(s, None).map_err(&wrap_err)?;
                    }
                }
                if let Some(expected_cv) = item
                    .get("expectedConfigVersion")
                    .or_else(|| item.get("baseConfigVersion"))
                    .and_then(|v| v.as_u64())
                {
                    let rk = format!(
                        "{}::{}::{}::{}",
                        self.config.hub_id, provider_id, ctx.account_id, bid
                    );
                    if let Some(existing) = inner
                        .event_log
                        .bots
                        .iter()
                        .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == rk)
                    {
                        if existing.config_version > expected_cv {
                            return Err(HubError::with_details(
                                "CONFIG_VERSION_CONFLICT",
                                format!(
                                    "Batch item [{}] ({}): stale configVersion {} cannot overwrite newer configVersion {}",
                                    idx, bid, expected_cv, existing.config_version
                                ),
                                StatusCode::CONFLICT,
                                json!({
                                    "itemIndex": idx,
                                    "routeKey": rk,
                                    "expectedConfigVersion": expected_cv,
                                    "currentConfigVersion": existing.config_version
                                }),
                            ));
                        }
                    }
                }

                match vis_scope {
                    None | Some("owner_only") => {
                        if vis_scope == Some("owner_only") && req_ws.is_some() {
                            return Err(wrap_err(HubError::new(
                                "WORKSPACE_MISMATCH",
                                "owner_only bots cannot be bound to a shared workspaceId",
                                StatusCode::FORBIDDEN,
                            )));
                        }
                    }
                    Some("shared_workspace") => {
                        let Some(active_ws) =
                            policy_ws.filter(|_| collab_mode == "shared_workspace")
                        else {
                            return Err(wrap_err(HubError::new(
                                "ISOLATED_ACCOUNT_DENIED",
                                "Account is in isolated_account mode; switch to shared_workspace before authorizing a bot for shared collaboration",
                                StatusCode::FORBIDDEN,
                            )));
                        };
                        if !Self::is_active_workspace_member_locked(
                            &inner,
                            &ctx.tenant_id,
                            active_ws,
                            &ctx.account_id,
                        ) {
                            return Err(wrap_err(HubError::new(
                                "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                                "Account is not an authorized active member of this workspace",
                                StatusCode::FORBIDDEN,
                            )));
                        }
                    }
                    Some(other) => {
                        return Err(wrap_err(HubError::invalid_input(format!(
                            "Unsupported visibilityScope: {}",
                            other
                        ))));
                    }
                }
                if let Some(rws) = req_ws {
                    if policy_ws != Some(rws) {
                        return Err(wrap_err(HubError::new(
                            "WORKSPACE_MISMATCH",
                            "Requested workspaceId does not match this account's active shared workspace",
                            StatusCode::FORBIDDEN,
                        )));
                    }
                    if !Self::is_active_workspace_member_locked(
                        &inner,
                        &ctx.tenant_id,
                        rws,
                        &ctx.account_id,
                    ) {
                        return Err(wrap_err(HubError::new(
                            "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                            "Account is not an authorized active member of this workspace",
                            StatusCode::FORBIDDEN,
                        )));
                    }
                }
            }
        }

        let mut registered: Vec<HubBotDirectoryItem> = Vec::new();
        let mut results: Vec<Value> = Vec::with_capacity(items.len());
        let mut last_cfg_seq = 0u64;
        let mut failed_count = 0usize;

        for (idx, item) in items.iter().enumerate() {
            if item
                .get("mainSessionDirectDmAuthorized")
                .and_then(|v| v.as_bool())
                == Some(true)
            {
                let err = HubError::new(
                    "MAIN_SESSION_NOT_AUTHORIZED",
                    "mainSessionDirectDmAuthorized cannot be enabled via bot registration; use device-bound PATCH",
                    StatusCode::FORBIDDEN,
                );
                if atomic {
                    return Err(err);
                }
                failed_count += 1;
                results.push(json!({
                    "index": idx,
                    "botId": item.get("botId").and_then(|v| v.as_str()).unwrap_or(""),
                    "ok": false,
                    "errorCode": err.code,
                    "errorMessage": err.message
                }));
                continue;
            }
            let caps = item.get("capabilities").and_then(|v| v.as_array()).map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            });
            let role_patch: Option<Option<&str>> = match item.get("role") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(v) => Some(v.as_str()),
            };
            let group_id_patch: Option<Option<&str>> = match item.get("groupId") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(v) => Some(v.as_str()),
            };
            let expected_cv = item
                .get("expectedConfigVersion")
                .or_else(|| item.get("baseConfigVersion"))
                .and_then(|v| v.as_u64());
            let res = self.register_bot_with_metadata(
                ctx,
                item.get("providerId")
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
                item.get("botId").and_then(|v| v.as_str()).unwrap_or(""),
                item.get("displayName")
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
                item.get("locality").and_then(|v| v.as_str()),
                item.get("executionNodeId").and_then(|v| v.as_str()),
                item.get("onlineStatus").and_then(|v| v.as_str()),
                caps,
                item.get("acceptsDelegation").and_then(|v| v.as_bool()),
                item.get("enabled").and_then(|v| v.as_bool()),
                item.get("visibilityScope").and_then(|v| v.as_str()),
                item.get("workspaceId").and_then(|v| v.as_str()),
                item.get("connectorState").and_then(|v| v.as_str()),
                item.get("executionCapability")
                    .or_else(|| item.get("channelMode"))
                    .and_then(|v| v.as_str()),
                item.get("avatar"),
                role_patch,
                group_id_patch,
                client_syncs_groups,
                expected_cv,
            );
            match res {
                Ok((bot, cfg_seq)) => {
                    last_cfg_seq = cfg_seq;
                    results.push(json!({
                        "index": idx,
                        "botId": bot.route.bot_id,
                        "routeKey": bot.route_key,
                        "ok": true,
                        "bot": bot
                    }));
                    registered.push(bot);
                }
                Err(err) => {
                    if atomic {
                        return Err(err);
                    }
                    failed_count += 1;
                    results.push(json!({
                        "index": idx,
                        "botId": item.get("botId").and_then(|v| v.as_str()).unwrap_or(""),
                        "ok": false,
                        "error": {
                            "code": err.code,
                            "message": err.message
                        }
                    }));
                }
            }
        }

        {
            let mut inner = self.inner.write().unwrap();
            Self::push_audit(
                &mut inner,
                "bot.batch_registered",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("bot"),
                None,
                Some("OK"),
            );
            let _ = self.persist_security_state(&mut inner);
        }

        Ok(json!({
            "ok": true,
            "atomic": atomic,
            "succeededCount": registered.len(),
            "failedCount": failed_count,
            "bots": registered,
            "results": results,
            "configSeq": last_cfg_seq
        }))
    }

    /// `POST /api/hub/v1/directory/bots/batch-revoke`
    /// Atomically verifies ownership of ALL `routeKeys` before revoking every bot, pruning both
    /// `exposedBotKeys` and `catalogBotKeys` on all owned nodes, cancelling active leases, and
    /// emitting strictly scoped WS broadcasts (`account_only` for private `owner_only` bots).
    pub fn batch_revoke_bot_directory_entries(
        &self,
        ctx: &RequestContext,
        route_keys: &[String],
        reason_opt: Option<&str>,
    ) -> HubResult<Value> {
        self.batch_revoke_bot_directory_entries_with_options(ctx, route_keys, reason_opt, None, false)
    }

    pub fn batch_revoke_bot_directory_entries_with_options(
        &self,
        ctx: &RequestContext,
        route_keys: &[String],
        reason_opt: Option<&str>,
        caller_node_id_opt: Option<&str>,
        is_tombstone: bool,
    ) -> HubResult<Value> {
        let mut unique_keys: Vec<String> = Vec::new();
        for raw in route_keys {
            let clean = raw.trim();
            if clean.is_empty() {
                continue;
            }
            assert_no_secrets(clean, None)?;
            if !unique_keys.iter().any(|k| k == clean) {
                unique_keys.push(clean.to_string());
            }
        }
        if unique_keys.is_empty() {
            return Err(HubError::invalid_input(
                "routeKeys must contain at least 1 non-empty routeKey",
            ));
        }
        if unique_keys.len() > MAX_BOT_DIRECTORY_BATCH_SIZE {
            return Err(HubError::invalid_input(format!(
                "routeKeys batch exceeds maximum size ({})",
                MAX_BOT_DIRECTORY_BATCH_SIZE
            )));
        }
        let reason = reason_opt
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(if is_tombstone {
                "bot_directory_batch_tombstoned"
            } else {
                "bot_directory_batch_revoked"
            });
        assert_no_secrets(reason, None)?;
        let clean_caller_node_id = caller_node_id_opt
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(cnid) = clean_caller_node_id {
            if !is_valid_entity_id(cnid) {
                return Err(HubError::invalid_input("Invalid callerNodeId / executionNodeId"));
            }
            assert_no_secrets(cnid, None)?;
        }

        // Atomic pre-validation of existence, ownership & node binding BEFORE mutating any bot
        {
            let inner = self.inner.read().unwrap();
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
            for rk in &unique_keys {
                let Some(bot) = inner
                    .event_log
                    .bots
                    .iter()
                    .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == *rk)
                else {
                    return Err(HubError::not_found(format!("Bot not found: {}", rk)));
                };
                if bot.route.account_id != ctx.account_id {
                    return Err(HubError::forbidden(format!(
                        "Cannot revoke a bot owned by another account: {}",
                        rk
                    )));
                }
                if (is_tombstone || clean_caller_node_id.is_some())
                    && bot.locality == "desktop_local_node"
                {
                    let Some(cnid) = clean_caller_node_id else {
                        return Err(HubError::new(
                            "EXECUTION_NODE_MISMATCH",
                            "Explicit tombstone of desktop_local_node bots requires callerNodeId / executionNodeId",
                            StatusCode::FORBIDDEN,
                        ));
                    };
                    if bot.execution_node_id.as_deref() != Some(cnid) {
                        return Err(HubError::new(
                            "EXECUTION_NODE_MISMATCH",
                            format!(
                                "Tombstone caller executionNodeId does not match bot's bound executionNodeId: {}",
                                rk
                            ),
                            StatusCode::FORBIDDEN,
                        ));
                    }
                }
            }
        }

        let mut revoked_bots: Vec<Value> = Vec::with_capacity(unique_keys.len());
        let mut pruned_node_set: HashSet<String> = HashSet::new();
        let mut total_group_relays = 0usize;
        let mut total_collab_runs = 0usize;
        let mut total_collab_threads = 0usize;
        let mut total_grants = 0usize;
        let mut last_cfg_seq = 0u64;

        for rk in &unique_keys {
            let res = self.revoke_bot_directory_entry_with_options(
                ctx,
                rk,
                Some(reason),
                clean_caller_node_id,
                is_tombstone,
            )?;
            if let Some(arr) = res["prunedNodeIds"].as_array() {
                for n in arr.iter().filter_map(|v| v.as_str()) {
                    pruned_node_set.insert(n.to_string());
                }
            }
            total_group_relays += res["revokedGroupRelayJobCount"].as_u64().unwrap_or(0) as usize;
            total_collab_runs += res["revokedCollabRunCount"].as_u64().unwrap_or(0) as usize;
            total_collab_threads += res["revokedCollabThreadCount"].as_u64().unwrap_or(0) as usize;
            total_grants += res["revokedGrantCount"].as_u64().unwrap_or(0) as usize;
            last_cfg_seq = res["configSeq"].as_u64().unwrap_or(last_cfg_seq);
            revoked_bots.push(res["bot"].clone());
        }

        {
            let mut inner = self.inner.write().unwrap();
            Self::push_audit(
                &mut inner,
                "bot.batch_revoked",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("bot"),
                None,
                Some("COLLAB_PERMISSION_REVOKED"),
            );
            let _ = self.persist_security_state(&mut inner);
        }

        let mut pruned_node_ids: Vec<String> = pruned_node_set.into_iter().collect();
        pruned_node_ids.sort();

        Ok(json!({
            "ok": true,
            "revokedCount": unique_keys.len(),
            "revokedRouteKeys": unique_keys,
            "bots": revoked_bots,
            "prunedNodeIds": pruned_node_ids,
            "revokedGroupRelayJobCount": total_group_relays,
            "revokedCollabRunCount": total_collab_runs,
            "revokedCollabThreadCount": total_collab_threads,
            "revokedGrantCount": total_grants,
            "dmHistoryPreserved": true,
            "credentialsIsolated": true,
            "configSeq": last_cfg_seq
        }))
    }
}
