//! Canonical camelCase JSON models matching the TypeScript Hub prototype 1:1
//! across HTTP/WS wire payloads and the 5 persisted encrypted state files.

use crate::crypto::sha256_hex;
use crate::error::{HubError, HubResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

// ---------------------------------------------------------------------------
// Core Identifiers, Routes & Handshake
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct BotRouteTuple {
    pub hub_id: String,
    pub provider_id: String,
    pub account_id: String,
    pub bot_id: String,
}

impl BotRouteTuple {
    pub fn route_key(&self) -> String {
        format!(
            "{}::{}::{}::{}",
            self.hub_id, self.provider_id, self.account_id, self.bot_id
        )
    }
}

/// Server-internal Bot author quadruple used exclusively by trusted Hub components
/// (connector runs, controlled delegations, autonomous friend DMs). Never accepted
/// from external HTTP/WS client payloads.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InternalBotAuthor {
    pub author_id: String,
    pub author_display_name: String,
    pub author_route: BotRouteTuple,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubHandshakeInfo {
    pub hub_id: String,
    pub hub_version: String,
    pub protocol_version: String,
    pub supported_protocol_versions: Vec<String>,
    pub min_client_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommended_client_version: Option<String>,
    pub read_only_degraded_supported: bool,
    pub capabilities: Vec<String>,
    pub supported_transports: Vec<String>,
    pub ws_path: String,
    pub server_time_ms: i64,
    #[serde(default)]
    pub public_origin: Option<String>,
}

// ---------------------------------------------------------------------------
// Users & Auth (`users-state.json`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubUserRecord {
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub tenant_id: String,
    pub account_id: String,
    pub role: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub email_verified: bool,
    #[serde(default)]
    pub must_change_password: bool,
    #[serde(default = "active_status")]
    pub status: String,
    #[serde(default)]
    pub password_hash: Option<String>,
    #[serde(default)]
    pub password_updated_at_ms: Option<i64>,
    #[serde(default)]
    pub disabled_at_ms: Option<i64>,
    #[serde(default)]
    pub disabled_by: Option<String>,
    #[serde(default = "initial_version")]
    pub token_version: u64,
    pub disabled: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_login_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubUserView {
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub tenant_id: String,
    pub account_id: String,
    pub role: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub email_verified: bool,
    #[serde(default)]
    pub must_change_password: bool,
    #[serde(default = "active_status")]
    pub status: String,
    pub disabled: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_login_at_ms: Option<i64>,
}

impl From<&HubUserRecord> for HubUserView {
    fn from(r: &HubUserRecord) -> Self {
        Self {
            user_id: r.user_id.clone(),
            username: r.username.clone(),
            display_name: r.display_name.clone(),
            tenant_id: r.tenant_id.clone(),
            account_id: r.account_id.clone(),
            role: r.role.clone(),
            email: r.email.clone(),
            email_verified: r.email_verified,
            status: r.status.clone(),
            must_change_password: r.must_change_password,
            disabled: r.disabled,
            created_at_ms: r.created_at_ms,
            updated_at_ms: r.updated_at_ms,
            last_login_at_ms: r.last_login_at_ms,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedNonceEntry {
    pub key: String,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthIdentityRecord {
    pub identity_id: String,
    pub tenant_id: String,
    pub user_id: String,
    pub provider: String,
    pub provider_subject: String,
    pub email: String,
    #[serde(default)]
    pub email_verified: bool,
    pub linked_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedOAuthFlow {
    pub state_hash: String,
    pub browser_binding_hash: String,
    pub tenant_id: String,
    pub provider: String,
    pub pkce_verifier: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce_hash: Option<String>,
    pub hub_callback_uri: String,
    pub client_redirect_uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub return_to: Option<String>,
    pub client_kind: String,
    pub purpose: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_token_version: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_pkce_challenge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_state: Option<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedOAuthExchangeCode {
    pub code_hash: String,
    pub tenant_id: String,
    pub user_id: String,
    pub user_token_version: u64,
    pub provider: String,
    pub client_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_pkce_challenge: Option<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedOAuthLinkTicket {
    pub ticket_hash: String,
    pub tenant_id: String,
    pub user_id: String,
    pub device_id: String,
    pub user_token_version: u64,
    pub provider: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserAuthStateSnapshot {
    #[serde(default)]
    pub invites: Vec<InviteRecord>,
    #[serde(default)]
    pub bootstrap: Option<BootstrapChallengeRecord>,
    #[serde(default)]
    pub registration_policy: RegistrationPolicy,
    #[serde(default)]
    pub oauth_identities: Vec<OAuthIdentityRecord>,

    pub schema_version: u32,
    #[serde(default)]
    pub users: Vec<HubUserRecord>,
    #[serde(default)]
    pub seen_nonces: Vec<PersistedNonceEntry>,
}

impl Default for UserAuthStateSnapshot {
    fn default() -> Self {
        Self {
            schema_version: 2,
            invites: vec![],
            bootstrap: None,
            registration_policy: RegistrationPolicy::default(),
            oauth_identities: Vec::new(),
            users: Vec::new(),
            seen_nonces: Vec::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// Security State (`security-state.json`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplayWindowState {
    pub highest_seq: u64,
    pub window_bitmap_hex: String,
}

impl Default for ReplayWindowState {
    fn default() -> Self {
        Self {
            highest_seq: 0,
            window_bitmap_hex: "0".to_string(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CookieRefreshMode {
    #[default]
    Disabled,
    Drain,
    Enabled,
}

impl CookieRefreshMode {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "disabled" => Ok(Self::Disabled),
            "drain" => Ok(Self::Drain),
            "enabled" => Ok(Self::Enabled),
            other => Err(format!(
                "Unsupported BOTARK_HUB_COOKIE_REFRESH_MODE '{}' (expected disabled | drain | enabled)",
                other
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::Drain => "drain",
            Self::Enabled => "enabled",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RefreshTransport {
    #[default]
    Json,
    Cookie,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceGrantRecord {
    #[serde(default)]
    pub user_token_version: u64,
    #[serde(default)]
    pub auth_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reauth_at_ms: Option<i64>,

    pub device_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub owner_id: String,
    pub device_name: String,
    pub platform: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_peer_id: Option<String>,
    pub device_key_fingerprint: String,
    pub access_token_hash: String,
    pub access_expires_at_ms: i64,
    pub refresh_token_hash: String,
    pub refresh_expires_at_ms: i64,
    #[serde(default)]
    pub used_refresh_token_hashes: Vec<String>,
    pub signing_key_base64_url: String,
    #[serde(default)]
    pub replay_window: ReplayWindowState,
    pub session_id: String,
    #[serde(default)]
    pub scopes: Vec<String>,
    pub created_at_ms: i64,
    pub last_seen_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_by: Option<String>,
    #[serde(default)]
    pub refresh_transport: RefreshTransport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub csrf_binding_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cookie_origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceGrantView {
    pub device_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub owner_id: String,
    pub device_name: String,
    pub platform: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_peer_id: Option<String>,
    pub device_key_fingerprint: String,
    pub session_id: String,
    pub access_expires_at_ms: i64,
    pub refresh_expires_at_ms: i64,
    pub scopes: Vec<String>,
    pub created_at_ms: i64,
    pub last_seen_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_by: Option<String>,
}

impl From<&DeviceGrantRecord> for DeviceGrantView {
    fn from(r: &DeviceGrantRecord) -> Self {
        Self {
            device_id: r.device_id.clone(),
            tenant_id: r.tenant_id.clone(),
            account_id: r.account_id.clone(),
            owner_id: r.owner_id.clone(),
            device_name: r.device_name.clone(),
            platform: r.platform.clone(),
            bound_peer_id: r.bound_peer_id.clone(),
            device_key_fingerprint: r.device_key_fingerprint.clone(),
            session_id: r.session_id.clone(),
            access_expires_at_ms: r.access_expires_at_ms,
            refresh_expires_at_ms: r.refresh_expires_at_ms,
            scopes: r.scopes.clone(),
            created_at_ms: r.created_at_ms,
            last_seen_at_ms: r.last_seen_at_ms,
            revoked_at_ms: r.revoked_at_ms,
            archived_at_ms: r.archived_at_ms,
            archived_by: r.archived_by.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedDeviceListItem {
    #[serde(flatten)]
    pub device: DeviceGrantView,
    pub is_current: bool,
    pub status: String,
    pub token_status: String,
    pub has_active_ws: bool,
    pub online: bool,
    pub archived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ManagedDeviceStatusCounts {
    pub all: usize,
    pub current: usize,
    pub online: usize,
    pub offline: usize,
    pub revoked: usize,
    pub archived: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortLivedSessionCredential {
    pub session_token_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub principal_id: String,
    pub device_id: String,
    pub device_key_fingerprint: String,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedDeviceCredentials {
    pub device: DeviceGrantView,
    pub access_token: String,
    pub refresh_token: String,
    pub signing_key_base64_url: String,
    pub credential: ShortLivedSessionCredential,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedSyncEnvelope {
    pub envelope_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub device_id: String,
    pub device_key_fingerprint: String,
    pub session_id: String,
    pub nonce: String,
    pub client_seq: u64,
    pub sent_at_ms: i64,
    pub resource_type: String,
    pub resource_id: String,
    pub action: String,
    pub payload_hash: String,
    pub hmac_signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundCursorPayload {
    pub v: u32,
    pub tenant_id: String,
    pub actor_id: String,
    pub device_id: String,
    pub scope: String,
    pub visible_pos: usize,
    pub internal_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedPairingChallenge {
    #[serde(default)]
    pub user_token_version: u64,
    pub challenge_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub owner_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_peer_id: Option<String>,
    pub token_hash: String,
    pub allowed_scopes: Vec<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingChallengeView {
    pub challenge_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub owner_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_peer_id: Option<String>,
    pub pairing_token: String,
    pub expires_at_ms: i64,
    pub allowed_scopes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedWsTicket {
    pub ticket_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub owner_id: String,
    pub device_id: String,
    pub token_hash: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsTicketView {
    pub ticket_id: String,
    pub ticket: String,
    pub device_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub expires_at_ms: i64,
    pub ws_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourcePermissionGrant {
    pub grant_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub owner_id: String,
    pub conversation_id: String,
    pub participant_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    pub resource_kind: String,
    pub resource_id: String,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedIdempotencyEntry {
    pub key: String,
    pub payload_hash: String,
    pub event_id: String,
    pub response: Value,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityAuditEntry {
    #[serde(default)]
    pub target_user_id: Option<String>,

    pub audit_id: String,
    pub at_ms: i64,
    pub action: String,
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_id: Option<String>,
    pub reason_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedDelegationApproval {
    pub approval_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub requested_by_actor_id: String,
    pub source_conversation_id: String,
    pub target_route_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_route_key: Option<String>,
    pub instruction_hash: String,
    pub reasons: Vec<String>,
    pub status: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_by_actor_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityStateSnapshot {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replay_split: bool,
    /// Counts management revocations. An older copy of this file is recognised by it.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub manage_fence: u64,
    pub schema_version: u32,
    pub cursor_secret_base64_url: String,
    #[serde(default)]
    pub devices: Vec<DeviceGrantRecord>,
    #[serde(default)]
    pub pairing_challenges: Vec<PersistedPairingChallenge>,
    #[serde(default)]
    pub ws_tickets: Vec<PersistedWsTicket>,
    #[serde(default)]
    pub resource_grants: Vec<ResourcePermissionGrant>,
    #[serde(default)]
    pub idempotency: Vec<PersistedIdempotencyEntry>,
    #[serde(default)]
    pub seen_nonces: Vec<PersistedNonceEntry>,
    #[serde(default)]
    pub audit_log: Vec<SecurityAuditEntry>,
    #[serde(default)]
    pub delegation_approvals: Vec<PersistedDelegationApproval>,
    #[serde(default)]
    pub oauth_flows: Vec<PersistedOAuthFlow>,
    #[serde(default)]
    pub oauth_exchange_codes: Vec<PersistedOAuthExchangeCode>,
    #[serde(default)]
    pub oauth_link_tickets: Vec<PersistedOAuthLinkTicket>,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

impl SecurityStateSnapshot {
    pub fn new_with_secret(secret_b64url: String) -> Self {
        Self {
            schema_version: 1,
            replay_split: false,
            manage_fence: 0,
            cursor_secret_base64_url: secret_b64url,
            devices: Vec::new(),
            pairing_challenges: Vec::new(),
            ws_tickets: Vec::new(),
            resource_grants: Vec::new(),
            idempotency: Vec::new(),
            seen_nonces: Vec::new(),
            audit_log: Vec::new(),
            delegation_approvals: Vec::new(),
            oauth_flows: Vec::new(),
            oauth_exchange_codes: Vec::new(),
            oauth_link_tickets: Vec::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// Content Slots (`content-slots.json`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentSlotsSnapshot {
    pub schema_version: u32,
    #[serde(default)]
    pub slots: HashMap<String, String>,
}

impl Default for ContentSlotsSnapshot {
    fn default() -> Self {
        Self {
            schema_version: 1,
            slots: HashMap::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// Event Log, Conversations, Messages, Directory & Delegations (`event-log.json`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubParticipant {
    pub participant_id: String,
    pub kind: String,
    pub role: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_alias: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<BotRouteTuple>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted: Option<bool>,
    pub joined_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubConversation {
    pub tenant_id: String,
    pub account_id: String,
    pub conversation_id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<String>,
    pub title: String,
    #[serde(default)]
    pub title_customized: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_bot_route: Option<BotRouteTuple>,
    #[serde(default)]
    pub direct_dm_canonical: bool,
    #[serde(default)]
    pub config_version: u64,
    pub created_by: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub latest_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_turns: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinator_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_relay_hops: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_revisits_per_member: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_relay_return: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_message_id: Option<String>,
    #[serde(default)]
    pub participants: Vec<HubParticipant>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum MessageVisibility {
    #[serde(rename = "all")]
    All,
    #[serde(rename = "restricted")]
    Restricted {
        #[serde(rename = "allowedParticipantIds")]
        allowed_participant_ids: Vec<String>,
    },
}

impl Default for MessageVisibility {
    fn default() -> Self {
        Self::All
    }
}

impl MessageVisibility {
    pub fn can_see(&self, actor_id: &str) -> bool {
        match self {
            MessageVisibility::All => true,
            MessageVisibility::Restricted {
                allowed_participant_ids,
            } => allowed_participant_ids.iter().any(|id| id == actor_id),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRevisionMeta {
    pub version: u32,
    pub content_slot_id: String,
    pub edited_by: String,
    pub edited_at_ms: i64,
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRevision {
    pub version: u32,
    pub text: String,
    pub edited_by: String,
    pub edited_at_ms: i64,
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAuditMeta {
    pub created_event_id: String,
    pub created_by: String,
    pub created_device_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    pub last_event_id: String,
    pub content_sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_audit_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalTaskLink {
    pub provider: String,
    pub external_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessageTextQuoteSelector {
    pub version: u32,
    pub exact: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    pub start: usize,
    pub end: usize,
    #[serde(default)]
    pub occurrence_index: Option<usize>,
    #[serde(default)]
    pub source_version: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessageReference {
    #[serde(default, deserialize_with = "deserialize_quote")]
    pub selection: Option<MessageTextQuoteSelector>,
    pub selection_status: Option<String>,
    pub resolved_selection: Option<MessageTextQuoteSelector>,
    pub source_hub_id: String,
    pub source_conversation_id: String,
    pub source_message_id: String,
    #[serde(default)]
    pub source_attachment_ids: Vec<String>,
}

// Round-trip a redaction through encrypted storage without retaining a selector.
fn deserialize_quote<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<MessageTextQuoteSelector>, D::Error> {
    let value = Value::deserialize(d)?;
    if value.is_null() || value == json!({"exact": null, "prefix": null, "suffix": null}) {
        return Ok(None);
    }
    serde_json::from_value(value).map(Some).map_err(serde::de::Error::custom)
}

impl Serialize for MessageReference {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("sourceHubId", &self.source_hub_id)?;
        map.serialize_entry("sourceConversationId", &self.source_conversation_id)?;
        map.serialize_entry("sourceMessageId", &self.source_message_id)?;
        if !self.source_attachment_ids.is_empty() {
            map.serialize_entry("sourceAttachmentIds", &self.source_attachment_ids)?;
        }
        if let Some(q) = &self.selection {
            map.serialize_entry("selection", q)?;
        } else if self.selection_status.is_some() {
            map.serialize_entry("selection", &json!({"exact": null, "prefix": null, "suffix": null}))?;
        }
        if let Some(status) = &self.selection_status {
            map.serialize_entry("selectionStatus", status)?;
            map.serialize_entry("resolvedSelection", &self.resolved_selection)?;
        }
        map.end()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedReferenceAttachment {
    pub attachment_id: String,
    pub name: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sniffed_mime_type: Option<String>,
    pub size_bytes: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub status: String,
    pub fetch_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedMessageReferencePreview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_selection: Option<MessageTextQuoteSelector>,
    pub hub_id: String,
    pub conversation_id: String,
    pub conversation_title: String,
    pub conversation_kind: String,
    pub message_id: String,
    pub seq: u64,
    pub author_id: String,
    pub author_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_display_name: Option<String>,
    pub created_at_ms: i64,
    pub text_preview: String,
    pub has_more_text: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permalink: Option<String>,
    pub attachments: Vec<ResolvedReferenceAttachment>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ResolvedMessageReferenceItem {
    Resolved {
        #[serde(rename = "ref")]
        reference: MessageReference,
        #[serde(rename = "reasonCode")]
        reason_code: String,
        preview: ResolvedMessageReferencePreview,
    },
    Deleted {
        #[serde(rename = "ref")]
        reference: MessageReference,
        #[serde(rename = "reasonCode")]
        reason_code: String,
        #[serde(rename = "deletedAtMs")]
        deleted_at_ms: Option<i64>,
        #[serde(rename = "textPreview")]
        text_preview: Option<String>,
        attachments: Vec<ResolvedReferenceAttachment>,
    },
    Unavailable {
        #[serde(rename = "ref")]
        reference: MessageReference,
        #[serde(rename = "reasonCode")]
        reason_code: String,
    },
    CrossHub {
        #[serde(rename = "ref")]
        reference: MessageReference,
        #[serde(rename = "reasonCode")]
        reason_code: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageContextWindow {
    pub before_requested: usize,
    pub after_requested: usize,
    pub first_seq: Option<u64>,
    pub last_seq: Option<u64>,
    pub has_before: bool,
    pub has_after: bool,
    pub before_cursor: Option<String>,
    pub after_cursor: Option<String>,
    pub latest_visible_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageContextResponse {
    pub ok: bool,
    pub hub_id: String,
    pub conversation_id: String,
    pub conversation_title: String,
    pub conversation_kind: String,
    pub target_message_id: String,
    pub target_seq: u64,
    pub target_deleted: bool,
    pub messages: Vec<HubMessage>,
    pub window: MessageContextWindow,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMessagesPagination {
    pub limit: usize,
    pub first_seq: Option<u64>,
    pub last_seq: Option<u64>,
    pub has_before: bool,
    pub has_after: bool,
    pub before_cursor: Option<String>,
    pub after_cursor: Option<String>,
    pub latest_visible_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMessagesPageResponse {
    pub ok: bool,
    pub hub_id: String,
    pub conversation_id: String,
    pub messages: Vec<HubMessage>,
    pub pagination: ConversationMessagesPagination,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubMessageRecord {
    pub tenant_id: String,
    pub message_id: String,
    pub conversation_id: String,
    pub seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,
    pub author_id: String,
    pub author_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_route: Option<BotRouteTuple>,
    pub author_device_id: String,
    pub current_content_slot_id: String,
    pub version: u32,
    pub status: String,
    #[serde(default)]
    pub visibility: MessageVisibility,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_by: Option<String>,
    #[serde(default)]
    pub revisions: Vec<MessageRevisionMeta>,
    pub audit: MessageAuditMeta,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_ref: Option<ExternalTaskLink>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<HubAttachmentSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub references: Vec<MessageReference>,
    /// Set when the message asked the Hub for a consultation (RHEA-885), as a hash of the choice.
    /// Saved with the message, never shown to clients, and kept after the card is deleted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consult_intent: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubMessage {
    pub tenant_id: String,
    pub message_id: String,
    pub conversation_id: String,
    pub seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,
    pub author_id: String,
    pub author_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_route: Option<BotRouteTuple>,
    pub author_device_id: String,
    pub text: String,
    pub version: u32,
    pub status: String,
    pub visibility: MessageVisibility,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_by: Option<String>,
    pub revisions: Vec<MessageRevision>,
    pub audit: MessageAuditMeta,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_ref: Option<ExternalTaskLink>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<HubAttachmentSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub references: Vec<MessageReference>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceOriginMetadata {
    pub source_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    pub access_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
    pub trust_boundary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedNodeWorkspace {
    pub workspace_id: String,
    pub label: String,
    pub root_display_hint: String,
    pub access_mode: String,
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    #[serde(default)]
    pub bound_conversation_ids: Vec<String>,
    pub authorized_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HubAttachmentSummary {
    pub attachment_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub conversation_id: String,
    pub parent_message_id: String,
    pub name: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sniffed_mime_type: Option<String>,
    pub size_bytes: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<WorkspaceOriginMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub produced_by_route_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collab_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collab_thread_id: Option<String>,
    pub created_at_ms: i64,
    pub created_by: String,
}

/// What is left to erase after a deletion. Saved together with the deletion itself, so that an
/// interrupted deletion is continued by a retry, by the next deletion or by the next start.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDelete {
    pub tenant_id: String,
    /// The message. For everything of a consultation this is its card, also when it came in late.
    pub id: String,
    pub slot_ids: Vec<String>,
    pub attachment_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubAttachmentRecord {
    pub attachment_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub conversation_id: String,
    pub parent_message_id: String,
    pub name: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sniffed_mime_type: Option<String>,
    pub size_bytes: usize,
    pub content_slot_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<WorkspaceOriginMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub produced_by_route_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collab_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collab_thread_id: Option<String>,
    pub created_at_ms: i64,
    pub created_by: String,
}

impl From<&HubAttachmentRecord> for HubAttachmentSummary {
    fn from(r: &HubAttachmentRecord) -> Self {
        Self {
            attachment_id: r.attachment_id.clone(),
            tenant_id: r.tenant_id.clone(),
            account_id: r.account_id.clone(),
            conversation_id: r.conversation_id.clone(),
            parent_message_id: r.parent_message_id.clone(),
            name: r.name.clone(),
            mime_type: r.mime_type.clone(),
            sniffed_mime_type: r.sniffed_mime_type.clone(),
            size_bytes: r.size_bytes,
            sha256: r.sha256.clone(),
            width: r.width,
            height: r.height,
            status: r.status.clone(),
            origin: r.origin.clone(),
            artifact_id: r.artifact_id.clone(),
            produced_by_route_key: r.produced_by_route_key.clone(),
            collab_run_id: r.collab_run_id.clone(),
            collab_thread_id: r.collab_thread_id.clone(),
            created_at_ms: r.created_at_ms,
            created_by: r.created_by.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubAttachmentView {
    pub attachment_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub conversation_id: String,
    pub parent_message_id: String,
    pub name: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sniffed_mime_type: Option<String>,
    pub size_bytes: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<WorkspaceOriginMetadata>,
    pub data: String,
    pub created_at_ms: i64,
    pub created_by: String,
}

#[derive(Debug, Clone)]
pub struct ConnectorAttachmentInput {
    pub attachment_id: String,
    pub name: String,
    pub mime_type: String,
    pub data_base64: String,
    pub size_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalWorkspaceEntry {
    pub workspace_id: String,
    pub label: String,
    pub root_display_hint: String,
    pub node_id: String,
    pub node_display_name: String,
    pub node_platform: String,
    pub node_online: bool,
    pub node_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_offline_reason: Option<String>,
    pub access_mode: String,
    pub allowed_tools: Vec<String>,
    pub authorized_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
    pub origin: WorkspaceOriginMetadata,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceEntry {
    pub workspace_id: String,
    pub label: String,
    pub source_kind: String,
    pub trust_boundary: String,
    pub access_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_count: Option<usize>,
    pub origin: WorkspaceOriginMetadata,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationWorkspacesView {
    pub conversation_id: String,
    pub hub_id: String,
    pub local_workspaces: Vec<LocalWorkspaceEntry>,
    pub remote_workspaces: Vec<RemoteWorkspaceEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceOpAuthorizationResult {
    pub authorized: bool,
    pub workspace_id: String,
    pub conversation_id: String,
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
    pub origin: WorkspaceOriginMetadata,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubEvent {
    pub event_id: String,
    pub tenant_id: String,
    pub log_seq: u64,
    pub conversation_id: String,
    pub conversation_seq: u64,
    #[serde(rename = "type")]
    pub event_type: String,
    pub actor_id: String,
    pub device_id: String,
    pub occurred_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub visibility: MessageVisibility,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_slot_id: Option<String>,
    #[serde(default)]
    pub payload: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedHubEvent {
    pub event_id: String,
    pub conversation_id: String,
    pub visible_seq: usize,
    #[serde(rename = "type")]
    pub event_type: String,
    pub actor_id: String,
    pub occurred_at_ms: i64,
    pub payload: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCursorState {
    pub tenant_id: String,
    pub device_id: String,
    pub participant_id: String,
    pub conversation_id: String,
    pub last_acked_seq: u64,
    pub last_read_seq: u64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationReadWatermark {
    pub conversation_id: String,
    pub principal_id: String,
    pub last_read_seq: u64,
    pub last_delivered_seq: u64,
    pub unread_count: u64,
    pub unread_mention_count: u64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LightweightConversationPreview {
    pub conversation_id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<String>,
    pub title: String,
    #[serde(default)]
    pub title_customized: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_bot_route: Option<BotRouteTuple>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_turns: Option<u32>,
    #[serde(default)]
    pub config_version: u64,
    pub last_visible_seq: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_message_preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_message_author: Option<String>,
    pub last_activity_at_ms: i64,
    pub unread_count: u64,
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSnapshot {
    pub conversation: HubConversation,
    pub resume_cursor: String,
    pub messages: Vec<HubMessage>,
    pub watermark: ConversationReadWatermark,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_state: Option<crate::relay_caps::RoomRelayPublicView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSyncPullResult {
    pub conversation_id: String,
    pub opaque_cursor: String,
    pub requires_snapshot: bool,
    pub has_more: bool,
    pub events: Vec<ProjectedHubEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalSyncPullResult {
    pub opaque_cursor: String,
    pub requires_snapshot: bool,
    pub has_more: bool,
    pub events: Vec<ProjectedHubEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubAccountCollaborationPolicy {
    pub hub_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub account_alias: String,
    pub provider_id: String,
    pub collaboration_mode: String,
    pub workspace_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub revision: String,
    #[serde(default)]
    pub denied: Vec<String>,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub updated_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountCollaborationImpact {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_revision: Option<String>,
    pub next_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_workspace_id: Option<String>,
    pub next_revision: String,
    pub revoked_group_conversation_ids: Vec<String>,
    pub revoked_delegation_ids: Vec<String>,
    pub revoked_grant_ids: Vec<String>,
    pub closed_stream_count: usize,
    pub dm_history_migrated: bool,
    pub credentials_isolated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct BotAvatarConfig {
    pub kind: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotGroupRecord {
    pub group_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub name: String,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub bot_route_keys: Vec<String>,
    /// Chosen by the client that created the group, so that it can safely repeat the request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creation_key: Option<String>,
    #[serde(default)]
    pub config_version: u64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSyncEventRecord {
    pub event_id: String,
    pub config_seq: u64,
    pub tenant_id: String,
    pub owner_account_id: String,
    /// Audience visibility: `"account_only"`, `"collaborators"`, or `"conversation_participants"`.
    pub audience_scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    pub domain: String,
    pub event_type: String,
    pub entity_key: String,
    pub entity_version: u64,
    pub actor_id: String,
    pub source_device_id: String,
    pub occurred_at_ms: i64,
    /// Strict allowlisted non-secret payload for the owner account (or conversation participants).
    #[serde(default)]
    pub payload: serde_json::Map<String, Value>,
    /// Optional stripped payload for cross-account collaborators (no private config fields).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collaborator_payload: Option<serde_json::Map<String, Value>>,
    /// Pre-deletion active participant actor IDs snapshot for offline catch-up after `DELETE /conversations/{id}`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_actor_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSyncPullResult {
    pub latest_config_seq: u64,
    pub min_retained_config_seq: u64,
    pub requires_full_refresh: bool,
    pub has_more: bool,
    pub events: Vec<ProjectedHubEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBotDirectoryItem {
    pub route: BotRouteTuple,
    pub route_key: String,
    pub tenant_id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<BotAvatarConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(default)]
    pub config_version: u64,
    pub account_alias: String,
    pub provider_id: String,
    pub collaboration_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub locality: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_locality: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visibility_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connector_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_capability: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct_dm_capability: Option<String>,
    #[serde(default)]
    pub main_session_direct_dm_authorized: bool,
    #[serde(default)]
    pub main_session_auth_version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolated_fresh_session_supported: Option<bool>,
    pub online_status: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    pub accepts_delegation: bool,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tombstoned_at_ms: Option<i64>,
    pub disambiguation_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RelayBotMediaOverride {
    #[serde(default)]
    pub supports_inbound_attachments: bool,
    #[serde(default)]
    pub allowed_inbound_mimes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_inbound_bytes_per_file: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_inbound_files_per_run: Option<usize>,
    #[serde(default)]
    pub supports_outbound_artifacts: bool,
    #[serde(default)]
    pub allowed_outbound_mimes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_outbound_bytes_per_file: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_outbound_artifacts_per_run: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RelayMediaCapabilities {
    #[serde(default = "default_relay_media_cap_version")]
    pub version: u32,
    #[serde(default)]
    pub supports_inbound_attachments: bool,
    #[serde(default)]
    pub allowed_inbound_mimes: Vec<String>,
    #[serde(default)]
    pub max_inbound_bytes_per_file: usize,
    #[serde(default)]
    pub max_inbound_files_per_run: usize,
    #[serde(default)]
    pub supports_outbound_artifacts: bool,
    #[serde(default)]
    pub allowed_outbound_mimes: Vec<String>,
    #[serde(default)]
    pub max_outbound_bytes_per_file: usize,
    #[serde(default)]
    pub max_outbound_artifacts_per_run: usize,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub per_bot_overrides: HashMap<String, RelayBotMediaOverride>,
}

fn default_relay_media_cap_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubExecutionNodeStatus {
    #[serde(default)]
    pub device_id: String,
    pub hub_id: String,
    pub tenant_id: String,
    pub node_id: String,
    pub account_id: String,
    pub owner_id: String,
    pub display_name: String,
    pub platform: String,
    pub status: String,
    #[serde(default)]
    pub exposed_bot_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub direct_dm_bot_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub main_session_direct_dm_bot_keys: Vec<String>,
    #[serde(default)]
    pub catalog_bot_keys: Vec<String>,
    pub last_heartbeat_at_ms: i64,
    /// Volatile renewals are checkpointed only on the next business write.
    #[serde(skip)]
    pub(crate) live_heartbeat: std::sync::Arc<std::sync::atomic::AtomicI64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offline_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authorized_workspaces: Vec<AuthorizedNodeWorkspace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_media_capabilities: Option<RelayMediaCapabilities>,
}

// Piggyback the latest observed heartbeat on an existing event-log write.
// Stream one node at a time without allocating another event-log snapshot.
fn serialize_execution_nodes<S: serde::Serializer>(
    nodes: &[HubExecutionNodeStatus],
    serializer: S,
) -> Result<S::Ok, S::Error> {
    use serde::ser::SerializeSeq;
    let mut seq = serializer.serialize_seq(Some(nodes.len()))?;
    for node in nodes {
        let heartbeat = node.heartbeat_ms();
        if heartbeat == node.last_heartbeat_at_ms {
            seq.serialize_element(node)?;
        } else {
            let mut view = node.clone();
            view.last_heartbeat_at_ms = heartbeat;
            seq.serialize_element(&view)?;
        }
    }
    seq.end()
}

impl HubExecutionNodeStatus {
    pub fn heartbeat_ms(&self) -> i64 {
        self.last_heartbeat_at_ms.max(
            self.live_heartbeat
                .load(std::sync::atomic::Ordering::Relaxed),
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBotRouteReceipt {
    pub route: BotRouteTuple,
    pub route_key: String,
    pub display_name: String,
    pub account_alias: String,
    pub provider_id: String,
    pub locality: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_locality: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_display_name: Option<String>,
    pub delivery_status: String,
    pub queueable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_purpose: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_kind: Option<RelaySessionKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offline_queue_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queueable_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_platform_collab_capability: Option<Value>,
}

/// Explicit session kind for pull-only Local Relay jobs and cursors (`RHEA-918` / `RHEA-923`).
/// Missing field in legacy `event-log.json` defaults to `Named` semantics.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RelaySessionKind {
    Named,
    Main,
}

impl RelaySessionKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Named => "named",
            Self::Main => "main",
        }
    }
}

/// Orthogonal purpose classification for pull-only Local Relay jobs (`RHEA-767` / `RHEA-769` P1-2).
/// Prevents autonomous background collaboration / MCP / delegation from piggybacking on Direct DM relay.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RelayJobPurpose {
    DirectDm,
    GroupChatRelay,
    AutoFriendCollab,
}

impl Default for RelayJobPurpose {
    fn default() -> Self {
        Self::GroupChatRelay
    }
}

impl RelayJobPurpose {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::DirectDm => "direct_dm",
            Self::GroupChatRelay => "group_chat_relay",
            Self::AutoFriendCollab => "auto_friend_collab",
        }
    }
}

/// Hard ceiling (15 minutes) for explicit user-confirmed cancellable offline queuing (`RHEA-769` P0-3).
pub const MAX_OFFLINE_QUEUE_TTL_MS: i64 = 900_000;
pub const DEFAULT_OFFLINE_QUEUE_TTL_MS: i64 = 900_000;

/// Explicit offline queue policy for Local Relay dispatch / DM sends (`RHEA-769` P0-3).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OfflineQueuePolicy {
    FailClosed,
    QueueCancellable,
}

impl Default for OfflineQueuePolicy {
    fn default() -> Self {
        Self::FailClosed
    }
}

impl OfflineQueuePolicy {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::FailClosed => "fail_closed",
            Self::QueueCancellable => "queue_cancellable",
        }
    }

    pub fn parse(raw: Option<&str>) -> crate::error::HubResult<Self> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("fail_closed") => Ok(Self::FailClosed),
            Some("queue_cancellable") => Ok(Self::QueueCancellable),
            Some(other) => Err(crate::error::HubError::invalid_input(format!(
                "Unsupported offlineQueuePolicy: {} (expected fail_closed or queue_cancellable)",
                other
            ))),
        }
    }
}

fn default_true_bool() -> bool {
    true
}

/// Hybrid group-chat & Direct DM pull-only Local Relay job state machine (`RHEA-745` / `RHEA-750` / `RHEA-769`).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GroupRelayJobState {
    Queued,
    QueuedOffline,
    Claimed,
    Running,
    WaitingApproval,
    Completed,
    RevokedCancelled,
    Cancelled,
    NodeOffline,
    Failed,
    Timeout,
}

impl GroupRelayJobState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::QueuedOffline => "queued_offline",
            Self::Claimed => "claimed",
            Self::Running => "running",
            Self::WaitingApproval => "waiting_approval",
            Self::Completed => "completed",
            Self::RevokedCancelled => "revoked_cancelled",
            Self::Cancelled => "cancelled",
            Self::NodeOffline => "node_offline",
            Self::Failed => "failed",
            Self::Timeout => "timeout",
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Completed
                | Self::RevokedCancelled
                | Self::Cancelled
                | Self::NodeOffline
                | Self::Failed
                | Self::Timeout
        )
    }

    pub fn is_active(&self) -> bool {
        !self.is_terminal()
    }
}

/// Persisted hybrid group-chat & Direct DM Local Relay job (`RHEA-745` / `RHEA-750` / `RHEA-769`).
/// Pull-only: desktop execution node claims via `POST /api/hub/v1/nodes/{node}/collab-jobs/claim`
/// with explicit `jobPurpose`, `isolatedSessionMode = "fresh_session"`, and
/// `includesFullHistory = false`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupRelayJobRecord {
    /// Written only by older Hubs, which continued a direct DM turn by themselves. Such a job is
    /// never executed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation_of_job_id: Option<String>,
    pub job_id: String,
    pub tenant_id: String,
    pub conversation_id: String,
    #[serde(default)]
    pub job_purpose: RelayJobPurpose,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_kind: Option<RelaySessionKind>,
    #[serde(default = "default_true_bool")]
    pub initiated_by_human: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offline_queue_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_message_id: Option<String>,
    pub source_actor_id: String,
    pub source_account_id: String,
    pub source_device_id: String,
    pub target_route: BotRouteTuple,
    pub target_route_key: String,
    pub target_display_name: String,
    pub target_account_alias: String,
    pub execution_node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_display_name: Option<String>,
    pub isolated_session_mode: String,
    pub includes_full_history: bool,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authorized_excerpts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prefix: Option<String>,
    pub dedup_key: String,
    pub state: GroupRelayJobState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_binding: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_expires_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claimed_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claimed_device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claimed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_approval_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_state: Option<GroupRelayJobState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancellation_outcome: Option<String>,
    pub timeout_ms: u64,
    pub deadline_at_ms: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
}

impl GroupRelayJobRecord {
    pub fn is_main_session(&self) -> bool {
        self.session_kind == Some(RelaySessionKind::Main)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubDelegationProvenance {
    pub hub_id: String,
    pub provider_id: String,
    pub account_id: String,
    pub bot_id: String,
    pub account_alias: String,
    pub display_name: String,
    pub impersonation_forbidden: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubDelegationRecord {
    pub delegation_id: String,
    pub tenant_id: String,
    pub hub_id: String,
    pub source_conversation_id: String,
    pub delegation_conversation_id: String,
    pub caller_account_id: String,
    pub caller_actor_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_route: Option<BotRouteTuple>,
    pub target_route: BotRouteTuple,
    pub target_route_key: String,
    pub target_display_name: String,
    pub target_account_alias: String,
    pub target_provider_id: String,
    pub locality: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_node_id: Option<String>,
    pub instruction: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_text: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_reason: Option<String>,
    pub provenance: HubDelegationProvenance,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceContactGrant {
    pub grant_id: String,
    pub workspace_id: String,
    pub source: BotRouteTuple,
    pub target: BotRouteTuple,
    pub actions: Vec<String>,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationTraceHop {
    pub request_id: String,
    pub caller_bot_id: String,
    pub target_bot_id: String,
    pub task_fingerprint: String,
    pub depth: usize,
    pub started_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedDelegationIdempotencyEntry {
    pub request_id: String,
    pub payload_fingerprint: String,
    pub response: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_result: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersistedDelegationGuardState {
    #[serde(default)]
    pub trace_by_correlation: HashMap<String, Vec<DelegationTraceHop>>,
    #[serde(default)]
    pub hops_by_correlation: HashMap<String, usize>,
    #[serde(default)]
    pub idempotency_records: HashMap<String, PersistedDelegationIdempotencyEntry>,
}

// ---------------------------------------------------------------------------
// Per-Bot Incremental Cursors, Traceable RoomMemory & Offline Replay (RHEA-668)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BotConversationCursor {
    pub conversation_id: String,
    pub bot_id: String,
    pub last_processed_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_processed_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_cursors: Option<HashMap<String, u64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_kind: Option<RelaySessionKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_scope: Option<String>,
    #[serde(default = "default_session_generation")]
    pub provider_session_generation: u32,
    pub session_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brief_version_seen: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_compiled_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_versions: Option<HashMap<String, u32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_memory_ids: Option<Vec<String>>,
}

fn default_session_generation() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VisibilityAcl {
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_bot_ids: Option<Vec<String>>,
}

impl VisibilityAcl {
    pub fn from_message_visibility(vis: &MessageVisibility) -> Self {
        match vis {
            MessageVisibility::All => Self {
                scope: "all".to_string(),
                allowed_bot_ids: None,
            },
            MessageVisibility::Restricted {
                allowed_participant_ids,
            } => {
                if allowed_participant_ids.is_empty() {
                    Self {
                        scope: "human_only".to_string(),
                        allowed_bot_ids: None,
                    }
                } else {
                    Self {
                        scope: "allowlist".to_string(),
                        allowed_bot_ids: Some(allowed_participant_ids.clone()),
                    }
                }
            }
        }
    }

    pub fn is_visible_to_bot(&self, bot_id: &str) -> bool {
        match self.scope.as_str() {
            "all" => true,
            "human_only" => false,
            "allowlist" => self
                .allowed_bot_ids
                .as_ref()
                .is_some_and(|list| list.iter().any(|id| id == bot_id)),
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceableSummaryEntry {
    pub id: String,
    pub conversation_id: String,
    pub kind: String,
    pub source: String,
    pub text: String,
    pub source_message_ids: Vec<String>,
    pub covered_seq_range: [u64; 2],
    pub visibility: VisibilityAcl,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shareable_on_join: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub immutable_chunk: Option<bool>,
    pub version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub human_verified: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub human_correction_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub superseded_by_id: Option<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomMemoryArtifactRef {
    #[serde(rename = "ref")]
    pub ref_value: String,
    pub kind: String,
    pub author_id: String,
    pub message_id: String,
    pub seq: u64,
    pub visibility: MessageVisibility,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedHubRoomMemory {
    pub version: u32,
    pub conversation_id: String,
    pub covered_seq: u64,
    pub folded_count: usize,
    #[serde(default)]
    pub entries: Vec<TraceableSummaryEntry>,
    #[serde(default)]
    pub artifact_refs: Vec<RoomMemoryArtifactRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub human_notes: Option<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OfflineQueueReplayItem {
    #[serde(rename_all = "camelCase")]
    Create {
        mutation_id: String,
        #[serde(default)]
        message_id: Option<String>,
        idempotency_key: String,
        text: String,
        #[serde(default)]
        thread_id: Option<String>,
        #[serde(default)]
        parent_message_id: Option<String>,
        #[serde(default)]
        reply_to_message_id: Option<String>,
        #[serde(default)]
        visibility: Option<MessageVisibility>,
    },
    #[serde(rename_all = "camelCase")]
    Edit {
        mutation_id: String,
        idempotency_key: String,
        message_id: String,
        base_version: u32,
        next_text: String,
    },
    #[serde(rename_all = "camelCase")]
    Retract {
        mutation_id: String,
        idempotency_key: String,
        message_id: String,
        base_version: u32,
        #[serde(default)]
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineQueueReplayItemOutcome {
    pub mutation_id: String,
    pub kind: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_version: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineQueueReplayResult {
    pub conversation_id: String,
    pub resume_cursor: String,
    pub latest_seq: u64,
    pub outcomes: Vec<OfflineQueueReplayItemOutcome>,
}

// ---------------------------------------------------------------------------
// RHEA-680 Background Friend Collaboration & Persistent Collab Threads (v1)
// ---------------------------------------------------------------------------

pub const COLLAB_SURFACE_INBOX: &str = "inbox";
pub const COLLAB_SURFACE_INTERNAL: &str = "internal_collab";
pub const COLLAB_PERM_DOMAIN_TAG: &str = "botark.collab_perm.v1";
pub const COLLAB_SCOPE_DOMAIN_TAG: &str = "botark.collab_scope.v1";
pub const COLLAB_DEDUP_DOMAIN_TAG: &str = "botark.collab_dedup.v1";
pub const COLLAB_PAYLOAD_DOMAIN_TAG: &str = "botark.collab_payload.v1";
pub const COLLAB_PAYLOAD_V2_DOMAIN_TAG: &str = "botark.collab_payload.v2";
pub const COLLAB_MEDIA_SEL_DOMAIN_TAG: &str = "botark.collab_media_sel.v1";
pub const RELAY_ATT_GRANT_DOMAIN_TAG: &str = "botark.relay_att_grant.v1";

/// Deterministic conversation surface inference (`rhea-680-collab-contract/v1` §1.1).
pub fn resolve_conversation_surface(kind: &str, surface: Option<&str>) -> &'static str {
    match surface {
        Some("inbox") => COLLAB_SURFACE_INBOX,
        Some("internal_collab") => COLLAB_SURFACE_INTERNAL,
        _ => {
            if kind == "delegation" {
                COLLAB_SURFACE_INTERNAL
            } else {
                COLLAB_SURFACE_INBOX
            }
        }
    }
}

fn contains_ascii_control(s: &str) -> bool {
    s.bytes().any(|b| b <= 0x1F || b == 0x7F)
}

fn normalize_required_segment(raw: &str, field: &str, forbid_double_colon: bool) -> HubResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(HubError::invalid_input(format!("{} must not be empty", field)));
    }
    if contains_ascii_control(trimmed) {
        return Err(HubError::invalid_input(format!(
            "{} must not contain ASCII control characters",
            field
        )));
    }
    if forbid_double_colon && trimmed.contains("::") {
        return Err(HubError::invalid_input(format!(
            "{} must not contain \"::\"",
            field
        )));
    }
    Ok(trimmed.to_string())
}

fn normalize_optional_segment(raw: Option<&str>, field: &str) -> HubResult<String> {
    let trimmed = raw.map(str::trim).unwrap_or("");
    if contains_ascii_control(trimmed) {
        return Err(HubError::invalid_input(format!(
            "{} must not contain ASCII control characters",
            field
        )));
    }
    Ok(trimmed.to_string())
}

pub fn normalize_collab_route_tuple(route: &BotRouteTuple) -> HubResult<(BotRouteTuple, String)> {
    let hub_id = normalize_required_segment(&route.hub_id, "route.hubId", true)?;
    let provider_id = normalize_required_segment(&route.provider_id, "route.providerId", true)?;
    let account_id = normalize_required_segment(&route.account_id, "route.accountId", true)?;
    let bot_id = normalize_required_segment(&route.bot_id, "route.botId", true)?;
    let norm = BotRouteTuple {
        hub_id,
        provider_id,
        account_id,
        bot_id,
    };
    let key = norm.route_key();
    Ok((norm, key))
}

pub fn normalize_collab_topic_key(raw: Option<&str>) -> HubResult<String> {
    let trimmed = raw.map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        return Ok("default".to_string());
    }
    if trimmed.len() > 128 {
        return Err(HubError::invalid_input(
            "topicKey must be at most 128 UTF-8 bytes",
        ));
    }
    if contains_ascii_control(trimmed) {
        return Err(HubError::invalid_input(
            "topicKey must not contain ASCII control characters",
        ));
    }
    if trimmed.contains("::") {
        return Err(HubError::invalid_input(
            "topicKey must not contain \"::\"",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn normalize_collab_mode(raw: &str) -> HubResult<&'static str> {
    match raw.trim() {
        "shared_workspace" => Ok("shared_workspace"),
        "isolated_account" | "isolated" => Ok("isolated_account"),
        other => Err(HubError::invalid_input(format!(
            "Invalid collaboration mode: {}",
            other
        ))),
    }
}

pub fn normalize_pair_isolation_state(raw: &str) -> HubResult<&'static str> {
    match raw.trim() {
        "allowed" => Ok("allowed"),
        "isolated" => Ok("isolated"),
        other => Err(HubError::invalid_input(format!(
            "Invalid pairIsolationState: {}",
            other
        ))),
    }
}

/// Computes `(canonicalPreimage, sha256Hex)` for `permissionBoundaryHash` (`rhea-680-collab-contract/v1` §2.3 A).
pub fn compute_permission_boundary_hash(
    caller_mode: &str,
    target_mode: &str,
    workspace_id: Option<&str>,
    pair_isolation_state: &str,
    grant_version: Option<&str>,
) -> HubResult<(String, String)> {
    let cm = normalize_collab_mode(caller_mode)?;
    let tm = normalize_collab_mode(target_mode)?;
    let ws = normalize_optional_segment(workspace_id, "workspaceId")?;
    let pair = normalize_pair_isolation_state(pair_isolation_state)?;
    let gv = normalize_optional_segment(grant_version, "grantVersion")?;
    let preimage = serde_json::to_string(&[
        COLLAB_PERM_DOMAIN_TAG,
        cm,
        tm,
        ws.as_str(),
        pair,
        gv.as_str(),
    ])
    .map_err(|e| HubError::internal(format!("Failed to serialize permissionBoundaryHash: {}", e)))?;
    let digest = sha256_hex(&preimage);
    Ok((preimage, digest))
}

/// Computes `(canonicalPreimage, collabScopeKey, normCaller, normTarget, normTopic)` (`rhea-680-collab-contract/v1` §2.3 B).
#[allow(clippy::too_many_arguments)]
pub fn compute_collab_scope_key(
    tenant_id: &str,
    hub_id: &str,
    caller_route: &BotRouteTuple,
    target_route: &BotRouteTuple,
    source_conversation_id: &str,
    topic_key: Option<&str>,
    permission_boundary_hash: &str,
) -> HubResult<(String, String, BotRouteTuple, BotRouteTuple, String)> {
    let tid = normalize_required_segment(tenant_id, "tenantId", false)?;
    let hid = normalize_required_segment(hub_id, "hubId", false)?;
    let (norm_caller, caller_rk) = normalize_collab_route_tuple(caller_route)?;
    let (norm_target, target_rk) = normalize_collab_route_tuple(target_route)?;
    let src_conv = normalize_required_segment(source_conversation_id, "sourceConversationId", false)?;
    let norm_topic = normalize_collab_topic_key(topic_key)?;
    let perm_hash = normalize_required_segment(permission_boundary_hash, "permissionBoundaryHash", false)?;

    let preimage = serde_json::to_string(&[
        COLLAB_SCOPE_DOMAIN_TAG,
        tid.as_str(),
        hid.as_str(),
        caller_rk.as_str(),
        target_rk.as_str(),
        src_conv.as_str(),
        norm_topic.as_str(),
        perm_hash.as_str(),
    ])
    .map_err(|e| HubError::internal(format!("Failed to serialize collabScopeKey: {}", e)))?;
    let digest = sha256_hex(&preimage);
    Ok((preimage, digest, norm_caller, norm_target, norm_topic))
}

/// Computes `(canonicalPreimage, dedupKey)` (`rhea-680-collab-contract/v1` §5.1).
#[allow(clippy::too_many_arguments)]
pub fn compute_collab_dedup_key(
    tenant_id: &str,
    source_conversation_id: &str,
    source_message_id: &str,
    caller_route_key: &str,
    target_route_key: &str,
    topic_key: Option<&str>,
    idempotency_key: &str,
) -> HubResult<(String, String)> {
    let tid = normalize_required_segment(tenant_id, "tenantId", false)?;
    let src_conv = normalize_required_segment(source_conversation_id, "sourceConversationId", false)?;
    let src_msg = normalize_required_segment(source_message_id, "sourceMessageId", false)?;
    let caller_rk = normalize_required_segment(caller_route_key, "callerRouteKey", false)?;
    let target_rk = normalize_required_segment(target_route_key, "targetRouteKey", false)?;
    let norm_topic = normalize_collab_topic_key(topic_key)?;
    let idem = normalize_required_segment(idempotency_key, "idempotencyKey", false)?;

    let preimage = serde_json::to_string(&[
        COLLAB_DEDUP_DOMAIN_TAG,
        tid.as_str(),
        src_conv.as_str(),
        src_msg.as_str(),
        caller_rk.as_str(),
        target_rk.as_str(),
        norm_topic.as_str(),
        idem.as_str(),
    ])
    .map_err(|e| HubError::internal(format!("Failed to serialize dedupKey: {}", e)))?;
    let digest = sha256_hex(&preimage);
    Ok((preimage, digest))
}

/// Computes `(canonicalPreimage, mediaSelectionFingerprint)` (`rhea-731-multimodal-collab-contract/v1` §5.1).
pub fn compute_collab_media_selection_fingerprint(
    authorized_attachment_ids: &[String],
    authorized_artifact_ids: &[String],
) -> HubResult<(String, String)> {
    let mut attachments: Vec<String> = authorized_attachment_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    attachments.sort();
    attachments.dedup();
    let mut artifacts: Vec<String> = authorized_artifact_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    artifacts.sort();
    artifacts.dedup();

    let preimage = serde_json::to_string(&json!([
        COLLAB_MEDIA_SEL_DOMAIN_TAG,
        attachments,
        artifacts
    ]))
    .map_err(|e| HubError::internal(format!("Failed to serialize mediaSelectionFingerprint: {}", e)))?;
    let digest = sha256_hex(&preimage);
    Ok((preimage, digest))
}

/// Computes `(canonicalPreimage, payloadHash)` (`rhea-680-collab-contract/v1` §5.1).
/// Preserves exact v1 hash when `authorized_attachment_ids` is empty.
pub fn compute_collab_payload_hash(
    core_question: &str,
    authorized_excerpt_ids: &[String],
    authorized_artifact_ids: &[String],
) -> HubResult<(String, String)> {
    compute_collab_payload_hash_with_attachments(
        core_question,
        authorized_excerpt_ids,
        authorized_artifact_ids,
        &[],
    )
}

/// Computes `(canonicalPreimage, payloadHash)` with optional `authorized_attachment_ids`
/// (`rhea-731-multimodal-collab-contract/v1` §5.1):
/// - Empty `authorized_attachment_ids` -> v1 (`botark.collab_payload.v1`, 4-element array).
/// - Non-empty `authorized_attachment_ids` -> v2 (`botark.collab_payload.v2`, 5-element array).
pub fn compute_collab_payload_hash_with_attachments(
    core_question: &str,
    authorized_excerpt_ids: &[String],
    authorized_artifact_ids: &[String],
    authorized_attachment_ids: &[String],
) -> HubResult<(String, String)> {
    let trimmed_q = core_question.trim();
    let mut excerpts: Vec<String> = authorized_excerpt_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    excerpts.sort();
    excerpts.dedup();
    let mut artifacts: Vec<String> = authorized_artifact_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    artifacts.sort();
    artifacts.dedup();
    let mut attachments: Vec<String> = authorized_attachment_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    attachments.sort();
    attachments.dedup();

    let preimage = if attachments.is_empty() {
        serde_json::to_string(&json!([
            COLLAB_PAYLOAD_DOMAIN_TAG,
            trimmed_q,
            excerpts,
            artifacts
        ]))
    } else {
        serde_json::to_string(&json!([
            COLLAB_PAYLOAD_V2_DOMAIN_TAG,
            trimmed_q,
            excerpts,
            artifacts,
            attachments
        ]))
    }
    .map_err(|e| HubError::internal(format!("Failed to serialize payloadHash: {}", e)))?;
    let digest = sha256_hex(&preimage);
    Ok((preimage, digest))
}

/// Computes the effective idempotency key for auto-derived or explicit collab submissions (`RHEA-731` §5.1).
pub fn compute_effective_collab_idempotency_key(
    explicit_idempotency_key: Option<&str>,
    source_message_id: &str,
    authorized_attachment_ids: &[String],
    authorized_artifact_ids: &[String],
) -> HubResult<String> {
    if let Some(k) = explicit_idempotency_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(k.to_string());
    }
    let has_media = authorized_attachment_ids.iter().any(|s| !s.trim().is_empty())
        || authorized_artifact_ids.iter().any(|s| !s.trim().is_empty());
    let src = source_message_id.trim();
    if !has_media {
        return Ok(format!("event_msg:{}", src));
    }
    let (_, fp) = compute_collab_media_selection_fingerprint(
        authorized_attachment_ids,
        authorized_artifact_ids,
    )?;
    Ok(format!("event_msg:{}:m:{}", src, &fp[..16]))
}

/// Computes `(canonicalPreimage, relayGrantBindingSha256)` (`rhea-731-multimodal-collab-contract/v1` §3.2).
pub fn compute_relay_attachment_grant_binding(
    tenant_id: &str,
    device_id: &str,
    node_id: &str,
    lease_id: &str,
    run_id: &str,
    attachment_id: &str,
) -> HubResult<(String, String)> {
    let tid = normalize_required_segment(tenant_id, "tenantId", false)?;
    let did = normalize_required_segment(device_id, "deviceId", false)?;
    let nid = normalize_required_segment(node_id, "nodeId", false)?;
    let lid = normalize_required_segment(lease_id, "leaseId", false)?;
    let rid = normalize_required_segment(run_id, "runId", false)?;
    let aid = normalize_required_segment(attachment_id, "attachmentId", false)?;
    let preimage = serde_json::to_string(&[
        RELAY_ATT_GRANT_DOMAIN_TAG,
        tid.as_str(),
        did.as_str(),
        nid.as_str(),
        lid.as_str(),
        rid.as_str(),
        aid.as_str(),
    ])
    .map_err(|e| HubError::internal(format!("Failed to serialize relayGrantBinding: {}", e)))?;
    let digest = sha256_hex(&preimage);
    Ok((preimage, digest))
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CollabMediaDeliveryStatus {
    None,
    Forwarded,
    ForwardedScopedRead,
    UnsupportedTarget,
    RelayUnsupported,
    SourceDeleted,
    Denied,
}

impl CollabMediaDeliveryStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Forwarded => "forwarded",
            Self::ForwardedScopedRead => "forwarded_scoped_read",
            Self::UnsupportedTarget => "unsupported_target",
            Self::RelayUnsupported => "relay_unsupported",
            Self::SourceDeleted => "source_deleted",
            Self::Denied => "denied",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CollabMediaDeliveryMode {
    InlineEphemeral,
    ScopedRelayGrant,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CollabMediaRefSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    pub kind: String,
    pub name: String,
    pub mime_type: String,
    pub size_bytes: usize,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_mode: Option<CollabMediaDeliveryMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub produced_by_route_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CollabAttachmentDigestBinding {
    pub attachment_id: String,
    pub sha256: String,
    pub mime_type: String,
    pub size_bytes: usize,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FriendCollabThreadStatus {
    Active,
    Archived,
    ClosedRevoked,
}

impl FriendCollabThreadStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Archived => "archived",
            Self::ClosedRevoked => "closed_revoked",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FriendCollabRunState {
    Queued,
    CompilingContext,
    WaitingApproval,
    Dispatching,
    WaitingReply,
    Synthesizing,
    Completed,
    Failed,
    Timeout,
    Cancelled,
    RevokedCancelled,
    NodeOffline,
}

impl FriendCollabRunState {
    pub fn is_active(self) -> bool {
        matches!(
            self,
            Self::Queued
                | Self::CompilingContext
                | Self::WaitingApproval
                | Self::Dispatching
                | Self::WaitingReply
                | Self::Synthesizing
        )
    }

    pub fn is_terminal(self) -> bool {
        !self.is_active()
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::CompilingContext => "compiling_context",
            Self::WaitingApproval => "waiting_approval",
            Self::Dispatching => "dispatching",
            Self::WaitingReply => "waiting_reply",
            Self::Synthesizing => "synthesizing",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Timeout => "timeout",
            Self::Cancelled => "cancelled",
            Self::RevokedCancelled => "revoked_cancelled",
            Self::NodeOffline => "node_offline",
        }
    }

    pub fn parse_str(s: &str) -> Option<Self> {
        match s {
            "queued" => Some(Self::Queued),
            "compiling_context" => Some(Self::CompilingContext),
            "waiting_approval" => Some(Self::WaitingApproval),
            "dispatching" => Some(Self::Dispatching),
            "waiting_reply" => Some(Self::WaitingReply),
            "synthesizing" => Some(Self::Synthesizing),
            "completed" => Some(Self::Completed),
            "failed" => Some(Self::Failed),
            "timeout" => Some(Self::Timeout),
            "cancelled" => Some(Self::Cancelled),
            "revoked_cancelled" => Some(Self::RevokedCancelled),
            "node_offline" => Some(Self::NodeOffline),
            _ => None,
        }
    }

    /// Strict 12-state finite state machine transition table (`rhea-680-collab-contract/v1` §3.2).
    pub fn can_transition_to(self, next: Self) -> bool {
        use FriendCollabRunState::*;
        match self {
            Queued => matches!(next, CompilingContext | Cancelled | RevokedCancelled | Failed),
            CompilingContext => matches!(
                next,
                WaitingApproval | Dispatching | Cancelled | RevokedCancelled | Failed
            ),
            WaitingApproval => matches!(
                next,
                Dispatching | Cancelled | RevokedCancelled | Timeout | Failed
            ),
            Dispatching => matches!(
                next,
                WaitingReply | NodeOffline | Cancelled | RevokedCancelled | Timeout | Failed
            ),
            WaitingReply => matches!(
                next,
                Synthesizing | Cancelled | RevokedCancelled | Timeout | Failed | NodeOffline
            ),
            Synthesizing => matches!(next, Completed | Cancelled | RevokedCancelled | Failed),
            Completed | Failed | Timeout | Cancelled | RevokedCancelled | NodeOffline => false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CollabContextAudit {
    pub mode_used: String,
    #[serde(default)]
    pub included_run_ids: Vec<String>,
    pub memory_version: u64,
    pub recent_turns_included: usize,
    pub estimated_tokens: usize,
    pub transmitted_bytes: usize,
    pub dropped_excerpt_count: usize,
    pub dropped_artifact_count: usize,
    pub redacted_secret_count: usize,
    pub includes_full_user_dm: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub forwarded_attachment_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_attachment_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_attachment_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub output_artifact_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_artifact_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zero_copy_blob_reused: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendCollabThread {
    pub collab_thread_id: String,
    pub tenant_id: String,
    pub hub_id: String,
    pub collab_scope_key: String,
    pub source_conversation_id: String,
    pub backing_conversation_id: String,
    pub caller_route: BotRouteTuple,
    pub caller_route_key: String,
    pub caller_display_name: String,
    pub target_route: BotRouteTuple,
    pub target_route_key: String,
    pub target_display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_account_alias: Option<String>,
    pub topic_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic_label: Option<String>,
    pub permission_boundary_hash: String,
    pub status: FriendCollabThreadStatus,
    pub turn_count: u64,
    pub memory_version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collab_provider_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_delegation: Option<bool>,
    pub created_by_actor_id: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendCollabRun {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancellation_outcome: Option<String>,
    pub run_id: String,
    pub tenant_id: String,
    pub hub_id: String,
    pub collab_thread_id: String,
    pub collab_scope_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
    pub correlation_id: String,
    pub source_conversation_id: String,
    pub source_message_id: String,
    pub caller_route: BotRouteTuple,
    pub caller_route_key: String,
    pub caller_display_name: String,
    pub target_route: BotRouteTuple,
    pub target_route_key: String,
    pub target_display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_account_alias: Option<String>,
    pub initiated_by_actor_id: String,
    pub topic_key: String,
    pub turn_index: u64,
    pub state: FriendCollabRunState,
    pub stage_label: String,
    pub idempotency_key: String,
    pub dedup_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_of_run_id: Option<String>,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_web_url: Option<String>,
    pub core_question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outbound_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inbound_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_audit: Option<CollabContextAudit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_attachment_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub forwarded_attachments: Vec<CollabMediaRefSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_artifact_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub output_artifacts: Vec<CollabMediaRefSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_delivery_status: Option<CollabMediaDeliveryStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsupported_media_reason: Option<String>,
    pub created_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabThreadMemoryEntry {
    pub entry_id: String,
    pub collab_thread_id: String,
    pub run_id: String,
    pub turn_index: u64,
    pub core_question: String,
    pub core_answer: String,
    #[serde(default)]
    pub constraints: Vec<String>,
    #[serde(default)]
    pub decisions: Vec<String>,
    #[serde(default)]
    pub source_message_ids: Vec<String>,
    pub covered_seq_range: [u64; 2],
    pub version: u64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabThreadMemoryArtifactRef {
    #[serde(rename = "ref")]
    pub ref_value: String,
    pub kind: String,
    pub run_id: String,
    pub message_id: String,
    pub seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabThreadMemory {
    pub version: u64,
    pub collab_thread_id: String,
    pub collab_scope_key: String,
    pub covered_turn_count: u64,
    pub covered_seq: u64,
    #[serde(default)]
    pub entries: Vec<CollabThreadMemoryEntry>,
    #[serde(default)]
    pub artifact_refs: Vec<CollabThreadMemoryArtifactRef>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedCollabDedupEntry {
    pub dedup_key: String,
    pub payload_hash: String,
    pub run_id: String,
    pub collab_thread_id: String,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorRunDedupState {
    InFlight,
    Completed,
    Failed,
    TimedOut,
    Cancelled,
    Revoked,
}

impl ConnectorRunDedupState {
    pub fn is_retryable_terminal(self) -> bool {
        matches!(self, Self::Failed | Self::TimedOut | Self::Cancelled)
    }
}

/// Authoritative persisted event-level deduplication & result-reuse ledger entry for
/// `POST /api/hub/v1/connector-runs` (`RHEA-714`).
/// Keyed by `(tenantId, accountId, actorId, conversationId, sourceMessageId, callerRouteKey, retryAttemptScope)`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedConnectorRunDedupEntry {
    pub dedup_key: String,
    pub base_event_key: String,
    pub tenant_id: String,
    pub account_id: String,
    pub actor_id: String,
    pub conversation_id: String,
    pub source_message_id: String,
    pub caller_route_key: String,
    pub retry_attempt_scope: String,
    pub prompt_sha256: String,
    pub state: ConnectorRunDedupState,
    pub request_id: String,
    pub connector_id: String,
    pub attempt_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_payload: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_status: Option<u16>,
    #[serde(default)]
    pub retryable: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    pub expires_at_ms: i64,
}

impl PersistedConnectorRunDedupEntry {
    /// Keeps that the turn was answered, and by which message, but not what was said.
    pub fn erase_answer(&mut self) {
        self.final_text = self.final_text.take().map(|_| String::new());
        if let Some(p) = self.response_payload.as_mut() {
            erase_answer_payload(p);
        }
    }
}

pub fn erase_answer_payload(payload: &mut Value) {
    if let Some(p) = payload.as_object_mut() {
        p.insert("finalText".into(), "".into());
        p.remove("thought");
        p.remove("autonomousFriendCollaboration");
    }
}

/// Internal server-only execution & revocation tracking metadata for a `FriendCollabRun`
/// (persisted in EventLogSnapshot for retry/revocation checks; never exposed on WS).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersistedCollabRunInternal {
    #[serde(default)]
    pub accepted_at_ms: Option<i64>,
    #[serde(default)]
    pub platform_approval_ref: Option<String>,
    #[serde(default)]
    pub lease_binding: Option<String>,
    #[serde(default)]
    pub relay_device_id: Option<String>,
    #[serde(default)]
    pub relay_node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grok_routine_request_id: Option<String>,
    #[serde(default)]
    pub cancel_requested: bool,
    pub initiated_device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller_connector_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_connector_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_boundary_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authorized_excerpt_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authorized_artifact_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authorized_attachment_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_attachment_digests: Vec<CollabAttachmentDigestBinding>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub excerpts: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_for_friend: Option<String>,
}

/// Real server-authoritative shared workspace membership record (`RHEA-760` / `RHEA-763`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HubWorkspaceMemberRecord {
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    /// `"owner"` | `"admin"` | `"member"`
    pub role: String,
    /// `"active"` | `"revoked"` | `"left"`
    pub status: String,
    pub joined_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invited_by_account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_by_account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_at_ms: Option<i64>,
}

/// Persisted server-authoritative shared workspace (`RHEA-760` / `RHEA-763`).
/// Workspace IDs are server-generated (`ws_<24 hex>`); clients may never join an arbitrary ID.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubWorkspaceRecord {
    pub workspace_id: String,
    pub tenant_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub owner_account_id: String,
    pub created_by_actor_id: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub members: Vec<HubWorkspaceMemberRecord>,
}

/// Persisted shared workspace invite (`RHEA-760` / `RHEA-763`).
/// Single-use invite codes are persisted strictly as SHA-256 hashes (`invite_code_sha256`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubWorkspaceInviteRecord {
    pub invite_id: String,
    pub workspace_id: String,
    pub workspace_name: String,
    pub tenant_id: String,
    pub inviter_account_id: String,
    pub inviter_actor_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inviter_display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_username: Option<String>,
    /// `"member"` | `"admin"`
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite_code_sha256: Option<String>,
    /// `"pending"` | `"accepted"` | `"declined"` | `"revoked"` | `"expired"`
    pub status: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_by_account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responded_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_by_account_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventLogSnapshot {
    pub schema_version: u32,
    pub latest_log_seq: u64,
    pub min_retained_log_seq: u64,
    #[serde(default)]
    pub config_seq: u64,
    #[serde(default)]
    pub min_retained_config_seq: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub config_events: Vec<ConfigSyncEventRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub isolated_friend_pairs: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bot_groups: Vec<BotGroupRecord>,
    #[serde(default)]
    pub conversations: Vec<HubConversation>,
    #[serde(default)]
    pub min_retained_seq_by_conversation: HashMap<String, u64>,
    #[serde(default)]
    pub messages_by_conversation: HashMap<String, Vec<HubMessageRecord>>,
    #[serde(default)]
    pub attachments: Vec<HubAttachmentRecord>,
    #[serde(default)]
    pub events: Vec<HubEvent>,
    #[serde(default)]
    pub cursors: Vec<DeviceCursorState>,
    #[serde(default)]
    pub account_policies: Vec<HubAccountCollaborationPolicy>,
    #[serde(default)]
    pub bots: Vec<HubBotDirectoryItem>,
    #[serde(default, serialize_with = "serialize_execution_nodes")]
    pub execution_nodes: Vec<HubExecutionNodeStatus>,
    #[serde(default)]
    pub delegations: Vec<HubDelegationRecord>,
    #[serde(default)]
    pub workspace_grants: Vec<WorkspaceContactGrant>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_workspaces: Vec<HubWorkspaceRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workspace_invites: Vec<HubWorkspaceInviteRecord>,
    #[serde(default)]
    pub delegation_guard_state: PersistedDelegationGuardState,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub bot_cursors: HashMap<String, BotConversationCursor>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub room_memories: HashMap<String, PersistedHubRoomMemory>,
    /// Content of deleted messages that may still be on the disk. See `HubEngine::finish_deletes`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_deletes: Vec<PendingDelete>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub collab_threads: Vec<FriendCollabThread>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub collab_runs: Vec<FriendCollabRun>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub group_relay_jobs: Vec<GroupRelayJobRecord>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub collab_thread_memories: HashMap<String, CollabThreadMemory>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub collab_dedup_ledger: HashMap<String, PersistedCollabDedupEntry>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub collab_run_internals: HashMap<String, PersistedCollabRunInternal>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub connector_run_dedup_ledger: HashMap<String, PersistedConnectorRunDedupEntry>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub room_relay_states: HashMap<String, crate::relay_caps::RoomRelayRuntimeState>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prompt_templates: Vec<crate::prompt_templates::HubPromptTemplate>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub prompt_templates_seeded: HashMap<String, bool>,
    /// Bot names a user chose, which automatic name pushes must not overwrite (RHEA-791).
    #[serde(
        default,
        skip_serializing_if = "crate::hub_state::user_fields::ProtectedBotNames::is_empty"
    )]
    pub protected_bot_names: crate::hub_state::user_fields::ProtectedBotNames,
    /// Bot groups pushed by old clients, which the Hub ignored (RHEA-791).
    #[serde(
        default,
        skip_serializing_if = "crate::hub_state::bot_groups::ReportedBotGroups::is_empty"
    )]
    pub reported_bot_groups: crate::hub_state::bot_groups::ReportedBotGroups,
    /// Creation keys of deleted Bot groups, which must not be created again (RHEA-791).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_bot_groups: Vec<crate::hub_state::bot_groups::DeletedBotGroup>,
}

impl EventLogSnapshot {
    /// Drops the Bot names and groups that a revoked device reported.
    pub fn forget_device_reports(&mut self, tenant_id: &str, device_id: &str) {
        self.protected_bot_names.forget_device(tenant_id, device_id);
        self.reported_bot_groups.forget_device(tenant_id, device_id);
    }
}

impl Default for EventLogSnapshot {
    fn default() -> Self {
        Self {
            schema_version: 1,
            latest_log_seq: 0,
            min_retained_log_seq: 0,
            config_seq: 0,
            min_retained_config_seq: 0,
            config_events: Vec::new(),
            isolated_friend_pairs: Vec::new(),
            bot_groups: Vec::new(),
            conversations: Vec::new(),
            min_retained_seq_by_conversation: HashMap::new(),
            messages_by_conversation: HashMap::new(),
            attachments: Vec::new(),
            events: Vec::new(),
            cursors: Vec::new(),
            account_policies: Vec::new(),
            bots: Vec::new(),
            execution_nodes: Vec::new(),
            delegations: Vec::new(),
            workspace_grants: Vec::new(),
            shared_workspaces: Vec::new(),
            workspace_invites: Vec::new(),
            delegation_guard_state: PersistedDelegationGuardState::default(),
            bot_cursors: HashMap::new(),
            room_memories: HashMap::new(),
            pending_deletes: Vec::new(),
            collab_threads: Vec::new(),
            collab_runs: Vec::new(),
            group_relay_jobs: Vec::new(),
            collab_thread_memories: HashMap::new(),
            collab_dedup_ledger: HashMap::new(),
            collab_run_internals: HashMap::new(),
            connector_run_dedup_ledger: HashMap::new(),
            room_relay_states: HashMap::new(),
            prompt_templates: Vec::new(),
            prompt_templates_seeded: HashMap::new(),
            protected_bot_names: Default::default(),
            reported_bot_groups: Default::default(),
            deleted_bot_groups: Vec::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// Trust Zone 2B Connectors Vault (`connectors-vault.json`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GeminiModel {
    pub id: String,
    pub label: String,
    pub thinking: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CloudConnectorNonSecretConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gateway_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transport_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_instruction: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enable_search_grounding: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub show_thinking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<GeminiModel>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<BotAvatarConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loopback_endpoint_override: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CloudConnectorSecretPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedRecordSecret {
    pub version: u32,
    pub iv_base64: String,
    pub tag_base64: String,
    pub wrapped_key_base64: String,
    pub wrapped_key_iv_base64: String,
    pub wrapped_key_tag_base64: String,
    pub ciphertext_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredConnectorRecord {
    pub connector_id: String,
    pub hub_id: String,
    pub tenant_id: String,
    pub owner_id: String,
    pub provider_id: String,
    pub account_id: String,
    pub bot_id: String,
    pub alias: String,
    pub tier: String,
    pub locality: String,
    pub binding: String,
    pub approved: bool,
    pub revoked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    pub key_version: u32,
    pub revocation_version: u32,
    #[serde(default)]
    pub config_version: u64,
    pub key_fingerprint: String,
    #[serde(default)]
    pub config: CloudConnectorNonSecretConfig,
    pub sealed_secret: Option<SealedRecordSecret>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_tested_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_test_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_test_error_code: Option<String>,
    pub endpoint_online: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSnapshotFile {
    pub schema_version: u32,
    pub hub_id: String,
    #[serde(default)]
    pub records: Vec<StoredConnectorRecord>,
}

impl VaultSnapshotFile {
    pub fn empty(hub_id: impl Into<String>) -> Self {
        Self {
            schema_version: 1,
            hub_id: hub_id.into(),
            records: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConnectorPublicView {
    pub id: String,
    pub connector_id: String,
    pub hub_id: String,
    pub tenant_id: String,
    pub owner_id: String,
    pub provider_id: String,
    pub account_id: String,
    pub bot_id: String,
    pub alias: String,
    pub tier: String,
    pub locality: String,
    pub binding: String,
    pub approved: bool,
    pub revoked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    pub key_version: u32,
    #[serde(default)]
    pub config_version: u64,
    pub key_fingerprint: String,
    pub has_credential: bool,
    pub config: CloudConnectorNonSecretConfig,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_tested_at_ms: Option<i64>,
    pub last_test_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_test_error_code: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

// ---------------------------------------------------------------------------
// Request Context
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct RequestContext {
    pub tenant_id: String,
    pub account_id: String,
    pub actor_id: String,
    pub device_id: String,
    pub peer_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosedPlatformCollabCapability<'a> {
    pub provider_id: &'a str,
    pub tier: &'a str,
    pub ui_badge_mode: &'static str,
    pub caller_support: Value,
    pub target_support: Value,
}

fn initial_version() -> u64 {
    1
}
fn active_status() -> String {
    "active".into()
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RegistrationPolicy {
    Closed,
    #[default]
    InviteOnly,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteRecord {
    pub invite_id: String,
    pub tenant_id: String,
    pub token_hash: String,
    pub role: String,
    pub target_email: Option<String>,
    pub max_uses: u64,
    pub uses: u64,
    pub expires_at_ms: i64,
    pub revoked_at_ms: Option<i64>,
    pub revoked_by: Option<String>,
    pub created_by: String,
    pub created_at_ms: i64,
    pub note: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapChallengeRecord {
    pub token_hash: String,
    pub expires_at_ms: i64,
    pub failures: u8,
}
