//! Core BotArk Rust Hub Engine: unified auth/users, device management (22+ pagination,
//! revocation + instant WS kick, archiving with audit preservation), pairing, WS tickets,
//! conversations/messages/edits/physical shredding/search/pin/cursors/snapshots,
//! multi-account workspace collaboration, 4-tuple bot directory, execution nodes,
//! delegations, approvals, audit log, and Trust Zone 2B connectors.

use crate::connectors::{
    default_capabilities_for_provider, get_catalog_entry, parse_and_validate_bot_avatar,
    ConnectorRunChunk, ConnectorVaultState, EnrollConnectorInput, UpdateConnectorConfigInput,
};
use crate::context_governance::{build_collab_memory_entry, ContextGovernanceEngine};
use crate::crypto::{
    build_attachment_aad, compute_key_fingerprint, decode_base64url_tolerant,
    derive_cookie_bind_key, derive_csrf_key, generate_uuid_v7, hash_password_scrypt, now_ms,
    random_base64url, random_bytes, random_hex, safe_equal_str, seal_bound_cursor,
    seal_ephemeral_memory_bytes, sha256_bytes_hex, sha256_hex, unseal_bound_cursor,
    unseal_ephemeral_memory_bytes, verify_password_scrypt, verify_sync_envelope_signature,
};
use crate::error::{HubError, HubResult};
use crate::models::*;
use crate::security::{
    assert_no_local_credential_upload, assert_no_secrets, build_clear_refresh_cookie_header,
    build_set_refresh_cookie_header, create_initial_replay_window, format_refresh_cookie_value,
    is_valid_entity_id, is_valid_idempotency_key, is_valid_refresh_idempotency_key,
    is_valid_username, redact_secrets_in_text, sign_web_csrf_token,
    verify_and_extract_refresh_cookie_value, verify_web_csrf_token, CookieScanResult,
    EffectiveScheme, LoginFailureTracker, RateLimiter, ReplayGuard, WeightedRateLimiter,
    DEFAULT_HTTP_REPLAY_SKEW_MS,
};
use crate::storage::{validate_attachment_id, StorageBackend};
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tokio::sync::{mpsc, watch, Semaphore};
use zeroize::Zeroizing;

#[path = "auth_governance.rs"]
pub mod auth_governance;
use auth_governance::*;
pub mod bot_groups;

pub(crate) struct MainSessionRevocationStaged {
    pub hub_events: Vec<HubEvent>,
    pub config_events: Vec<ConfigSyncEventRecord>,
    pub pruned_node_keys: Vec<(usize, usize)>,
}
pub mod connector_dedup;
pub mod manage;
pub(crate) mod grok_collab;
pub mod message_refs;
mod quote;
pub(crate) mod relay;
pub(crate) mod consult;
pub mod user_fields;
pub(crate) mod workspaces;

pub const DEFAULT_TENANT_ID: &str = "default";
pub const DEFAULT_HUB_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DEFAULT_PROTOCOL_VERSION: &str = "hub-protocol/1.0";
pub const DEFAULT_MIN_CLIENT_VERSION: &str = "0.27.0";
pub const WS_PATH: &str = "/api/hub/v1/ws";
pub const DEFAULT_ACCESS_TTL_MS: i64 = 15 * 60 * 1000;
pub const DEFAULT_REFRESH_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub const DEFAULT_PAIRING_TTL_MS: i64 = 5 * 60 * 1000;
pub const DEFAULT_WS_TICKET_TTL_MS: i64 = 30 * 1000;
pub const DEFAULT_ONLINE_HEARTBEAT_WINDOW_MS: i64 = 2 * 60 * 1000;
pub const DEFAULT_DESKTOP_NODE_TTL_MS: i64 = 90 * 1000;
pub const DEFAULT_GROUP_RELAY_TIMEOUT_MS: u64 = 60_000;
/// Hard non-configurable ceiling for in-memory single-use cookie refresh recovery receipts (`RHEA-708`).
pub const PENDING_COOKIE_RECEIPT_TTL_MS: i64 = 15_000;
const DEFAULT_APPROVAL_TTL_MS: i64 = 10 * 60 * 1000;
const DEFAULT_IDEMPOTENCY_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_IDEMPOTENCY_ENTRIES: usize = 4096;
const MAX_AUDIT_ENTRIES: usize = 4096;
const MAX_CONFIG_EVENTS: usize = 2048;
const MAX_TEXT_CHARS: usize = 64 * 1024;
const DEFAULT_PULL_LIMIT: usize = 50;
const MAX_PULL_LIMIT: usize = 200;

pub const USER_AUTH_ENDPOINTS: &[&str] = &[
    "/api/hub/v1/auth/methods",
    "/api/hub/v1/auth/identities",
    "/api/hub/v1/auth/bootstrap",
    "/api/hub/v1/auth/password/change",
    "/api/hub/v1/auth/pairing/challenges",
    "/api/hub/v1/auth/register",
    "/api/hub/v1/auth/login",
    "/api/hub/v1/auth/refresh",
    "/api/hub/v1/auth/me",
    "/api/hub/v1/auth/devices",
    "/api/hub/v1/auth/devices/:deviceId/revoke",
    "/api/hub/v1/auth/devices/:deviceId/archive",
    "/api/hub/v1/auth/devices/archive-revoked",
    "/api/hub/v1/auth/logout",
    "/api/hub/v1/auth/oauth/:provider/start",
    "/api/hub/v1/auth/oauth/:provider/callback",
    "/api/hub/v1/auth/oauth/:provider/link/start",
    "/api/hub/v1/auth/oauth/exchange",
    "/api/hub/v1/auth/oauth/:provider",
];

const ALLOWED_PLATFORMS: &[&str] = &["mac", "windows", "linux", "ios", "android", "web", "cli"];
const ALLOWED_SCOPES: &[&str] = &[
    "sync:read",
    "sync:write",
    "device:manage",
    "tool:invoke",
    "attachment:read",
];
const ALLOWED_BOT_PLATFORMS: &[&str] = &[
    "meta-muse",
    "grok",
    "hark",
    "dot",
    "hermes",
    "antigravity",
    "cue",
    "ds-bot",
    "gemini",
    "gemini-web",
    "qwen",
    "doubao",
    "orca",
    "today",
];
const ALLOWED_WORKSPACE_ACTIONS: &[&str] = &["DIRECTORY", "MESSAGE", "GROUP", "DELEGATE"];

const ALLOWED_AUDIT_ACTIONS: &[&str] = &[
    "oauth.started",
    "oauth.login_succeeded",
    "oauth.login_denied",
    "oauth.identity_linked",
    "oauth.identity_unlinked",
    "oauth.takeover_blocked",
    "oauth.exchange_completed",
    "user.created",
    "user.updated",
    "user.disabled",
    "user.enabled",
    "user.role_changed",
    "user.password_reset",
    "invite.rejected",
    "admin.bootstrap_completed",
    "user.promoted",
    "user.password_changed",
    "user.force_logout",
    "admin.access_denied",
    "invite.created",
    "invite.revoked",
    "invite.consumed",
    "policy.updated",
    "bootstrap.issued",
    "bootstrap.failed",
    "admin.read",
    "pairing.issued",
    "pairing.completed",
    "pairing.rejected",
    "ws.ticket_issued",
    "ws.connected",
    "ws.revoked_disconnect",
    "auth.failed",
    "auth.expired",
    "auth.revoked",
    "auth.cookie_disabled_reauth",
    "session.refreshed",
    "session.cookie_upgraded",
    "session.refresh_idempotent_recovered",
    "session.replay_revoked",
    "device.revoked",
    "stream.closed",
    "envelope.verified",
    "envelope.rejected",
    "replay.blocked",
    "rate_limited",
    "acl.allowed",
    "acl.denied",
    "secret.blocked",
    "tool.authorized",
    "tool.denied",
    "attachment.authorized",
    "attachment.denied",
    "attachment.uploaded",
    "attachment.read",
    "workspace.op_authorized",
    "workspace.op_denied",
    "connector.enrolled",
    "connector.updated",
    "connector.tested",
    "connector.revoked",
    "conversation.updated",
    "conversation.deleted",
    "conversation.relay_paused",
    "conversation.relay_resumed",
    "conversation.exported",
    "prompt_template.updated",
    "prompt_template.deleted",
    "friends.updated",
    "bot_group.updated",
    "bot_group.deleted",
    "message.deleted",
    "message_reference_resolve",
    "account.policy_updated",
    "delegation.created",
    "delegation.denied",
    "delegation.revoked",
    "collab.run_created",
    "collab.run_cancelled",
    "collab.run_revoked",
    "collab.denied",
    "collab.revoked",
    "collab.media_unsupported",
    "collab.idempotency_conflict",
    "collab.thread_created",
    "collab.thread_archived",
    "collab.thread_reopened",
    "relay.media_denied",
    "relay.artifact_denied",
    "relay.grant_denied",
    "attachment.integrity_error",
    "artifact.created",
    "artifact.shredded",
    "node.status_updated",
    "dispatch.node_offline",
    "workspace.created",
    "workspace.invite_created",
    "workspace.invite_accepted",
    "workspace.invite_declined",
    "workspace.invite_revoked",
    "workspace.member_revoked",
    "workspace.member_left",
    "bot.revoked",
    "bot.batch_registered",
    "bot.batch_revoked",
    "unknown",
];

const ALLOWED_AUDIT_REASONS: &[&str] = &[
    "OAUTH_DISABLED",
    "OAUTH_STATE_INVALID",
    "OAUTH_PKCE_MISMATCH",
    "OAUTH_NONCE_MISMATCH",
    "OAUTH_REDIRECT_INVALID",
    "OAUTH_PROVIDER_ERROR",
    "VERIFIED_EMAIL_REQUIRED",
    "ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED",
    "IDENTITY_IN_USE",
    "PROVIDER_ALREADY_LINKED",
    "REAUTH_REQUIRED",
    "ADMIN_REQUIRED",
    "USER_DISABLED",
    "ACCOUNT_PENDING",
    "MUST_CHANGE_PASSWORD",
    "INVITATION_REQUIRED",
    "INVITE_INVALID",
    "INVITE_EXPIRED",
    "INVITE_EXHAUSTED",
    "INVITE_REVOKED",
    "BOOTSTRAP_INVALID",
    "BOOTSTRAP_ALREADY_DONE",
    "LAST_ADMIN",
    "LAST_LOGIN_METHOD",
    "UNKNOWN_DENY",
    "OK",
    "UNAUTHORIZED",
    "TOKEN_EXPIRED",
    "DEVICE_REVOKED",
    "PEER_MISMATCH",
    "FINGERPRINT_MISMATCH",
    "SIGNATURE_INVALID",
    "REPLAY_DETECTED",
    "RATE_LIMITED",
    "FORBIDDEN",
    "SECRET_REJECTED",
    "MEMBERSHIP_REVOKED",
    "CLIENT_CLOSED",
    "CONTENT_SHREDDED",
    "ACCOUNT_ISOLATED",
    "EXECUTION_NODE_OFFLINE",
    "AMBIGUOUS_NAME_ROUTING",
    "ATTACHMENT_UNAUTHORIZED",
    "WORKSPACE_ROOT_UNAUTHORIZED",
    "WORKSPACE_PATH_OUT_OF_BOUNDS",
    "WORKSPACE_READ_ONLY",
    "INVALID_WORKSPACE_ORIGIN",
    "ISOLATED_RUN_ATTACHMENT_FORBIDDEN",
    "COLLAB_PERMISSION_REVOKED",
    "DIRECT_DM_AUTOMATION_FORBIDDEN",
    "CONFIG_VERSION_CONFLICT",
    "EXECUTION_NODE_MISMATCH",
    "OFFLINE_QUEUE_TTL_EXPIRED",
    "FULL_HISTORY_FORBIDDEN",
    "FRIEND_RELATIONSHIP_ISOLATED",
    "DELEGATION_GUARD_BLOCKED",
    "CONCURRENCY_LIMIT_EXCEEDED",
    "RELAY_PAUSED",
    "RELAY_REPLAY_REJECTED",
    "RELAY_CHAIN_MISMATCH",
    "EXPORT_TRUNCATED",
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
    "INVALID_ATTACHMENT_ID",
    "INVALID_ARTIFACT_ID",
    "TOO_MANY_ATTACHMENTS",
    "TOO_MANY_ARTIFACTS",
    "ATTACHMENT_TOO_LARGE",
    "COLLAB_ATTACHMENT_BUDGET_EXCEEDED",
    "ATTACHMENT_SHREDDED",
    "MIME_MISMATCH",
    "UNSUPPORTED_MEDIA_TYPE",
    "PROVIDER_UNSUPPORTED_ATTACHMENT",
    "TARGET_NO_ISOLATED_SESSION",
    "RELAY_MEDIA_CAPABILITY_UNSUPPORTED",
    "RELAY_OUTBOUND_ARTIFACT_FORBIDDEN",
    "RELAY_GRANT_INVALID",
    "RELAY_GRANT_EXPIRED",
    "IDEMPOTENCY_CONFLICT",
    "ATTACHMENT_INTEGRITY_MISMATCH",
    "OUTPUT_ARTIFACT_TOO_LARGE",
    "TOO_MANY_OUTPUT_ARTIFACTS",
    "MEDIA_CONCURRENCY_LIMIT",
    "MESSAGE_UNAVAILABLE",
    "REFERENCE_BATCH_LIMIT_EXCEEDED",
    "WORKSPACE_MISMATCH",
    "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
    "WORKSPACE_INVITE_INVALID",
    "CAPABILITY_RESTRICTED_MANUAL_BRIDGE",
    "CONNECTOR_NOT_READY",
    "NODE_HEARTBEAT_TIMEOUT",
    "HUB_RESTART_INTERRUPTED",
];

pub const COLLAB_RUN_WS_ALLOWLIST_KEYS: &[&str] = &[
    "runId",
    "collabThreadId",
    "collabScopeKey",
    "batchId",
    "sourceConversationId",
    "sourceMessageId",
    "callerRoute",
    "callerDisplayName",
    "targetRoute",
    "targetDisplayName",
    "targetAccountAlias",
    "topicKey",
    "turnIndex",
    "state",
    "stageLabel",
    "isActive",
    "retryable",
    "errorCode",
    "recoveryAction",
    "startedAtMs",
    "updatedAtMs",
    "completedAtMs",
    "forwardedAttachmentCount",
    "outputArtifactCount",
    "mediaDeliveryStatus",
    "unsupportedMediaReason",
];

pub const COLLAB_THREAD_WS_ALLOWLIST_KEYS: &[&str] = &[
    "collabThreadId",
    "collabScopeKey",
    "sourceConversationId",
    "callerRoute",
    "targetRoute",
    "topicKey",
    "topicLabel",
    "status",
    "turnCount",
    "lastRunId",
    "memoryVersion",
    "updatedAtMs",
    "archivedAtMs",
    "revokedAtMs",
];

pub struct ActiveCollabRunHandle {
    pub run_id: String,
    pub tenant_id: String,
    pub collab_thread_id: String,
    pub source_conversation_id: String,
    pub initiated_by_actor_id: String,
    pub initiated_device_id: String,
    pub caller_route: BotRouteTuple,
    pub target_route: BotRouteTuple,
    pub caller_connector_id: Option<String>,
    pub target_connector_id: Option<String>,
    pub cancel_tx: watch::Sender<bool>,
}

pub const DEFAULT_MAX_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;
pub const DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE: usize = 10;
pub const DEFAULT_MAX_STAGED_ATTACHMENTS_PER_ACCOUNT: usize = 20;
pub const DEFAULT_MAX_STAGED_BYTES_PER_ACCOUNT: usize = 64 * 1024 * 1024;
pub const DEFAULT_MAX_CONCURRENT_ATTACHMENT_UPLOADS: usize = 3;

/// RHEA-731 Multimodal Collaboration Capacity & Memory Guardrails (`MemoryMax=256M`)
pub const MAX_COLLAB_ATTACHMENTS: usize = 10;
pub const MAX_COLLAB_ARTIFACTS: usize = 5;
pub const MAX_COLLAB_ATTACHMENT_BYTES_PER_FILE: usize = 20 * 1024 * 1024;
pub const MAX_COLLAB_AGGREGATE_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_OUTPUT_ARTIFACTS_PER_RUN: usize = 4;
pub const MAX_OUTPUT_ARTIFACT_BYTES_PER_FILE: usize = 10 * 1024 * 1024;
pub const MAX_OUTPUT_ARTIFACTS_TOTAL_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_CONCURRENT_COLLAB_MEDIA_READS: usize = 3;

pub const ALLOWED_OUTPUT_ARTIFACT_MIMES: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "application/pdf",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "audio/wav",
    "audio/mpeg",
    "audio/ogg",
];
pub const STAGED_ATTACHMENT_TTL_MS: i64 = 24 * 60 * 60 * 1000;

pub struct ActiveRunEntry {
    pub tenant_id: String,
    pub account_id: String,
    pub actor_id: String,
    pub device_id: String,
    pub connector_id: String,
    pub conversation_id: String,
    pub source_message_id: Option<String>,
    pub caller_route_key: Option<String>,
    pub abort_reason: Arc<AtomicU8>,
    pub cancel_tx: watch::Sender<bool>,
    pub abort_handle: tokio::task::AbortHandle,
}

#[derive(Debug, Clone)]
pub enum WsOutgoingSignal {
    Text(String),
    RevokeAndClose {
        code: u16,
        reason: String,
        frame_json: String,
    },
    /// Sent only if the receiver still has the grant at that moment.
    Manage(manage::ManageNotice),
}

#[derive(Debug, Clone)]
pub struct ActiveWsSession {
    pub ws_id: String,
    pub tenant_id: String,
    pub account_id: String,
    pub owner_id: String,
    pub device_id: String,
    pub subscribed_conversations: HashSet<String>,
    pub client_capabilities: HashSet<String>,
    pub tx: mpsc::UnboundedSender<WsOutgoingSignal>,
    pub revoke_tx: watch::Sender<bool>,
}

#[derive(Debug, Clone)]
pub struct HubConfig {
    pub hub_id: String,
    pub bootstrap_token: String,
    pub master_key_base64url: String,
    pub build_commit: String,
    pub built_at: String,
    pub updated_at: String,
    pub deployment_mode: String,
    pub access_ttl_ms: i64,
    pub allow_self_registration: bool,
    pub require_replay_headers: bool,
    pub allow_loopback_connectors: bool,
    pub allow_synthetic_relay: bool,
    pub allow_live_grok_routine_requests: bool,
    pub allowed_origins: Vec<String>,
    pub public_origin: Option<String>,
    pub web_dist_dir: Option<std::path::PathBuf>,
    pub bind_policy: crate::security::BindPolicy,
    pub trust_proxy: bool,
    pub direct_tls: bool,
    pub cookie_refresh_mode: CookieRefreshMode,
    pub pre_auth_max_requests: usize,
    pub login_max_failures: usize,
    pub online_heartbeat_window_ms: i64,
    pub max_attachment_bytes: usize,
    pub max_attachments_per_message: usize,
    pub max_staged_attachments_per_account: usize,
    pub max_staged_bytes_per_account: usize,
    pub max_concurrent_attachment_uploads: usize,
    pub oauth: crate::oauth::OAuthConfig,
    /// `None` keeps management off.
    pub manage: Option<crate::manage::ManageConfig>,
}

impl Default for HubConfig {
    fn default() -> Self {
        Self {
            hub_id: "hub-rust-local".to_string(),
            bootstrap_token: random_base64url(32),
            master_key_base64url: crate::crypto::generate_master_key_base64url(),
            build_commit: option_env!("BOTARK_BUILD_COMMIT")
                .unwrap_or("dev")
                .to_string(),
            built_at: option_env!("BOTARK_BUILT_AT")
                .unwrap_or("1970-01-01T00:00:00Z")
                .to_string(),
            updated_at: option_env!("BOTARK_BUILT_AT")
                .unwrap_or("1970-01-01T00:00:00Z")
                .to_string(),
            deployment_mode: "rust_hub_isolated_lab".to_string(),
            access_ttl_ms: DEFAULT_ACCESS_TTL_MS,
            allow_self_registration: false,
            require_replay_headers: true,
            allow_loopback_connectors: false,
            allow_synthetic_relay: false,
            allow_live_grok_routine_requests: false,
            allowed_origins: Vec::new(),
            public_origin: None,
            web_dist_dir: None,
            bind_policy: crate::security::BindPolicy::Loopback,
            trust_proxy: false,
            direct_tls: false,
            cookie_refresh_mode: CookieRefreshMode::Disabled,
            pre_auth_max_requests: 2000,
            login_max_failures: 5,
            online_heartbeat_window_ms: DEFAULT_ONLINE_HEARTBEAT_WINDOW_MS,
            max_attachment_bytes: DEFAULT_MAX_ATTACHMENT_BYTES,
            max_attachments_per_message: DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE,
            max_staged_attachments_per_account: DEFAULT_MAX_STAGED_ATTACHMENTS_PER_ACCOUNT,
            max_staged_bytes_per_account: DEFAULT_MAX_STAGED_BYTES_PER_ACCOUNT,
            max_concurrent_attachment_uploads: DEFAULT_MAX_CONCURRENT_ATTACHMENT_UPLOADS,
            oauth: crate::oauth::OAuthConfig::default(),
            manage: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiptKind {
    UpgradeJsonToCookie,
    CookieToCookie,
}

impl ReceiptKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UpgradeJsonToCookie => "upgrade_json_to_cookie",
            Self::CookieToCookie => "cookie_to_cookie",
        }
    }
}

#[derive(Debug, Clone)]
pub struct PendingCookieRefreshReceipt {
    pub kind: ReceiptKind,
    pub attempt_id_hash: String,
    pub prev_rt_hash: String,
    pub next_access_token_hash: String,
    pub expected_device_id: String,
    pub expected_device_key_fp: String,
    pub expected_account_id: String,
    pub expected_origin: String,
    pub expires_at_ms: i64,
    pub consumed: bool,
    pub sealed_iv: [u8; 12],
    pub sealed_ciphertext: Zeroizing<Vec<u8>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedCookieRefreshReceiptPayload {
    pub next_cookie_header: String,
    pub next_access_token: String,
    pub next_csrf_token: String,
    pub signing_key_base64_url: String,
    pub device: DeviceGrantView,
    pub credential: ShortLivedSessionCredential,
    pub user: Option<HubUserView>,
}

#[derive(Debug, Clone, Copy)]
pub struct CookieTransportSpec<'a> {
    pub canonical_origin: &'a str,
    pub scheme: EffectiveScheme,
    pub listen_port: u16,
    pub expected_cookie_name: &'a str,
}

#[derive(Debug, Clone)]
pub struct CookieIssuedSession {
    pub user: Option<HubUserView>,
    pub issued: IssuedDeviceCredentials,
    pub csrf_token: String,
    pub set_cookie_header: String,
    pub recovered_from_receipt: bool,
}

#[derive(Debug, Clone)]
pub struct CookieAuthError {
    pub error: HubError,
    pub clear_cookie_header: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct PendingStorageCompensation {
    pub vault_rollback_pending: bool,
    pub security_state_rollback_pending: bool,
}

mod undo;

pub struct HubInner {
    evicted_config: Option<Vec<ConfigSyncEventRecord>>,
    pub event_log: EventLogSnapshot,
    pub content_slots: ContentSlotsSnapshot,
    pub security_state: SecurityStateSnapshot,
    pub users_state: UserAuthStateSnapshot,
    pub vault: ConnectorVaultState,
    pub pending_compensation: PendingStorageCompensation,
    replay: Mutex<crate::replay::ReplayState>,
    last_seen: Mutex<HashMap<String, i64>>,
    pub auth_replay_guard: ReplayGuard,
    pub bootstrap_limiter: RateLimiter,
    pub device_limiter: Mutex<RateLimiter>,
    pub ref_resolve_limiter: WeightedRateLimiter,
    pub login_failures: LoginFailureTracker,
    pub ws_sessions: HashMap<String, ActiveWsSession>,
    pub run_chunks: HashMap<String, ConnectorRunChunk>,
    /// Ephemeral in-memory single-use recovery receipts for lost `Set-Cookie` responses (never persisted).
    pub pending_cookie_receipts: HashMap<String, PendingCookieRefreshReceipt>,
}

pub struct HubEngine {
    pre_auth_limiter: Mutex<RateLimiter>,
    health_policy: Mutex<RegistrationPolicy>,
    relay_signals: Mutex<HashMap<String, Arc<tokio::sync::Notify>>>,
    relay: std::sync::Mutex<HashMap<String, relay::Job>>,
    pub(crate) relay_attachment_grants: std::sync::Mutex<HashMap<String, relay::RelayAttachmentGrant>>,
    pub(crate) relay_progress_throttle: std::sync::Mutex<HashMap<String, i64>>,
    relay_claim_tickets: std::sync::atomic::AtomicU64,
    /// Per tenant and node: the ticket of its newest valid claim request.
    relay_claim_slots: std::sync::Mutex<HashMap<(String, String), Arc<std::sync::Mutex<u64>>>>,
    /// Per tenant: how many bots consultations may be asking at once.
    consult_slots: std::sync::Mutex<HashMap<String, Arc<tokio::sync::Semaphore>>>,
    pub friend_mcp_tokens: crate::friend_mcp::FriendMcpTokenRegistry,
    pub grok_routine: Arc<crate::grok_routine::GrokRoutineBridge>,
    pub(crate) grok_routine_collab_links:
        RwLock<HashMap<String, grok_collab::GrokRoutineCollabLink>>,
    pub(crate) cookie_bind_key: Zeroizing<[u8; 32]>,
    pub(crate) csrf_key: Zeroizing<[u8; 32]>,
    pub(crate) receipt_seal_key: Zeroizing<[u8; 32]>,
    pub google_jwks: Arc<crate::google_jwks::GoogleJwksCache>,
    pub config: HubConfig,
    pub storage: Arc<dyn StorageBackend>,
    pub context_governance: Arc<ContextGovernanceEngine>,
    pub upload_semaphore: Arc<Semaphore>,
    pub collab_media_semaphore: Arc<Semaphore>,
    pub active_runs: RwLock<HashMap<String, ActiveRunEntry>>,
    pub connector_run_flights:
        std::sync::Mutex<connector_dedup::ConnectorRunFlightRegistry>,
    pub(crate) invite_preview_limiter: std::sync::Mutex<RateLimiter>,
    pub(crate) invite_preview_audit_throttle: std::sync::Mutex<HashMap<String, i64>>,
    pub collab_cancel_tokens: RwLock<HashMap<String, ActiveCollabRunHandle>>,
    /// Locked after `inner`, never before.
    manage: Option<Mutex<crate::manage::ManageCore>>,
    pub(crate) manage_signal: tokio::sync::Notify,
    pub inner: RwLock<HubInner>,
}

fn normalize_tenant(tenant_id: Option<&str>) -> String {
    tenant_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_TENANT_ID)
        .to_string()
}

fn conv_composite_key(tenant_id: &str, conversation_id: &str) -> String {
    format!("{}::{}", tenant_id, conversation_id)
}

pub fn normalize_audit_action(raw: &str) -> String {
    if ALLOWED_AUDIT_ACTIONS.contains(&raw) {
        raw.to_string()
    } else {
        "unknown".to_string()
    }
}

pub fn normalize_audit_reason(raw: Option<&str>) -> String {
    normalize_audit_reason_for_outcome(
        raw,
        if raw.is_none() || matches!(raw, Some("OK" | "APPROVAL_GRANTED")) {
            "allow"
        } else {
            "deny"
        },
    )
}

pub fn normalize_audit_reason_for_outcome(raw: Option<&str>, outcome: &str) -> String {
    match raw {
        Some(r) if ALLOWED_AUDIT_REASONS.contains(&r) && (outcome == "allow" || r != "OK") => {
            r.into()
        }
        _ if outcome == "allow" => "OK".into(),
        _ => "UNKNOWN_DENY".into(),
    }
}

fn parse_semver(raw: &str) -> Option<(u32, u32, u32)> {
    let parts: Vec<&str> = raw.trim().split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let a = parts[0].parse().ok()?;
    let b = parts[1].parse().ok()?;
    let c = parts[2].parse().ok()?;
    Some((a, b, c))
}

impl HubEngine {
    pub fn new(mut config: HubConfig, storage: Arc<dyn StorageBackend>) -> HubResult<Arc<Self>> {
        if let Some(ref raw_origin) = config.public_origin {
            let normalized = crate::security::normalize_and_validate_public_origin(
                raw_origin,
                &config.allowed_origins,
            )?;
            config.public_origin = Some(normalized);
        }
        let mut event_log = storage.load_event_log()?.unwrap_or_default();
        let startup_now = now_ms();
        let reconciled = Self::reconcile_collab_runs_on_startup_locked(&mut event_log, startup_now)
            + Self::reconcile_connector_run_dedup_on_startup_locked(&mut event_log, startup_now)
            + Self::reconcile_group_relay_jobs_on_startup_locked(&mut event_log, startup_now);
        if reconciled > 0 {
            storage.save_event_log(&event_log)?;
        }
        let mut content_slots = storage.load_content_slots()?.unwrap_or_default();
        if consult::reconcile_on_startup(&mut event_log, &mut content_slots.slots, startup_now) > 0 {
            storage.save_content_slots(&content_slots)?;
            storage.save_event_log(&event_log)?;
        }
        Self::finish_deletes(storage.as_ref(), &mut event_log, &mut content_slots)?;
        let mut security_state = storage
            .load_security_state()?
            .unwrap_or_else(|| SecurityStateSnapshot::new_with_secret(random_base64url(32)));
        if security_state.cursor_secret_base64_url.len() < 16 {
            security_state.cursor_secret_base64_url = random_base64url(32);
        }
        let mut users_state = storage.load_users_state()?.unwrap_or_default();
        upgrade_users(&mut users_state, storage.as_ref())?;
        let vault_snap = storage.load_connectors_vault()?;
        let mut vault = ConnectorVaultState::new(
            config.hub_id.clone(),
            &config.master_key_base64url,
            config.allow_loopback_connectors,
            vault_snap,
        )?;
        // Fail-closed startup reconciliation (RHEA-791 P1-2):
        // 1. If a prior directory/vault double-write failed both `save_event_log` and
        //    compensating `save_connectors_vault`, the connector record's `config_version` is
        //    strictly ahead of its authoritative committed `dir_bot.config_version` in
        //    `event_log.bots` (independent of global `event_log.config_seq`).
        //    Restore synced metadata from `event_log.bots` and persist before serving.
        let mut vault_reconciled = false;
        for rec in vault.records.values_mut() {
            if rec.revoked {
                continue;
            }
            if let Some(dir_bot) = event_log.bots.iter().find(|b| {
                b.tenant_id == rec.tenant_id
                    && b.route.hub_id == rec.hub_id
                    && b.route.provider_id == rec.provider_id
                    && b.route.account_id == rec.account_id
                    && b.route.bot_id == rec.bot_id
            }) {
                if rec.config_version > dir_bot.config_version {
                    rec.alias = dir_bot.display_name.clone();
                    rec.config.avatar = dir_bot.avatar.clone();
                    rec.config.role = dir_bot.role.clone();
                    rec.config.group_id = dir_bot.group_id.clone();
                    rec.config_version = dir_bot.config_version;
                    vault_reconciled = true;
                }
            }
        }
        if vault_reconciled {
            storage.save_connectors_vault(&vault.to_snapshot())?;
        }
        // 2. If a prior `create_conversation` wrote `security_state` idempotency and failed both
        //    `save_event_log` and compensating `save_security_state`, prune dangling uncommitted
        //    `createConversation:*` entries whose conversation & event never reached `event_log`.
        let before_idem_len = security_state.idempotency.len();
        security_state.idempotency.retain(|entry| {
            if !entry.key.starts_with("createConversation:") {
                return true;
            }
            let Some(conv_id) = entry.response.get("conversationId").and_then(|v| v.as_str()) else {
                return true;
            };
            let tenant_id = entry
                .response
                .get("tenantId")
                .and_then(|v| v.as_str())
                .unwrap_or("default");
            event_log
                .conversations
                .iter()
                .any(|c| c.tenant_id == tenant_id && c.conversation_id == conv_id)
                || event_log.events.iter().any(|ev| ev.event_id == entry.event_id)
        });
        if security_state.idempotency.len() != before_idem_len {
            storage.save_security_state(&security_state)?;
        }

        let mut replay = crate::replay::ReplayState::new(&security_state);
        if storage.backend_name() == "encrypted-files" {
            replay.save(storage.as_ref(), &security_state)?;
            security_state.replay_split = true;
            storage.save_security_state(&security_state)?;
        }
        let auth_replay_guard = ReplayGuard::new(
            DEFAULT_HTTP_REPLAY_SKEW_MS,
            8192,
            &users_state.seen_nonces,
        );
        let pre_auth_limiter = RateLimiter::new(config.pre_auth_max_requests, 60_000);
        let device_limiter = RateLimiter::new(2000, 60_000);
        let login_failures = LoginFailureTracker::new(config.login_max_failures, 60_000);
        let upload_permits = config.max_concurrent_attachment_uploads.max(1);
        let grok_routine = crate::grok_routine::GrokRoutineBridge::new(
            crate::grok_routine::GrokRoutineBridgeConfig {
                allow_loopback_stub: config.allow_loopback_connectors,
                allow_live_external_requests: config.allow_live_grok_routine_requests,
                require_callback_signature: true,
                ..crate::grok_routine::GrokRoutineBridgeConfig::default()
            },
        );

        let cookie_bind_key =
            derive_cookie_bind_key(&config.master_key_base64url, &config.hub_id)?;
        let csrf_key = derive_csrf_key(&config.master_key_base64url, &config.hub_id)?;
        let mut receipt_seal_key = Zeroizing::new([0u8; 32]);
        receipt_seal_key.copy_from_slice(&random_bytes(32));

        let manage = Self::open_manage(&config, storage.backend_name());
        let hub = Arc::new(Self {
            manage,
            manage_signal: Default::default(),
            pre_auth_limiter: Mutex::new(pre_auth_limiter),
            health_policy: Mutex::new(users_state.registration_policy),
            relay_signals: Default::default(),
            config,
            storage,
            context_governance: ContextGovernanceEngine::new(),
            upload_semaphore: Arc::new(Semaphore::new(upload_permits)),
            collab_media_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_COLLAB_MEDIA_READS)),
            active_runs: RwLock::new(HashMap::new()),
            connector_run_flights: Default::default(),
            invite_preview_limiter: std::sync::Mutex::new(RateLimiter::new(5, 60_000)),
            invite_preview_audit_throttle: std::sync::Mutex::new(HashMap::new()),
            relay: Default::default(),
            relay_attachment_grants: Default::default(),
            relay_progress_throttle: Default::default(),
            relay_claim_tickets: Default::default(),
            relay_claim_slots: Default::default(),
            consult_slots: Default::default(),
            friend_mcp_tokens: crate::friend_mcp::FriendMcpTokenRegistry::new(),
            grok_routine,
            grok_routine_collab_links: RwLock::new(HashMap::new()),
            cookie_bind_key,
            csrf_key,
            receipt_seal_key,
            google_jwks: Arc::new(crate::google_jwks::GoogleJwksCache::new()),
            collab_cancel_tokens: RwLock::new(HashMap::new()),
            inner: RwLock::new(HubInner {
                evicted_config: None,
                event_log,
                content_slots,
                security_state,
                users_state,
                vault,
                pending_compensation: PendingStorageCompensation::default(),
                replay: Mutex::new(replay),
                last_seen: Default::default(),
                auth_replay_guard,
                bootstrap_limiter: RateLimiter::new(5, 60000),
                device_limiter: Mutex::new(device_limiter),
                ref_resolve_limiter: WeightedRateLimiter::new(
                    message_refs::RESOLVE_RATE_LIMIT_REQUESTS_PER_60S,
                    message_refs::RESOLVE_RATE_LIMIT_REFS_PER_60S,
                    message_refs::RESOLVE_RATE_LIMIT_WINDOW_MS,
                ),
                login_failures,
                ws_sessions: HashMap::new(),
                run_chunks: HashMap::new(),
                pending_cookie_receipts: HashMap::new(),
            }),
        });
        let _ = hub.grok_routine.hub.set(Arc::downgrade(&hub));
        hub.manage_tick();
        Ok(hub)
    }

    pub(crate) fn relay_signal(&self, tenant: &str) -> Arc<tokio::sync::Notify> {
        self.relay_signals
            .lock()
            .unwrap()
            .entry(tenant.to_owned())
            .or_default()
            .clone()
    }

    fn persist_event_log(&self, inner: &HubInner) -> HubResult<()> {
        self.storage.save_event_log(&inner.event_log)
    }

    fn persist_content_slots(&self, inner: &HubInner) -> HubResult<()> {
        self.storage.save_content_slots(&inner.content_slots)
    }

    pub(crate) fn persist_security_state(&self, inner: &mut HubInner) -> HubResult<()> {
        inner
            .replay
            .get_mut()
            .unwrap()
            .checkpoint(&mut inner.security_state);
        let seen = inner.last_seen.get_mut().unwrap();
        for d in &mut inner.security_state.devices {
            if let Some(ts) = seen.remove(&d.device_id) {
                d.last_seen_at_ms = d.last_seen_at_ms.max(ts);
            }
        }
        let fence = inner.security_state.manage_fence;
        if let Some(open) = self.manage_open_fence() {
            inner.security_state.manage_fence = open;
        }
        let saved = self.storage.save_security_state(&inner.security_state);
        if saved.is_err() {
            inner.security_state.manage_fence = fence;
        }
        saved
    }

    pub(crate) fn persist_users_state(&self, inner: &mut HubInner) -> HubResult<()> {
        inner.users_state.seen_nonces = inner.auth_replay_guard.export_entries(now_ms());
        self.storage.save_users_state(&inner.users_state)?;
        *self.health_policy.lock().unwrap() = inner.users_state.registration_policy;
        Ok(())
    }

    fn persist_vault(&self, inner: &HubInner) -> HubResult<()> {
        self.storage.save_connectors_vault(&inner.vault.to_snapshot())
    }

    pub(crate) fn reconcile_pending_compensation_locked(&self, inner: &mut HubInner) -> HubResult<()> {
        if inner.pending_compensation.vault_rollback_pending {
            self.persist_vault(inner).map_err(|e| {
                HubError::internal(format!(
                    "Vault compensation recovery still pending (fail-closed): {}",
                    e.message
                ))
            })?;
            inner.pending_compensation.vault_rollback_pending = false;
        }
        if inner.pending_compensation.security_state_rollback_pending {
            self.persist_security_state(inner).map_err(|e| {
                HubError::internal(format!(
                    "Security state compensation recovery still pending (fail-closed): {}",
                    e.message
                ))
            })?;
            inner.pending_compensation.security_state_rollback_pending = false;
        }
        Ok(())
    }

    /// Fail-closed barrier before serving reads when an earlier compensating storage rollback
    /// failed: retries reconciliation and refuses to expose split-brain state until disk catches up.
    pub fn ensure_storage_consistent(&self) -> HubResult<()> {
        {
            let inner = self.inner.read().unwrap();
            if !inner.pending_compensation.vault_rollback_pending
                && !inner.pending_compensation.security_state_rollback_pending
            {
                return Ok(());
            }
        }
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)
    }

    // -----------------------------------------------------------------------
    // Handshake, Health & Stats
    // -----------------------------------------------------------------------

    pub fn handshake_info(&self) -> HubHandshakeInfo {
        let mut capabilities = vec![
            "workspace-contacts/1".to_string(),
            "collab-runs-v1".to_string(),
            "prompt-templates-v1".to_string(),
            "export-v1".to_string(),
            "relay-caps-v1".to_string(),
            "capability-negotiation-v1".to_string(),
            "omit-unused-signing-key-v1".to_string(),
            "message_permalink_v1".to_string(),
            "cross_conversation_references_v1".to_string(),
            user_fields::BOT_USER_FIELDS_CAPABILITY.to_string(),
            bot_groups::BOT_GROUP_SYNC_CAPABILITY.to_string(),
            consult::CAPABILITY.to_string(),
        ];
        if self.config.cookie_refresh_mode == CookieRefreshMode::Enabled {
            capabilities.push("auth-cookie-refresh-v1".to_string());
        }
        if self.manage_enabled() {
            capabilities.push(manage::MANAGE_CAPABILITY.to_string());
        }
        HubHandshakeInfo {
            hub_id: self.config.hub_id.clone(),
            hub_version: DEFAULT_HUB_VERSION.to_string(),
            protocol_version: DEFAULT_PROTOCOL_VERSION.to_string(),
            supported_protocol_versions: vec![DEFAULT_PROTOCOL_VERSION.to_string()],
            min_client_version: DEFAULT_MIN_CLIENT_VERSION.to_string(),
            recommended_client_version: Some(DEFAULT_HUB_VERSION.to_string()),
            read_only_degraded_supported: true,
            capabilities,
            supported_transports: vec![
                "http".to_string(),
                "ws".to_string(),
                "bearer_header_auth".to_string(),
                "ws_ticket_auth".to_string(),
            ],
            ws_path: WS_PATH.to_string(),
            server_time_ms: now_ms(),
            public_origin: self.config.public_origin.clone(),
        }
    }

    pub fn web_dist_mounted(&self) -> bool {
        self.config
            .web_dist_dir
            .as_ref()
            .map(|d| d.join("index.html").is_file())
            .unwrap_or(false)
    }

    fn read_mounted_web_build_info(&self) -> Option<Value> {
        let dist_dir = self.config.web_dist_dir.as_ref()?;
        let path = dist_dir.join("build-info.json");
        let raw = std::fs::read_to_string(path).ok()?;
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        let obj = parsed.as_object()?;
        let mut out = serde_json::Map::new();
        for key in ["buildCommit", "commit", "builtAt", "updatedAt", "version"] {
            if let Some(Value::String(s)) = obj.get(key) {
                let clean = s.trim();
                if !clean.is_empty() && clean.len() <= 128 && assert_no_secrets(clean, None).is_ok() {
                    out.insert(key.to_string(), Value::String(clean.to_string()));
                }
            }
        }
        if out.is_empty() {
            None
        } else {
            Some(Value::Object(out))
        }
    }

    pub fn negotiate_capabilities(&self, client_caps: &[String]) -> Vec<String> {
        let server_caps = self.handshake_info().capabilities;
        server_caps
            .into_iter()
            .filter(|sc| client_caps.iter().any(|cc| cc == sc))
            .collect()
    }

    pub fn health_payload(&self, client_version: Option<&str>) -> Value {
        self.health_payload_with_capabilities(client_version, &[])
    }

    pub fn health_payload_with_capabilities(
        &self,
        client_version: Option<&str>,
        client_caps: &[String],
    ) -> Value {
        let hs = self.handshake_info();
        let web_mounted = self.web_dist_mounted();
        let web_build = if web_mounted {
            self.read_mounted_web_build_info()
        } else {
            None
        };

        let compatibility = client_version.map(|cv| {
            let parsed_client = parse_semver(cv);
            let parsed_min = parse_semver(&hs.min_client_version).unwrap_or((0, 27, 0));
            match parsed_client {
                None => json!({
                    "compatible": false,
                    "upgradeRequired": true,
                    "mode": "upgrade_required_blocked",
                    "reasonCode": "invalid_client_version",
                    "clientVersion": cv,
                    "minClientVersion": hs.min_client_version,
                    "preserveLocalData": true,
                    "preserveOfflineOutbox": true
                }),
                Some(v) if v < parsed_min => json!({
                    "compatible": false,
                    "upgradeRequired": true,
                    "mode": "read_only_degraded",
                    "reasonCode": "client_version_below_hub_minimum",
                    "clientVersion": cv,
                    "minClientVersion": hs.min_client_version,
                    "preserveLocalData": true,
                    "preserveOfflineOutbox": true
                }),
                Some(_) => json!({
                    "compatible": true,
                    "upgradeRequired": false,
                    "mode": "full",
                    "reasonCode": "ok",
                    "clientVersion": cv,
                    "minClientVersion": hs.min_client_version,
                    "preserveLocalData": true,
                    "preserveOfflineOutbox": true
                }),
            }
        });

        let mut proxy_block = json!({
            "ok": true,
            "webDistMounted": web_mounted,
            "mode": if web_mounted { "web_dist_mounted" } else { "diagnostic_status_page" },
            "buildCommit": self.config.build_commit,
            "builtAt": self.config.built_at,
            "updatedAt": self.config.updated_at
        });
        if let Some(wb) = web_build {
            proxy_block["webBuild"] = wb;
        }

        // P1-4: Unauthenticated /health exposes ONLY non-sensitive runtime/version/auth metadata;
        // internal operational counters live behind authenticated GET /api/hub/v1/stats.
        let mut payload = json!({
            "ok": true,
            "runtime": "rust",
            "storageBackend": self.storage.backend_name(),
            "protocol": "hub-prototype-v1",
            "hubId": hs.hub_id,
            "publicOrigin": hs.public_origin,
            "hubVersion": hs.hub_version,
            "buildCommit": self.config.build_commit,
            "builtAt": self.config.built_at,
            "updatedAt": self.config.updated_at,
            "protocolVersion": hs.protocol_version,
            "supportedProtocolVersions": hs.supported_protocol_versions,
            "minClientVersion": hs.min_client_version,
            "recommendedClientVersion": hs.recommended_client_version,
            "readOnlyDegradedSupported": hs.read_only_degraded_supported,
            "capabilities": hs.capabilities,
            "supportedTransports": hs.supported_transports,
            "wsPath": hs.ws_path,
            "serverTimeMs": hs.server_time_ms,
            "handshake": hs,
            "deploymentMode": self.config.deployment_mode,
            "tlsEnabled": false,
            "replayProtection": self.config.require_replay_headers,
            "webDistMounted": web_mounted,
            "proxy": proxy_block,
            "auth": {
                "enabled": true,
                "protocol": "botark-user-auth/1.0",
                "selfRegistrationEnabled": false,
                "registrationPolicy": *self.health_policy.lock().unwrap(),
                "oauthProviders": self.oauth_enabled_providers(),
                "endpoints": USER_AUTH_ENDPOINTS
            }
        });
        if let Some(comp) = compatibility {
            payload["compatibility"] = comp;
        }
        if !client_caps.is_empty() {
            payload["negotiatedCapabilities"] = json!(self.negotiate_capabilities(client_caps));
        }
        payload
    }

    pub fn authenticated_stats_payload(&self, ctx: &RequestContext) -> Value {
        let inner = self.inner.read().unwrap();
        let tenant_convs = inner
            .event_log
            .conversations
            .iter()
            .filter(|c| c.tenant_id == ctx.tenant_id && c.account_id == ctx.account_id)
            .count();
        let tenant_devices = inner
            .security_state
            .devices
            .iter()
            .filter(|d| d.tenant_id == ctx.tenant_id && d.account_id == ctx.account_id)
            .count();
        let tenant_ws = inner
            .ws_sessions
            .values()
            .filter(|s| s.tenant_id == ctx.tenant_id && s.account_id == ctx.account_id)
            .count();
        json!({
            "ok": true,
            "hubId": self.config.hub_id,
            "runtime": "rust",
            "buildCommit": self.config.build_commit,
            "builtAt": self.config.built_at,
            "updatedAt": self.config.updated_at,
            "stats": {
                "latestLogSeq": inner.event_log.latest_log_seq,
                "minRetainedLogSeq": inner.event_log.min_retained_log_seq,
                "latestConfigSeq": inner.event_log.config_seq,
                "minRetainedConfigSeq": inner.event_log.min_retained_config_seq,
                "conversationCount": tenant_convs,
                "deviceCount": tenant_devices,
                "activeWsConnections": tenant_ws
            }
        })
    }

    // -----------------------------------------------------------------------
    // Audit Logging (Strictly Allowlisted, Zero Free-Text)
    // -----------------------------------------------------------------------

    pub(crate) fn push_audit(
        inner: &mut HubInner,
        action: &str,
        outcome: &str,
        tenant_id: Option<&str>,
        actor_id: Option<&str>,
        device_id: Option<&str>,
        conversation_id: Option<&str>,
        resource_kind: Option<&str>,
        resource_id: Option<&str>,
        reason_code: Option<&str>,
    ) {
        Self::push_audit_with_metrics(
            inner,
            action,
            outcome,
            tenant_id,
            actor_id,
            device_id,
            conversation_id,
            resource_kind,
            resource_id,
            reason_code,
            None,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn push_audit_with_metrics(
        inner: &mut HubInner,
        action: &str,
        outcome: &str,
        tenant_id: Option<&str>,
        actor_id: Option<&str>,
        device_id: Option<&str>,
        conversation_id: Option<&str>,
        resource_kind: Option<&str>,
        resource_id: Option<&str>,
        reason_code: Option<&str>,
        metrics: Option<Value>,
    ) {
        let ts = now_ms();
        let entry = SecurityAuditEntry {
            target_user_id: resource_id
                .filter(|_| resource_kind == Some("user"))
                .map(String::from),
            audit_id: format!("aud_{}", generate_uuid_v7(ts)),
            at_ms: ts,
            action: normalize_audit_action(action),
            outcome: if outcome == "allow" {
                "allow".to_string()
            } else {
                "deny".to_string()
            },
            tenant_id: tenant_id.map(String::from),
            actor_id: actor_id.map(String::from),
            device_id: device_id.map(String::from),
            conversation_id: conversation_id.map(String::from),
            resource_kind: resource_kind.map(String::from),
            resource_id: resource_id.map(String::from),
            reason_code: normalize_audit_reason_for_outcome(reason_code, outcome),
            metrics,
        };
        inner.security_state.audit_log.push(entry);
        if inner.security_state.audit_log.len() > MAX_AUDIT_ENTRIES {
            let excess = inner.security_state.audit_log.len() - MAX_AUDIT_ENTRIES;
            inner.security_state.audit_log.drain(0..excess);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_security_audit(
        &self,
        action: &str,
        outcome: &str,
        tenant_id: Option<&str>,
        actor_id: Option<&str>,
        device_id: Option<&str>,
        resource_kind: Option<&str>,
        resource_id: Option<&str>,
        reason_code: Option<&str>,
    ) {
        let mut inner = self.inner.write().unwrap();
        Self::push_audit(
            &mut inner,
            action,
            outcome,
            tenant_id,
            actor_id,
            device_id,
            None,
            resource_kind,
            resource_id,
            reason_code,
        );
        let _ = self.persist_security_state(&mut inner);
    }

    pub fn list_audit_entries(&self, tenant_id: Option<&str>) -> Vec<SecurityAuditEntry> {
        let inner = self.inner.read().unwrap();
        inner
            .security_state
            .audit_log
            .iter()
            .filter(|e| tenant_id.is_none_or(|t| e.tenant_id.as_deref() == Some(t)))
            .cloned()
            .collect()
    }

    // -----------------------------------------------------------------------
    // Pre-Auth Rate Limit & Replay Protection
    // -----------------------------------------------------------------------

    pub fn enforce_pre_auth_rate_limit(&self, client_ip: &str) -> HubResult<()> {
        let res = self
            .pre_auth_limiter
            .lock()
            .unwrap()
            .consume(&format!("pre:{}", client_ip), now_ms());
        if res.is_err() {
            let mut inner = self.inner.write().unwrap();
            // Correlate denials within this process without persisting raw addresses.
            static SALT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
            let salt = SALT.get_or_init(|| random_hex(32));
            let tag = sha256_hex(&format!("{salt}:{client_ip}"));
            Self::push_audit(
                &mut inner,
                "rate_limited",
                "deny",
                None,
                None,
                None,
                None,
                Some("client_ip"),
                Some(&tag),
                Some("RATE_LIMITED"),
            );
            let _ = self.persist_security_state(&mut inner);
        }
        res
    }

    pub fn verify_auth_replay(
        &self,
        scope_key: &str,
        ts_header: Option<&str>,
        nonce_header: Option<&str>,
    ) -> HubResult<()> {
        let has_either = ts_header.is_some() || nonce_header.is_some();
        if !self.config.require_replay_headers && !has_either {
            return Ok(());
        }
        let ts = ts_header
            .and_then(|s| s.trim().parse::<i64>().ok())
            .ok_or_else(|| {
                HubError::new(
                    "REPLAY_DETECTED",
                    "Invalid or missing request timestamp",
                    StatusCode::UNAUTHORIZED,
                )
            })?;
        let nonce = nonce_header.map(str::trim).unwrap_or("");
        let mut inner = self.inner.write().unwrap();
        let res = inner
            .auth_replay_guard
            .verify_and_consume(scope_key, ts, nonce, now_ms());
        if res.is_err() {
            Self::push_audit(
                &mut inner,
                "replay.blocked",
                "deny",
                None,
                None,
                None,
                None,
                Some("envelope"),
                None,
                Some("REPLAY_DETECTED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return res;
        }
        self.persist_users_state(&mut inner)
    }

    pub fn verify_http_replay(
        &self,
        ctx: &RequestContext,
        scope_key: &str,
        ts_header: Option<&str>,
        nonce_header: Option<&str>,
        client_seq_header: Option<&str>,
    ) -> HubResult<()> {
        let has_any = ts_header.is_some() || nonce_header.is_some() || client_seq_header.is_some();
        if !self.config.require_replay_headers && !has_any {
            return Ok(());
        }
        let ts = ts_header
            .and_then(|s| s.trim().parse::<i64>().ok())
            .ok_or_else(|| {
                HubError::new(
                    "REPLAY_DETECTED",
                    "Invalid or missing request timestamp",
                    StatusCode::UNAUTHORIZED,
                )
            })?;
        let nonce = nonce_header.map(str::trim).unwrap_or("");
        let client_seq = match client_seq_header {
            Some(raw) => {
                let v = raw.trim().parse::<u64>().map_err(|_| {
                    HubError::new(
                        "REPLAY_DETECTED",
                        "Invalid X-Hub-Client-Seq header",
                        StatusCode::UNAUTHORIZED,
                    )
                })?;
                Some(v)
            }
            None => None,
        };

        let res = {
            let inner = self.inner.read().unwrap();
            let mut replay = inner.replay.lock().unwrap();
            replay.commit(
                self.storage.as_ref(),
                &inner.security_state,
                &ctx.tenant_id,
                &ctx.device_id,
                scope_key,
                ts,
                nonce,
                client_seq,
            )
        };
        if res.as_ref().is_err_and(|e| e.code == "REPLAY_DETECTED") {
            let mut inner = self.inner.write().unwrap();
            Self::push_audit(
                &mut inner,
                "replay.blocked",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("envelope"),
                None,
                Some("REPLAY_DETECTED"),
            );
            let _ = self.persist_security_state(&mut inner);
        }
        res
    }

    pub fn verify_signed_envelope(
        &self,
        envelope: &SignedSyncEnvelope,
        peer_id: Option<&str>,
    ) -> HubResult<DeviceGrantView> {
        let mut inner = self.inner.write().unwrap();
        let now = now_ms();
        let idx = inner
            .security_state
            .devices
            .iter()
            .position(|d| d.device_id == envelope.device_id)
            .ok_or_else(|| HubError::unauthorized("Authentication failed"))?;

        ensure_principal_active_locked(&inner, &inner.security_state.devices[idx], false)?;
        let (
            tenant_id,
            account_id,
            owner_id,
            revoked,
            expired,
            session_ok,
            peer_ok,
            fp_ok,
            sig_ok,
            scopes,
        ) = {
            let d = &inner.security_state.devices[idx];
            (
                d.tenant_id.clone(),
                d.account_id.clone(),
                d.owner_id.clone(),
                d.revoked_at_ms.is_some(),
                now >= d.access_expires_at_ms,
                d.session_id == envelope.session_id,
                d.bound_peer_id
                    .as_deref()
                    .zip(peer_id)
                    .is_none_or(|(b, p)| b == p),
                safe_equal_str(&d.device_key_fingerprint, &envelope.device_key_fingerprint),
                verify_sync_envelope_signature(envelope, &d.signing_key_base64_url),
                d.scopes.clone(),
            )
        };

        if revoked {
            return Err(HubError::new(
                "DEVICE_REVOKED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }
        if expired {
            return Err(HubError::new(
                "TOKEN_EXPIRED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }
        if !session_ok || !peer_ok {
            return Err(HubError::unauthorized("Authentication failed"));
        }
        if !fp_ok || !sig_ok {
            return Err(HubError::new(
                "SIGNATURE_INVALID",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }
        if tenant_id != envelope.tenant_id || account_id != envelope.account_id {
            return Err(HubError::forbidden(
                "Envelope tenant or account does not match session",
            ));
        }

        let scope_key = format!("env:{}:{}", tenant_id, envelope.device_id);
        inner.replay.lock().unwrap().commit(
            self.storage.as_ref(),
            &inner.security_state,
            &tenant_id,
            &envelope.device_id,
            &scope_key,
            envelope.sent_at_ms,
            &envelope.nonce,
            Some(envelope.client_seq),
        )?;
        inner.security_state.devices[idx].last_seen_at_ms = now;

        let req_scope = match (envelope.resource_type.as_str(), envelope.action.as_str()) {
            ("tool", _) | (_, "execute") => "tool:invoke",
            ("attachment", _) => "attachment:read",
            ("device", "write") => "device:manage",
            (_, "write") => "sync:write",
            _ => "sync:read",
        };
        if !scopes.iter().any(|s| s == req_scope) {
            return Err(HubError::forbidden(
                "Insufficient device scope for requested action",
            ));
        }

        let view = DeviceGrantView::from(&inner.security_state.devices[idx]);
        Self::push_audit(
            &mut inner,
            "envelope.verified",
            "allow",
            Some(&tenant_id),
            Some(&owner_id),
            Some(&view.device_id),
            None,
            Some("envelope"),
            Some(&envelope.envelope_id),
            Some("OK"),
        );
        self.persist_security_state(&mut inner)?;
        Ok(view)
    }

    // -----------------------------------------------------------------------
    // User Auth (`users-state.json`)
    // -----------------------------------------------------------------------

    pub fn create_user(
        &self,
        username_raw: &str,
        password: &str,
        display_name: Option<&str>,
        tenant_id_raw: Option<&str>,
        account_id_raw: Option<&str>,
        user_id_raw: Option<&str>,
        role_raw: Option<&str>,
    ) -> HubResult<HubUserView> {
        let rec = prepare_user(
            username_raw,
            password,
            display_name,
            tenant_id_raw,
            account_id_raw,
            user_id_raw,
            role_raw.filter(|r| *r == "admin"),
            None,
        )?;
        let mut inner = self.inner.write().unwrap();
        let before = inner.users_state.clone();
        let view = insert_user(&mut inner, rec, None)?;
        self.commit_users(&mut inner, before)?;
        Ok(view)
    }

    pub fn ensure_user(
        &self,
        username: &str,
        password: &str,
        display_name: Option<&str>,
        tenant_id: Option<&str>,
        account_id: Option<&str>,
        user_id: Option<&str>,
        role: Option<&str>,
    ) -> HubResult<(HubUserView, bool)> {
        let norm_user = username.trim().to_ascii_lowercase();
        let norm_tenant = normalize_tenant(tenant_id);
        {
            let inner = self.inner.read().unwrap();
            if let Some(existing) = inner
                .users_state
                .users
                .iter()
                .find(|u| u.tenant_id == norm_tenant && u.username == norm_user)
            {
                return Ok((HubUserView::from(existing), false));
            }
        }
        let created = self.create_user(
            username,
            password,
            display_name,
            tenant_id,
            account_id,
            user_id,
            role,
        )?;
        Ok((created, true))
    }

    pub fn authenticate_password_and_login(
        &self,
        client_ip: &str,
        username_raw: &str,
        password: &str,
        tenant_id_raw: Option<&str>,
        device_name_raw: Option<&str>,
        platform_raw: Option<&str>,
        peer_id_raw: Option<&str>,
        requested_scopes: Option<Vec<String>>,
    ) -> HubResult<(HubUserView, IssuedDeviceCredentials)> {
        let username = username_raw.trim().to_ascii_lowercase();
        let tenant_id = normalize_tenant(tenant_id_raw);
        let fail_key = format!(
            "login-fail:{}:{}:{}",
            client_ip,
            tenant_id,
            if username.is_empty() { "_" } else { &username }
        );

        let now = now_ms();
        let stored_hash_opt = {
            let mut inner = self.inner.write().unwrap();
            if let Err(e) = inner.login_failures.assert_not_blocked(&fail_key, now) {
                Self::push_audit(
                    &mut inner,
                    "rate_limited",
                    "deny",
                    Some(&tenant_id),
                    None,
                    None,
                    None,
                    Some("device"),
                    None,
                    Some("RATE_LIMITED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(e);
            }
            inner
                .users_state
                .users
                .iter()
                .find(|u| {
                    u.tenant_id == tenant_id
                        && (u.username == username || u.email.as_deref() == Some(username.as_str()))
                })
                .and_then(|u| u.password_hash.clone().map(|hash| (hash, u.token_version)))
        };

        // Run scrypt outside write lock to avoid blocking concurrent requests!
        let valid = match &stored_hash_opt {
            None => {
                let _ = verify_password_scrypt(password, "invalid-placeholder");
                false
            }
            Some((hash, _)) => verify_password_scrypt(password, hash),
        };

        if !valid {
            let mut inner = self.inner.write().unwrap();
            inner.login_failures.record_failure(&fail_key, now_ms());
            Self::push_audit(
                &mut inner,
                "auth.failed",
                "deny",
                Some(&tenant_id),
                None,
                None,
                None,
                Some("device"),
                None,
                Some("UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::unauthorized("Authentication failed"));
        }

        let platform = normalize_platform(platform_raw)?;
        let device_name = device_name_raw
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("{}-client", platform));
        let scopes = resolve_requested_scopes(requested_scopes)?;

        let mut inner = self.inner.write().unwrap();
        inner.login_failures.clear(&fail_key);

        let user_view = {
            let rec = inner
                .users_state
                .users
                .iter_mut()
                .find(|u| {
                    u.tenant_id == tenant_id
                        && (u.username == username || u.email.as_deref() == Some(username.as_str()))
                })
                .ok_or_else(|| HubError::unauthorized("Authentication failed"))?;
            let ts = now_ms();
            check_status(rec, true)?;
            if stored_hash_opt.as_ref().map(|x| x.1) != Some(rec.token_version) {
                return Err(HubError::unauthorized("Login changed"));
            }
            rec.last_login_at_ms = Some(ts);
            rec.updated_at_ms = ts;
            HubUserView::from(&*rec)
        };
        self.persist_users_state(&mut inner)?;

        let issued = self.register_device_locked(
            &mut inner,
            &user_view.tenant_id,
            &user_view.account_id,
            &user_view.user_id,
            &device_name,
            &platform,
            peer_id_raw.map(str::trim).filter(|s| !s.is_empty()),
            scopes,
            None,
        )?;
        if let Some(dev) = inner
            .security_state
            .devices
            .iter_mut()
            .find(|d| d.device_id == issued.device.device_id)
        {
            dev.last_reauth_at_ms = Some(now_ms());
        }
        self.persist_security_state(&mut inner)?;
        Ok((user_view, issued))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn authenticate_password_and_login_cookie(
        &self,
        client_ip: &str,
        username_raw: &str,
        password: &str,
        tenant_id_raw: Option<&str>,
        device_name_raw: Option<&str>,
        platform_raw: Option<&str>,
        peer_id_raw: Option<&str>,
        requested_scopes: Option<Vec<String>>,
        spec: CookieTransportSpec<'_>,
    ) -> HubResult<CookieIssuedSession> {
        if self.config.cookie_refresh_mode != CookieRefreshMode::Enabled {
            self.record_security_audit(
                "auth.cookie_disabled_reauth",
                "deny",
                tenant_id_raw,
                None,
                None,
                Some("device"),
                None,
                Some("COOKIE_REFRESH_DISABLED"),
            );
            return Err(HubError::conflict(
                "COOKIE_REFRESH_DISABLED",
                "Cookie refresh login is disabled",
            ));
        }

        let username = username_raw.trim().to_ascii_lowercase();
        let tenant_id = normalize_tenant(tenant_id_raw);
        let fail_key = format!(
            "login-fail:{}:{}:{}",
            client_ip,
            tenant_id,
            if username.is_empty() { "_" } else { &username }
        );

        let now = now_ms();
        let stored_hash_opt = {
            let mut inner = self.inner.write().unwrap();
            if let Err(e) = inner.login_failures.assert_not_blocked(&fail_key, now) {
                Self::push_audit(
                    &mut inner,
                    "rate_limited",
                    "deny",
                    Some(&tenant_id),
                    None,
                    None,
                    None,
                    Some("device"),
                    None,
                    Some("RATE_LIMITED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(e);
            }
            inner
                .users_state
                .users
                .iter()
                .find(|u| {
                    u.tenant_id == tenant_id
                        && (u.username == username || u.email.as_deref() == Some(username.as_str()))
                })
                .and_then(|u| u.password_hash.clone().map(|hash| (hash, u.token_version)))
        };

        let valid = match &stored_hash_opt {
            None => {
                let _ = verify_password_scrypt(password, "invalid-placeholder");
                false
            }
            Some((hash, _)) => verify_password_scrypt(password, hash),
        };

        if !valid {
            let mut inner = self.inner.write().unwrap();
            inner.login_failures.record_failure(&fail_key, now_ms());
            Self::push_audit(
                &mut inner,
                "auth.failed",
                "deny",
                Some(&tenant_id),
                None,
                None,
                None,
                Some("device"),
                None,
                Some("UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::unauthorized("Authentication failed"));
        }

        let platform = normalize_platform(platform_raw)?;
        let device_name = device_name_raw
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("{}-client", platform));
        let scopes = resolve_requested_scopes(requested_scopes)?;

        let mut inner = self.inner.write().unwrap();
        inner.login_failures.clear(&fail_key);

        let user_view = {
            let rec = inner
                .users_state
                .users
                .iter_mut()
                .find(|u| {
                    u.tenant_id == tenant_id
                        && (u.username == username || u.email.as_deref() == Some(username.as_str()))
                })
                .ok_or_else(|| HubError::unauthorized("Authentication failed"))?;
            let ts = now_ms();
            check_status(rec, true)?;
            if stored_hash_opt.as_ref().map(|x| x.1) != Some(rec.token_version) {
                return Err(HubError::unauthorized("Login changed"));
            }
            rec.last_login_at_ms = Some(ts);
            rec.updated_at_ms = ts;
            HubUserView::from(&*rec)
        };
        self.persist_users_state(&mut inner)?;

        let issued = self.register_device_locked(
            &mut inner,
            &user_view.tenant_id,
            &user_view.account_id,
            &user_view.user_id,
            &device_name,
            &platform,
            peer_id_raw.map(str::trim).filter(|s| !s.is_empty()),
            scopes,
            Some(spec.canonical_origin),
        )?;
        if let Some(dev) = inner
            .security_state
            .devices
            .iter_mut()
            .find(|d| d.device_id == issued.device.device_id)
        {
            dev.last_reauth_at_ms = Some(now_ms());
        }
        self.persist_security_state(&mut inner)?;
        let csrf_binding_id = inner
            .security_state
            .devices
            .iter()
            .find(|d| d.device_id == issued.device.device_id)
            .and_then(|d| d.csrf_binding_id.clone())
            .ok_or_else(|| HubError::internal("Missing csrf_binding_id for cookie device"))?;
        let ts = now_ms();
        let csrf_token = sign_web_csrf_token(
            &self.csrf_key,
            &self.config.hub_id,
            &issued.device.tenant_id,
            &issued.device.account_id,
            &issued.device.device_id,
            spec.canonical_origin,
            &csrf_binding_id,
            ts,
        )?;
        let cookie_val = format_refresh_cookie_value(
            &self.cookie_bind_key,
            spec.expected_cookie_name,
            &self.config.hub_id,
            spec.canonical_origin,
            spec.scheme,
            spec.listen_port,
            &issued.device.account_id,
            &issued.device.device_id,
            &issued.refresh_token,
        )?;
        let set_cookie_header =
            build_set_refresh_cookie_header(spec.expected_cookie_name, &cookie_val, spec.scheme);
        Ok(CookieIssuedSession {
            user: Some(user_view),
            issued,
            csrf_token,
            set_cookie_header,
            recovered_from_receipt: false,
        })
    }

    pub fn get_user_by_id(&self, user_id: &str, tenant_id: &str) -> Option<HubUserView> {
        let inner = self.inner.read().unwrap();
        inner
            .users_state
            .users
            .iter()
            .find(|u| u.tenant_id == tenant_id && u.user_id == user_id)
            .map(HubUserView::from)
    }

    // -----------------------------------------------------------------------
    // Device Registration, Auth, Refresh Rotation, Revoke + WS Kick, Archive
    // -----------------------------------------------------------------------

    pub(crate) fn normalize_platform_for_oauth(raw: &str) -> HubResult<String> {
        normalize_platform(Some(raw))
    }

    pub(crate) fn resolve_scopes_for_oauth(
        requested: Option<Vec<String>>,
    ) -> HubResult<Vec<String>> {
        resolve_requested_scopes(requested)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn register_device_locked(
        &self,
        inner: &mut HubInner,
        tenant_id: &str,
        account_id: &str,
        owner_id: &str,
        device_name: &str,
        platform: &str,
        bound_peer_id: Option<&str>,
        scopes: Vec<String>,
        cookie_origin: Option<&str>,
    ) -> HubResult<IssuedDeviceCredentials> {
        if !is_valid_entity_id(owner_id) {
            return Err(HubError::invalid_input("Invalid ownerId"));
        }
        let dev_name = device_name.trim();
        if dev_name.is_empty() || dev_name.len() > 80 {
            return Err(HubError::invalid_input("Device name must be 1-80 characters"));
        }
        if !ALLOWED_PLATFORMS.contains(&platform) {
            return Err(HubError::invalid_input(format!(
                "Unsupported device platform: {}",
                platform
            )));
        }

        let ts = now_ms();
        let device_id = format!("dev_{}", generate_uuid_v7(ts));
        let session_id = format!("sess_{}", generate_uuid_v7(ts));
        let access_token = format!("hubacc_{}", random_base64url(32));
        let refresh_token = format!("hubref_{}", random_base64url(32));
        let signing_key = random_base64url(32);
        let fingerprint = compute_key_fingerprint(&signing_key);

        let (refresh_transport, csrf_binding_id, cookie_origin_owned) = match cookie_origin {
            Some(origin) => (
                RefreshTransport::Cookie,
                Some(random_base64url(16)),
                Some(origin.to_string()),
            ),
            None => (RefreshTransport::Json, None, None),
        };

        let user = principal(inner, tenant_id, owner_id, account_id, true)?;
        let rec = DeviceGrantRecord {
            user_token_version: user.token_version,
            auth_method: Some("local".into()),
            last_reauth_at_ms: None,
            device_id: device_id.clone(),
            tenant_id: tenant_id.to_string(),
            account_id: account_id.to_string(),
            owner_id: owner_id.to_string(),
            device_name: dev_name.to_string(),
            platform: platform.to_string(),
            bound_peer_id: bound_peer_id.map(String::from),
            device_key_fingerprint: fingerprint.clone(),
            access_token_hash: sha256_hex(&access_token),
            access_expires_at_ms: ts + self.config.access_ttl_ms,
            refresh_token_hash: sha256_hex(&refresh_token),
            refresh_expires_at_ms: ts + DEFAULT_REFRESH_TTL_MS,
            used_refresh_token_hashes: Vec::new(),
            signing_key_base64_url: signing_key.clone(),
            replay_window: create_initial_replay_window(),
            session_id: session_id.clone(),
            scopes: scopes.clone(),
            created_at_ms: ts,
            last_seen_at_ms: ts,
            revoked_at_ms: None,
            archived_at_ms: None,
            archived_by: None,
            refresh_transport,
            csrf_binding_id,
            cookie_origin: cookie_origin_owned,
        };
        let view = DeviceGrantView::from(&rec);
        let cred = ShortLivedSessionCredential {
            session_token_id: session_id.clone(),
            tenant_id: tenant_id.to_string(),
            account_id: account_id.to_string(),
            principal_id: owner_id.to_string(),
            device_id: device_id.clone(),
            device_key_fingerprint: fingerprint,
            issued_at_ms: ts,
            expires_at_ms: rec.access_expires_at_ms,
            revoked_at_ms: None,
            scopes: scopes.clone(),
        };

        inner.security_state.devices.push(rec);
        let mut payload = serde_json::Map::new();
        payload.insert("deviceId".into(), json!(device_id));
        payload.insert("sessionId".into(), json!(session_id));
        payload.insert("deviceName".into(), json!(dev_name));
        payload.insert("platform".into(), json!(platform));
        payload.insert("scopes".into(), json!(scopes));
        Self::append_event_locked(
            inner,
            tenant_id,
            "__hub__",
            0,
            "device.registered",
            owner_id,
            &device_id,
            ts,
            None,
            MessageVisibility::Restricted {
                allowed_participant_ids: vec![owner_id.to_string()],
            },
            None,
            payload,
        );

        self.persist_event_log(inner)?;
        self.persist_security_state(inner)?;

        Ok(IssuedDeviceCredentials {
            device: view,
            access_token,
            refresh_token,
            signing_key_base64_url: signing_key,
            credential: cred,
        })
    }

    pub fn authenticate_device_token(
        &self,
        raw_token: &str,
        required_scope: Option<&str>,
    ) -> HubResult<(DeviceGrantView, RequestContext)> {
        self.authenticate_session(raw_token, required_scope, false)
    }

    pub(crate) fn authenticate_session(
        &self,
        raw_token: &str,
        required_scope: Option<&str>,
        allow_change: bool,
    ) -> HubResult<(DeviceGrantView, RequestContext)> {
        let clean = raw_token.trim();
        if clean.is_empty() {
            return Err(HubError::unauthorized("Authentication failed"));
        }
        let incoming_hash = sha256_hex(clean);
        {
            let inner = self.inner.read().unwrap();
            let now = now_ms();
            if let Some(d) = inner
                .security_state
                .devices
                .iter()
                .find(|d| safe_equal_str(&d.access_token_hash, &incoming_hash))
            {
                ensure_principal_active_locked(&inner, d, allow_change)?;
                if d.revoked_at_ms.is_none()
                    && now < d.access_expires_at_ms
                    && required_scope.is_none_or(|s| d.scopes.iter().any(|x| x == s))
                    && !inner.pending_cookie_receipts.contains_key(&d.device_id)
                {
                    inner
                        .device_limiter
                        .lock()
                        .unwrap()
                        .consume(&format!("dev:{}", d.device_id), now)?;
                    inner
                        .last_seen
                        .lock()
                        .unwrap()
                        .insert(d.device_id.clone(), now);
                    let mut view = DeviceGrantView::from(d);
                    view.last_seen_at_ms = now;
                    return Ok((
                        view,
                        RequestContext {
                            tenant_id: d.tenant_id.clone(),
                            account_id: d.account_id.clone(),
                            actor_id: d.owner_id.clone(),
                            device_id: d.device_id.clone(),
                            peer_id: d.bound_peer_id.clone(),
                        },
                    ));
                }
            }
        }
        // Denials need durable audit, and the first post-refresh use burns a receipt.
        // Revalidate from scratch after dropping the read lock.
        let mut inner = self.inner.write().unwrap();
        let now = now_ms();
        let pos = inner
            .security_state
            .devices
            .iter()
            .position(|d| safe_equal_str(&d.access_token_hash, &incoming_hash));

        let Some(idx) = pos else {
            Self::push_audit(
                &mut inner,
                "auth.failed",
                "deny",
                None,
                None,
                None,
                None,
                Some("device"),
                None,
                Some("UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::unauthorized("Authentication failed"));
        };

        ensure_principal_active_locked(&inner, &inner.security_state.devices[idx], allow_change)?;
        let (tenant_id, account_id, owner_id, device_id, revoked, expired, has_scope) = {
            let d = &inner.security_state.devices[idx];
            (
                d.tenant_id.clone(),
                d.account_id.clone(),
                d.owner_id.clone(),
                d.device_id.clone(),
                d.revoked_at_ms.is_some(),
                now >= d.access_expires_at_ms,
                required_scope.is_none_or(|s| d.scopes.iter().any(|x| x == s)),
            )
        };

        if revoked {
            Self::push_audit(
                &mut inner,
                "auth.revoked",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(&device_id),
                None,
                Some("device"),
                Some(&device_id),
                Some("DEVICE_REVOKED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "DEVICE_REVOKED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }

        if expired {
            Self::push_audit(
                &mut inner,
                "auth.expired",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(&device_id),
                None,
                Some("device"),
                Some(&device_id),
                Some("TOKEN_EXPIRED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "TOKEN_EXPIRED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }

        if !has_scope {
            Self::push_audit(
                &mut inner,
                "acl.denied",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(&device_id),
                None,
                Some("device"),
                Some(&device_id),
                Some("FORBIDDEN"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::forbidden("Insufficient device scope"));
        }

        inner
            .device_limiter
            .lock()
            .unwrap()
            .consume(&format!("dev:{}", device_id), now)?;
        inner.security_state.devices[idx].last_seen_at_ms = now;
        // RHEA-708 §4.3: Immediately burn pending cookie refresh receipt upon first use of the new access token
        if inner
            .pending_cookie_receipts
            .get(&device_id)
            .is_some_and(|r| safe_equal_str(&r.next_access_token_hash, &incoming_hash))
        {
            inner.pending_cookie_receipts.remove(&device_id);
        }
        let view = DeviceGrantView::from(&inner.security_state.devices[idx]);
        let ctx = RequestContext {
            tenant_id,
            account_id,
            actor_id: owner_id,
            device_id,
            peer_id: view.bound_peer_id.clone(),
        };
        Ok((view, ctx))
    }

    pub fn refresh_device_session(
        &self,
        raw_refresh_token: &str,
        expected_device_id: Option<&str>,
        expected_fp: Option<&str>,
    ) -> HubResult<(Option<HubUserView>, IssuedDeviceCredentials)> {
        let clean = raw_refresh_token.trim();
        if clean.is_empty() {
            return Err(HubError::unauthorized("Authentication failed"));
        }
        let incoming_hash = sha256_hex(clean);
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();

        // Anti-downgrade guard (RHEA-708 v2 §二 Step 2): pure JSON refresh MUST NEVER serve a Cookie-track device.
        if let Some(exp_dev) = expected_device_id {
            if let Some(d) = inner
                .security_state
                .devices
                .iter()
                .find(|d| d.device_id == exp_dev && d.refresh_transport == RefreshTransport::Cookie)
            {
                let (tenant_id, owner_id, device_id) =
                    (d.tenant_id.clone(), d.owner_id.clone(), d.device_id.clone());
                Self::push_audit(
                    &mut inner,
                    "auth.failed",
                    "deny",
                    Some(&tenant_id),
                    Some(&owner_id),
                    Some(&device_id),
                    None,
                    Some("device"),
                    Some(&device_id),
                    Some("DOWNGRADE_FORBIDDEN"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "DOWNGRADE_FORBIDDEN",
                    "Cookie-bound sessions cannot downgrade to JSON refresh",
                    StatusCode::FORBIDDEN,
                ));
            }
        }
        if let Some(d) = inner.security_state.devices.iter().find(|d| {
            d.refresh_transport == RefreshTransport::Cookie
                && (safe_equal_str(&d.refresh_token_hash, &incoming_hash)
                    || d.used_refresh_token_hashes
                        .iter()
                        .any(|old| safe_equal_str(old, &incoming_hash)))
        }) {
            let (tenant_id, owner_id, device_id) =
                (d.tenant_id.clone(), d.owner_id.clone(), d.device_id.clone());
            Self::push_audit(
                &mut inner,
                "auth.failed",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(&device_id),
                None,
                Some("device"),
                Some(&device_id),
                Some("DOWNGRADE_FORBIDDEN"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "DOWNGRADE_FORBIDDEN",
                "Cookie-bound sessions cannot downgrade to JSON refresh",
                StatusCode::FORBIDDEN,
            ));
        }

        // 1. Reuse detection -> immediate revocation + WS kick!
        if let Some(idx) = inner.security_state.devices.iter().position(|d| {
            d.used_refresh_token_hashes
                .iter()
                .any(|old| safe_equal_str(old, &incoming_hash))
        }) {
            let (tenant_id, owner_id, device_id, already_revoked) = {
                let d = &inner.security_state.devices[idx];
                (
                    d.tenant_id.clone(),
                    d.owner_id.clone(),
                    d.device_id.clone(),
                    d.revoked_at_ms.is_some(),
                )
            };
            if !already_revoked {
                self.relay_signal(&inner.security_state.devices[idx].tenant_id)
                    .notify_waiters();
                // If this cannot be saved, management stays refused and saving is repeated.
                let _ = self.manage_begin_device(&mut inner, &tenant_id, &device_id);
                inner.security_state.devices[idx].revoked_at_ms = Some(now);
                Self::disconnect_device_ws_locked(&mut inner, &tenant_id, &device_id, "device_revoked", now);
                inner
                    .event_log
                    .forget_device_reports(&tenant_id, &device_id);
                let mut payload = serde_json::Map::new();
                payload.insert("revokedDeviceId".into(), json!(device_id));
                payload.insert("reason".into(), json!("refresh_token_reuse"));
                Self::append_event_locked(
                    &mut inner,
                    &tenant_id,
                    "__hub__",
                    0,
                    "device.revoked",
                    &owner_id,
                    &device_id,
                    now,
                    None,
                    MessageVisibility::Restricted {
                        allowed_participant_ids: vec![owner_id.clone()],
                    },
                    None,
                    payload,
                );
                let _ = self.persist_event_log(&inner);
            }
            Self::push_audit(
                &mut inner,
                "session.replay_revoked",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(&device_id),
                None,
                Some("device"),
                Some(&device_id),
                Some("REPLAY_DETECTED"),
            );
            let _ = self.persist_security_state(&mut inner);
            let _ = self.manage_end(&mut inner);
            return Err(HubError::new(
                "REPLAY_DETECTED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }

        let Some(idx) = inner
            .security_state
            .devices
            .iter()
            .position(|d| safe_equal_str(&d.refresh_token_hash, &incoming_hash))
        else {
            Self::push_audit(
                &mut inner,
                "auth.failed",
                "deny",
                None,
                None,
                None,
                None,
                Some("device"),
                None,
                Some("UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::unauthorized("Authentication failed"));
        };

        upgrade_device(&mut inner, idx)?;
        let (tenant_id, owner_id, device_id, fp, revoked, expired) = {
            let d = &inner.security_state.devices[idx];
            (
                d.tenant_id.clone(),
                d.owner_id.clone(),
                d.device_id.clone(),
                d.device_key_fingerprint.clone(),
                d.revoked_at_ms.is_some(),
                now >= d.refresh_expires_at_ms,
            )
        };

        if let Some(exp_dev) = expected_device_id {
            if exp_dev != device_id {
                return Err(HubError::unauthorized("Authentication failed"));
            }
        }
        if let Some(exp_fp) = expected_fp {
            if !safe_equal_str(&fp, exp_fp) {
                return Err(HubError::unauthorized("Authentication failed"));
            }
        }
        if revoked {
            return Err(HubError::new(
                "DEVICE_REVOKED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }
        if expired {
            return Err(HubError::new(
                "TOKEN_EXPIRED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }

        let next_access = format!("hubacc_{}", random_base64url(32));
        let next_refresh = format!("hubref_{}", random_base64url(32));
        let next_signing = random_base64url(32);

        let (view, cred) = {
            let rec = &mut inner.security_state.devices[idx];
            rec.used_refresh_token_hashes.push(rec.refresh_token_hash.clone());
            if rec.used_refresh_token_hashes.len() > 32 {
                let excess = rec.used_refresh_token_hashes.len() - 32;
                rec.used_refresh_token_hashes.drain(0..excess);
            }
            rec.session_id = format!("sess_{}", generate_uuid_v7(now));
            rec.access_token_hash = sha256_hex(&next_access);
            rec.access_expires_at_ms = now + self.config.access_ttl_ms;
            rec.refresh_token_hash = sha256_hex(&next_refresh);
            rec.refresh_expires_at_ms = now + DEFAULT_REFRESH_TTL_MS;
            rec.signing_key_base64_url = next_signing.clone();
            rec.last_seen_at_ms = now;

            let view = DeviceGrantView::from(&*rec);
            let cred = ShortLivedSessionCredential {
                session_token_id: rec.session_id.clone(),
                tenant_id: rec.tenant_id.clone(),
                account_id: rec.account_id.clone(),
                principal_id: rec.owner_id.clone(),
                device_id: rec.device_id.clone(),
                device_key_fingerprint: rec.device_key_fingerprint.clone(),
                issued_at_ms: now,
                expires_at_ms: rec.access_expires_at_ms,
                revoked_at_ms: None,
                scopes: rec.scopes.clone(),
            };
            (view, cred)
        };

        Self::push_audit(
            &mut inner,
            "session.refreshed",
            "allow",
            Some(&tenant_id),
            Some(&owner_id),
            Some(&device_id),
            None,
            Some("device"),
            Some(&device_id),
            Some("OK"),
        );
        self.persist_security_state(&mut inner)?;

        let user = inner
            .users_state
            .users
            .iter()
            .find(|u| u.tenant_id == tenant_id && u.user_id == owner_id)
            .map(HubUserView::from);

        Ok((
            user,
            IssuedDeviceCredentials {
                device: view,
                access_token: next_access,
                refresh_token: next_refresh,
                signing_key_base64_url: next_signing,
                credential: cred,
            },
        ))
    }

    fn visible_audit_count(inner: &HubInner, current: &DeviceGrantView) -> usize {
        let admin = inner.users_state.users.iter().any(|u| {
            u.tenant_id == current.tenant_id && u.user_id == current.owner_id && u.role == "admin"
        });
        inner
            .security_state
            .audit_log
            .iter()
            .filter(|e| {
                e.tenant_id.as_deref() == Some(&current.tenant_id)
                    && (admin || e.actor_id.as_ref() == Some(&current.owner_id))
            })
            .count()
    }

    pub fn list_managed_devices(
        &self,
        current: &DeviceGrantView,
        status_filter: &str,
        query: Option<&str>,
        include_archived: bool,
        limit: usize,
        offset: usize,
    ) -> HubResult<Value> {
        let status_norm = status_filter.trim().to_ascii_lowercase();
        if !matches!(
            status_norm.as_str(),
            "all" | "current" | "online" | "offline" | "revoked"
        ) {
            return Err(HubError::invalid_input(format!(
                "Invalid status filter \"{}\" (expected all|current|online|offline|revoked)",
                status_norm
            )));
        }

        let inner = self.inner.read().unwrap();
        let now = now_ms();
        let (visible_pool, counts) =
            self.classify_owner_devices_locked(&inner, current, now, include_archived);
        let q_lower = query.map(|q| q.trim().to_ascii_lowercase()).unwrap_or_default();

        let status_rank = |s: &str| match s {
            "current" => 0,
            "online" => 1,
            "offline" => 2,
            _ => 3,
        };

        let mut filtered: Vec<ManagedDeviceListItem> = visible_pool
            .iter()
            .filter(|d| {
                if status_norm != "all" && d.status != status_norm {
                    return false;
                }
                if !q_lower.is_empty() {
                    let hay = format!(
                        "{} {} {}",
                        d.device.device_id, d.device.device_name, d.device.platform
                    )
                    .to_ascii_lowercase();
                    if !hay.contains(&q_lower) {
                        return false;
                    }
                }
                true
            })
            .cloned()
            .collect();

        filtered.sort_by(|a, b| {
            status_rank(&a.status)
                .cmp(&status_rank(&b.status))
                .then_with(|| b.has_active_ws.cmp(&a.has_active_ws))
                .then_with(|| a.archived.cmp(&b.archived))
                .then_with(|| b.device.last_seen_at_ms.cmp(&a.device.last_seen_at_ms))
        });

        let total = filtered.len();
        let page: Vec<ManagedDeviceListItem> = filtered
            .into_iter()
            .skip(offset)
            .take(limit)
            .collect();
        let has_more = offset + page.len() < total;
        let audit_count = Self::visible_audit_count(&inner, current);

        Ok(json!({
            "ok": true,
            "currentDeviceId": current.device_id,
            "totalCount": total,
            "filteredCount": total,
            "unfilteredTotalCount": visible_pool.len(),
            "counts": counts,
            "limit": limit,
            "offset": offset,
            "hasMore": has_more,
            "includeArchived": include_archived,
            "auditEntryCount": audit_count,
            "devices": page
        }))
    }

    fn classify_owner_devices_locked(
        &self,
        inner: &HubInner,
        current: &DeviceGrantView,
        now: i64,
        include_archived: bool,
    ) -> (Vec<ManagedDeviceListItem>, ManagedDeviceStatusCounts) {
        let all_classified: Vec<ManagedDeviceListItem> = inner
            .security_state
            .devices
            .iter()
            .filter(|d| d.owner_id == current.owner_id && d.tenant_id == current.tenant_id)
            .map(|d| {
                let is_current = d.device_id == current.device_id;
                let archived = d.archived_at_ms.is_some();
                let is_revoked = d.revoked_at_ms.is_some();
                let token_status = if is_revoked {
                    "revoked"
                } else if now >= d.access_expires_at_ms {
                    "access_expired"
                } else {
                    "active"
                };
                let has_active_ws = !is_revoked
                    && inner
                        .ws_sessions
                        .values()
                        .any(|s| s.device_id == d.device_id && s.tenant_id == d.tenant_id);
                let mut device = DeviceGrantView::from(d);
                if let Some(ts) = inner.last_seen.lock().unwrap().get(&d.device_id) {
                    device.last_seen_at_ms = device.last_seen_at_ms.max(*ts);
                }
                let hb_fresh = !is_revoked
                    && token_status == "active"
                    && (now - device.last_seen_at_ms) <= self.config.online_heartbeat_window_ms;

                let status = if is_revoked {
                    "revoked"
                } else if is_current {
                    "current"
                } else if has_active_ws || hb_fresh {
                    "online"
                } else {
                    "offline"
                };

                ManagedDeviceListItem {
                    device,
                    is_current,
                    status: status.to_string(),
                    token_status: token_status.to_string(),
                    has_active_ws,
                    online: status == "current" || status == "online",
                    archived,
                }
            })
            .collect();

        let archived_count = all_classified.iter().filter(|d| d.archived).count();
        let visible_pool: Vec<ManagedDeviceListItem> = if include_archived {
            all_classified
        } else {
            all_classified.into_iter().filter(|d| !d.archived).collect()
        };

        let mut counts = ManagedDeviceStatusCounts {
            all: visible_pool.len(),
            archived: archived_count,
            ..Default::default()
        };
        for d in &visible_pool {
            match d.status.as_str() {
                "current" => counts.current += 1,
                "online" => counts.online += 1,
                "offline" => counts.offline += 1,
                "revoked" => counts.revoked += 1,
                _ => {}
            }
        }
        (visible_pool, counts)
    }

    pub fn revoke_device(
        &self,
        owner_id: &str,
        target_device_id: &str,
        actor_device_id: &str,
        tenant_id: &str,
        forbid_self: bool,
    ) -> HubResult<DeviceGrantView> {
        let mut inner = self.inner.write().unwrap();
        if forbid_self && target_device_id == actor_device_id {
            Self::push_audit(
                &mut inner,
                "acl.denied",
                "deny",
                Some(tenant_id),
                Some(owner_id),
                Some(actor_device_id),
                None,
                Some("device"),
                Some(target_device_id),
                Some("FORBIDDEN"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "CANNOT_REVOKE_CURRENT_DEVICE",
                "不能通过远程设备管理接口撤销当前会话设备，请改用退出登录（POST /api/hub/v1/auth/logout）流程。",
                StatusCode::BAD_REQUEST,
            ));
        }

        let idx = inner
            .security_state
            .devices
            .iter()
            .position(|d| d.device_id == target_device_id)
            .ok_or_else(|| HubError::not_found(format!("Device not found: {}", target_device_id)))?;

        if inner.security_state.devices[idx].owner_id != owner_id
            || inner.security_state.devices[idx].tenant_id != tenant_id
        {
            Self::push_audit(
                &mut inner,
                "acl.denied",
                "deny",
                Some(tenant_id),
                Some(owner_id),
                Some(actor_device_id),
                None,
                Some("device"),
                Some(target_device_id),
                Some("FORBIDDEN"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::forbidden(
                "Only the device owner may revoke this device",
            ));
        }

        let now = now_ms();
        inner.pending_cookie_receipts.remove(target_device_id);
        if inner.security_state.devices[idx].revoked_at_ms.is_none() {
            self.relay_signal(&inner.security_state.devices[idx].tenant_id)
                .notify_waiters();
            // The device is logged out even if this fails; `manage_end` below then reports it.
            let _ = self.manage_begin_device(&mut inner, tenant_id, target_device_id);
            inner.security_state.devices[idx].revoked_at_ms = Some(now);
            Self::disconnect_device_ws_locked(
                &mut inner,
                tenant_id,
                target_device_id,
                "device_revoked",
                now,
            );
            inner
                .event_log
                .forget_device_reports(tenant_id, target_device_id);

            // P1-1: Atomically revoke main-session direct DM authorization on every bot bound
            // to execution nodes belonging to this revoked device.
            let affected_node_ids: Vec<String> = inner
                .event_log
                .execution_nodes
                .iter()
                .filter(|n| n.tenant_id == tenant_id && n.device_id == target_device_id)
                .map(|n| n.node_id.clone())
                .collect();
            let mut affected_main_bots: Vec<(String, String)> = Vec::new();
            for node in &inner.event_log.execution_nodes {
                if node.tenant_id == tenant_id && node.device_id == target_device_id {
                    for rk in &node.main_session_direct_dm_bot_keys {
                        let pair = (node.account_id.clone(), rk.clone());
                        if !affected_main_bots.contains(&pair) {
                            affected_main_bots.push(pair);
                        }
                    }
                }
            }
            for bot in &inner.event_log.bots {
                if bot.tenant_id == tenant_id
                    && bot.main_session_direct_dm_authorized
                    && bot
                        .execution_node_id
                        .as_deref()
                        .is_some_and(|nid| affected_node_ids.iter().any(|x| x == nid))
                {
                    let pair = (bot.route.account_id.clone(), bot.route_key.clone());
                    if !affected_main_bots.contains(&pair) {
                        affected_main_bots.push(pair);
                    }
                }
            }
            let mut device_revoke_hub_events: Vec<HubEvent> = Vec::new();
            let mut device_revoke_config_events: Vec<ConfigSyncEventRecord> = Vec::new();
            for (acct_id, rk) in &affected_main_bots {
                let staged = self.revoke_main_session_locked(
                    &mut inner,
                    tenant_id,
                    acct_id,
                    owner_id,
                    actor_device_id,
                    rk,
                    "device_revoked",
                    true,
                    now,
                );
                device_revoke_hub_events.extend(staged.hub_events);
                device_revoke_config_events.extend(staged.config_events);
            }

            let mut payload = serde_json::Map::new();
            payload.insert("revokedDeviceId".into(), json!(target_device_id));
            Self::append_event_locked(
                &mut inner,
                tenant_id,
                "__hub__",
                0,
                "device.revoked",
                owner_id,
                actor_device_id,
                now,
                None,
                MessageVisibility::Restricted {
                    allowed_participant_ids: vec![owner_id.to_string()],
                },
                None,
                payload,
            );
            self.persist_event_log(&inner)?;
            for ev in &device_revoke_hub_events {
                self.broadcast_event_locked(&inner, ev);
            }
            for cfg_rec in &device_revoke_config_events {
                self.broadcast_config_event_locked(&inner, cfg_rec);
            }
            Self::push_audit(
                &mut inner,
                "device.revoked",
                "allow",
                Some(tenant_id),
                Some(owner_id),
                Some(actor_device_id),
                None,
                Some("device"),
                Some(target_device_id),
                Some("DEVICE_REVOKED"),
            );
            self.persist_security_state(&mut inner)?;
        }

        let manage_saved = self.manage_end(&mut inner);
        let view = DeviceGrantView::from(&inner.security_state.devices[idx]);
        drop(inner);
        self.abort_runs_for_device(tenant_id, target_device_id);
        let _ = self.revoke_collab_runs_matching(
            tenant_id,
            "device_revoked",
            |run, internal| {
                internal
                    .map(|m| {
                        m.initiated_device_id == target_device_id
                            || m.relay_device_id.as_deref() == Some(target_device_id)
                    })
                    .unwrap_or(false)
                    || run.initiated_by_actor_id == owner_id
                        && internal.is_none()
            },
            |_thread| false,
        );
        manage_saved?;
        Ok(view)
    }

    pub fn archive_revoked_device(
        &self,
        current: &DeviceGrantView,
        target_device_id: &str,
    ) -> HubResult<Value> {
        let mut inner = self.inner.write().unwrap();
        let idx = inner
            .security_state
            .devices
            .iter()
            .position(|d| d.device_id == target_device_id)
            .ok_or_else(|| HubError::not_found(format!("Device not found: {}", target_device_id)))?;

        if inner.security_state.devices[idx].owner_id != current.owner_id
            || inner.security_state.devices[idx].tenant_id != current.tenant_id
        {
            return Err(HubError::forbidden(
                "Only the device owner may archive this device",
            ));
        }
        if target_device_id == current.device_id
            || inner.security_state.devices[idx].revoked_at_ms.is_none()
        {
            return Err(HubError::conflict(
                "CONFLICT",
                "Only revoked remote devices can be archived; active or current devices cannot be archived",
            ));
        }

        let now = now_ms();
        if inner.security_state.devices[idx].archived_at_ms.is_none() {
            inner.security_state.devices[idx].archived_at_ms = Some(now);
            inner.security_state.devices[idx].archived_by = Some(current.owner_id.clone());
            Self::push_audit(
                &mut inner,
                "device.revoked",
                "allow",
                Some(&current.tenant_id),
                Some(&current.owner_id),
                Some(&current.device_id),
                None,
                Some("device"),
                Some(target_device_id),
                Some("DEVICE_REVOKED"),
            );
            self.persist_security_state(&mut inner)?;
        }

        let dev_view = DeviceGrantView::from(&inner.security_state.devices[idx]);
        let (_, counts) = self.classify_owner_devices_locked(&inner, current, now, false);
        let audit_count = Self::visible_audit_count(&inner, current);
        Ok(json!({
            "ok": true,
            "device": dev_view,
            "auditEntryCount": audit_count,
            "counts": counts
        }))
    }

    pub fn archive_all_revoked_devices(&self, current: &DeviceGrantView) -> HubResult<Value> {
        let mut inner = self.inner.write().unwrap();
        let now = now_ms();
        let mut archived_ids = Vec::new();
        for d in &mut inner.security_state.devices {
            if d.owner_id != current.owner_id || d.tenant_id != current.tenant_id {
                continue;
            }
            if d.device_id == current.device_id || d.revoked_at_ms.is_none() || d.archived_at_ms.is_some() {
                continue;
            }
            d.archived_at_ms = Some(now);
            d.archived_by = Some(current.owner_id.clone());
            archived_ids.push(d.device_id.clone());
        }
        if !archived_ids.is_empty() {
            Self::push_audit(
                &mut inner,
                "device.revoked",
                "allow",
                Some(&current.tenant_id),
                Some(&current.owner_id),
                Some(&current.device_id),
                None,
                Some("device"),
                archived_ids.first().map(String::as_str),
                Some("DEVICE_REVOKED"),
            );
            self.persist_security_state(&mut inner)?;
        }
        let (_, counts) = self.classify_owner_devices_locked(&inner, current, now, false);
        let audit_count = Self::visible_audit_count(&inner, current);
        Ok(json!({
            "ok": true,
            "archivedCount": archived_ids.len(),
            "archivedDeviceIds": archived_ids,
            "auditEntryCount": audit_count,
            "counts": counts
        }))
    }

    // -----------------------------------------------------------------------
    // Pairing Challenges
    // -----------------------------------------------------------------------

    pub fn issue_pairing_challenge(
        &self,
        tenant_id: Option<&str>,
        account_id: Option<&str>,
        owner_id: &str,
        bound_peer_id: Option<&str>,
        allowed_scopes: Option<Vec<String>>,
        ttl_ms: Option<i64>,
    ) -> HubResult<PairingChallengeView> {
        self.pairing_challenge(
            None,
            tenant_id,
            account_id,
            owner_id,
            bound_peer_id,
            allowed_scopes,
            ttl_ms,
        )
    }

    pub fn issue_owned_challenge(
        &self,
        c: &RequestContext,
        scopes: Vec<String>,
        peer: Option<&str>,
        ttl: Option<i64>,
    ) -> HubResult<PairingChallengeView> {
        self.pairing_challenge(
            Some(c),
            Some(&c.tenant_id),
            Some(&c.account_id),
            &c.actor_id,
            peer,
            Some(scopes),
            ttl,
        )
    }

    fn pairing_challenge(
        &self,
        caller: Option<&RequestContext>,
        tenant_id: Option<&str>,
        account_id: Option<&str>,
        owner_id: &str,
        bound_peer_id: Option<&str>,
        allowed_scopes: Option<Vec<String>>,
        ttl_ms: Option<i64>,
    ) -> HubResult<PairingChallengeView> {
        if !is_valid_entity_id(owner_id) {
            return Err(HubError::invalid_input("Invalid ownerId"));
        }
        let tenant = normalize_tenant(tenant_id);
        let account = account_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(owner_id)
            .to_string();
        let scopes = resolve_requested_scopes(allowed_scopes)?;
        let now = now_ms();
        let bounded_ttl = ttl_ms.unwrap_or(DEFAULT_PAIRING_TTL_MS).clamp(5_000, 30 * 60 * 1000);
        let challenge_id = format!("pair_{}", generate_uuid_v7(now));
        let pairing_token = format!("hubpair_{}", random_base64url(32));
        let expires_at_ms = now + bounded_ttl;

        let mut inner = self.inner.write().unwrap();
        if let Some(c) = caller {
            Self::ensure_device_active_locked(&inner, &tenant, &c.device_id, true)?;
            if !inner.security_state.devices.iter().any(|d| {
                d.device_id == c.device_id
                    && d.owner_id == owner_id
                    && d.tenant_id == tenant
                    && d.scopes.iter().any(|s| s == "device:manage")
                    && scopes.iter().all(|s| d.scopes.contains(s))
            }) {
                return Err(HubError::forbidden("Pairing scope exceeds caller"));
            }
        }
        let user_token_version =
            principal(&inner, &tenant, owner_id, &account, false)?.token_version;
        inner
            .security_state
            .pairing_challenges
            .push(PersistedPairingChallenge {
                user_token_version,
                challenge_id: challenge_id.clone(),
                tenant_id: tenant.clone(),
                account_id: account.clone(),
                owner_id: owner_id.to_string(),
                bound_peer_id: bound_peer_id.map(String::from),
                token_hash: sha256_hex(&pairing_token),
                allowed_scopes: scopes.clone(),
                created_at_ms: now,
                expires_at_ms,
                consumed_at_ms: None,
            });
        Self::push_audit(
            &mut inner,
            "pairing.issued",
            "allow",
            Some(&tenant),
            Some(owner_id),
            None,
            None,
            Some("pairing"),
            Some(&challenge_id),
            Some("OK"),
        );
        self.persist_security_state(&mut inner)?;
        Ok(PairingChallengeView {
            challenge_id,
            tenant_id: tenant,
            account_id: account,
            owner_id: owner_id.to_string(),
            bound_peer_id: bound_peer_id.map(String::from),
            pairing_token,
            expires_at_ms,
            allowed_scopes: scopes,
        })
    }

    pub fn complete_pairing(
        &self,
        pairing_token: &str,
        device_name: &str,
        platform_raw: Option<&str>,
        peer_id: Option<&str>,
        requested_scopes: Option<Vec<String>>,
    ) -> HubResult<IssuedDeviceCredentials> {
        let token_hash = sha256_hex(pairing_token.trim());
        let platform = normalize_platform(platform_raw)?;
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();

        let idx = inner
            .security_state
            .pairing_challenges
            .iter()
            .position(|c| safe_equal_str(&c.token_hash, &token_hash))
            .ok_or_else(|| HubError::unauthorized("Authentication failed"))?;

        let (tenant_id, account_id, owner_id, bound_peer, allowed, consumed, expired) = {
            let c = &inner.security_state.pairing_challenges[idx];
            (
                c.tenant_id.clone(),
                c.account_id.clone(),
                c.owner_id.clone(),
                c.bound_peer_id.clone(),
                c.allowed_scopes.clone(),
                c.consumed_at_ms.is_some(),
                now >= c.expires_at_ms,
            )
        };
        if consumed || expired {
            return Err(HubError::unauthorized("Authentication failed"));
        }
        if let Some(ref bp) = bound_peer {
            if peer_id != Some(bp.as_str()) {
                return Err(HubError::unauthorized("Authentication failed"));
            }
        }
        let scopes = match requested_scopes {
            Some(req) => {
                for s in &req {
                    if !allowed.contains(s) {
                        return Err(HubError::forbidden("Requested scope exceeds pairing allowance"));
                    }
                }
                req
            }
            None => allowed,
        };
        let user = principal(&inner, &tenant_id, &owner_id, &account_id, false)?;
        if inner.security_state.pairing_challenges[idx]
            .user_token_version
            .max(1)
            != user.token_version
        {
            return Err(HubError::unauthorized("Pairing expired"));
        }
        inner.security_state.pairing_challenges[idx].consumed_at_ms = Some(now);
        self.register_device_locked(
            &mut inner,
            &tenant_id,
            &account_id,
            &owner_id,
            device_name,
            &platform,
            peer_id,
            scopes,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn complete_pairing_cookie(
        &self,
        pairing_token: &str,
        device_name: &str,
        platform_raw: Option<&str>,
        peer_id: Option<&str>,
        requested_scopes: Option<Vec<String>>,
        spec: CookieTransportSpec<'_>,
    ) -> HubResult<CookieIssuedSession> {
        if self.config.cookie_refresh_mode != CookieRefreshMode::Enabled {
            self.record_security_audit(
                "auth.cookie_disabled_reauth",
                "deny",
                None,
                None,
                None,
                Some("pairing"),
                None,
                Some("COOKIE_REFRESH_DISABLED"),
            );
            return Err(HubError::conflict(
                "COOKIE_REFRESH_DISABLED",
                "Cookie refresh pairing is disabled",
            ));
        }

        let token_hash = sha256_hex(pairing_token.trim());
        let platform = normalize_platform(platform_raw)?;
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();

        let idx = inner
            .security_state
            .pairing_challenges
            .iter()
            .position(|c| safe_equal_str(&c.token_hash, &token_hash))
            .ok_or_else(|| HubError::unauthorized("Authentication failed"))?;

        let (tenant_id, account_id, owner_id, bound_peer, allowed, consumed, expired) = {
            let c = &inner.security_state.pairing_challenges[idx];
            (
                c.tenant_id.clone(),
                c.account_id.clone(),
                c.owner_id.clone(),
                c.bound_peer_id.clone(),
                c.allowed_scopes.clone(),
                c.consumed_at_ms.is_some(),
                now >= c.expires_at_ms,
            )
        };
        if consumed || expired {
            return Err(HubError::unauthorized("Authentication failed"));
        }
        if let Some(ref bp) = bound_peer {
            if peer_id != Some(bp.as_str()) {
                return Err(HubError::unauthorized("Authentication failed"));
            }
        }
        let scopes = match requested_scopes {
            Some(req) => {
                for s in &req {
                    if !allowed.contains(s) {
                        return Err(HubError::forbidden("Requested scope exceeds pairing allowance"));
                    }
                }
                req
            }
            None => allowed,
        };
        let user = principal(&inner, &tenant_id, &owner_id, &account_id, false)?;
        if inner.security_state.pairing_challenges[idx]
            .user_token_version
            .max(1)
            != user.token_version
        {
            return Err(HubError::unauthorized("Pairing expired"));
        }
        inner.security_state.pairing_challenges[idx].consumed_at_ms = Some(now);
        let issued = self.register_device_locked(
            &mut inner,
            &tenant_id,
            &account_id,
            &owner_id,
            device_name,
            &platform,
            peer_id,
            scopes,
            Some(spec.canonical_origin),
        )?;
        let csrf_binding_id = inner
            .security_state
            .devices
            .iter()
            .find(|d| d.device_id == issued.device.device_id)
            .and_then(|d| d.csrf_binding_id.clone())
            .ok_or_else(|| HubError::internal("Missing csrf_binding_id for cookie device"))?;
        let csrf_token = sign_web_csrf_token(
            &self.csrf_key,
            &self.config.hub_id,
            &issued.device.tenant_id,
            &issued.device.account_id,
            &issued.device.device_id,
            spec.canonical_origin,
            &csrf_binding_id,
            now,
        )?;
        let cookie_val = format_refresh_cookie_value(
            &self.cookie_bind_key,
            spec.expected_cookie_name,
            &self.config.hub_id,
            spec.canonical_origin,
            spec.scheme,
            spec.listen_port,
            &issued.device.account_id,
            &issued.device.device_id,
            &issued.refresh_token,
        )?;
        let set_cookie_header =
            build_set_refresh_cookie_header(spec.expected_cookie_name, &cookie_val, spec.scheme);
        Ok(CookieIssuedSession {
            user: None,
            issued,
            csrf_token,
            set_cookie_header,
            recovered_from_receipt: false,
        })
    }

    pub fn get_device_refresh_transport(&self, tenant_id: &str, device_id: &str) -> RefreshTransport {
        let inner = self.inner.read().unwrap();
        inner
            .security_state
            .devices
            .iter()
            .find(|d| d.tenant_id == tenant_id && d.device_id == device_id)
            .map(|d| d.refresh_transport)
            .unwrap_or(RefreshTransport::Json)
    }

    /// Verifies same-origin CSRF + account/device binding for Cookie-track `POST /api/hub/v1/auth/logout`.
    pub fn verify_cookie_logout_csrf(
        &self,
        tenant_id: &str,
        device_id: &str,
        hdr_account_id: Option<&str>,
        hdr_device_id: Option<&str>,
        csrf_header: Result<Option<&str>, ()>,
        canonical_origin: &str,
    ) -> HubResult<()> {
        let mut inner = self.inner.write().unwrap();
        let raw_csrf = match csrf_header {
            Ok(Some(c)) => c,
            _ => {
                Self::push_audit(
                    &mut inner,
                    "auth.failed",
                    "deny",
                    Some(tenant_id),
                    None,
                    Some(device_id),
                    None,
                    Some("device"),
                    Some(device_id),
                    Some("CSRF_INVALID"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "CSRF_INVALID",
                    "Invalid or missing CSRF token",
                    StatusCode::FORBIDDEN,
                ));
            }
        };
        let ok = inner
            .security_state
            .devices
            .iter()
            .find(|d| d.tenant_id == tenant_id && d.device_id == device_id)
            .is_some_and(|d| {
                d.refresh_transport == RefreshTransport::Cookie
                    && hdr_device_id == Some(d.device_id.as_str())
                    && hdr_account_id == Some(d.account_id.as_str())
                    && d.cookie_origin.as_deref() == Some(canonical_origin)
                    && d.csrf_binding_id.as_deref().is_some_and(|bid| {
                        verify_web_csrf_token(
                            &self.csrf_key,
                            raw_csrf,
                            &self.config.hub_id,
                            &d.tenant_id,
                            &d.account_id,
                            &d.device_id,
                            canonical_origin,
                            bid,
                        )
                    })
            });
        if !ok {
            Self::push_audit(
                &mut inner,
                "auth.failed",
                "deny",
                Some(tenant_id),
                None,
                Some(device_id),
                None,
                Some("device"),
                Some(device_id),
                Some("CSRF_INVALID"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "CSRF_INVALID",
                "Invalid CSRF token or device/origin binding",
                StatusCode::FORBIDDEN,
            ));
        }
        Ok(())
    }

    fn receipt_aad(
        hub_id: &str,
        tenant_id: &str,
        account_id: &str,
        device_id: &str,
        canonical_origin: &str,
        kind: ReceiptKind,
    ) -> Vec<u8> {
        format!(
            "botark-cookie-receipt-v1|{}|{}|{}|{}|{}|{}",
            hub_id,
            tenant_id,
            account_id,
            device_id,
            canonical_origin,
            kind.as_str()
        )
        .into_bytes()
    }

    #[allow(clippy::too_many_arguments)]
    fn seal_pending_receipt(
        &self,
        kind: ReceiptKind,
        idempotency_key: &str,
        prev_rt_hash: String,
        canonical_origin: &str,
        now: i64,
        session: &CookieIssuedSession,
    ) -> HubResult<PendingCookieRefreshReceipt> {
        let payload = SealedCookieRefreshReceiptPayload {
            next_cookie_header: session.set_cookie_header.clone(),
            next_access_token: session.issued.access_token.clone(),
            next_csrf_token: session.csrf_token.clone(),
            signing_key_base64_url: session.issued.signing_key_base64_url.clone(),
            device: session.issued.device.clone(),
            credential: session.issued.credential.clone(),
            user: session.user.clone(),
        };
        let raw_json = Zeroizing::new(
            serde_json::to_vec(&payload)
                .map_err(|_| HubError::internal("Failed to serialize cookie receipt payload"))?,
        );
        let aad = Self::receipt_aad(
            &self.config.hub_id,
            &session.issued.device.tenant_id,
            &session.issued.device.account_id,
            &session.issued.device.device_id,
            canonical_origin,
            kind,
        );
        let (iv, ct) = seal_ephemeral_memory_bytes(&raw_json, &self.receipt_seal_key, &aad)?;
        Ok(PendingCookieRefreshReceipt {
            kind,
            attempt_id_hash: sha256_hex(idempotency_key),
            prev_rt_hash,
            next_access_token_hash: sha256_hex(&session.issued.access_token),
            expected_device_id: session.issued.device.device_id.clone(),
            expected_device_key_fp: session.issued.device.device_key_fingerprint.clone(),
            expected_account_id: session.issued.device.account_id.clone(),
            expected_origin: canonical_origin.to_string(),
            expires_at_ms: now + PENDING_COOKIE_RECEIPT_TTL_MS,
            consumed: false,
            sealed_iv: iv,
            sealed_ciphertext: ct,
        })
    }

    fn unseal_pending_receipt(
        &self,
        receipt: &PendingCookieRefreshReceipt,
        tenant_id: &str,
    ) -> HubResult<CookieIssuedSession> {
        let aad = Self::receipt_aad(
            &self.config.hub_id,
            tenant_id,
            &receipt.expected_account_id,
            &receipt.expected_device_id,
            &receipt.expected_origin,
            receipt.kind,
        );
        let pt = unseal_ephemeral_memory_bytes(
            &receipt.sealed_iv,
            &receipt.sealed_ciphertext,
            &self.receipt_seal_key,
            &aad,
        )?;
        let payload: SealedCookieRefreshReceiptPayload = serde_json::from_slice(&pt)
            .map_err(|_| HubError::unauthorized("Authentication failed"))?;
        Ok(CookieIssuedSession {
            user: payload.user,
            issued: IssuedDeviceCredentials {
                device: payload.device,
                access_token: payload.next_access_token,
                refresh_token: String::new(),
                signing_key_base64_url: payload.signing_key_base64_url,
                credential: payload.credential,
            },
            csrf_token: payload.next_csrf_token,
            set_cookie_header: payload.next_cookie_header,
            recovered_from_receipt: true,
        })
    }

    fn revoke_for_reuse_locked(
        &self,
        inner: &mut HubInner,
        idx: usize,
        now: i64,
    ) -> (String, String, String) {
        let (tenant_id, owner_id, device_id, already_revoked) = {
            let d = &inner.security_state.devices[idx];
            (
                d.tenant_id.clone(),
                d.owner_id.clone(),
                d.device_id.clone(),
                d.revoked_at_ms.is_some(),
            )
        };
        inner.pending_cookie_receipts.remove(&device_id);
        if !already_revoked {
            self.relay_signal(&inner.security_state.devices[idx].tenant_id)
                .notify_waiters();
            let _ = self.manage_begin_device(inner, &tenant_id, &device_id);
            inner.security_state.devices[idx].revoked_at_ms = Some(now);
            Self::disconnect_device_ws_locked(inner, &tenant_id, &device_id, "device_revoked", now);
            inner
                .event_log
                .forget_device_reports(&tenant_id, &device_id);
            let mut payload = serde_json::Map::new();
            payload.insert("revokedDeviceId".into(), json!(device_id));
            payload.insert("reason".into(), json!("refresh_token_reuse"));
            Self::append_event_locked(
                inner,
                &tenant_id,
                "__hub__",
                0,
                "device.revoked",
                &owner_id,
                &device_id,
                now,
                None,
                MessageVisibility::Restricted {
                    allowed_participant_ids: vec![owner_id.clone()],
                },
                None,
                payload,
            );
            let _ = self.persist_event_log(inner);
        }
        Self::push_audit(
            inner,
            "session.replay_revoked",
            "deny",
            Some(&tenant_id),
            Some(&owner_id),
            Some(&device_id),
            None,
            Some("device"),
            Some(&device_id),
            Some("REPLAY_DETECTED"),
        );
        let _ = self.persist_security_state(inner);
        let _ = self.manage_end(inner);
        (tenant_id, owner_id, device_id)
    }

    /// Executes Steps 5–11 of the RHEA-708 v2 deterministic `POST /api/hub/v1/auth/refresh`
    /// Cookie refresh & `JSON -> Cookie` one-way hot migration pipeline.
    #[allow(clippy::too_many_arguments)]
    pub fn refresh_cookie_session(
        &self,
        spec: CookieTransportSpec<'_>,
        cookie_scan: &CookieScanResult,
        body_refresh_token: Option<&str>,
        hdr_account_id: Option<&str>,
        hdr_device_id: Option<&str>,
        body_device_id: Option<&str>,
        expected_fp: Option<&str>,
        csrf_header: Result<Option<&str>, ()>,
        idempotency_key: Option<&str>,
    ) -> Result<CookieIssuedSession, CookieAuthError> {
        let clear_hdr =
            build_clear_refresh_cookie_header(spec.expected_cookie_name, spec.scheme);
        let err_no_clear = |error: HubError| CookieAuthError {
            error,
            clear_cookie_header: None,
        };
        let err_with_clear = |error: HubError| CookieAuthError {
            error,
            clear_cookie_header: Some(clear_hdr.clone()),
        };

        // If both X-Hub-Device-Id and body.deviceId are provided, they must match.
        if let (Some(hd), Some(bd)) = (hdr_device_id, body_device_id) {
            if hd != bd {
                self.record_security_audit(
                    "auth.failed",
                    "deny",
                    None,
                    None,
                    Some(hd),
                    Some("device"),
                    Some(hd),
                    Some("COOKIE_BINDING_MISMATCH"),
                );
                return Err(err_no_clear(HubError::unauthorized("Authentication failed")));
            }
        }
        let claimed_device_id = hdr_device_id.or(body_device_id);
        let now = now_ms();

        // -----------------------------------------------------------------
        // Step 5: Cookie missing branch (`count == 0`)
        // -----------------------------------------------------------------
        if cookie_scan.matching_values.is_empty() {
            // Sub-branch 5a: body carries `refreshToken` -> JSON -> Cookie one-way hot migration
            // or `UpgradeJsonToCookie` <=15s single-use lost-response recovery.
            if let Some(raw_rt) = body_refresh_token {
                let incoming_hash = sha256_hex(raw_rt);
                let mut inner = self.inner.write().unwrap();

                let Some(idx) = inner.security_state.devices.iter().position(|d| {
                    safe_equal_str(&d.refresh_token_hash, &incoming_hash)
                        || d.used_refresh_token_hashes
                            .iter()
                            .any(|old| safe_equal_str(old, &incoming_hash))
                }) else {
                    Self::push_audit(
                        &mut inner,
                        "auth.failed",
                        "deny",
                        None,
                        None,
                        claimed_device_id,
                        None,
                        Some("device"),
                        claimed_device_id,
                        Some("UNAUTHORIZED"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(err_no_clear(HubError::unauthorized("Authentication failed")));
                };

                let (
                    tenant_id,
                    account_id,
                    owner_id,
                    device_id,
                    fp,
                    transport,
                    revoked,
                    expired,
                    is_used_rt,
                    is_current_rt,
                ) = {
                    let d = &inner.security_state.devices[idx];
                    (
                        d.tenant_id.clone(),
                        d.account_id.clone(),
                        d.owner_id.clone(),
                        d.device_id.clone(),
                        d.device_key_fingerprint.clone(),
                        d.refresh_transport,
                        d.revoked_at_ms.is_some(),
                        now >= d.refresh_expires_at_ms,
                        d.used_refresh_token_hashes
                            .iter()
                            .any(|old| safe_equal_str(old, &incoming_hash)),
                        safe_equal_str(&d.refresh_token_hash, &incoming_hash),
                    )
                };

                // Verify claimed deviceId & accountId match the token owner
                if claimed_device_id.is_some_and(|cd| cd != device_id)
                    || hdr_account_id.is_some_and(|ha| ha != account_id)
                {
                    Self::push_audit(
                        &mut inner,
                        "auth.failed",
                        "deny",
                        Some(&tenant_id),
                        Some(&owner_id),
                        Some(&device_id),
                        None,
                        Some("device"),
                        Some(&device_id),
                        Some("COOKIE_BINDING_MISMATCH"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(err_no_clear(HubError::unauthorized("Authentication failed")));
                }

                // Authoritative revocation check strictly FIRST
                if revoked {
                    inner.pending_cookie_receipts.remove(&device_id);
                    Self::push_audit(
                        &mut inner,
                        "auth.revoked",
                        "deny",
                        Some(&tenant_id),
                        Some(&owner_id),
                        Some(&device_id),
                        None,
                        Some("device"),
                        Some(&device_id),
                        Some("DEVICE_REVOKED"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(err_with_clear(HubError::new(
                        "DEVICE_REVOKED",
                        "Authentication failed",
                        StatusCode::UNAUTHORIZED,
                    )));
                }

                if let Err(err) = upgrade_device(&mut inner, idx) {
                    inner.pending_cookie_receipts.remove(&device_id);
                    return Err(err_with_clear(err));
                }
                // Already in Cookie track? Only `UpgradeJsonToCookie` <=15s single-use receipt can match.
                if transport == RefreshTransport::Cookie {
                    if let Some(receipt) = inner.pending_cookie_receipts.get(&device_id) {
                        if receipt.kind == ReceiptKind::UpgradeJsonToCookie
                            && safe_equal_str(&receipt.prev_rt_hash, &incoming_hash)
                        {
                            if self.config.cookie_refresh_mode == CookieRefreshMode::Disabled {
                                inner.pending_cookie_receipts.remove(&device_id);
                                Self::push_audit(
                                    &mut inner,
                                    "auth.cookie_disabled_reauth",
                                    "deny",
                                    Some(&tenant_id),
                                    Some(&owner_id),
                                    Some(&device_id),
                                    None,
                                    Some("device"),
                                    Some(&device_id),
                                    Some("COOKIE_REFRESH_DISABLED"),
                                );
                                let _ = self.persist_security_state(&mut inner);
                                return Err(err_with_clear(HubError::conflict(
                                    "COOKIE_REFRESH_DISABLED",
                                    "Cookie refresh mode is disabled",
                                )));
                            }

                            let key_ok = idempotency_key.is_some_and(|k| {
                                is_valid_refresh_idempotency_key(k)
                                    && safe_equal_str(&receipt.attempt_id_hash, &sha256_hex(k))
                            });
                            let binding_ok = receipt.expected_device_id == device_id
                                && receipt.expected_account_id == account_id
                                && receipt.expected_origin == spec.canonical_origin
                                && expected_fp.is_some_and(|efp| {
                                    safe_equal_str(&receipt.expected_device_key_fp, efp)
                                });
                            let fresh_ok = !receipt.consumed && now <= receipt.expires_at_ms;

                            if key_ok && binding_ok && fresh_ok {
                                let consumed_receipt = inner
                                    .pending_cookie_receipts
                                    .remove(&device_id)
                                    .expect("receipt just checked");
                                let recovered = self
                                    .unseal_pending_receipt(&consumed_receipt, &tenant_id)
                                    .map_err(err_no_clear)?;
                                Self::push_audit(
                                    &mut inner,
                                    "session.refresh_idempotent_recovered",
                                    "allow",
                                    Some(&tenant_id),
                                    Some(&owner_id),
                                    Some(&device_id),
                                    None,
                                    Some("device"),
                                    Some(&device_id),
                                    Some("OK"),
                                );
                                let _ = self.persist_security_state(&mut inner);
                                return Ok(recovered);
                            } else {
                                // Receipt failed validation or expired -> burn and trigger standard Reuse Detection
                                let (t_id, _, d_id) =
                                    self.revoke_for_reuse_locked(&mut inner, idx, now);
                                drop(inner);
                                self.abort_runs_for_device(&t_id, &d_id);
                                return Err(err_with_clear(HubError::new(
                                    "REPLAY_DETECTED",
                                    "Authentication failed",
                                    StatusCode::UNAUTHORIZED,
                                )));
                            }
                        }
                    }

                    if is_used_rt {
                        let (t_id, _, d_id) = self.revoke_for_reuse_locked(&mut inner, idx, now);
                        drop(inner);
                        self.abort_runs_for_device(&t_id, &d_id);
                        return Err(err_with_clear(HubError::new(
                            "REPLAY_DETECTED",
                            "Authentication failed",
                            StatusCode::UNAUTHORIZED,
                        )));
                    }

                    Self::push_audit(
                        &mut inner,
                        "auth.failed",
                        "deny",
                        Some(&tenant_id),
                        Some(&owner_id),
                        Some(&device_id),
                        None,
                        Some("device"),
                        Some(&device_id),
                        Some("DOWNGRADE_FORBIDDEN"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(err_no_clear(HubError::new(
                        "DOWNGRADE_FORBIDDEN",
                        "Device is already in cookie refresh transport",
                        StatusCode::FORBIDDEN,
                    )));
                }

                // Device is currently in Json track:
                if is_used_rt {
                    let (t_id, _, d_id) = self.revoke_for_reuse_locked(&mut inner, idx, now);
                    drop(inner);
                    self.abort_runs_for_device(&t_id, &d_id);
                    return Err(err_no_clear(HubError::new(
                        "REPLAY_DETECTED",
                        "Authentication failed",
                        StatusCode::UNAUTHORIZED,
                    )));
                }

                // In `drain` or `disabled`, reject upgrade WITHOUT rotating RT_0 and WITHOUT Set-Cookie.
                if self.config.cookie_refresh_mode != CookieRefreshMode::Enabled {
                    Self::push_audit(
                        &mut inner,
                        "auth.cookie_disabled_reauth",
                        "deny",
                        Some(&tenant_id),
                        Some(&owner_id),
                        Some(&device_id),
                        None,
                        Some("device"),
                        Some(&device_id),
                        Some("COOKIE_REFRESH_DISABLED"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(err_no_clear(HubError::conflict(
                        "COOKIE_REFRESH_DISABLED",
                        "Cookie refresh upgrade is disabled",
                    )));
                }

                if !is_current_rt {
                    return Err(err_no_clear(HubError::unauthorized("Authentication failed")));
                }
                if let Some(efp) = expected_fp {
                    if !safe_equal_str(&fp, efp) {
                        Self::push_audit(
                            &mut inner,
                            "auth.failed",
                            "deny",
                            Some(&tenant_id),
                            Some(&owner_id),
                            Some(&device_id),
                            None,
                            Some("device"),
                            Some(&device_id),
                            Some("FINGERPRINT_MISMATCH"),
                        );
                        let _ = self.persist_security_state(&mut inner);
                        return Err(err_no_clear(HubError::unauthorized("Authentication failed")));
                    }
                }
                if expired {
                    Self::push_audit(
                        &mut inner,
                        "auth.expired",
                        "deny",
                        Some(&tenant_id),
                        Some(&owner_id),
                        Some(&device_id),
                        None,
                        Some("device"),
                        Some(&device_id),
                        Some("TOKEN_EXPIRED"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(err_no_clear(HubError::new(
                        "TOKEN_EXPIRED",
                        "Authentication failed",
                        StatusCode::UNAUTHORIZED,
                    )));
                }

                // Atomic one-way upgrade Json -> Cookie (`RT_0 -> RT_1`)
                let next_access = format!("hubacc_{}", random_base64url(32));
                let next_refresh = format!("hubref_{}", random_base64url(32));
                let next_signing = random_base64url(32);
                let csrf_binding_id = random_base64url(16);

                let (view, cred) = {
                    let rec = &mut inner.security_state.devices[idx];
                    rec.used_refresh_token_hashes
                        .push(rec.refresh_token_hash.clone());
                    if rec.used_refresh_token_hashes.len() > 32 {
                        let excess = rec.used_refresh_token_hashes.len() - 32;
                        rec.used_refresh_token_hashes.drain(0..excess);
                    }
                    rec.session_id = format!("sess_{}", generate_uuid_v7(now));
                    rec.access_token_hash = sha256_hex(&next_access);
                    rec.access_expires_at_ms = now + self.config.access_ttl_ms;
                    rec.refresh_token_hash = sha256_hex(&next_refresh);
                    rec.refresh_expires_at_ms = now + DEFAULT_REFRESH_TTL_MS;
                    rec.signing_key_base64_url = next_signing.clone();
                    rec.last_seen_at_ms = now;
                    rec.refresh_transport = RefreshTransport::Cookie;
                    rec.csrf_binding_id = Some(csrf_binding_id.clone());
                    rec.cookie_origin = Some(spec.canonical_origin.to_string());

                    let view = DeviceGrantView::from(&*rec);
                    let cred = ShortLivedSessionCredential {
                        session_token_id: rec.session_id.clone(),
                        tenant_id: rec.tenant_id.clone(),
                        account_id: rec.account_id.clone(),
                        principal_id: rec.owner_id.clone(),
                        device_id: rec.device_id.clone(),
                        device_key_fingerprint: rec.device_key_fingerprint.clone(),
                        issued_at_ms: now,
                        expires_at_ms: rec.access_expires_at_ms,
                        revoked_at_ms: None,
                        scopes: rec.scopes.clone(),
                    };
                    (view, cred)
                };

                let csrf_token = sign_web_csrf_token(
                    &self.csrf_key,
                    &self.config.hub_id,
                    &tenant_id,
                    &account_id,
                    &device_id,
                    spec.canonical_origin,
                    &csrf_binding_id,
                    now,
                )
                .map_err(err_no_clear)?;
                let cookie_val = format_refresh_cookie_value(
                    &self.cookie_bind_key,
                    spec.expected_cookie_name,
                    &self.config.hub_id,
                    spec.canonical_origin,
                    spec.scheme,
                    spec.listen_port,
                    &account_id,
                    &device_id,
                    &next_refresh,
                )
                .map_err(err_no_clear)?;
                let set_cookie_header = build_set_refresh_cookie_header(
                    spec.expected_cookie_name,
                    &cookie_val,
                    spec.scheme,
                );
                let user = inner
                    .users_state
                    .users
                    .iter()
                    .find(|u| u.tenant_id == tenant_id && u.user_id == owner_id)
                    .map(HubUserView::from);

                let session = CookieIssuedSession {
                    user,
                    issued: IssuedDeviceCredentials {
                        device: view,
                        access_token: next_access,
                        refresh_token: next_refresh,
                        signing_key_base64_url: next_signing,
                        credential: cred,
                    },
                    csrf_token,
                    set_cookie_header,
                    recovered_from_receipt: false,
                };

                inner.pending_cookie_receipts.remove(&device_id);
                if let Some(idem_key) = idempotency_key.filter(|k| is_valid_refresh_idempotency_key(k)) {
                    let receipt = self
                        .seal_pending_receipt(
                            ReceiptKind::UpgradeJsonToCookie,
                            idem_key,
                            incoming_hash,
                            spec.canonical_origin,
                            now,
                            &session,
                        )
                        .map_err(err_no_clear)?;
                    inner
                        .pending_cookie_receipts
                        .insert(device_id.clone(), receipt);
                }

                Self::push_audit(
                    &mut inner,
                    "session.cookie_upgraded",
                    "allow",
                    Some(&tenant_id),
                    Some(&owner_id),
                    Some(&device_id),
                    None,
                    Some("device"),
                    Some(&device_id),
                    Some("OK"),
                );
                self.persist_security_state(&mut inner)
                    .map_err(err_no_clear)?;
                return Ok(session);
            }

            // Sub-branch 5b: count == 0 AND no body.refreshToken
            // Deterministic 6-step precedence (RHEA-710 Phase B):
            //   1. Parse & verify X-Hub-Csrf-Token against (account_id, device_id, canonical_origin)
            //      without short-circuiting on missing/invalid CSRF or foreign `botark_rt_*`.
            //   2. Valid CSRF + revoked device -> opaque 401 UNAUTHORIZED (DEVICE_REVOKED) + Max-Age=0
            //      even when `cookie_scan.has_other_botark_rt == true` (revocation absolute priority).
            //   3. Valid CSRF + active device + `disabled` -> 409 COOKIE_REFRESH_DISABLED + Max-Age=0
            //      even when `cookie_scan.has_other_botark_rt == true`.
            //   4. `cookie_scan.has_other_botark_rt` -> 401 REFRESH_COOKIE_MISSING + COOKIE_INSTANCE_MISMATCH
            //      (NO Max-Age=0; preserves NV-PORT-02b and NV-PORT-03).
            //   5. Missing/invalid CSRF -> 403 CSRF_INVALID (NO Max-Age=0).
            //   6. Active device + `enabled`/`drain` + valid CSRF + no cookie -> 401 REFRESH_COOKIE_MISSING
            //      (NO Max-Age=0).
            let mut inner = self.inner.write().unwrap();

            // Step 1: Parse & verify CSRF without early return
            let device_meta = match (csrf_header, hdr_account_id, claimed_device_id) {
                (Ok(Some(raw_csrf)), Some(account_id), Some(device_id)) => inner
                    .security_state
                    .devices
                    .iter()
                    .find(|d| d.device_id == device_id)
                    .and_then(|d| {
                        let valid_csrf = d.refresh_transport == RefreshTransport::Cookie
                            && d.account_id == account_id
                            && d.cookie_origin.as_deref() == Some(spec.canonical_origin)
                            && d.csrf_binding_id.as_deref().is_some_and(|bid| {
                                verify_web_csrf_token(
                                    &self.csrf_key,
                                    raw_csrf,
                                    &self.config.hub_id,
                                    &d.tenant_id,
                                    &d.account_id,
                                    &d.device_id,
                                    spec.canonical_origin,
                                    bid,
                                )
                            });
                        if valid_csrf {
                            Some((
                                d.tenant_id.clone(),
                                d.owner_id.clone(),
                                d.device_id.clone(),
                                d.revoked_at_ms.is_some(),
                            ))
                        } else {
                            None
                        }
                    }),
                _ => None,
            };

            // Step 2: Valid CSRF + revoked device (strictly BEFORE `disabled` and foreign `botark_rt_*`)
            if let Some((ref tenant_id, ref owner_id, ref dev_id, true)) = device_meta {
                inner.pending_cookie_receipts.remove(dev_id);
                Self::push_audit(
                    &mut inner,
                    "auth.revoked",
                    "deny",
                    Some(tenant_id),
                    Some(owner_id),
                    Some(dev_id),
                    None,
                    Some("device"),
                    Some(dev_id),
                    Some("DEVICE_REVOKED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(err_with_clear(HubError::new(
                    "DEVICE_REVOKED",
                    "Authentication failed",
                    StatusCode::UNAUTHORIZED,
                )));
            }

            // Step 3: Valid CSRF + active device + `disabled` (strictly BEFORE foreign `botark_rt_*`)
            if let Some((ref tenant_id, ref owner_id, ref dev_id, false)) = device_meta {
                if self.config.cookie_refresh_mode == CookieRefreshMode::Disabled {
                    inner.pending_cookie_receipts.remove(dev_id);
                    Self::push_audit(
                        &mut inner,
                        "auth.cookie_disabled_reauth",
                        "deny",
                        Some(tenant_id),
                        Some(owner_id),
                        Some(dev_id),
                        None,
                        Some("device"),
                        Some(dev_id),
                        Some("COOKIE_REFRESH_DISABLED"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(err_with_clear(HubError::conflict(
                        "COOKIE_REFRESH_DISABLED",
                        "Cookie refresh mode is disabled",
                    )));
                }
            }

            // Step 4: Foreign-port / foreign-instance `botark_rt_*` cookie (preserves NV-PORT-02b & NV-PORT-03)
            if cookie_scan.has_other_botark_rt {
                Self::push_audit(
                    &mut inner,
                    "auth.failed",
                    "deny",
                    device_meta.as_ref().map(|m| m.0.as_str()),
                    device_meta.as_ref().map(|m| m.1.as_str()),
                    claimed_device_id,
                    None,
                    Some("device"),
                    claimed_device_id,
                    Some("COOKIE_INSTANCE_MISMATCH"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(err_no_clear(HubError::new(
                    "REFRESH_COOKIE_MISSING",
                    "Refresh cookie belongs to another Hub instance or port",
                    StatusCode::UNAUTHORIZED,
                )));
            }

            // Step 5: Missing or invalid CSRF (NO Max-Age=0)
            let Some((tenant_id, owner_id, dev_id, _)) = device_meta else {
                Self::push_audit(
                    &mut inner,
                    "auth.failed",
                    "deny",
                    None,
                    None,
                    claimed_device_id,
                    None,
                    Some("device"),
                    claimed_device_id,
                    Some("CSRF_INVALID"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(err_no_clear(HubError::new(
                    "CSRF_INVALID",
                    "Invalid or missing CSRF token",
                    StatusCode::FORBIDDEN,
                )));
            };

            // Step 6: Active device + `enabled`/`drain` + valid CSRF + no Cookie (NO Max-Age=0)
            Self::push_audit(
                &mut inner,
                "auth.failed",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(&dev_id),
                None,
                Some("device"),
                Some(&dev_id),
                Some("REFRESH_COOKIE_MISSING"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(err_no_clear(HubError::new(
                "REFRESH_COOKIE_MISSING",
                "Refresh cookie is missing",
                StatusCode::UNAUTHORIZED,
            )));
        }

        // -----------------------------------------------------------------
        // Step 6: Cookie MAC envelope verification (`count == 1`)
        // -----------------------------------------------------------------
        if body_refresh_token.is_some() {
            return Err(err_no_clear(HubError::invalid_input(
                "Cannot supply both refresh cookie and body refreshToken",
            )));
        }
        let (Some(account_id), Some(device_id)) = (hdr_account_id, claimed_device_id) else {
            self.record_security_audit(
                "auth.failed",
                "deny",
                None,
                None,
                claimed_device_id,
                Some("device"),
                claimed_device_id,
                Some("COOKIE_BINDING_MISMATCH"),
            );
            return Err(err_no_clear(HubError::unauthorized("Authentication failed")));
        };
        let Some(raw_rt) = verify_and_extract_refresh_cookie_value(
            &cookie_scan.matching_values[0],
            &self.cookie_bind_key,
            spec.expected_cookie_name,
            &self.config.hub_id,
            spec.canonical_origin,
            spec.scheme,
            spec.listen_port,
            account_id,
            device_id,
        ) else {
            self.record_security_audit(
                "auth.failed",
                "deny",
                None,
                None,
                Some(device_id),
                Some("device"),
                Some(device_id),
                Some("COOKIE_BINDING_MISMATCH"),
            );
            // NEVER touch used_refresh_token_hashes and NEVER send Max-Age=0 on MAC failure
            return Err(err_no_clear(HubError::unauthorized("Authentication failed")));
        };
        let raw_rt_hash = sha256_hex(&raw_rt);

        // -----------------------------------------------------------------
        // Step 7: CSRF signature & device binding verification
        // -----------------------------------------------------------------
        let raw_csrf = match csrf_header {
            Ok(Some(c)) => c,
            _ => {
                self.record_security_audit(
                    "auth.failed",
                    "deny",
                    None,
                    None,
                    Some(device_id),
                    Some("device"),
                    Some(device_id),
                    Some("CSRF_INVALID"),
                );
                return Err(err_no_clear(HubError::new(
                    "CSRF_INVALID",
                    "Missing or duplicate CSRF token",
                    StatusCode::FORBIDDEN,
                )));
            }
        };

        let mut inner = self.inner.write().unwrap();
        let Some(idx) = inner
            .security_state
            .devices
            .iter()
            .position(|d| d.device_id == device_id)
        else {
            Self::push_audit(
                &mut inner,
                "auth.failed",
                "deny",
                None,
                None,
                Some(device_id),
                None,
                Some("device"),
                Some(device_id),
                Some("CSRF_INVALID"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(err_no_clear(HubError::new(
                "CSRF_INVALID",
                "Invalid CSRF token",
                StatusCode::FORBIDDEN,
            )));
        };

        let (
            tenant_id,
            owner_id,
            dev_account_id,
            fp,
            csrf_valid,
            is_revoked,
            is_expired,
            csrf_binding_id_opt,
        ) = {
            let d = &inner.security_state.devices[idx];
            let valid = d.refresh_transport == RefreshTransport::Cookie
                && d.account_id == account_id
                && d.cookie_origin.as_deref() == Some(spec.canonical_origin)
                && d.csrf_binding_id.as_deref().is_some_and(|bid| {
                    verify_web_csrf_token(
                        &self.csrf_key,
                        raw_csrf,
                        &self.config.hub_id,
                        &d.tenant_id,
                        &d.account_id,
                        &d.device_id,
                        spec.canonical_origin,
                        bid,
                    )
                });
            (
                d.tenant_id.clone(),
                d.owner_id.clone(),
                d.account_id.clone(),
                d.device_key_fingerprint.clone(),
                valid,
                d.revoked_at_ms.is_some(),
                now >= d.refresh_expires_at_ms,
                d.csrf_binding_id.clone(),
            )
        };

        if !csrf_valid {
            Self::push_audit(
                &mut inner,
                "auth.failed",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(device_id),
                None,
                Some("device"),
                Some(device_id),
                Some("CSRF_INVALID"),
            );
            let _ = self.persist_security_state(&mut inner);
            // NEVER emit Set-Cookie: Max-Age=0 on CSRF failure (prevents logout DoS)
            return Err(err_no_clear(HubError::new(
                "CSRF_INVALID",
                "Invalid CSRF token",
                StatusCode::FORBIDDEN,
            )));
        }

        // -----------------------------------------------------------------
        // Step 8: Authoritative Device Revocation Gate
        // Strictly BEFORE Step 9 (`disabled`) and Step 11 (`used_refresh_token_hashes`)!
        // -----------------------------------------------------------------
        if is_revoked {
            inner.pending_cookie_receipts.remove(device_id);
            Self::push_audit(
                &mut inner,
                "auth.revoked",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(device_id),
                None,
                Some("device"),
                Some(device_id),
                Some("DEVICE_REVOKED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(err_with_clear(HubError::new(
                "DEVICE_REVOKED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            )));
        }

        // -----------------------------------------------------------------
        if let Err(err) = upgrade_device(&mut inner, idx) {
            inner.pending_cookie_receipts.remove(device_id);
            return Err(err_with_clear(err));
        }
        // Step 9: Capability Switch Circuit-Breaker Gate (active devices only)
        // -----------------------------------------------------------------
        if self.config.cookie_refresh_mode == CookieRefreshMode::Disabled {
            inner.pending_cookie_receipts.remove(device_id);
            Self::push_audit(
                &mut inner,
                "auth.cookie_disabled_reauth",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(device_id),
                None,
                Some("device"),
                Some(device_id),
                Some("COOKIE_REFRESH_DISABLED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(err_with_clear(HubError::conflict(
                "COOKIE_REFRESH_DISABLED",
                "Cookie refresh mode is disabled",
            )));
        }

        // -----------------------------------------------------------------
        // Step 10: <=15s Single-Use Idempotent Recovery Receipt (`CookieToCookie`)
        // -----------------------------------------------------------------
        if let Some(receipt) = inner.pending_cookie_receipts.get(device_id) {
            if safe_equal_str(&receipt.prev_rt_hash, &raw_rt_hash) {
                let kind_ok = receipt.kind == ReceiptKind::CookieToCookie;
                let key_ok = idempotency_key.is_some_and(|k| {
                    is_valid_refresh_idempotency_key(k)
                        && safe_equal_str(&receipt.attempt_id_hash, &sha256_hex(k))
                });
                let binding_ok = receipt.expected_device_id == device_id
                    && receipt.expected_account_id == dev_account_id
                    && receipt.expected_origin == spec.canonical_origin
                    && expected_fp
                        .is_some_and(|efp| safe_equal_str(&receipt.expected_device_key_fp, efp));
                let fresh_ok = !receipt.consumed && now <= receipt.expires_at_ms;

                if kind_ok && key_ok && binding_ok && fresh_ok {
                    let consumed_receipt = inner
                        .pending_cookie_receipts
                        .remove(device_id)
                        .expect("receipt just checked");
                    let recovered = self
                        .unseal_pending_receipt(&consumed_receipt, &tenant_id)
                        .map_err(err_no_clear)?;
                    Self::push_audit(
                        &mut inner,
                        "session.refresh_idempotent_recovered",
                        "allow",
                        Some(&tenant_id),
                        Some(&owner_id),
                        Some(device_id),
                        None,
                        Some("device"),
                        Some(device_id),
                        Some("OK"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Ok(recovered);
                } else {
                    // Burn slot immediately and fall through to Step 11 Reuse Detection!
                    inner.pending_cookie_receipts.remove(device_id);
                }
            }
        }

        // -----------------------------------------------------------------
        // Step 11: Strict Reuse Detection & Atomic Rotation
        // -----------------------------------------------------------------
        let is_used_rt = inner.security_state.devices[idx]
            .used_refresh_token_hashes
            .iter()
            .any(|old| safe_equal_str(old, &raw_rt_hash));
        if is_used_rt {
            let (t_id, _, d_id) = self.revoke_for_reuse_locked(&mut inner, idx, now);
            drop(inner);
            self.abort_runs_for_device(&t_id, &d_id);
            return Err(err_with_clear(HubError::new(
                "REPLAY_DETECTED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            )));
        }

        if !safe_equal_str(&inner.security_state.devices[idx].refresh_token_hash, &raw_rt_hash) {
            Self::push_audit(
                &mut inner,
                "auth.failed",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(device_id),
                None,
                Some("device"),
                Some(device_id),
                Some("UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(err_no_clear(HubError::unauthorized("Authentication failed")));
        }

        if let Some(efp) = expected_fp {
            if !safe_equal_str(&fp, efp) {
                Self::push_audit(
                    &mut inner,
                    "auth.failed",
                    "deny",
                    Some(&tenant_id),
                    Some(&owner_id),
                    Some(device_id),
                    None,
                    Some("device"),
                    Some(device_id),
                    Some("FINGERPRINT_MISMATCH"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(err_no_clear(HubError::unauthorized("Authentication failed")));
            }
        }

        if is_expired {
            inner.pending_cookie_receipts.remove(device_id);
            Self::push_audit(
                &mut inner,
                "auth.expired",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(device_id),
                None,
                Some("device"),
                Some(device_id),
                Some("TOKEN_EXPIRED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(err_with_clear(HubError::new(
                "TOKEN_EXPIRED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            )));
        }

        let next_access = format!("hubacc_{}", random_base64url(32));
        let next_refresh = format!("hubref_{}", random_base64url(32));
        let next_signing = random_base64url(32);
        // Preserve session-stable `csrf_binding_id` (NEVER rotate on regular refresh!)
        let csrf_binding_id = csrf_binding_id_opt
            .ok_or_else(|| err_no_clear(HubError::internal("Missing csrf_binding_id")))?;

        let (view, cred) = {
            let rec = &mut inner.security_state.devices[idx];
            rec.used_refresh_token_hashes
                .push(rec.refresh_token_hash.clone());
            if rec.used_refresh_token_hashes.len() > 32 {
                let excess = rec.used_refresh_token_hashes.len() - 32;
                rec.used_refresh_token_hashes.drain(0..excess);
            }
            rec.session_id = format!("sess_{}", generate_uuid_v7(now));
            rec.access_token_hash = sha256_hex(&next_access);
            rec.access_expires_at_ms = now + self.config.access_ttl_ms;
            rec.refresh_token_hash = sha256_hex(&next_refresh);
            rec.refresh_expires_at_ms = now + DEFAULT_REFRESH_TTL_MS;
            rec.signing_key_base64_url = next_signing.clone();
            rec.last_seen_at_ms = now;

            let view = DeviceGrantView::from(&*rec);
            let cred = ShortLivedSessionCredential {
                session_token_id: rec.session_id.clone(),
                tenant_id: rec.tenant_id.clone(),
                account_id: rec.account_id.clone(),
                principal_id: rec.owner_id.clone(),
                device_id: rec.device_id.clone(),
                device_key_fingerprint: rec.device_key_fingerprint.clone(),
                issued_at_ms: now,
                expires_at_ms: rec.access_expires_at_ms,
                revoked_at_ms: None,
                scopes: rec.scopes.clone(),
            };
            (view, cred)
        };

        let csrf_token = sign_web_csrf_token(
            &self.csrf_key,
            &self.config.hub_id,
            &tenant_id,
            &dev_account_id,
            device_id,
            spec.canonical_origin,
            &csrf_binding_id,
            now,
        )
        .map_err(err_no_clear)?;
        let cookie_val = format_refresh_cookie_value(
            &self.cookie_bind_key,
            spec.expected_cookie_name,
            &self.config.hub_id,
            spec.canonical_origin,
            spec.scheme,
            spec.listen_port,
            &dev_account_id,
            device_id,
            &next_refresh,
        )
        .map_err(err_no_clear)?;
        let set_cookie_header =
            build_set_refresh_cookie_header(spec.expected_cookie_name, &cookie_val, spec.scheme);
        let user = inner
            .users_state
            .users
            .iter()
            .find(|u| u.tenant_id == tenant_id && u.user_id == owner_id)
            .map(HubUserView::from);

        let session = CookieIssuedSession {
            user,
            issued: IssuedDeviceCredentials {
                device: view,
                access_token: next_access,
                refresh_token: next_refresh,
                signing_key_base64_url: next_signing,
                credential: cred,
            },
            csrf_token,
            set_cookie_header,
            recovered_from_receipt: false,
        };

        // Always clear any previous receipt; ONLY create a new <=15s slot if Idempotency-Key meets minimum format gate.
        inner.pending_cookie_receipts.remove(device_id);
        if let Some(idem_key) = idempotency_key.filter(|k| is_valid_refresh_idempotency_key(k)) {
            let receipt = self
                .seal_pending_receipt(
                    ReceiptKind::CookieToCookie,
                    idem_key,
                    raw_rt_hash,
                    spec.canonical_origin,
                    now,
                    &session,
                )
                .map_err(err_no_clear)?;
            inner
                .pending_cookie_receipts
                .insert(device_id.to_string(), receipt);
        }

        Self::push_audit(
            &mut inner,
            "session.refreshed",
            "allow",
            Some(&tenant_id),
            Some(&owner_id),
            Some(device_id),
            None,
            Some("device"),
            Some(device_id),
            Some("OK"),
        );
        self.persist_security_state(&mut inner)
            .map_err(err_no_clear)?;
        Ok(session)
    }

    // -----------------------------------------------------------------------
    // WebSocket Tickets & Live Session Registry
    // -----------------------------------------------------------------------

    pub fn issue_ws_ticket(&self, ctx: &RequestContext, ttl_ms: Option<i64>) -> HubResult<WsTicketView> {
        let mut inner = self.inner.write().unwrap();
        let now = now_ms();
        let bounded = ttl_ms.unwrap_or(DEFAULT_WS_TICKET_TTL_MS).clamp(1_000, 60_000);
        let ticket_id = format!("wst_{}", generate_uuid_v7(now));
        let ticket = format!("hubwst_{}", random_base64url(24));
        let expires_at_ms = now + bounded;

        inner
            .security_state
            .ws_tickets
            .retain(|t| t.consumed_at_ms.is_none() && t.expires_at_ms > now);
        inner.security_state.ws_tickets.push(PersistedWsTicket {
            ticket_id: ticket_id.clone(),
            tenant_id: ctx.tenant_id.clone(),
            account_id: ctx.account_id.clone(),
            owner_id: ctx.actor_id.clone(),
            device_id: ctx.device_id.clone(),
            token_hash: sha256_hex(&ticket),
            created_at_ms: now,
            expires_at_ms,
            consumed_at_ms: None,
        });
        Self::push_audit(
            &mut inner,
            "ws.ticket_issued",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("stream"),
            Some(&ticket_id),
            Some("OK"),
        );
        self.persist_security_state(&mut inner)?;
        Ok(WsTicketView {
            ticket_id,
            ticket,
            device_id: ctx.device_id.clone(),
            tenant_id: ctx.tenant_id.clone(),
            account_id: ctx.account_id.clone(),
            expires_at_ms,
            ws_path: WS_PATH.to_string(),
        })
    }

    pub fn consume_ws_ticket(
        &self,
        raw_ticket: &str,
        required_scope: &str,
    ) -> HubResult<(DeviceGrantView, RequestContext)> {
        let clean = raw_ticket.trim();
        if clean.is_empty() {
            return Err(HubError::unauthorized("Authentication failed"));
        }
        let incoming_hash = sha256_hex(clean);
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();

        let idx = inner
            .security_state
            .ws_tickets
            .iter()
            .position(|t| safe_equal_str(&t.token_hash, &incoming_hash))
            .ok_or_else(|| HubError::unauthorized("Authentication failed"))?;

        let (tenant_id, device_id, ticket_id, owner_id, consumed, expired) = {
            let t = &inner.security_state.ws_tickets[idx];
            (
                t.tenant_id.clone(),
                t.device_id.clone(),
                t.ticket_id.clone(),
                t.owner_id.clone(),
                t.consumed_at_ms.is_some(),
                now >= t.expires_at_ms,
            )
        };

        if consumed {
            Self::push_audit(
                &mut inner,
                "replay.blocked",
                "deny",
                Some(&tenant_id),
                Some(&owner_id),
                Some(&device_id),
                None,
                Some("stream"),
                Some(&ticket_id),
                Some("REPLAY_DETECTED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "REPLAY_DETECTED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }
        if expired {
            return Err(HubError::new(
                "TOKEN_EXPIRED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }
        inner.security_state.ws_tickets[idx].consumed_at_ms = Some(now);

        let dev_idx = inner
            .security_state
            .devices
            .iter()
            .position(|d| d.tenant_id == tenant_id && d.device_id == device_id)
            .ok_or_else(|| HubError::unauthorized("Authentication failed"))?;

        ensure_principal_active_locked(&inner, &inner.security_state.devices[dev_idx], false)?;
        let d = &mut inner.security_state.devices[dev_idx];
        if d.revoked_at_ms.is_some() {
            return Err(HubError::new(
                "DEVICE_REVOKED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }
        if now >= d.access_expires_at_ms {
            return Err(HubError::new(
                "TOKEN_EXPIRED",
                "Authentication failed",
                StatusCode::UNAUTHORIZED,
            ));
        }
        if !d.scopes.iter().any(|s| s == required_scope) {
            return Err(HubError::forbidden("Insufficient device scope"));
        }
        d.last_seen_at_ms = now;
        let view = DeviceGrantView::from(&*d);
        self.persist_security_state(&mut inner)?;
        let ctx = RequestContext {
            tenant_id: view.tenant_id.clone(),
            account_id: view.account_id.clone(),
            actor_id: view.owner_id.clone(),
            device_id: view.device_id.clone(),
            peer_id: view.bound_peer_id.clone(),
        };
        Ok((view, ctx))
    }

    pub(crate) fn ensure_device_active_locked(
        inner: &HubInner,
        tenant_id: &str,
        device_id: &str,
        require_registered: bool,
    ) -> HubResult<()> {
        if let Some(dev) = inner
            .security_state
            .devices
            .iter()
            .find(|d| d.tenant_id == tenant_id && d.device_id == device_id)
        {
            ensure_principal_active_locked(inner, dev, false)?;
            if dev.revoked_at_ms.is_some() {
                return Err(HubError::new(
                    "DEVICE_REVOKED",
                    "Device session has been revoked",
                    StatusCode::UNAUTHORIZED,
                ));
            }
            if dev.access_expires_at_ms <= now_ms() {
                return Err(HubError::new(
                    "TOKEN_EXPIRED",
                    "Device access token has expired",
                    StatusCode::UNAUTHORIZED,
                ));
            }
            return Ok(());
        }
        if require_registered {
            return Err(HubError::unauthorized("Device session is not active"));
        }
        Ok(())
    }

    pub fn check_device_active(
        &self,
        tenant_id: &str,
        device_id: &str,
        require_registered: bool,
    ) -> HubResult<()> {
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, tenant_id, device_id, require_registered)
    }

    pub fn current_config_seq_info(&self) -> (u64, u64) {
        let inner = self.inner.read().unwrap();
        (
            inner.event_log.config_seq,
            inner.event_log.min_retained_config_seq,
        )
    }

    pub fn register_ws_session(
        &self,
        device: &DeviceGrantView,
        tx: mpsc::UnboundedSender<WsOutgoingSignal>,
        revoke_tx: watch::Sender<bool>,
    ) -> String {
        let mut inner = self.inner.write().unwrap();
        let ws_id = format!("ws_{}", random_hex(6));
        if Self::ensure_device_active_locked(&inner, &device.tenant_id, &device.device_id, true)
            .is_err()
        {
            let _ = tx.send(WsOutgoingSignal::RevokeAndClose {
                code: 4401,
                reason: "device_revoked".into(),
                frame_json: json!({"type":"session.revoked","reason":"device_revoked"}).to_string(),
            });
            revoke_tx.send_replace(true);
            return ws_id;
        }
        inner.ws_sessions.insert(
            ws_id.clone(),
            ActiveWsSession {
                ws_id: ws_id.clone(),
                tenant_id: device.tenant_id.clone(),
                account_id: device.account_id.clone(),
                owner_id: device.owner_id.clone(),
                device_id: device.device_id.clone(),
                subscribed_conversations: HashSet::new(),
                client_capabilities: HashSet::new(),
                tx,
                revoke_tx,
            },
        );
        Self::push_audit(
            &mut inner,
            "ws.connected",
            "allow",
            Some(&device.tenant_id),
            Some(&device.owner_id),
            Some(&device.device_id),
            None,
            Some("stream"),
            Some(&ws_id),
            Some("OK"),
        );
        let _ = self.persist_security_state(&mut inner);
        ws_id
    }

    pub fn unregister_ws_session(&self, ws_id: &str) {
        let mut inner = self.inner.write().unwrap();
        inner.ws_sessions.remove(ws_id);
    }

    pub fn subscribe_ws_conversation(
        &self,
        ws_id: &str,
        ctx: &RequestContext,
        conversation_id: &str,
        after_cursor: Option<&str>,
    ) -> HubResult<ConversationSyncPullResult> {
        let pulled = self.pull_conversation_events(ctx, conversation_id, after_cursor, Some(200))?;
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
        if let Some(sess) = inner.ws_sessions.get_mut(ws_id) {
            sess.subscribed_conversations.insert(conversation_id.to_string());
        }
        Ok(pulled)
    }

    fn disconnect_device_ws_locked(
        inner: &mut HubInner,
        tenant_id: &str,
        device_id: &str,
        reason: &str,
        occurred_at_ms: i64,
    ) {
        let matching_ids: Vec<String> = inner
            .ws_sessions
            .values()
            .filter(|s| s.tenant_id == tenant_id && s.device_id == device_id)
            .map(|s| s.ws_id.clone())
            .collect();
        for ws_id in matching_ids {
            if let Some(sess) = inner.ws_sessions.remove(&ws_id) {
                let frame = json!({
                    "type": "session.revoked",
                    "reason": reason,
                    "code": reason,
                    "deviceId": device_id,
                    "occurredAtMs": occurred_at_ms,
                    "terminateStreams": true
                })
                .to_string();
                let _ = sess.tx.send(WsOutgoingSignal::RevokeAndClose {
                    code: 4401,
                    reason: reason.to_string(),
                    frame_json: frame,
                });
                let _ = sess.revoke_tx.send(true);
                Self::push_audit(
                    inner,
                    "ws.revoked_disconnect",
                    "allow",
                    Some(tenant_id),
                    Some(&sess.owner_id),
                    Some(device_id),
                    None,
                    Some("stream"),
                    Some(&ws_id),
                    Some("DEVICE_REVOKED"),
                );
            }
        }
    }

    fn is_config_event_visible_for_session<'a>(
        inner: &HubInner,
        rec: &'a ConfigSyncEventRecord,
        tenant_id: &str,
        account_id: &str,
        actor_id: &str,
    ) -> Option<&'a serde_json::Map<String, Value>> {
        if rec.tenant_id != tenant_id {
            return None;
        }
        match rec.audience_scope.as_str() {
            "account_only" => {
                if rec.owner_account_id == account_id {
                    Some(&rec.payload)
                } else {
                    None
                }
            }
            "collaborators" => {
                if rec.owner_account_id == account_id {
                    return Some(&rec.payload);
                }
                if !Self::can_accounts_collaborate_locked(
                    inner,
                    tenant_id,
                    account_id,
                    &rec.owner_account_id,
                ) {
                    return None;
                }
                if let Some(cp) = Self::find_account_policy(inner, tenant_id, account_id) {
                    if cp.denied.iter().any(|d| d == "DIRECTORY") {
                        return None;
                    }
                }
                if let Some(op) = Self::find_account_policy(inner, tenant_id, &rec.owner_account_id) {
                    if op.denied.iter().any(|d| d == "DIRECTORY") {
                        return None;
                    }
                }
                rec.collaborator_payload.as_ref()
            }
            "conversation_participants" => {
                let cid = rec.conversation_id.as_deref()?;
                if Self::require_active_participant(inner, tenant_id, cid, actor_id, account_id)
                    .is_ok()
                {
                    return Some(&rec.payload);
                }
                // Offline reconnect catch-up for deleted conversations: if the conversation has been
                // physically removed from `event_log.conversations`, authorize against the pre-deletion
                // active participant snapshot (`allowed_actor_ids`) and current account collaboration boundary.
                let conv_still_exists = inner
                    .event_log
                    .conversations
                    .iter()
                    .any(|c| c.tenant_id == tenant_id && c.conversation_id == cid);
                if !conv_still_exists
                    && !rec.allowed_actor_ids.is_empty()
                    && rec.allowed_actor_ids.iter().any(|id| id == actor_id)
                    && (rec.owner_account_id == account_id
                        || Self::can_accounts_collaborate_locked(
                            inner,
                            tenant_id,
                            account_id,
                            &rec.owner_account_id,
                        ))
                {
                    return Some(&rec.payload);
                }
                None
            }
            _ => None,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn record_config_event_locked(
        &self,
        inner: &mut HubInner,
        tenant_id: &str,
        owner_account_id: &str,
        audience_scope: &str,
        conversation_id: Option<&str>,
        domain: &str,
        event_type: &str,
        entity_key: &str,
        actor_id: &str,
        source_device_id: &str,
        occurred_at_ms: i64,
        mut payload: serde_json::Map<String, Value>,
        mut collaborator_payload: Option<serde_json::Map<String, Value>>,
    ) -> (u64, ConfigSyncEventRecord) {
        inner.event_log.config_seq += 1;
        let seq = inner.event_log.config_seq;

        let inject_meta = |m: &mut serde_json::Map<String, Value>, hub_id: &str| {
            m.insert("hubId".into(), json!(hub_id));
            m.insert("configSeq".into(), json!(seq));
            m.insert("configVersion".into(), json!(seq));
            m.insert("entityVersion".into(), json!(seq));
            m.insert("domain".into(), json!(domain));
            m.insert("entityKey".into(), json!(entity_key));
        };
        inject_meta(&mut payload, &self.config.hub_id);
        if let Some(ref mut cp) = collaborator_payload {
            inject_meta(cp, &self.config.hub_id);
        }

        let allowed_actor_ids: Vec<String> = if audience_scope == "conversation_participants"
            && payload.get("deleted").and_then(|v| v.as_bool()) == Some(true)
        {
            conversation_id
                .and_then(|cid| {
                    inner
                        .event_log
                        .conversations
                        .iter()
                        .find(|c| c.tenant_id == tenant_id && c.conversation_id == cid)
                })
                .map(|conv| {
                    let mut ids: Vec<String> = conv
                        .participants
                        .iter()
                        .filter(|p| p.kind == "human" && p.left_at_ms.is_none())
                        .filter(|p| {
                            let p_acc = p.account_id.as_deref().unwrap_or(&conv.account_id);
                            Self::require_active_participant(
                                inner,
                                tenant_id,
                                &conv.conversation_id,
                                &p.participant_id,
                                p_acc,
                            )
                            .is_ok()
                        })
                        .map(|p| p.participant_id.clone())
                        .collect();
                    if !ids.iter().any(|id| id == actor_id) {
                        ids.push(actor_id.to_string());
                    }
                    ids
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let record = ConfigSyncEventRecord {
            event_id: format!("cfgevt_{}", generate_uuid_v7(occurred_at_ms)),
            config_seq: seq,
            tenant_id: tenant_id.to_string(),
            owner_account_id: owner_account_id.to_string(),
            audience_scope: audience_scope.to_string(),
            conversation_id: conversation_id.map(String::from),
            domain: domain.to_string(),
            event_type: event_type.to_string(),
            entity_key: entity_key.to_string(),
            entity_version: seq,
            actor_id: actor_id.to_string(),
            source_device_id: source_device_id.to_string(),
            occurred_at_ms,
            payload,
            collaborator_payload,
            allowed_actor_ids,
        };

        inner.event_log.config_events.push(record.clone());
        if inner.event_log.config_events.len() > MAX_CONFIG_EVENTS {
            let excess = inner.event_log.config_events.len() - MAX_CONFIG_EVENTS;
            let removed = inner.event_log.config_events.drain(0..excess);
            if let Some(undo) = inner.evicted_config.as_mut() {
                undo.extend(removed);
            } else {
                drop(removed);
            }
            if let Some(first) = inner.event_log.config_events.first() {
                inner.event_log.min_retained_config_seq = first.config_seq.saturating_sub(1);
            }
        }

        (seq, record)
    }

    fn broadcast_config_event_locked(&self, inner: &HubInner, record: &ConfigSyncEventRecord) {
        let seq = record.config_seq;
        let conv_label = record
            .conversation_id
            .as_deref()
            .unwrap_or("__hub__")
            .to_string();

        for sess in inner.ws_sessions.values() {
            if Self::ensure_device_active_locked(inner, &sess.tenant_id, &sess.device_id, true)
                .is_err()
            {
                continue;
            }
            let Some(visible_payload) = Self::is_config_event_visible_for_session(
                inner,
                record,
                &sess.tenant_id,
                &sess.account_id,
                &sess.owner_id,
            ) else {
                continue;
            };
            let projected = ProjectedHubEvent {
                event_id: record.event_id.clone(),
                conversation_id: conv_label.clone(),
                visible_seq: seq as usize,
                event_type: record.event_type.clone(),
                actor_id: record.actor_id.clone(),
                occurred_at_ms: record.occurred_at_ms,
                payload: visible_payload.clone(),
            };
            let frame = json!({
                "type": "event",
                "kind": "event",
                "hubId": self.config.hub_id,
                "conversationId": conv_label,
                "opaqueCursor": "",
                "configSeq": seq,
                "event": projected
            })
            .to_string();
            let _ = sess.tx.send(WsOutgoingSignal::Text(frame));
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn record_and_broadcast_config_event_locked(
        &self,
        inner: &mut HubInner,
        tenant_id: &str,
        owner_account_id: &str,
        audience_scope: &str,
        conversation_id: Option<&str>,
        domain: &str,
        event_type: &str,
        entity_key: &str,
        actor_id: &str,
        source_device_id: &str,
        occurred_at_ms: i64,
        payload: serde_json::Map<String, Value>,
        collaborator_payload: Option<serde_json::Map<String, Value>>,
    ) -> u64 {
        let (seq, record) = self.record_config_event_locked(
            inner,
            tenant_id,
            owner_account_id,
            audience_scope,
            conversation_id,
            domain,
            event_type,
            entity_key,
            actor_id,
            source_device_id,
            occurred_at_ms,
            payload,
            collaborator_payload,
        );
        self.broadcast_config_event_locked(inner, &record);
        seq
    }

    pub fn pull_config_events(
        &self,
        ctx: &RequestContext,
        after_config_seq: u64,
        limit_opt: Option<usize>,
    ) -> HubResult<ConfigSyncPullResult> {
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let latest = inner.event_log.config_seq;
        let min_retained = inner.event_log.min_retained_config_seq;

        if after_config_seq < min_retained {
            return Ok(ConfigSyncPullResult {
                latest_config_seq: latest,
                min_retained_config_seq: min_retained,
                requires_full_refresh: true,
                has_more: false,
                events: Vec::new(),
            });
        }

        let limit = limit_opt.unwrap_or(DEFAULT_PULL_LIMIT).clamp(1, MAX_PULL_LIMIT);
        let mut events = Vec::new();
        let mut has_more = false;
        for rec in &inner.event_log.config_events {
            if rec.config_seq <= after_config_seq {
                continue;
            }
            let Some(visible_payload) = Self::is_config_event_visible_for_session(
                &inner,
                rec,
                &ctx.tenant_id,
                &ctx.account_id,
                &ctx.actor_id,
            ) else {
                continue;
            };
            if events.len() >= limit {
                has_more = true;
                break;
            }
            events.push(ProjectedHubEvent {
                event_id: rec.event_id.clone(),
                conversation_id: rec
                    .conversation_id
                    .clone()
                    .unwrap_or_else(|| "__hub__".to_string()),
                visible_seq: rec.config_seq as usize,
                event_type: rec.event_type.clone(),
                actor_id: rec.actor_id.clone(),
                occurred_at_ms: rec.occurred_at_ms,
                payload: visible_payload.clone(),
            });
        }

        Ok(ConfigSyncPullResult {
            latest_config_seq: latest,
            min_retained_config_seq: min_retained,
            requires_full_refresh: false,
            has_more,
            events,
        })
    }

    fn broadcast_event_locked(&self, inner: &HubInner, event: &HubEvent) {
        if event.event_type == "group_relay.job_updated"
            && matches!(
                event.payload.get("state").and_then(Value::as_str),
                Some("cancelled" | "revoked_cancelled")
            )
        {
            self.relay_signal(&event.tenant_id).notify_waiters();
        }
        if event.conversation_id == "__hub__" {
            return;
        }
        let secret = match decode_base64url_tolerant(&inner.security_state.cursor_secret_base64_url) {
            Ok(s) => s,
            Err(_) => return,
        };
        let kind = if event.event_type == "message.edited" || event.event_type == "message.deleted" {
            "patch"
        } else {
            "event"
        };

        let conv_meta = inner
            .event_log
            .conversations
            .iter()
            .find(|c| c.tenant_id == event.tenant_id && c.conversation_id == event.conversation_id)
            .map(|c| {
                (
                    c.kind.as_str(),
                    resolve_conversation_surface(&c.kind, c.surface.as_deref()) == "inbox",
                )
            });
        let allow_inbox_fanout = match conv_meta {
            Some((conv_kind, true)) => match event.event_type.as_str() {
                "conversation.created" => matches!(conv_kind, "dm" | "group"),
                "message.created"
                | "message.edited"
                | "message.deleted"
                | "group_relay.job_updated" => true,
                _ => false,
            },
            _ => false,
        };

        for sess in inner.ws_sessions.values() {
            if Self::ensure_device_active_locked(inner, &sess.tenant_id, &sess.device_id, true)
                .is_err()
            {
                continue;
            }
            if sess.tenant_id != event.tenant_id {
                continue;
            }
            let is_subscribed = sess.subscribed_conversations.contains(&event.conversation_id);
            if !is_subscribed {
                if !allow_inbox_fanout {
                    continue;
                }
                if Self::require_active_participant(
                    inner,
                    &sess.tenant_id,
                    &event.conversation_id,
                    &sess.owner_id,
                    &sess.account_id,
                )
                .is_err()
                {
                    continue;
                }
            }
            if !event.visibility.can_see(&sess.owner_id) {
                continue;
            }
            let visible_pos = inner
                .event_log
                .events
                .iter()
                .filter(|e| {
                    e.tenant_id == event.tenant_id
                        && e.conversation_id == event.conversation_id
                        && e.visibility.can_see(&sess.owner_id)
                })
                .count();
            let projected = self.project_event(
                &RequestContext {
                    tenant_id: sess.tenant_id.clone(),
                    account_id: sess.account_id.clone(),
                    actor_id: sess.owner_id.clone(),
                    device_id: sess.device_id.clone(),
                    peer_id: None,
                },
                inner,
                event,
                visible_pos,
            );
            let cursor = seal_bound_cursor(
                &BoundCursorPayload {
                    v: 1,
                    tenant_id: sess.tenant_id.clone(),
                    actor_id: sess.owner_id.clone(),
                    device_id: sess.device_id.clone(),
                    scope: format!("conv:{}", event.conversation_id),
                    visible_pos,
                    internal_seq: event.conversation_seq,
                },
                &secret,
            )
            .unwrap_or_default();
            let frame = json!({
                "type": "event",
                "kind": kind,
                "hubId": self.config.hub_id,
                "conversationId": event.conversation_id,
                "opaqueCursor": cursor,
                "event": projected
            })
            .to_string();
            let _ = sess.tx.send(WsOutgoingSignal::Text(frame));
        }
    }

    // -----------------------------------------------------------------------
    // Event Appending, Projection & Hydration Helpers
    // -----------------------------------------------------------------------

    #[allow(clippy::too_many_arguments)]
    fn append_event_locked(
        inner: &mut HubInner,
        tenant_id: &str,
        conversation_id: &str,
        conversation_seq: u64,
        event_type: &str,
        actor_id: &str,
        device_id: &str,
        occurred_at_ms: i64,
        idempotency_key: Option<String>,
        visibility: MessageVisibility,
        content_slot_id: Option<String>,
        payload: serde_json::Map<String, Value>,
    ) -> HubEvent {
        Self::append_event(
            &mut inner.event_log, tenant_id, conversation_id, conversation_seq, event_type, actor_id, device_id,
            occurred_at_ms, idempotency_key, visibility, content_slot_id, payload,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn append_event(
        log: &mut EventLogSnapshot,
        tenant_id: &str,
        conversation_id: &str,
        conversation_seq: u64,
        event_type: &str,
        actor_id: &str,
        device_id: &str,
        occurred_at_ms: i64,
        idempotency_key: Option<String>,
        visibility: MessageVisibility,
        content_slot_id: Option<String>,
        payload: serde_json::Map<String, Value>,
    ) -> HubEvent {
        log.latest_log_seq += 1;
        let event = HubEvent {
            event_id: format!("evt_{}", generate_uuid_v7(occurred_at_ms)),
            tenant_id: tenant_id.to_string(),
            log_seq: log.latest_log_seq,
            conversation_id: conversation_id.to_string(),
            conversation_seq,
            event_type: event_type.to_string(),
            actor_id: actor_id.to_string(),
            device_id: device_id.to_string(),
            occurred_at_ms,
            idempotency_key,
            visibility,
            content_slot_id,
            payload,
        };
        log.events.push(event.clone());
        event
    }

    fn hydrate_message(inner: &HubInner, rec: &HubMessageRecord) -> HubMessage {
        let text = if rec.status == "deleted" {
            String::new()
        } else {
            inner
                .content_slots
                .slots
                .get(&rec.current_content_slot_id)
                .cloned()
                .unwrap_or_default()
        };
        let revisions = rec
            .revisions
            .iter()
            .map(|r| MessageRevision {
                version: r.version,
                text: if rec.status == "deleted" {
                    String::new()
                } else {
                    inner
                        .content_slots
                        .slots
                        .get(&r.content_slot_id)
                        .cloned()
                        .unwrap_or_default()
                },
                edited_by: r.edited_by.clone(),
                edited_at_ms: r.edited_at_ms,
                device_id: r.device_id.clone(),
            })
            .collect();
        HubMessage {
            tenant_id: rec.tenant_id.clone(),
            message_id: rec.message_id.clone(),
            conversation_id: rec.conversation_id.clone(),
            seq: rec.seq,
            thread_id: rec.thread_id.clone(),
            parent_message_id: rec.parent_message_id.clone(),
            reply_to_message_id: rec.reply_to_message_id.clone(),
            author_id: rec.author_id.clone(),
            author_kind: rec.author_kind.clone(),
            author_display_name: rec.author_display_name.clone(),
            author_route: rec.author_route.clone(),
            author_device_id: rec.author_device_id.clone(),
            text,
            version: rec.version,
            status: rec.status.clone(),
            visibility: rec.visibility.clone(),
            // Of a deleted card only the marker is left, whatever its slots still hold.
            metadata: if consult::is_card(rec) && rec.status == "active" {
                consult::shown_metadata(&inner.content_slots.slots, &rec.current_content_slot_id, rec.metadata.clone())
            } else {
                rec.metadata.clone()
            },
            created_at_ms: rec.created_at_ms,
            updated_at_ms: rec.updated_at_ms,
            deleted_at_ms: rec.deleted_at_ms,
            deleted_by: rec.deleted_by.clone(),
            revisions,
            audit: rec.audit.clone(),
            external_ref: rec.external_ref.clone(),
            attachments: if rec.status == "deleted" {
                Vec::new()
            } else {
                rec.attachments.clone()
            },
            references: if rec.status == "deleted" {
                Vec::new()
            } else {
                rec.references
                    .iter()
                    .cloned()
                    .map(|mut r| {
                        r.redact("unavailable");
                        r
                    })
                    .collect()
            },
        }
    }

    fn project_event(
        &self,
        ctx: &RequestContext,
        inner: &HubInner,
        event: &HubEvent,
        visible_seq: usize,
    ) -> ProjectedHubEvent {
        if matches!(
            event.event_type.as_str(),
            "collab_run.updated" | "collab_thread.updated"
        ) {
            let safe_payload =
                Self::project_collab_ws_payload(&event.event_type, &event.payload);
            return ProjectedHubEvent {
                event_id: event.event_id.clone(),
                conversation_id: event.conversation_id.clone(),
                visible_seq,
                event_type: event.event_type.clone(),
                actor_id: event.actor_id.clone(),
                occurred_at_ms: event.occurred_at_ms,
                payload: safe_payload,
            };
        }

        let allow_keys: &[&str] = match event.event_type.as_str() {
            "conversation.created" => &[
                "kind",
                "title",
                "participantIds",
                "primaryBotRoute",
                "targetRouteKey",
                "groupMode",
                "maxTurns",
                "coordinatorId",
                "maxRelayHops",
                "maxRevisitsPerMember",
                "allowRelayReturn",
            ],
            "conversation.relay_paused" => &[
                "conversationId",
                "reason",
                "limit",
                "hops",
                "memberTurns",
                "blockedBotIds",
                "speakerBotId",
                "invokedByBotId",
                "pausedAtMs",
            ],
            "conversation.relay_resumed" => &[
                "conversationId",
                "chainId",
                "hops",
                "resumedAtMs",
            ],
            "group_relay.job_updated" => &[
                "jobKind",
                "jobPurpose",
                "jobId",
                "runId",
                "conversationId",
                "sourceMessageId",
                "targetRoute",
                "targetRouteKey",
                "targetDisplayName",
                "executionNodeId",
                "nodeDisplayName",
                "isolatedSessionMode",
                "includesFullHistory",
                "state",
                "status",
                "isActive",
                "offlineQueuePolicy",
                "expiresAtMs",
                "acceptedAtMs",
                "cancellationOutcome",
                "transient",
                "progressPreview",
                "progressPhase",
                "leaseId",
                "replyMessageId",
                "errorCode",
                "errorMessage",
                "createdAtMs",
                "updatedAtMs",
                "completedAtMs",
            ],
            "participant.added" => &["participant"],
            "participant.updated" => &["participantId", "patch"],
            "participant.removed" => &["participantId"],
            "message.created" => &[
                "messageId",
                "threadId",
                "parentMessageId",
                "replyToMessageId",
                "authorId",
                "authorKind",
                "authorDisplayName",
                "authorRoute",
                "version",
                "contentSha256",
                "metadata",
                "externalRef",
                "mentions",
                "routingReceipts",
                "attachments",
            ],
            "message.edited" => &[
                "messageId",
                "previousVersion",
                "version",
                "contentSha256",
                "metadata",
            ],
            "message.deleted" => &["messageId", "deletedBy", "reason"],
            "attachment.attached" => &["attachmentId", "parentMessageId", "name", "mimeType", "sizeBytes"],
            "cursor.acked" => &["deviceId", "lastAckedSeq", "lastReadSeq"],
            "device.registered" => &["deviceId", "sessionId", "deviceName", "platform", "scopes"],
            "device.revoked" => &["revokedDeviceId", "reason"],
            "delegation.created" => &[
                "delegationId",
                "delegationConversationId",
                "targetRoute",
                "targetDisplayName",
                "targetAccountAlias",
                "targetProviderId",
                "locality",
                "status",
            ],
            "delegation.revoked" => &["delegationId", "targetRoute", "reason"],
            "account.collaboration_updated" => &["accountId", "collaborationMode", "workspaceId"],
            "node.status_updated" => &["nodeId", "accountId", "status", "offlineReason"],
            _ => &[],
        };

        let mut safe_payload = serde_json::Map::new();
        for k in allow_keys {
            if let Some(v) = event.payload.get(*k) {
                safe_payload.insert((*k).to_string(), v.clone());
            }
        }
        // Events store only an indicator. Materialize references per recipient on push and replay.
        if event.event_type == "message.created" && event.payload.contains_key("references") {
            if let Some((_, _, msg)) = event
                .payload
                .get("messageId")
                .and_then(Value::as_str)
                .and_then(|id| {
                    Self::authorize_message_access_opaque(inner, ctx, &event.conversation_id, id)
                        .ok()
                })
            {
                if msg.status == "active" {
                    let refs: Vec<_> = msg
                        .references
                        .iter()
                        .map(|r| self.project_reference(inner, ctx, r))
                        .collect();
                    safe_payload.insert("references".into(), json!(refs));
                }
            }
        }
        if matches!(event.event_type.as_str(), "message.created" | "message.edited") {
            if let Some(ref slot_id) = event.content_slot_id {
                let text = inner
                    .content_slots
                    .slots
                    .get(slot_id)
                    .cloned()
                    .unwrap_or_default();
                safe_payload.insert("text".to_string(), Value::String(text));
                if let Some(meta) = consult::shown_metadata(&inner.content_slots.slots, slot_id, None) {
                    safe_payload.insert("metadata".to_string(), meta);
                }
            }
        }
        ProjectedHubEvent {
            event_id: event.event_id.clone(),
            conversation_id: event.conversation_id.clone(),
            visible_seq,
            event_type: event.event_type.clone(),
            actor_id: event.actor_id.clone(),
            occurred_at_ms: event.occurred_at_ms,
            payload: safe_payload,
        }
    }

    fn require_active_participant<'a>(
        inner: &'a HubInner,
        tenant_id: &str,
        conversation_id: &str,
        actor_id: &str,
        account_id: &str,
    ) -> HubResult<(&'a HubConversation, &'a HubParticipant)> {
        let conv = inner
            .event_log
            .conversations
            .iter()
            .find(|c| c.tenant_id == tenant_id && c.conversation_id == conversation_id)
            .ok_or_else(|| {
                HubError::not_found(format!("Conversation not found: {}", conversation_id))
            })?;

        let participant = conv
            .participants
            .iter()
            .find(|p| p.participant_id == actor_id && p.left_at_ms.is_none())
            .ok_or_else(|| HubError::forbidden("Caller is not an active participant of this conversation"))?;

        if conv.kind == "dm" && !account_id.is_empty() && conv.account_id != account_id {
            return Err(HubError::forbidden("DM conversation belongs to another account"));
        }
        if conv.kind == "group" && !account_id.is_empty() && conv.account_id != account_id {
            // P1-1: Default to isolated_account fail-closed when no explicit shared_workspace policy permits collaboration
            if !Self::can_accounts_collaborate_locked(inner, tenant_id, account_id, &conv.account_id) {
                return Err(HubError::forbidden(
                    "Cross-account group access denied by account isolation policy",
                ));
            }
        }
        Ok((conv, participant))
    }

    fn build_watermark(
        inner: &HubInner,
        conv: &HubConversation,
        ctx: &RequestContext,
    ) -> ConversationReadWatermark {
        let cursor = inner.event_log.cursors.iter().find(|c| {
            c.tenant_id == conv.tenant_id
                && c.conversation_id == conv.conversation_id
                && c.participant_id == ctx.actor_id
                && c.device_id == ctx.device_id
        });
        let last_read = cursor.map(|c| c.last_read_seq).unwrap_or(0);
        let last_delivered = cursor.map(|c| c.last_acked_seq).unwrap_or(0);
        let key = conv_composite_key(&conv.tenant_id, &conv.conversation_id);
        let unread_count = inner
            .event_log
            .messages_by_conversation
            .get(&key)
            .map(|msgs| {
                msgs.iter()
                    .filter(|m| {
                        m.status == "active"
                            && m.seq > last_read
                            && m.author_id != ctx.actor_id
                            && m.visibility.can_see(&ctx.actor_id)
                    })
                    .count() as u64
            })
            .unwrap_or(0);
        ConversationReadWatermark {
            conversation_id: conv.conversation_id.clone(),
            principal_id: ctx.actor_id.clone(),
            last_read_seq: last_read,
            last_delivered_seq: last_delivered,
            unread_count,
            unread_mention_count: 0,
            updated_at_ms: cursor.map(|c| c.updated_at_ms).unwrap_or(conv.updated_at_ms),
        }
    }

    fn lookup_idempotency(
        inner: &HubInner,
        ledger_key: Option<&str>,
        payload_hash: &str,
        now: i64,
    ) -> HubResult<Option<Value>> {
        let Some(k) = ledger_key else {
            return Ok(None);
        };
        if let Some(entry) = inner
            .security_state
            .idempotency
            .iter()
            .find(|e| e.key == k && e.expires_at_ms > now)
        {
            if entry.payload_hash != payload_hash {
                return Err(HubError::conflict(
                    "IDEMPOTENCY_CONFLICT",
                    "Idempotency key already used with different payload",
                ));
            }
            return Ok(Some(entry.response.clone()));
        }
        Ok(None)
    }

    fn record_idempotency(
        inner: &mut HubInner,
        ledger_key: Option<String>,
        payload_hash: String,
        event_id: String,
        response: Value,
        now: i64,
    ) {
        let Some(key) = ledger_key else {
            return;
        };
        inner
            .security_state
            .idempotency
            .retain(|e| e.expires_at_ms > now && e.key != key);
        inner.security_state.idempotency.push(PersistedIdempotencyEntry {
            key,
            payload_hash,
            event_id,
            response,
            expires_at_ms: now + DEFAULT_IDEMPOTENCY_TTL_MS,
        });
        if inner.security_state.idempotency.len() > MAX_IDEMPOTENCY_ENTRIES {
            let excess = inner.security_state.idempotency.len() - MAX_IDEMPOTENCY_ENTRIES;
            inner.security_state.idempotency.drain(0..excess);
        }
    }

    // -----------------------------------------------------------------------
    // Conversations, Participants, Messages, Search, Pin, Attachments, Sync
    // -----------------------------------------------------------------------

    #[allow(clippy::too_many_arguments)]
    pub fn create_conversation(
        &self,
        ctx: &RequestContext,
        conversation_id_opt: Option<&str>,
        kind: &str,
        title: &str,
        participants_raw: Vec<Value>,
        parent_conversation_id: Option<String>,
        parent_message_id: Option<String>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubConversation, bool)> {
        self.create_conversation_with_options(
            ctx,
            conversation_id_opt,
            kind,
            title,
            participants_raw,
            parent_conversation_id,
            parent_message_id,
            None,
            None,
            None,
            None,
            None,
            None,
            idempotency_key,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_conversation_with_options(
        &self,
        ctx: &RequestContext,
        conversation_id_opt: Option<&str>,
        kind: &str,
        title: &str,
        participants_raw: Vec<Value>,
        parent_conversation_id: Option<String>,
        parent_message_id: Option<String>,
        group_mode_opt: Option<&str>,
        max_turns_opt: Option<i64>,
        coordinator_id_opt: Option<&str>,
        max_relay_hops_opt: Option<i64>,
        max_revisits_opt: Option<i64>,
        allow_relay_return_opt: Option<bool>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubConversation, bool)> {
        if !matches!(kind, "dm" | "group" | "thread" | "delegation") {
            return Err(HubError::invalid_input(format!(
                "Unsupported conversation kind: {}",
                kind
            )));
        }
        let clean_title = title.trim();
        if clean_title.is_empty() || clean_title.len() > 200 {
            return Err(HubError::invalid_input(
                "Conversation title must be 1-200 characters",
            ));
        }
        assert_no_secrets(clean_title, None)?;

        let (
            normalized_group_mode,
            normalized_max_turns,
            normalized_max_relay_hops,
            normalized_max_revisits,
            normalized_allow_relay_return,
        ) = if kind == "group" {
            let mode = match group_mode_opt {
                Some("auto") | None => "auto".to_string(),
                Some("manual") => "manual".to_string(),
                Some(_) => {
                    return Err(HubError::invalid_input(
                        "groupMode must be \"auto\" or \"manual\"",
                    ));
                }
            };
            let turns = match max_turns_opt {
                None => 8u32,
                Some(n) if (1..=24).contains(&n) => n as u32,
                Some(_) => {
                    return Err(HubError::invalid_input(
                        "maxTurns must be an integer between 1 and 24",
                    ));
                }
            };
            let hops = crate::relay_caps::validate_max_relay_hops(max_relay_hops_opt)?
                .unwrap_or(crate::relay_caps::DEFAULT_MAX_RELAY_HOPS);
            let revisits = crate::relay_caps::validate_max_revisits_per_member(max_revisits_opt)?
                .unwrap_or(crate::relay_caps::DEFAULT_MAX_REVISITS_PER_MEMBER);
            let allow_ret =
                allow_relay_return_opt.unwrap_or(crate::relay_caps::DEFAULT_ALLOW_RELAY_RETURN);
            (
                Some(mode),
                Some(turns),
                Some(hops),
                Some(revisits),
                Some(allow_ret),
            )
        } else {
            (None, None, None, None, None)
        };

        let ledger_key = match idempotency_key {
            Some(k) => {
                if !is_valid_idempotency_key(k) {
                    return Err(HubError::invalid_input("Invalid idempotencyKey format"));
                }
                Some(format!(
                    "createConversation:{}:{}:{}:{}",
                    ctx.tenant_id, ctx.actor_id, ctx.device_id, k
                ))
            }
            None => None,
        };
        let payload_hash = sha256_hex(
            &json!({
                "kind": kind,
                "title": clean_title,
                "participants": participants_raw,
                "groupMode": normalized_group_mode,
                "maxTurns": normalized_max_turns,
                "coordinatorId": coordinator_id_opt.map(str::trim),
                "maxRelayHops": normalized_max_relay_hops,
                "maxRevisitsPerMember": normalized_max_revisits,
                "allowRelayReturn": normalized_allow_relay_return
            })
            .to_string(),
        );

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        if let Some(cached) = Self::lookup_idempotency(&inner, ledger_key.as_deref(), &payload_hash, now)? {
            if let Ok(conv) = serde_json::from_value::<HubConversation>(cached) {
                return Ok((conv, true));
            }
        }

        let conv_id = match conversation_id_opt.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => {
                if !is_valid_entity_id(id) {
                    return Err(HubError::invalid_input("Invalid conversationId"));
                }
                if inner
                    .event_log
                    .conversations
                    .iter()
                    .any(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == id)
                {
                    return Err(HubError::conflict(
                        "CONFLICT",
                        format!("Conversation already exists: {}", id),
                    ));
                }
                id.to_string()
            }
            None => format!("conv_{}", generate_uuid_v7(now)),
        };

        let mut participants = Vec::new();
        for p in participants_raw {
            let pid = p
                .get("participantId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if pid.is_empty() {
                return Err(HubError::invalid_input("participantId is required"));
            }
            let pkind = p.get("kind").and_then(|v| v.as_str()).unwrap_or("human").to_string();
            let role = p.get("role").and_then(|v| v.as_str()).unwrap_or("member").to_string();
            let dname = p
                .get("displayName")
                .and_then(|v| v.as_str())
                .unwrap_or(&pid)
                .trim()
                .to_string();
            assert_no_secrets(&dname, None)?;
            let route = p
                .get("route")
                .and_then(|v| serde_json::from_value::<BotRouteTuple>(v.clone()).ok());
            let dname = if pkind == "bot" {
                Self::protected_participant_name_locked(&inner, ctx, &pid, route.as_ref())
                    .unwrap_or(dname)
            } else {
                dname
            };
            participants.push(HubParticipant {
                participant_id: pid,
                kind: pkind,
                role,
                display_name: dname,
                platform_id: p.get("platformId").and_then(|v| v.as_str()).map(String::from),
                account_id: p.get("accountId").and_then(|v| v.as_str()).map(String::from),
                account_alias: p.get("accountAlias").and_then(|v| v.as_str()).map(String::from),
                route,
                muted: None,
                joined_at_ms: now,
                left_at_ms: None,
            });
        }

        if !participants.iter().any(|p| p.participant_id == ctx.actor_id) {
            participants.insert(
                0,
                HubParticipant {
                    participant_id: ctx.actor_id.clone(),
                    kind: "human".to_string(),
                    role: "owner".to_string(),
                    display_name: ctx.actor_id.clone(),
                    platform_id: None,
                    account_id: Some(ctx.account_id.clone()),
                    account_alias: None,
                    route: None,
                    muted: None,
                    joined_at_ms: now,
                    left_at_ms: None,
                },
            );
        }

        let derived_primary_bot_route = if kind == "dm" {
            participants
                .iter()
                .find(|p| p.kind == "bot" && p.left_at_ms.is_none() && p.route.is_some())
                .and_then(|p| p.route.clone())
        } else {
            None
        };
        // An old client titles a direct chat with the Bot name it still sees.
        let final_title = derived_primary_bot_route
            .as_ref()
            .and_then(|r| {
                let bot = Self::find_protected_bot_locked(&inner, ctx, &r.route_key())?;
                inner
                    .event_log
                    .protected_bot_names
                    .is_default_dm_title(
                        Self::bot_name_key(bot),
                        &bot.display_name,
                        &ctx.device_id,
                        clean_title,
                    )
                    .then(|| bot.display_name.clone())
            })
            .unwrap_or_else(|| clean_title.to_string());
        let conv_cfg_ver = inner.event_log.config_seq;

        let validated_coordinator_id = if kind == "group" {
            crate::relay_caps::validate_coordinator_member(&participants, coordinator_id_opt)?
        } else {
            None
        };

        // Fail-closed: validate every participant's kind against authoritative server identities,
        // apply the same `authorize_bot_target_locked` gate as `add_participant`, and reject any
        // unproven or cross-account member alongside an `owner_only` bot.
        for p in &participants {
            Self::validate_participant_kind_and_identity_locked(&inner, &ctx.tenant_id, p)?;
        }
        let has_multi_account_participants = participants.iter().any(|p| {
            p.left_at_ms.is_none()
                && !Self::participant_proven_same_account_locked(
                    &inner,
                    &ctx.tenant_id,
                    &ctx.account_id,
                    p,
                    Some(ctx.actor_id.as_str()),
                )
        });
        for p in &participants {
            if p.kind == "bot" && p.left_at_ms.is_none() {
                let rk = p
                    .route
                    .as_ref()
                    .map(|r| r.route_key())
                    .unwrap_or_else(|| p.participant_id.clone());
                if let Some(bot) = inner
                    .event_log
                    .bots
                    .iter()
                    .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == rk)
                {
                    Self::authorize_bot_target_locked(&inner, ctx, bot)?;
                    if bot.visibility_scope.as_deref() == Some("owner_only")
                        && (bot.route.account_id != ctx.account_id
                            || has_multi_account_participants)
                    {
                        return Err(HubError::new(
                            "ISOLATED_ACCOUNT_DENIED",
                            "owner_only local bot cannot be added to a shared multi-account conversation",
                            StatusCode::FORBIDDEN,
                        ));
                    }
                }
            }
        }

        let conv = HubConversation {
            tenant_id: ctx.tenant_id.clone(),
            account_id: ctx.account_id.clone(),
            conversation_id: conv_id.clone(),
            kind: kind.to_string(),
            surface: Some(resolve_conversation_surface(kind, None).to_string()),
            title: final_title,
            title_customized: false,
            primary_bot_route: derived_primary_bot_route,
            direct_dm_canonical: false,
            config_version: conv_cfg_ver,
            created_by: ctx.actor_id.clone(),
            created_at_ms: now,
            updated_at_ms: now,
            latest_seq: 1,
            pinned: Some(false),
            group_mode: normalized_group_mode,
            max_turns: normalized_max_turns,
            coordinator_id: validated_coordinator_id,
            max_relay_hops: normalized_max_relay_hops,
            max_revisits_per_member: normalized_max_revisits,
            allow_relay_return: normalized_allow_relay_return,
            parent_conversation_id,
            parent_message_id,
            participants,
        };

        let p_ids: Vec<String> = conv
            .participants
            .iter()
            .map(|p| p.participant_id.clone())
            .collect();
        let mut ev_payload = serde_json::Map::new();
        ev_payload.insert("kind".into(), json!(conv.kind));
        ev_payload.insert("title".into(), json!(conv.title));
        ev_payload.insert("participantIds".into(), json!(p_ids));
        if let Some(ref gm) = conv.group_mode {
            ev_payload.insert("groupMode".into(), json!(gm));
        }
        if let Some(mt) = conv.max_turns {
            ev_payload.insert("maxTurns".into(), json!(mt));
        }
        if let Some(ref cid) = conv.coordinator_id {
            ev_payload.insert("coordinatorId".into(), json!(cid));
        }
        if let Some(h) = conv.max_relay_hops {
            ev_payload.insert("maxRelayHops".into(), json!(h));
        }
        if let Some(r) = conv.max_revisits_per_member {
            ev_payload.insert("maxRevisitsPerMember".into(), json!(r));
        }
        if let Some(a) = conv.allow_relay_return {
            ev_payload.insert("allowRelayReturn".into(), json!(a));
        }

        let undo = undo::CreateUndo::capture(
            &inner.event_log,
            conv_composite_key(&ctx.tenant_id, &conv_id),
        );

        let ev = Self::append_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &conv_id,
            1,
            "conversation.created",
            &ctx.actor_id,
            &ctx.device_id,
            now,
            idempotency_key.map(String::from),
            MessageVisibility::All,
            None,
            ev_payload,
        );
        inner.event_log.conversations.push(conv.clone());
        let key = conv_composite_key(&ctx.tenant_id, &conv_id);
        inner
            .event_log
            .messages_by_conversation
            .entry(key)
            .or_default();

        let has_idempotency = ledger_key.is_some();
        // A live duplicate returned above. Retain the single displaced entry by move.
        let mut displaced = None;
        if let Some(key) = ledger_key {
            let ledger = &mut inner.security_state.idempotency;
            if let Some(i) = ledger
                .iter()
                .position(|v| v.key == key || v.expires_at_ms <= now)
                .or_else(|| (ledger.len() >= MAX_IDEMPOTENCY_ENTRIES).then_some(0))
            {
                displaced = Some((i, ledger.remove(i)));
            }
            ledger.push(PersistedIdempotencyEntry {
                key,
                payload_hash,
                event_id: ev.event_id.clone(),
                response: serde_json::to_value(&conv).unwrap_or(Value::Null),
                expires_at_ms: now + DEFAULT_IDEMPOTENCY_TTL_MS,
            });
        }
        let rollback_ledger = |inner: &mut HubInner| {
            if has_idempotency {
                inner.security_state.idempotency.pop();
                if let Some((i, entry)) = displaced {
                    inner.security_state.idempotency.insert(i, entry);
                }
            }
        };
        if has_idempotency {
            if let Err(e) = self.persist_security_state(&mut inner) {
                undo.restore(&mut inner.event_log);
                rollback_ledger(&mut inner);
                return Err(e);
            }
        }
        if let Err(e) = self.persist_event_log(&inner) {
            undo.restore(&mut inner.event_log);
            rollback_ledger(&mut inner);
            if has_idempotency {
                if let Err(comp_err) = self.persist_security_state(&mut inner) {
                    inner.pending_compensation.security_state_rollback_pending = true;
                    return Err(HubError::internal(format!(
                        "Event log persist failed ({}) and compensating security state rollback failed ({}); locked fail-closed until storage recovery completes",
                        e.message, comp_err.message
                    )));
                }
            }
            return Err(e);
        }
        self.broadcast_event_locked(&inner, &ev);
        Ok((conv, false))
    }

    /// Idempotent Get-or-Create canonical Direct DM conversation (`RHEA-767` / `RHEA-769` P0-1):
    /// Keyed strictly by `(tenantId, accountId, kind="dm", targetRouteKey)`.
    /// Enforces `owner_only` same-account isolation (`403 ISOLATED_ACCOUNT_DENIED`) and
    /// active `shared_workspace` authorization before returning or creating the single canonical DM.
    pub fn get_or_create_direct_conversation(
        &self,
        ctx: &RequestContext,
        target_route_key_opt: Option<&str>,
        target_route_opt: Option<&BotRouteTuple>,
        title_opt: Option<&str>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubConversation, bool, Option<String>, String)> {
        let resolved_route_key = match (
            target_route_key_opt.map(str::trim).filter(|s| !s.is_empty()),
            target_route_opt,
        ) {
            (Some(rk), Some(rt)) => {
                self.validate_route_tuple(rt)?;
                let derived = rt.route_key();
                if rk != derived {
                    return Err(HubError::invalid_input(
                        "targetRouteKey does not match targetRoute",
                    ));
                }
                rk.to_string()
            }
            (Some(rk), None) => rk.to_string(),
            (None, Some(rt)) => {
                self.validate_route_tuple(rt)?;
                rt.route_key()
            }
            (None, None) => {
                return Err(HubError::invalid_input(
                    "targetRouteKey or targetRoute is required",
                ));
            }
        };
        assert_no_secrets(&resolved_route_key, None)?;

        let clean_custom_title: Option<String> = match title_opt.map(str::trim).filter(|s| !s.is_empty()) {
            None => None,
            Some(t) => {
                if t.len() > 200 {
                    return Err(HubError::invalid_input(
                        "Conversation title must be 1-200 characters",
                    ));
                }
                assert_no_secrets(t, None)?;
                Some(t.to_string())
            }
        };

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let bot = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == resolved_route_key)
            .cloned()
            .ok_or_else(|| HubError::not_found(format!("Bot not found: {}", resolved_route_key)))?;

        // Fail-closed ACL: same-account owner_only allowed, cross-account owner_only -> 403 ISOLATED_ACCOUNT_DENIED,
        // unauthorized workspace -> 403, disabled/revoked -> 403 COLLAB_PERMISSION_REVOKED.
        Self::authorize_bot_target_locked(&inner, ctx, &bot)?;
        let direct_dm_cap = crate::availability::resolve_direct_dm_execution_capability(
            &bot.provider_id,
            Some(&bot.locality),
            false,
        )
        .to_string();

        // Lookup canonical DM by (tenantId, accountId, kind="dm", targetRouteKey)
        let existing_idx = inner.event_log.conversations.iter().position(|c| {
            c.tenant_id == ctx.tenant_id
                && c.account_id == ctx.account_id
                && c.kind == "dm"
                && c.primary_bot_route
                    .as_ref()
                    .map(|r| r.route_key())
                    .as_deref()
                    == Some(resolved_route_key.as_str())
                && c.participants
                    .iter()
                    .any(|p| p.participant_id == ctx.actor_id && p.left_at_ms.is_none())
                && !inner.event_log.collab_threads.iter().any(|t| {
                    t.tenant_id == ctx.tenant_id && t.backing_conversation_id == c.conversation_id
                })
                && !inner.event_log.delegations.iter().any(|d| {
                    d.tenant_id == ctx.tenant_id
                        && d.delegation_conversation_id == c.conversation_id
                })
        });
        if let Some(idx) = existing_idx {
            let mut upgraded = false;
            if !inner.event_log.conversations[idx].direct_dm_canonical {
                inner.event_log.conversations[idx].direct_dm_canonical = true;
                upgraded = true;
            }
            let existing = inner.event_log.conversations[idx].clone();
            if upgraded {
                if let Err(e) = self.persist_event_log(&inner) {
                    inner.event_log.conversations[idx].direct_dm_canonical = false;
                    return Err(e);
                }
            }
            let ck = format!(
                "{}::{}::{}",
                ctx.tenant_id, existing.conversation_id, resolved_route_key
            );
            let sid = inner
                .event_log
                .bot_cursors
                .get(&ck)
                .and_then(|c| c.provider_session_id.clone());
            return Ok((existing, false, sid, direct_dm_cap));
        }

        let conv_id = format!("conv_{}", generate_uuid_v7(now));
        // For a protected Bot, its own name (current, or as an old client still sees it) is not a
        // custom title: the chat must follow later renames.
        let clean_custom_title = clean_custom_title.filter(|t| {
            let names = &inner.event_log.protected_bot_names;
            let key = Self::bot_name_key(&bot);
            !(names.is_protected(key)
                && names.is_default_dm_title(key, &bot.display_name, &ctx.device_id, t))
        });
        let title_customized = clean_custom_title.is_some();
        let final_title = clean_custom_title.unwrap_or_else(|| bot.display_name.clone());
        let participants = vec![
            HubParticipant {
                participant_id: ctx.actor_id.clone(),
                kind: "human".to_string(),
                role: "owner".to_string(),
                display_name: ctx.actor_id.clone(),
                platform_id: None,
                account_id: Some(ctx.account_id.clone()),
                account_alias: None,
                route: None,
                muted: None,
                joined_at_ms: now,
                left_at_ms: None,
            },
            HubParticipant {
                participant_id: bot.route_key.clone(),
                kind: "bot".to_string(),
                role: "bot".to_string(),
                display_name: bot.display_name.clone(),
                platform_id: Some(bot.provider_id.clone()),
                account_id: Some(bot.route.account_id.clone()),
                account_alias: Some(bot.account_alias.clone()),
                route: Some(bot.route.clone()),
                muted: None,
                joined_at_ms: now,
                left_at_ms: None,
            },
        ];

        let conv = HubConversation {
            tenant_id: ctx.tenant_id.clone(),
            account_id: ctx.account_id.clone(),
            conversation_id: conv_id.clone(),
            kind: "dm".to_string(),
            surface: Some(resolve_conversation_surface("dm", None).to_string()),
            title: final_title,
            title_customized,
            primary_bot_route: Some(bot.route.clone()),
            direct_dm_canonical: true,
            config_version: inner.event_log.config_seq,
            created_by: ctx.actor_id.clone(),
            created_at_ms: now,
            updated_at_ms: now,
            latest_seq: 1,
            pinned: Some(false),
            group_mode: None,
            max_turns: None,
            coordinator_id: None,
            max_relay_hops: None,
            max_revisits_per_member: None,
            allow_relay_return: None,
            parent_conversation_id: None,
            parent_message_id: None,
            participants,
        };

        let p_ids: Vec<String> = conv
            .participants
            .iter()
            .map(|p| p.participant_id.clone())
            .collect();
        let mut ev_payload = serde_json::Map::new();
        ev_payload.insert("kind".into(), json!(conv.kind));
        ev_payload.insert("title".into(), json!(conv.title));
        ev_payload.insert("participantIds".into(), json!(p_ids));
        ev_payload.insert("primaryBotRoute".into(), json!(bot.route));
        ev_payload.insert("targetRouteKey".into(), json!(resolved_route_key));

        let undo = undo::CreateUndo::capture(
            &inner.event_log,
            conv_composite_key(&ctx.tenant_id, &conv_id),
        );
        let ev = Self::append_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &conv_id,
            1,
            "conversation.created",
            &ctx.actor_id,
            &ctx.device_id,
            now,
            idempotency_key.map(String::from),
            MessageVisibility::All,
            None,
            ev_payload,
        );
        inner.event_log.conversations.push(conv.clone());
        let key = conv_composite_key(&ctx.tenant_id, &conv_id);
        inner
            .event_log
            .messages_by_conversation
            .entry(key)
            .or_default();
        if let Err(e) = self.persist_event_log(&inner) {
            undo.restore(&mut inner.event_log);
            return Err(e);
        }
        self.broadcast_event_locked(&inner, &ev);
        Ok((conv, true, None, direct_dm_cap))
    }

    pub fn add_participant(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        participant_val: Value,
    ) -> HubResult<HubParticipant> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        let (_, caller) = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        if caller.role != "owner" && caller.role != "admin" {
            return Err(HubError::forbidden("Only owner/admin may add participants"));
        }

        let pid = participant_val
            .get("participantId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if pid.is_empty() {
            return Err(HubError::invalid_input("participantId is required"));
        }
        let dname = participant_val
            .get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or(&pid)
            .trim()
            .to_string();
        assert_no_secrets(&dname, None)?;
        let mut participant = HubParticipant {
            participant_id: pid.clone(),
            kind: participant_val
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("bot")
                .to_string(),
            role: participant_val
                .get("role")
                .and_then(|v| v.as_str())
                .unwrap_or("bot")
                .to_string(),
            display_name: dname,
            platform_id: participant_val
                .get("platformId")
                .and_then(|v| v.as_str())
                .map(String::from),
            account_id: participant_val
                .get("accountId")
                .and_then(|v| v.as_str())
                .map(String::from),
            account_alias: participant_val
                .get("accountAlias")
                .and_then(|v| v.as_str())
                .map(String::from),
            route: participant_val
                .get("route")
                .and_then(|v| serde_json::from_value::<BotRouteTuple>(v.clone()).ok()),
            muted: None,
            joined_at_ms: now,
            left_at_ms: None,
        };

        // Fail-closed: validate participant kind against server identities and prevent combining
        // `owner_only` bots with any cross-account or unproven participant in either order.
        Self::validate_participant_kind_and_identity_locked(&inner, &ctx.tenant_id, &participant)?;
        {
            let conv_ref = inner
                .event_log
                .conversations
                .iter()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .ok_or_else(|| HubError::not_found("Conversation not found"))?;
            if participant.kind == "bot" {
                let rk = participant
                    .route
                    .as_ref()
                    .map(|r| r.route_key())
                    .unwrap_or_else(|| participant.participant_id.clone());
                if let Some(bot) = inner
                    .event_log
                    .bots
                    .iter()
                    .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == rk)
                {
                    Self::authorize_bot_target_in_conversation_locked(
                        &inner, ctx, conv_ref, bot,
                    )?;
                }
                if let Some(name) = Self::protected_participant_name_locked(
                    &inner,
                    ctx,
                    &participant.participant_id,
                    participant.route.as_ref(),
                ) {
                    participant.display_name = name;
                }
            }
            for existing_p in &conv_ref.participants {
                if existing_p.kind == "bot" && existing_p.left_at_ms.is_none() {
                    let rk = existing_p
                        .route
                        .as_ref()
                        .map(|r| r.route_key())
                        .unwrap_or_else(|| existing_p.participant_id.clone());
                    if let Some(bot) = inner
                        .event_log
                        .bots
                        .iter()
                        .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == rk)
                    {
                        let creator_hint = (conv_ref.account_id == bot.route.account_id)
                            .then_some(conv_ref.created_by.as_str());
                        if bot.visibility_scope.as_deref() == Some("owner_only")
                            && !Self::participant_proven_same_account_locked(
                                &inner,
                                &ctx.tenant_id,
                                &bot.route.account_id,
                                &participant,
                                creator_hint,
                            )
                        {
                            return Err(HubError::new(
                                "ISOLATED_ACCOUNT_DENIED",
                                "Cannot add another account or unproven member to a conversation containing an owner_only local bot",
                                StatusCode::FORBIDDEN,
                            ));
                        }
                    }
                }
            }
        }

        let seq = {
            let conv = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .unwrap();
            conv.participants.retain(|p| p.participant_id != pid);
            conv.participants.push(participant.clone());
            conv.latest_seq += 1;
            conv.updated_at_ms = now;
            conv.latest_seq
        };

        let mut payload = serde_json::Map::new();
        payload.insert("participant".into(), serde_json::to_value(&participant).unwrap());
        let ev = Self::append_event_locked(
            &mut inner,
            &ctx.tenant_id,
            conversation_id,
            seq,
            "participant.added",
            &ctx.actor_id,
            &ctx.device_id,
            now,
            None,
            MessageVisibility::All,
            None,
            payload,
        );
        self.broadcast_event_locked(&inner, &ev);
        let mut cfg_payload = serde_json::Map::new();
        cfg_payload.insert("conversationId".into(), json!(conversation_id));
        cfg_payload.insert("action".into(), json!("participant.added"));
        cfg_payload.insert("participant".into(), serde_json::to_value(&participant).unwrap());
        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &ctx.account_id,
            "conversation_participants",
            Some(conversation_id),
            "membership",
            "config.changed",
            &format!("conv:{}", conversation_id),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            cfg_payload,
            None,
        );
        if let Some(conv) = inner
            .event_log
            .conversations
            .iter_mut()
            .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
        {
            conv.config_version = cfg_seq;
        }
        self.persist_event_log(&inner)?;
        Ok(participant)
    }

    pub fn remove_participant(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        target_participant_id: &str,
    ) -> HubResult<HubParticipant> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        let (_, caller) = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        if target_participant_id != ctx.actor_id && caller.role != "owner" && caller.role != "admin" {
            return Err(HubError::forbidden(
                "Only owner/admin or self may remove a participant",
            ));
        }

        let (removed, seq) = {
            let conv = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .unwrap();
            let p = conv
                .participants
                .iter_mut()
                .find(|p| p.participant_id == target_participant_id && p.left_at_ms.is_none())
                .ok_or_else(|| HubError::not_found("Participant not found"))?;
            p.left_at_ms = Some(now);
            let out = p.clone();
            conv.latest_seq += 1;
            conv.updated_at_ms = now;
            (out, conv.latest_seq)
        };

        // Immediately close any WS sessions of removed participant subscribed to this room!
        let to_kick: Vec<String> = inner
            .ws_sessions
            .values()
            .filter(|s| {
                s.tenant_id == ctx.tenant_id
                    && s.owner_id == target_participant_id
                    && s.subscribed_conversations.contains(conversation_id)
            })
            .map(|s| s.ws_id.clone())
            .collect();
        for ws_id in to_kick {
            if let Some(sess) = inner.ws_sessions.remove(&ws_id) {
                let frame = json!({
                    "type": "session.revoked",
                    "reason": "membership_revoked",
                    "code": "room_membership_revoked",
                    "deviceId": sess.device_id,
                    "conversationId": conversation_id,
                    "occurredAtMs": now,
                    "terminateStreams": true
                })
                .to_string();
                let _ = sess.tx.send(WsOutgoingSignal::RevokeAndClose {
                    code: 4403,
                    reason: "membership_revoked".to_string(),
                    frame_json: frame,
                });
                let _ = sess.revoke_tx.send(true);
            }
        }

        let mut payload = serde_json::Map::new();
        payload.insert("participantId".into(), json!(target_participant_id));
        let ev = Self::append_event_locked(
            &mut inner,
            &ctx.tenant_id,
            conversation_id,
            seq,
            "participant.removed",
            &ctx.actor_id,
            &ctx.device_id,
            now,
            None,
            MessageVisibility::All,
            None,
            payload,
        );
        self.broadcast_event_locked(&inner, &ev);
        let mut cfg_payload = serde_json::Map::new();
        cfg_payload.insert("conversationId".into(), json!(conversation_id));
        cfg_payload.insert("action".into(), json!("participant.removed"));
        cfg_payload.insert("participantId".into(), json!(target_participant_id));
        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &ctx.account_id,
            "conversation_participants",
            Some(conversation_id),
            "membership",
            "config.changed",
            &format!("conv:{}", conversation_id),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            cfg_payload,
            None,
        );
        if let Some(conv) = inner
            .event_log
            .conversations
            .iter_mut()
            .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
        {
            conv.config_version = cfg_seq;
        }
        self.persist_event_log(&inner)?;
        drop(inner);
        self.abort_runs_for_participant(&ctx.tenant_id, conversation_id, target_participant_id);
        let _ = self.revoke_collab_runs_matching(
            &ctx.tenant_id,
            "participant_removed",
            |run, _| {
                run.source_conversation_id == conversation_id
                    && run.initiated_by_actor_id == target_participant_id
            },
            |thread| {
                thread.source_conversation_id == conversation_id
                    && thread.created_by_actor_id == target_participant_id
            },
        );
        Ok(removed)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn post_message(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        text: &str,
        thread_id: Option<String>,
        parent_message_id: Option<String>,
        reply_to_message_id: Option<String>,
        visibility_opt: Option<MessageVisibility>,
        mentions: Option<Vec<BotRouteTuple>>,
        metadata: Option<&Value>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubMessage, bool, Option<Vec<HubBotRouteReceipt>>)> {
        self.post_message_with_id_internal(
            ctx,
            conversation_id,
            None,
            text,
            thread_id,
            parent_message_id,
            reply_to_message_id,
            visibility_opt,
            mentions,
            None,
            None,
            metadata,
            idempotency_key,
            None,
            OfflineQueuePolicy::FailClosed,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn post_message_with_id(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        explicit_message_id_opt: Option<&str>,
        text: &str,
        thread_id: Option<String>,
        parent_message_id: Option<String>,
        reply_to_message_id: Option<String>,
        visibility_opt: Option<MessageVisibility>,
        mentions: Option<Vec<BotRouteTuple>>,
        metadata: Option<&Value>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubMessage, bool, Option<Vec<HubBotRouteReceipt>>)> {
        self.post_message_with_id_internal(
            ctx,
            conversation_id,
            explicit_message_id_opt,
            text,
            thread_id,
            parent_message_id,
            reply_to_message_id,
            visibility_opt,
            mentions,
            None,
            None,
            metadata,
            idempotency_key,
            None,
            OfflineQueuePolicy::FailClosed,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn post_message_with_attachments(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        explicit_message_id_opt: Option<&str>,
        text: &str,
        thread_id: Option<String>,
        parent_message_id: Option<String>,
        reply_to_message_id: Option<String>,
        visibility_opt: Option<MessageVisibility>,
        mentions: Option<Vec<BotRouteTuple>>,
        attachment_ids: Option<Vec<String>>,
        metadata: Option<&Value>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubMessage, bool, Option<Vec<HubBotRouteReceipt>>)> {
        self.post_message_with_attachments_and_references(
            ctx,
            conversation_id,
            explicit_message_id_opt,
            text,
            thread_id,
            parent_message_id,
            reply_to_message_id,
            visibility_opt,
            mentions,
            attachment_ids,
            None,
            metadata,
            idempotency_key,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn post_message_with_attachments_and_references(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        explicit_message_id_opt: Option<&str>,
        text: &str,
        thread_id: Option<String>,
        parent_message_id: Option<String>,
        reply_to_message_id: Option<String>,
        visibility_opt: Option<MessageVisibility>,
        mentions: Option<Vec<BotRouteTuple>>,
        attachment_ids: Option<Vec<String>>,
        references: Option<Vec<MessageReference>>,
        metadata: Option<&Value>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubMessage, bool, Option<Vec<HubBotRouteReceipt>>)> {
        self.post_message_with_id_internal(
            ctx,
            conversation_id,
            explicit_message_id_opt,
            text,
            thread_id,
            parent_message_id,
            reply_to_message_id,
            visibility_opt,
            mentions,
            attachment_ids,
            references,
            metadata,
            idempotency_key,
            None,
            OfflineQueuePolicy::FailClosed,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn post_message_with_relay_options(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        explicit_message_id_opt: Option<&str>,
        text: &str,
        thread_id: Option<String>,
        parent_message_id: Option<String>,
        reply_to_message_id: Option<String>,
        visibility_opt: Option<MessageVisibility>,
        mentions: Option<Vec<BotRouteTuple>>,
        attachment_ids: Option<Vec<String>>,
        references: Option<Vec<MessageReference>>,
        metadata: Option<&Value>,
        idempotency_key: Option<&str>,
        offline_queue_policy: OfflineQueuePolicy,
        offline_queue_ttl_ms: Option<i64>,
        consult_intent: Option<String>,
    ) -> HubResult<(HubMessage, bool, Option<Vec<HubBotRouteReceipt>>)> {
        self.post_message_with_id_internal(
            ctx,
            conversation_id,
            explicit_message_id_opt,
            text,
            thread_id,
            parent_message_id,
            reply_to_message_id,
            visibility_opt,
            mentions,
            attachment_ids,
            references,
            metadata,
            idempotency_key,
            None,
            offline_queue_policy,
            offline_queue_ttl_ms,
            consult_intent,
        )
    }

    /// Server-internal trusted Bot message write-back channel (RHEA-675 / Contract §1.2).
    /// External HTTP/WS handlers MUST NOT call this method.
    #[allow(clippy::too_many_arguments)]
    pub fn post_bot_message(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        text: &str,
        metadata: Option<&Value>,
        idempotency_key: Option<&str>,
        bot_author: &InternalBotAuthor,
    ) -> HubResult<(HubMessage, bool, Option<Vec<HubBotRouteReceipt>>)> {
        self.post_bot_message_with_attachments(
            ctx,
            conversation_id,
            text,
            None,
            metadata,
            idempotency_key,
            bot_author,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn post_bot_message_with_attachments(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        text: &str,
        attachment_ids_opt: Option<Vec<String>>,
        metadata: Option<&Value>,
        idempotency_key: Option<&str>,
        bot_author: &InternalBotAuthor,
    ) -> HubResult<(HubMessage, bool, Option<Vec<HubBotRouteReceipt>>)> {
        self.post_message_with_id_internal(
            ctx,
            conversation_id,
            None,
            text,
            None,
            None,
            None,
            None,
            None,
            attachment_ids_opt,
            None,
            metadata,
            idempotency_key,
            Some(bot_author),
            OfflineQueuePolicy::FailClosed,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn post_message_with_id_internal(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        explicit_message_id_opt: Option<&str>,
        text: &str,
        thread_id: Option<String>,
        parent_message_id: Option<String>,
        reply_to_message_id: Option<String>,
        visibility_opt: Option<MessageVisibility>,
        mentions: Option<Vec<BotRouteTuple>>,
        attachment_ids_opt: Option<Vec<String>>,
        references_opt: Option<Vec<MessageReference>>,
        metadata: Option<&Value>,
        idempotency_key: Option<&str>,
        bot_author: Option<&InternalBotAuthor>,
        offline_queue_policy: OfflineQueuePolicy,
        offline_queue_ttl_ms: Option<i64>,
        consult_intent: Option<String>,
    ) -> HubResult<(HubMessage, bool, Option<Vec<HubBotRouteReceipt>>)> {
        let mut clean_references: Vec<MessageReference> = match references_opt {
            Some(ref raw_refs) if !raw_refs.is_empty() => {
                Self::validate_and_normalize_message_references(
                    raw_refs,
                    message_refs::MAX_REFERENCES_PER_MESSAGE,
                    None,
                )?
            }
            _ => Vec::new(),
        };
        let mut clean_attachment_ids: Vec<String> = Vec::new();
        if let Some(raw_ids) = attachment_ids_opt {
            if raw_ids.len() > self.config.max_attachments_per_message {
                return Err(HubError::new(
                    "TOO_MANY_ATTACHMENTS",
                    format!(
                        "A single message supports at most {} attachments",
                        self.config.max_attachments_per_message
                    ),
                    StatusCode::BAD_REQUEST,
                ));
            }
            for raw in raw_ids {
                let id = raw.trim().to_string();
                validate_attachment_id(&id)?;
                if !clean_attachment_ids.contains(&id) {
                    clean_attachment_ids.push(id);
                }
            }
        }

        if (text.trim().is_empty() && clean_attachment_ids.is_empty()) || text.len() > MAX_TEXT_CHARS
        {
            return Err(HubError::invalid_input(
                "Message text or at least one attachment is required (max 64 KiB text)",
            ));
        }

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        if let Err(e) = assert_no_secrets(text, metadata) {
            Self::push_audit(
                &mut inner,
                "secret.blocked",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("message"),
                None,
                Some("SECRET_REJECTED"),
            );
            let _ = self.persist_security_state(&mut inner);
            if inner.event_log.conversations.iter().any(|c| {
                c.tenant_id == ctx.tenant_id
                    && c.account_id == ctx.account_id
                    && c.conversation_id == conversation_id
                    && c.direct_dm_canonical
            }) {
                return Err(HubError { status: axum::http::StatusCode::FORBIDDEN, ..e });
            }
            return Err(e);
        }

        let (caller_kind, caller_display_name, caller_route) = {
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
            if bot_author.is_none() {
                if metadata.is_some_and(|m| m.get(consult::META).is_some()) {
                    return Err(HubError::forbidden("Only the Hub writes consultation cards"));
                }
                if let Some(meta_kind) = metadata
                    .and_then(|v| v.as_object())
                    .and_then(|m| m.get("kind"))
                    .and_then(|v| v.as_str())
                {
                    if matches!(
                        meta_kind,
                        "friend_collab_request"
                            | "friend_collab_reply"
                            | "friend_dm_request"
                            | "friend_dm_reply"
                            | "group_local_relay_reply"
                            | "direct_dm_local_relay_reply"
                    ) {
                        return Err(HubError::forbidden(
                            "External clients cannot forge reserved internal collaboration metadata",
                        ));
                    }
                }
                let is_collab_backing = inner.event_log.collab_threads.iter().any(|t| {
                    t.tenant_id == ctx.tenant_id && t.backing_conversation_id == conversation_id
                });
                if is_collab_backing {
                    return Err(HubError::forbidden(
                        "Cannot directly write external messages into an internal collaboration backing conversation",
                    ));
                }
            }
            let (_, caller) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            if caller.role == "observer" {
                return Err(HubError::forbidden("Observer participants cannot post messages"));
            }
            if caller.muted == Some(true) {
                return Err(HubError::forbidden("Muted participants cannot post messages"));
            }
            (
                caller.kind.clone(),
                caller.display_name.clone(),
                caller.route.clone(),
            )
        };

        let (
            effective_author_id,
            effective_author_kind,
            effective_author_display_name,
            effective_author_route,
            effective_author_device_id,
        ) = if let Some(ba) = bot_author {
            self.validate_route_tuple(&ba.author_route)?;
            let clean_author_id = {
                let t = ba.author_id.trim();
                if t.is_empty() {
                    ba.author_route.route_key()
                } else {
                    t.to_string()
                }
            };
            let clean_display_name = {
                let t = ba.author_display_name.trim();
                if t.is_empty() {
                    ba.author_route.bot_id.clone()
                } else {
                    t.to_string()
                }
            };
            let bot_device_id = format!(
                "hub-bot:{}:{}",
                ba.author_route.provider_id, ba.author_route.bot_id
            );
            (
                clean_author_id,
                "bot".to_string(),
                Some(clean_display_name),
                Some(ba.author_route.clone()),
                bot_device_id,
            )
        } else {
            let clean_display_name = {
                let t = caller_display_name.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                }
            };
            (
                ctx.actor_id.clone(),
                caller_kind,
                clean_display_name,
                caller_route,
                ctx.device_id.clone(),
            )
        };

        let ledger_key = match idempotency_key {
            Some(k) => {
                if !is_valid_idempotency_key(k) {
                    return Err(HubError::invalid_input("Invalid idempotencyKey format"));
                }
                Some(format!(
                    "postMessage:{}:{}:{}:{}:{}",
                    ctx.tenant_id, ctx.actor_id, ctx.device_id, conversation_id, k
                ))
            }
            None => None,
        };
        let mut bound_payload = json!({
            "tenantId": ctx.tenant_id,
            "conversationId": conversation_id,
            "text": text,
            "authorId": effective_author_id,
            "authorKind": effective_author_kind,
            "threadId": thread_id,
            "parentMessageId": parent_message_id,
            "replyToMessageId": reply_to_message_id,
            "mentions": mentions,
            "attachmentIds": clean_attachment_ids,
            "references": clean_references
        });
        // Only when set, so that keys stored before an upgrade keep their hash.
        if let Some(intent) = &consult_intent {
            bound_payload["consultIntent"] = json!(intent);
        }
        let payload_hash = sha256_hex(&bound_payload.to_string());
        if let Some(cached) = Self::lookup_idempotency(&inner, ledger_key.as_deref(), &payload_hash, now)? {
            if let Ok(mut msg) = serde_json::from_value::<HubMessage>(cached) {
                if msg.references.iter().any(MessageReference::is_selection) {
                    let (_, _, rec) = Self::authorize_message_access_opaque(
                        &inner,
                        ctx,
                        conversation_id,
                        &msg.message_id,
                    )?;
                    msg = self.hydrate_message_for_window(ctx, &inner, rec);
                }
                return Ok((msg, true, None));
            }
        }

        let effective_offline_ttl_ms = match offline_queue_ttl_ms {
            None => DEFAULT_OFFLINE_QUEUE_TTL_MS,
            Some(ttl) if (1_000..=MAX_OFFLINE_QUEUE_TTL_MS).contains(&ttl) => ttl,
            Some(_) => {
                return Err(HubError::invalid_input(format!(
                    "offlineQueueTtlMs must be between 1000 and {} ms (15 minutes)",
                    MAX_OFFLINE_QUEUE_TTL_MS
                )));
            }
        };

        let conv_ref = inner
            .event_log
            .conversations
            .iter()
            .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
            .cloned();
        let conv_kind = conv_ref.as_ref().map(|c| c.kind.as_str()).unwrap_or("");
        let job_purpose = if conv_kind == "dm" {
            RelayJobPurpose::DirectDm
        } else {
            RelayJobPurpose::GroupChatRelay
        };

        // Validate mentions & enforce fail-closed ACL before committing the message
        if let Some(ref m_list) = mentions {
            for tuple in m_list {
                self.validate_route_tuple(tuple)?;
                if bot_author.is_none() {
                    if let Some(bot) = inner
                        .event_log
                        .bots
                        .iter()
                        .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == tuple.route_key())
                    {
                        if let Some(ref c) = conv_ref {
                            Self::authorize_bot_target_in_conversation_locked(
                                &inner, ctx, c, bot,
                            )?;
                            // P1-6: Prevent @B in A's DM (or any non-canonical DM) from targeting B's Main session.
                            if conv_kind == "dm"
                                && crate::availability::requires_main_session_for_direct_dm(
                                    &bot.provider_id,
                                )
                                && (!c.direct_dm_canonical
                                    || c.primary_bot_route
                                        .as_ref()
                                        .map(|r| r.route_key())
                                        .as_deref()
                                        != Some(bot.route_key.as_str()))
                            {
                                return Err(HubError::new(
                                    "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                                    "Main session direct DM can only be triggered in that bot's own canonical DM",
                                    StatusCode::FORBIDDEN,
                                ));
                            }
                        } else {
                            Self::authorize_bot_target_locked(&inner, ctx, bot)?;
                        }
                    }
                }
            }
        }

        // For canonical unified DM conversations (`POST /conversations/direct`), automatically route
        // to `primary_bot_route` when `mentions` is omitted on human messages so Mac, Web, and
        // Android share one single-source-of-truth DM flow without altering legacy DM notes.
        let implicit_dm_targets: Option<Vec<BotRouteTuple>> = if mentions.is_none()
            && bot_author.is_none()
            && conv_kind == "dm"
            && conv_ref.as_ref().is_some_and(|c| c.direct_dm_canonical)
        {
            conv_ref
                .as_ref()
                .and_then(|c| c.primary_bot_route.clone())
                .filter(|r| {
                    inner
                        .event_log
                        .bots
                        .iter()
                        .any(|b| b.tenant_id == ctx.tenant_id && b.route_key == r.route_key())
                })
                .map(|r| vec![r])
        } else {
            None
        };
        if let Some(ref targets) = implicit_dm_targets {
            for tuple in targets {
                if let Some(bot) = inner
                    .event_log
                    .bots
                    .iter()
                    .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == tuple.route_key())
                {
                    if let Some(ref c) = conv_ref {
                        Self::authorize_bot_target_in_conversation_locked(&inner, ctx, c, bot)?;
                    } else {
                        Self::authorize_bot_target_locked(&inner, ctx, bot)?;
                    }
                }
            }
        }

        let routing_target_list: Option<&Vec<BotRouteTuple>> =
            mentions.as_ref().or(implicit_dm_targets.as_ref());
        let mut routing_receipts: Option<Vec<HubBotRouteReceipt>> = if let Some(m_list) =
            routing_target_list
        {
            let mut receipts = Vec::new();
            for tuple in m_list {
                if let Some(bot) = inner
                    .event_log
                    .bots
                    .iter()
                    .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == tuple.route_key())
                {
                    receipts.push(Self::build_routing_receipt_for_purpose_locked(
                        &inner,
                        &ctx.tenant_id,
                        bot,
                        job_purpose,
                        now,
                    ));
                }
            }
            if receipts.is_empty() && mentions.is_none() {
                None
            } else {
                Some(receipts)
            }
        } else {
            None
        };

        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let content_sha256 = sha256_hex(text);

        // Strict client-generated messageId idempotent deduplication (RHEA-668 §3.3)
        let explicit_message_id: Option<String> = match explicit_message_id_opt {
            Some(raw_id) => {
                let trimmed_id = raw_id.trim();
                if !is_valid_entity_id(trimmed_id) {
                    return Err(HubError::invalid_input("Invalid messageId format"));
                }
                if let Some(existing) = inner
                    .event_log
                    .messages_by_conversation
                    .get(&key)
                    .and_then(|list| list.iter().find(|m| m.message_id == trimmed_id))
                {
                    let same_author = existing.author_id == effective_author_id;
                    let initial_rev_text = existing
                        .revisions
                        .first()
                        .and_then(|r| inner.content_slots.slots.get(&r.content_slot_id));
                    let matches_content = existing.audit.content_sha256 == content_sha256
                        || initial_rev_text.is_some_and(|t| sha256_hex(t) == content_sha256);
                    let same_payload = matches_content
                        && existing.thread_id == thread_id
                        && existing.parent_message_id == parent_message_id
                        && existing.reply_to_message_id == reply_to_message_id
                        && existing.consult_intent == consult_intent
                        && existing.attachments.len() == clean_attachment_ids.len()
                        && existing.attachments.iter().all(|a| clean_attachment_ids.contains(&a.attachment_id))
                        && existing.references.len() == clean_references.len()
                        && existing.references.iter().zip(&clean_references)
                            .all(|(stored, retry)| stored.matches_retry(retry));
                    if !same_author || !same_payload {
                        return Err(HubError::conflict(
                            "IDEMPOTENCY_CONFLICT",
                            format!(
                                "messageId \"{}\" was already committed with different content or author",
                                trimmed_id
                            ),
                        ));
                    }
                    let hydrated = self.hydrate_message_for_window(ctx, &inner, existing);
                    return Ok((hydrated, true, routing_receipts));
                }
                Some(trimmed_id.to_string())
            }
            None => None,
        };

        // A replay reads an existing message. Only new writes validate and stamp the current source.
        self.validate_local_references_on_write_locked(&inner, ctx, &mut clean_references)?;

        if let Some(ref r_id) = reply_to_message_id {
            let exists = inner
                .event_log
                .messages_by_conversation
                .get(&key)
                .is_some_and(|list| list.iter().any(|m| &m.message_id == r_id));
            if !exists {
                return Err(HubError::not_found(format!(
                    "replyToMessageId not found: {}",
                    r_id
                )));
            }
        }
        if let Some(ref p_id) = parent_message_id {
            let exists = inner
                .event_log
                .messages_by_conversation
                .get(&key)
                .is_some_and(|list| list.iter().any(|m| &m.message_id == p_id));
            if !exists {
                return Err(HubError::not_found(format!(
                    "parentMessageId not found: {}",
                    p_id
                )));
            }
        }

        let visibility = match visibility_opt {
            None | Some(MessageVisibility::All) => MessageVisibility::All,
            Some(MessageVisibility::Restricted {
                mut allowed_participant_ids,
            }) => {
                if !allowed_participant_ids.contains(&ctx.actor_id) {
                    allowed_participant_ids.push(ctx.actor_id.clone());
                }
                MessageVisibility::Restricted {
                    allowed_participant_ids,
                }
            }
        };

        // Validate attachment ownership, conversation binding, and staged status (RHEA-678 §1.3)
        let mut attachment_indices: Vec<usize> = Vec::with_capacity(clean_attachment_ids.len());
        for att_id in &clean_attachment_ids {
            let found_idx = inner
                .event_log
                .attachments
                .iter()
                .position(|a| a.attachment_id == *att_id);
            let authorized = found_idx.is_some_and(|idx| {
                let a = &inner.event_log.attachments[idx];
                let status = a.status.as_deref().unwrap_or("staged");
                let is_collab_output_for_bot = bot_author.is_some()
                    && a.collab_run_id.is_some()
                    && a.parent_message_id.is_empty()
                    && status == "bound";
                a.tenant_id == ctx.tenant_id
                    && a.account_id == ctx.account_id
                    && a.conversation_id == conversation_id
                    && a.created_by == ctx.actor_id
                    && (status == "staged" || is_collab_output_for_bot)
            });
            if !authorized {
                Self::push_audit(
                    &mut inner,
                    "attachment.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(conversation_id),
                    Some("attachment"),
                    Some(att_id),
                    Some("ATTACHMENT_UNAUTHORIZED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "ATTACHMENT_UNAUTHORIZED",
                    format!("Attachment {} is unauthorized or unavailable for this conversation", att_id),
                    StatusCode::FORBIDDEN,
                ));
            }
            attachment_indices.push(found_idx.unwrap());
        }

        let seq = {
            let conv = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .unwrap();
            conv.latest_seq += 1;
            conv.updated_at_ms = now;
            conv.latest_seq
        };

        let message_id = explicit_message_id.unwrap_or_else(|| format!("msg_{}", generate_uuid_v7(now)));
        let content_slot_id = format!("slot_msg_{}", generate_uuid_v7(now));
        inner
            .content_slots
            .slots
            .insert(content_slot_id.clone(), text.to_string());

        let mut bound_attachments: Vec<HubAttachmentSummary> = Vec::with_capacity(attachment_indices.len());
        for idx in attachment_indices {
            let att = &mut inner.event_log.attachments[idx];
            att.parent_message_id = message_id.clone();
            att.status = Some("bound".to_string());
            bound_attachments.push(HubAttachmentSummary::from(&*att));
        }

        let safe_meta = metadata.filter(|v| v.is_object()).cloned();

        // RHEA-745 / RHEA-750 / RHEA-769: When a human posts a group or canonical DM message
        // targeting an authorized `desktop_local_node` bot, atomically enqueue a pull-only Local Relay
        // job (or `QueuedOffline` when node is offline and user explicitly opted into `queue_cancellable`).
        // NEVER silently swallow enqueue errors (P0-3)!
        let mut pending_group_relay_events: Vec<HubEvent> = Vec::new();
        if bot_author.is_none() && matches!(conv_kind, "group" | "dm") {
            if let Some(ref mut receipts) = routing_receipts {
                for receipt in receipts.iter_mut() {
                    receipt.job_purpose = Some(job_purpose.as_str().to_string());
                    receipt.offline_queue_policy = Some(offline_queue_policy.as_str().to_string());
                    let should_try_enqueue = receipt.delivery_status == "routed_local_node"
                        || (receipt.delivery_status == "node_offline_queueable"
                            && offline_queue_policy == OfflineQueuePolicy::QueueCancellable);
                    if !should_try_enqueue {
                        if receipt.delivery_status == "node_offline_queueable" {
                            receipt.queueable_hint = Some(
                                "Execution node is offline. Confirm and resubmit with offlineQueuePolicy=\"queue_cancellable\" to queue for up to 15 minutes."
                                    .to_string(),
                            );
                        }
                        continue;
                    }
                    if let Some(bot_snap) = inner
                        .event_log
                        .bots
                        .iter()
                        .find(|b| {
                            b.tenant_id == ctx.tenant_id && b.route_key == receipt.route_key
                        })
                        .cloned()
                    {
                        match self.enqueue_group_relay_job_locked(
                            &mut inner,
                            ctx,
                            conversation_id,
                            &bot_snap,
                            text,
                            Some(message_id.as_str()),
                            reply_to_message_id.as_deref(),
                            DEFAULT_GROUP_RELAY_TIMEOUT_MS,
                            job_purpose,
                            true,
                            offline_queue_policy,
                            effective_offline_ttl_ms,
                            now,
                            Some((message_id.as_str(), ctx.actor_id.as_str(), text)),
                        ) {
                            Ok((job, ev_opt)) => {
                                if job.state == GroupRelayJobState::QueuedOffline {
                                    receipt.delivery_status = "queued_offline".to_string();
                                    receipt.queueable = true;
                                    receipt.error_code = Some("NODE_OFFLINE".to_string());
                                }
                                receipt.relay_job_id = Some(job.job_id);
                                receipt.relay_state = Some(job.state.as_str().to_string());
                                receipt.expires_at_ms = job.expires_at_ms;
                                if let Some(ev) = ev_opt {
                                    pending_group_relay_events.push(ev);
                                }
                            }
                            Err(err) => {
                                // Explicitly surface machine-readable error instead of silently swallowing!
                                receipt.delivery_status = "relay_enqueue_failed".to_string();
                                receipt.error_code = Some(err.code);
                                receipt.error_message = Some(err.message);
                            }
                        }
                    }
                }
            }
        }

        let mut ev_payload = serde_json::Map::new();
        ev_payload.insert("messageId".into(), json!(message_id));
        if let Some(ref t) = thread_id {
            ev_payload.insert("threadId".into(), json!(t));
        }
        if let Some(ref p) = parent_message_id {
            ev_payload.insert("parentMessageId".into(), json!(p));
        }
        if let Some(ref r) = reply_to_message_id {
            ev_payload.insert("replyToMessageId".into(), json!(r));
        }
        ev_payload.insert("authorId".into(), json!(effective_author_id));
        ev_payload.insert("authorKind".into(), json!(effective_author_kind));
        if let Some(ref dname) = effective_author_display_name {
            ev_payload.insert("authorDisplayName".into(), json!(dname));
        }
        if let Some(ref route) = effective_author_route {
            ev_payload.insert("authorRoute".into(), json!(route));
        }
        ev_payload.insert("version".into(), json!(1));
        ev_payload.insert("contentSha256".into(), json!(content_sha256));
        if let Some(ref sm) = safe_meta {
            ev_payload.insert("metadata".into(), sm.clone());
        }
        if let Some(ref m) = mentions {
            ev_payload.insert("mentions".into(), json!(m));
        }
        if let Some(ref r) = routing_receipts {
            ev_payload.insert("routingReceipts".into(), json!(r));
        }
        if !bound_attachments.is_empty() {
            ev_payload.insert("attachments".into(), json!(bound_attachments));
        }
        if !clean_references.is_empty() {
            ev_payload.insert("references".into(), json!(true));
        }

        let event = Self::append_event_locked(
            &mut inner,
            &ctx.tenant_id,
            conversation_id,
            seq,
            "message.created",
            &effective_author_id,
            &effective_author_device_id,
            now,
            idempotency_key.map(String::from),
            visibility.clone(),
            Some(content_slot_id.clone()),
            ev_payload,
        );

        let record = HubMessageRecord {
            tenant_id: ctx.tenant_id.clone(),
            message_id: message_id.clone(),
            conversation_id: conversation_id.to_string(),
            seq,
            thread_id,
            parent_message_id,
            reply_to_message_id,
            author_id: effective_author_id.clone(),
            author_kind: effective_author_kind,
            author_display_name: effective_author_display_name,
            author_route: effective_author_route,
            author_device_id: effective_author_device_id.clone(),
            current_content_slot_id: content_slot_id.clone(),
            version: 1,
            status: "active".to_string(),
            visibility,
            metadata: safe_meta,
            created_at_ms: now,
            updated_at_ms: now,
            deleted_at_ms: None,
            deleted_by: None,
            revisions: vec![MessageRevisionMeta {
                version: 1,
                content_slot_id,
                edited_by: effective_author_id,
                edited_at_ms: now,
                device_id: effective_author_device_id,
            }],
            audit: MessageAuditMeta {
                created_event_id: event.event_id.clone(),
                created_by: ctx.actor_id.clone(),
                created_device_id: ctx.device_id.clone(),
                idempotency_key: idempotency_key.map(String::from),
                last_event_id: event.event_id.clone(),
                content_sha256,
                deleted_audit_reason: None,
            },
            external_ref: None,
            attachments: bound_attachments,
            references: clean_references,
            consult_intent,
        };

        let cached = Self::hydrate_message(&inner, &record);
        let hydrated = self.hydrate_message_for_window(ctx, &inner, &record);
        let is_human_post = bot_author.is_none();
        inner
            .event_log
            .messages_by_conversation
            .entry(key.clone())
            .or_default()
            .push(record);

        // Human steering in a group room starts a fresh relay chain bound to this exact human messageId.
        if is_human_post {
            let is_group = inner
                .event_log
                .conversations
                .iter()
                .any(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id && c.kind == "group");
            if is_group {
                inner
                    .event_log
                    .room_relay_states
                    .entry(key)
                    .or_default()
                    .reset_for_new_chain(
                        format!("rchain_{}", generate_uuid_v7(now)),
                        Some(message_id.clone()),
                    );
            }
        }

        Self::record_idempotency(
            &mut inner,
            ledger_key,
            payload_hash,
            event.event_id.clone(),
            serde_json::to_value(&cached).unwrap_or(Value::Null),
            now,
        );
        self.broadcast_event_locked(&inner, &event);
        for relay_ev in &pending_group_relay_events {
            self.broadcast_event_locked(&inner, relay_ev);
        }
        self.persist_content_slots(&inner)?;
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;

        Ok((hydrated, false, routing_receipts))
    }

    /// Appends the bot's reply to a relay job. Nothing is saved or announced here: the caller
    /// commits the message together with the job it answers. Every check comes before the first
    /// change.
    #[allow(clippy::too_many_arguments)]
    fn append_relay_reply_locked(
        &self,
        inner: &mut HubInner,
        undo: &mut relay::RelayUndo,
        ctx: &RequestContext,
        conversation_id: &str,
        text: &str,
        metadata: Value,
        author: &InternalBotAuthor,
        now: i64,
    ) -> HubResult<(HubMessage, HubEvent)> {
        if text.trim().is_empty() || text.len() > MAX_TEXT_CHARS {
            return Err(HubError::invalid_input("Reply text is required (max 64 KiB text)"));
        }
        if let Err(e) = assert_no_secrets(text, Some(&metadata)) {
            Self::push_audit(
                inner,
                "secret.blocked",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("message"),
                None,
                Some("SECRET_REJECTED"),
            );
            let _ = self.persist_security_state(inner);
            return Err(HubError { status: StatusCode::FORBIDDEN, ..e });
        }
        Self::ensure_device_active_locked(inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (_, caller) = Self::require_active_participant(
            inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        if caller.role == "observer" || caller.muted == Some(true) {
            return Err(HubError::forbidden(
                "Observer or muted participants cannot post messages",
            ));
        }
        self.validate_route_tuple(&author.author_route)?;

        undo.conversation(inner, &ctx.tenant_id, conversation_id);
        let (message_id, seq) = Self::append_internal_backing_bot_message_locked(
            inner,
            &ctx.tenant_id,
            conversation_id,
            author,
            text,
            None,
            metadata.clone(),
            now,
        );
        let mut payload = serde_json::Map::new();
        payload.insert("messageId".into(), json!(message_id));
        payload.insert("authorId".into(), json!(author.author_id));
        payload.insert("authorKind".into(), json!("bot"));
        payload.insert("authorDisplayName".into(), json!(author.author_display_name));
        payload.insert("authorRoute".into(), json!(author.author_route));
        payload.insert("version".into(), json!(1));
        payload.insert("contentSha256".into(), json!(sha256_hex(text)));
        payload.insert("metadata".into(), metadata);

        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let at = inner.event_log.messages_by_conversation[&key].len() - 1;
        let first = &inner.event_log.messages_by_conversation[&key][at];
        let (slot_id, device_id) =
            (first.current_content_slot_id.clone(), first.author_device_id.clone());
        let event = Self::append_event_locked(
            inner,
            &ctx.tenant_id,
            conversation_id,
            seq,
            "message.created",
            &author.author_id,
            &device_id,
            now,
            None,
            MessageVisibility::All,
            Some(slot_id),
            payload,
        );
        let record = &mut inner.event_log.messages_by_conversation.get_mut(&key).unwrap()[at];
        record.audit.created_event_id = event.event_id.clone();
        record.audit.last_event_id = event.event_id.clone();
        record.audit.created_by = ctx.actor_id.clone();
        record.audit.created_device_id = ctx.device_id.clone();
        let record = record.clone();
        Ok((Self::hydrate_message(inner, &record), event))
    }

    pub fn edit_message(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        message_id: &str,
        text: &str,
        expected_version: u32,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubMessage, bool)> {
        self.edit_message_internal(
            ctx,
            conversation_id,
            message_id,
            text,
            expected_version,
            None,
            idempotency_key,
            None,
        )
    }

    /// Server-internal trusted Bot message edit channel (RHEA-675 / Contract §1.2).
    /// Allows streaming/completion updates on Bot-authored messages without requiring
    /// the triggering participant to be owner/admin.
    #[allow(clippy::too_many_arguments)]
    pub fn edit_bot_message(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        message_id: &str,
        text: &str,
        expected_version: u32,
        metadata: Option<&Value>,
        idempotency_key: Option<&str>,
        bot_author: &InternalBotAuthor,
    ) -> HubResult<(HubMessage, bool)> {
        self.edit_message_internal(
            ctx,
            conversation_id,
            message_id,
            text,
            expected_version,
            metadata,
            idempotency_key,
            Some(bot_author),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn edit_message_internal(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        message_id: &str,
        text: &str,
        expected_version: u32,
        metadata: Option<&Value>,
        idempotency_key: Option<&str>,
        bot_author: Option<&InternalBotAuthor>,
    ) -> HubResult<(HubMessage, bool)> {
        if text.trim().is_empty() || text.len() > MAX_TEXT_CHARS {
            return Err(HubError::invalid_input(
                "Edited message text must be non-empty and within 64 KiB",
            ));
        }
        if expected_version < 1 {
            return Err(HubError::invalid_input(
                "expectedVersion must be a positive integer",
            ));
        }

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        assert_no_secrets(text, metadata)?;
        let caller_role = {
            let (_, caller) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            caller.role.clone()
        };

        let ledger_key = idempotency_key.map(|k| {
            format!(
                "editMessage:{}:{}:{}:{}:{}",
                ctx.tenant_id, ctx.actor_id, ctx.device_id, conversation_id, k
            )
        });
        let payload_hash = sha256_hex(
            &json!({
                "conversationId": conversation_id,
                "messageId": message_id,
                "text": text,
                "expectedVersion": expected_version
            })
            .to_string(),
        );
        if let Some(cached) = Self::lookup_idempotency(&inner, ledger_key.as_deref(), &payload_hash, now)? {
            if let Ok(mut msg) = serde_json::from_value::<HubMessage>(cached) {
                if msg.references.iter().any(MessageReference::is_selection) {
                    let (_, _, rec) = Self::authorize_message_access_opaque(
                        &inner,
                        ctx,
                        conversation_id,
                        &msg.message_id,
                    )?;
                    msg = self.hydrate_message_for_window(ctx, &inner, rec);
                }
                return Ok((msg, true));
            }
        }

        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let msg_idx = inner
            .event_log
            .messages_by_conversation
            .get(&key)
            .and_then(|list| list.iter().position(|m| m.message_id == message_id))
            .ok_or_else(|| HubError::not_found(format!("Message not found: {}", message_id)))?;

        let is_internal_bot_author = {
            let rec = &inner.event_log.messages_by_conversation[&key][msg_idx];
            let matched_bot = bot_author.is_some_and(|ba| {
                let expected_id = {
                    let t = ba.author_id.trim();
                    if t.is_empty() {
                        ba.author_route.route_key()
                    } else {
                        t.to_string()
                    }
                };
                rec.author_kind == "bot" && rec.author_id == expected_id
            });
            if !matched_bot
                && rec.author_id != ctx.actor_id
                && caller_role != "owner"
                && caller_role != "admin"
            {
                return Err(HubError::forbidden(
                    "Only author or owner/admin may edit this message",
                ));
            }
            if bot_author.is_none()
                && (consult::is_card(rec) || metadata.is_some_and(|m| m.get(consult::META).is_some()))
            {
                return Err(HubError::forbidden("Only the Hub writes consultation cards"));
            }
            if rec.status == "deleted" {
                return Err(HubError::with_details(
                    "DELETED_CONFLICT",
                    "Cannot edit a deleted message (delete-wins)",
                    StatusCode::CONFLICT,
                    json!({
                        "messageId": rec.message_id,
                        "deletedAtMs": rec.deleted_at_ms,
                        "deletedBy": rec.deleted_by
                    }),
                ));
            }
            if rec.version != expected_version {
                let mut details = json!({
                    "messageId": rec.message_id,
                    "expectedVersion": expected_version,
                    "currentVersion": rec.version,
                    "updatedAtMs": rec.updated_at_ms
                });
                if rec.visibility.can_see(&ctx.actor_id) {
                    let cur_txt = inner
                        .content_slots
                        .slots
                        .get(&rec.current_content_slot_id)
                        .cloned()
                        .unwrap_or_default();
                    details["currentText"] = json!(cur_txt);
                }
                return Err(HubError::with_details(
                    "VERSION_CONFLICT",
                    format!(
                        "Version conflict: expected {}, current is {}",
                        expected_version, rec.version
                    ),
                    StatusCode::CONFLICT,
                    details,
                ));
            }
            matched_bot
        };

        let seq = {
            let conv = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .unwrap();
            conv.latest_seq += 1;
            conv.updated_at_ms = now;
            conv.latest_seq
        };

        let content_slot_id = format!("slot_msg_{}", generate_uuid_v7(now));
        let content_sha256 = sha256_hex(text);
        inner
            .content_slots
            .slots
            .insert(content_slot_id.clone(), text.to_string());

        let (prev_ver, next_ver, vis, effective_actor_id, effective_device_id) = {
            let rec = &inner.event_log.messages_by_conversation[&key][msg_idx];
            let actor = if is_internal_bot_author {
                rec.author_id.clone()
            } else {
                ctx.actor_id.clone()
            };
            let dev = if is_internal_bot_author {
                rec.author_device_id.clone()
            } else {
                ctx.device_id.clone()
            };
            (rec.version, rec.version + 1, rec.visibility.clone(), actor, dev)
        };

        let safe_meta = metadata.filter(|v| v.is_object()).cloned();

        let mut ev_payload = serde_json::Map::new();
        ev_payload.insert("messageId".into(), json!(message_id));
        ev_payload.insert("previousVersion".into(), json!(prev_ver));
        ev_payload.insert("version".into(), json!(next_ver));
        ev_payload.insert("contentSha256".into(), json!(content_sha256));
        if let Some(ref sm) = safe_meta {
            ev_payload.insert("metadata".into(), sm.clone());
        }

        let event = Self::append_event_locked(
            &mut inner,
            &ctx.tenant_id,
            conversation_id,
            seq,
            "message.edited",
            &effective_actor_id,
            &effective_device_id,
            now,
            idempotency_key.map(String::from),
            vis,
            Some(content_slot_id.clone()),
            ev_payload,
        );

        let rec = &mut inner.event_log.messages_by_conversation.get_mut(&key).unwrap()[msg_idx];
        rec.current_content_slot_id = content_slot_id.clone();
        rec.version = next_ver;
        rec.updated_at_ms = now;
        if let Some(sm) = safe_meta {
            rec.metadata = Some(sm);
        }
        rec.revisions.push(MessageRevisionMeta {
            version: next_ver,
            content_slot_id,
            edited_by: effective_actor_id,
            edited_at_ms: now,
            device_id: effective_device_id,
        });
        rec.audit.last_event_id = event.event_id.clone();
        rec.audit.content_sha256 = content_sha256;
        let rec_clone = rec.clone();

        let cached = Self::hydrate_message(&inner, &rec_clone);
        let hydrated = self.hydrate_message_for_window(ctx, &inner, &rec_clone);
        Self::record_idempotency(
            &mut inner,
            ledger_key,
            payload_hash,
            event.event_id.clone(),
            serde_json::to_value(&cached).unwrap_or(Value::Null),
            now,
        );
        self.broadcast_event_locked(&inner, &event);
        self.persist_content_slots(&inner)?;
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok((hydrated, false))
    }

    pub fn delete_message(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        message_id: &str,
        reason: Option<&str>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubMessage, bool)> {
        if let Some(r) = reason {
            assert_no_secrets(r, None)?;
        }
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        let caller_role = {
            let (_, caller) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            caller.role.clone()
        };

        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let msg_idx = inner
            .event_log
            .messages_by_conversation
            .get(&key)
            .and_then(|list| list.iter().position(|m| m.message_id == message_id))
            .ok_or_else(|| HubError::not_found(format!("Message not found: {}", message_id)))?;

        {
            let rec = &inner.event_log.messages_by_conversation[&key][msg_idx];
            if rec.author_id != ctx.actor_id && caller_role != "owner" && caller_role != "admin" {
                return Err(HubError::forbidden(
                    "Only author or owner/admin may delete this message",
                ));
            }
            if rec.status == "deleted" {
                let hydrated = Self::hydrate_message(&inner, rec);
                // Something may be left of it, or have come in since.
                match consult::consult_id_of(rec).map(String::from) {
                    Some(id) => self.erase_consult_locked(&mut inner, &ctx.tenant_id, &id)?,
                    None => self.finish_deletes_locked(&mut inner, &ctx.tenant_id, message_id)?,
                }
                return Ok((hydrated, true));
            }
        }

        self.commit_deletion_locked(&mut inner, |log| {
            self.mark_message_deleted(log, ctx, conversation_id, msg_idx, reason, idempotency_key, now)
        })?;

        let hydrated = Self::hydrate_message(&inner, &inner.event_log.messages_by_conversation[&key][msg_idx]);
        Self::push_audit(
            &mut inner,
            "message.deleted",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(conversation_id),
            Some("message"),
            Some(message_id),
            Some("CONTENT_SHREDDED"),
        );
        let finished = self.finish_deletes_locked(&mut inner, &ctx.tenant_id, message_id);
        self.persist_security_state(&mut inner)?;
        finished?;
        Ok((hydrated, false))
    }

    /// Everything a deletion changes in the log. It touches nothing else, see `commit_deletion_locked`.
    #[allow(clippy::too_many_arguments)]
    fn mark_message_deleted(
        &self,
        log: &mut EventLogSnapshot,
        ctx: &RequestContext,
        conversation_id: &str,
        msg_idx: usize,
        reason: Option<&str>,
        idempotency_key: Option<&str>,
        now: i64,
    ) -> (PendingDelete, Option<HubEvent>) {
        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let (mut slot_ids, msg_id_owned, vis) = {
            let rec = &log.messages_by_conversation[&key][msg_idx];
            let mut ids: Vec<String> = rec
                .revisions
                .iter()
                .map(|r| r.content_slot_id.clone())
                .collect();
            ids.push(rec.current_content_slot_id.clone());
            if consult::is_card(rec) {
                ids.extend(ids.clone().iter().map(|id| consult::card_slot(id)));
            }
            (ids, rec.message_id.clone(), rec.visibility.clone())
        };
        let consult_id =
            consult::consult_id_of(&log.messages_by_conversation[&key][msg_idx]).map(String::from);
        let mut left =
            PendingDelete { tenant_id: ctx.tenant_id.clone(), id: msg_id_owned.clone(), ..Default::default() };
        if let Some(id) = &consult_id {
            consult::erase_runs(log, &ctx.tenant_id, id, now, &mut left);
            // A suggestion is also the stored answer of the turn that made it.
            for e in log.connector_run_dedup_ledger.values_mut().filter(|e| {
                e.tenant_id == ctx.tenant_id && e.message_id.as_ref() == Some(&msg_id_owned)
            }) {
                e.erase_answer();
            }
        }
        for att in &mut log.attachments {
            if att.tenant_id == ctx.tenant_id && att.parent_message_id == msg_id_owned && !consult::is_shredded(att) {
                slot_ids.push(att.content_slot_id.clone());
                att.status = Some("shredded".to_string());
                left.attachment_ids.push(att.attachment_id.clone());
            }
        }
        left.slot_ids.append(&mut slot_ids);

        let seq = {
            let conv = log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .unwrap();
            conv.latest_seq += 1;
            conv.updated_at_ms = now;
            conv.latest_seq
        };

        let mut ev_payload = serde_json::Map::new();
        ev_payload.insert("messageId".into(), json!(msg_id_owned));
        ev_payload.insert("deletedBy".into(), json!(ctx.actor_id));
        if let Some(r) = reason {
            ev_payload.insert("reason".into(), json!(r));
        }

        let event = Self::append_event(
            log,
            &ctx.tenant_id,
            conversation_id,
            seq,
            "message.deleted",
            &ctx.actor_id,
            &ctx.device_id,
            now,
            idempotency_key.map(String::from),
            vis,
            None,
            ev_payload,
        );

        {
            let rec = &mut log.messages_by_conversation.get_mut(&key).unwrap()[msg_idx];
            rec.status = "deleted".to_string();
            rec.deleted_at_ms = Some(now);
            rec.deleted_by = Some(ctx.actor_id.clone());
            rec.updated_at_ms = now;
            rec.references.clear();
            if consult_id.is_some() {
                rec.attachments.clear();
            }
            rec.audit.last_event_id = event.event_id.clone();
            rec.audit.deleted_audit_reason = reason.map(String::from);
        }
        for msg in log
            .messages_by_conversation
            .values_mut()
            .flatten()
        {
            if msg.tenant_id != ctx.tenant_id {
                continue;
            }
            for r in &mut msg.references {
                if r.source_hub_id == self.config.hub_id
                    && r.source_conversation_id == conversation_id
                    && r.source_message_id == msg_id_owned
                {
                    r.redact("source_deleted");
                }
            }
        }
        for ev in &mut log.events {
            if ev.tenant_id == ctx.tenant_id
                && ev.conversation_id == conversation_id
                && ev.event_type == "message.created"
                && ev.payload.get("messageId").and_then(|v| v.as_str())
                    == Some(msg_id_owned.as_str())
            {
                ev.payload.remove("references");
            }
        }

        (left, Some(event))
    }

    /// The only way to delete content. Saving the changed log, with the list of what is left to
    /// erase, is the commit. Before it nothing but the log is touched, and if it fails the log is
    /// put back: the content is then whole in memory and on the disk, whatever is written next.
    /// After it nothing can read the content, and `finish_deletes` erases it from the disk.
    fn commit_deletion_locked(
        &self,
        inner: &mut HubInner,
        change: impl FnOnce(&mut EventLogSnapshot) -> (PendingDelete, Option<HubEvent>),
    ) -> HubResult<()> {
        let before = inner.event_log.clone();
        let (left, event) = change(&mut inner.event_log);
        inner.event_log.pending_deletes.push(left.clone());
        if let Err(e) = self.persist_event_log(inner) {
            inner.event_log = before;
            return Err(e);
        }
        for slot in &left.slot_ids {
            inner.content_slots.slots.remove(slot);
        }
        inner.run_chunks.retain(|_, c| c.tenant_id != left.tenant_id || c.card_id.as_ref() != Some(&left.id));
        self.invalidate_relay_grants_for_attachments(&left.tenant_id, &left.attachment_ids);
        if let Some(event) = event {
            self.broadcast_event_locked(inner, &event);
        }
        Ok(())
    }

    fn is_delete_pending(inner: &HubInner, tenant: &str, id: &str) -> bool {
        inner.event_log.pending_deletes.iter().any(|p| p.tenant_id == tenant && p.id == id)
    }

    /// Fails while something of deletion `id` is left. Others that are left do not make it fail.
    fn finish_deletes_locked(&self, inner: &mut HubInner, tenant: &str, id: &str) -> HubResult<()> {
        if !Self::is_delete_pending(inner, tenant, id) {
            return Ok(());
        }
        Self::finish_deletes(self.storage.as_ref(), &mut inner.event_log, &mut inner.content_slots)?;
        if Self::is_delete_pending(inner, tenant, id) {
            return Err(HubError::internal(
                "The message is deleted, but a file of it could not be erased yet. Delete it again to retry",
            ));
        }
        Ok(())
    }

    /// Erases what committed deletions left behind. `log` with its list is on the disk already.
    /// Whatever cannot be erased stays on the list.
    fn finish_deletes(
        storage: &dyn StorageBackend,
        log: &mut EventLogSnapshot,
        slots: &mut ContentSlotsSnapshot,
    ) -> HubResult<()> {
        if log.pending_deletes.is_empty() {
            return Ok(());
        }
        for slot in log.pending_deletes.iter().flat_map(|p| &p.slot_ids) {
            slots.slots.remove(slot);
        }
        storage.save_content_slots(slots)?;
        let before = log.pending_deletes.clone();
        for p in &mut log.pending_deletes {
            p.slot_ids.clear();
            p.attachment_ids.retain(|id| {
                storage
                    .delete_attachment_blob(id)
                    .inspect_err(|e| tracing::error!(code = %e.code, "failed to erase a deleted file, will retry"))
                    .is_err()
            });
        }
        log.pending_deletes.retain(|p| !p.attachment_ids.is_empty());
        storage.save_event_log(log).inspect_err(|_| log.pending_deletes = before)
    }

    pub fn search_messages(
        &self,
        ctx: &RequestContext,
        conversation_id: Option<&str>,
        query: &str,
        limit: usize,
    ) -> HubResult<Vec<HubMessage>> {
        let q = query.trim().to_ascii_lowercase();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let inner = self.inner.read().unwrap();
        let mut results = Vec::new();
        for conv in &inner.event_log.conversations {
            if conv.tenant_id != ctx.tenant_id {
                continue;
            }
            if let Some(cid) = conversation_id {
                if conv.conversation_id != cid {
                    continue;
                }
            }
            if Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                &conv.conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )
            .is_err()
            {
                continue;
            }
            let key = conv_composite_key(&ctx.tenant_id, &conv.conversation_id);
            if let Some(msgs) = inner.event_log.messages_by_conversation.get(&key) {
                for m in msgs {
                    if m.status != "active" || !m.visibility.can_see(&ctx.actor_id) {
                        continue;
                    }
                    let hydrated = self.hydrate_message_for_window(ctx, &inner, m);
                    if hydrated.text.to_ascii_lowercase().contains(&q) {
                        results.push(hydrated);
                        if results.len() >= limit.clamp(1, 200) {
                            return Ok(results);
                        }
                    }
                }
            }
        }
        Ok(results)
    }

    fn derive_primary_bot_route(conv: &HubConversation) -> Option<BotRouteTuple> {
        conv.primary_bot_route.clone().or_else(|| {
            if conv.kind == "dm" {
                conv.participants
                    .iter()
                    .find(|p| p.kind == "bot" && p.left_at_ms.is_none() && p.route.is_some())
                    .and_then(|p| p.route.clone())
            } else {
                None
            }
        })
    }

    pub fn set_conversation_pinned(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        pinned: bool,
    ) -> HubResult<HubConversation> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (_, caller) = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        if caller.role == "observer" || caller.muted == Some(true) {
            return Err(HubError::forbidden(
                "Observer or muted participants cannot modify conversation settings",
            ));
        }

        let (title, title_customized, primary_bot_route, owner_account_id) = {
            let conv = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .unwrap();
            conv.pinned = Some(pinned);
            conv.updated_at_ms = now;
            if conv.primary_bot_route.is_none() {
                conv.primary_bot_route = Self::derive_primary_bot_route(conv);
            }
            (
                conv.title.clone(),
                conv.title_customized,
                conv.primary_bot_route.clone(),
                conv.account_id.clone(),
            )
        };

        let mut payload = serde_json::Map::new();
        payload.insert("conversationId".into(), json!(conversation_id));
        payload.insert("title".into(), json!(title));
        payload.insert("titleCustomized".into(), json!(title_customized));
        payload.insert("pinned".into(), json!(pinned));
        if let Some(ref pbr) = primary_bot_route {
            payload.insert("primaryBotRoute".into(), json!(pbr));
        }
        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &owner_account_id,
            "conversation_participants",
            Some(conversation_id),
            "conversation",
            "conversation.updated",
            &format!("conv:{}", conversation_id),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            payload,
            None,
        );

        let conv = inner
            .event_log
            .conversations
            .iter_mut()
            .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
            .unwrap();
        conv.config_version = cfg_seq;
        let out = conv.clone();
        self.persist_event_log(&inner)?;
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_conversation(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        title_opt: Option<&str>,
        reset_title_to_default: bool,
        pinned_opt: Option<bool>,
        group_mode_opt: Option<&str>,
        max_turns_opt: Option<i64>,
        coordinator_id_opt: Option<Option<&str>>,
        max_relay_hops_opt: Option<i64>,
        max_revisits_opt: Option<i64>,
        allow_relay_return_opt: Option<bool>,
        expected_config_version: Option<u64>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubConversation, bool, u64)> {
        if let Some(t) = title_opt {
            let clean = t.trim();
            if clean.is_empty() || clean.len() > 200 {
                return Err(HubError::invalid_input(
                    "Conversation title must be 1-200 characters",
                ));
            }
            assert_no_secrets(clean, None)?;
        }
        if let Some(gm) = group_mode_opt {
            if gm != "auto" && gm != "manual" {
                return Err(HubError::invalid_input(
                    "groupMode must be \"auto\" or \"manual\"",
                ));
            }
        }
        if let Some(mt) = max_turns_opt {
            if !(1..=24).contains(&mt) {
                return Err(HubError::invalid_input(
                    "maxTurns must be an integer between 1 and 24",
                ));
            }
        }
        let valid_relay_hops = crate::relay_caps::validate_max_relay_hops(max_relay_hops_opt)?;
        let valid_revisits =
            crate::relay_caps::validate_max_revisits_per_member(max_revisits_opt)?;

        let ledger_key = match idempotency_key {
            Some(k) => {
                if !is_valid_idempotency_key(k) {
                    return Err(HubError::invalid_input("Invalid idempotencyKey format"));
                }
                Some(format!(
                    "updateConversation:{}:{}:{}:{}:{}",
                    ctx.tenant_id, ctx.actor_id, ctx.device_id, conversation_id, k
                ))
            }
            None => None,
        };
        let payload_hash = sha256_hex(
            &json!({
                "conversationId": conversation_id,
                "title": title_opt.map(str::trim),
                "resetTitleToDefault": reset_title_to_default,
                "pinned": pinned_opt,
                "groupMode": group_mode_opt,
                "maxTurns": max_turns_opt,
                "coordinatorId": coordinator_id_opt.map(|o| o.map(str::trim)),
                "maxRelayHops": valid_relay_hops,
                "maxRevisitsPerMember": valid_revisits,
                "allowRelayReturn": allow_relay_return_opt,
            })
            .to_string(),
        );

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let (
            conv_kind,
            conv_owner_account,
            conv_cfg_ver,
            caller_role,
            caller_muted,
            primary_route_existing,
            validated_coord,
        ) = {
            let (conv, caller) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            let touches_relay = coordinator_id_opt.is_some()
                || valid_relay_hops.is_some()
                || valid_revisits.is_some()
                || allow_relay_return_opt.is_some();
            if touches_relay && conv.kind != "group" {
                return Err(HubError::invalid_input(
                    "Relay loop-prevention caps apply only to group conversations",
                ));
            }
            let coord = match coordinator_id_opt {
                None => None,
                Some(None) => Some(None),
                Some(Some(raw)) => Some(crate::relay_caps::validate_coordinator_member(
                    &conv.participants,
                    Some(raw),
                )?),
            };
            (
                conv.kind.clone(),
                conv.account_id.clone(),
                conv.config_version,
                caller.role.clone(),
                caller.muted,
                Self::derive_primary_bot_route(conv),
                coord,
            )
        };

        if caller_role == "observer" {
            return Err(HubError::forbidden(
                "Observer participants cannot modify conversation metadata",
            ));
        }
        if caller_muted == Some(true) {
            return Err(HubError::forbidden(
                "Muted participants cannot modify conversation metadata",
            ));
        }

        let touches_group_admin_fields = title_opt.is_some()
            || reset_title_to_default
            || group_mode_opt.is_some()
            || max_turns_opt.is_some()
            || coordinator_id_opt.is_some()
            || valid_relay_hops.is_some()
            || valid_revisits.is_some()
            || allow_relay_return_opt.is_some();
        if conv_kind == "group"
            && touches_group_admin_fields
            && caller_role != "owner"
            && caller_role != "admin"
        {
            return Err(HubError::forbidden(
                "Only group owner or admin may modify group title, mode, maxTurns, or relay caps",
            ));
        }

        if let Some(cached) =
            Self::lookup_idempotency(&inner, ledger_key.as_deref(), &payload_hash, now)?
        {
            if let Ok(conv) = serde_json::from_value::<HubConversation>(cached) {
                return Ok((conv.clone(), true, conv.config_version));
            }
        }

        if let Some(exp) = expected_config_version {
            if conv_cfg_ver != exp {
                return Err(HubError::conflict(
                    "VERSION_CONFLICT",
                    format!(
                        "Conversation configVersion mismatch (expected {}, current {})",
                        exp, conv_cfg_ver
                    ),
                ));
            }
        }

        let derived_default_dm_title = if reset_title_to_default && conv_kind == "dm" {
            primary_route_existing.as_ref().and_then(|r| {
                inner
                    .event_log
                    .bots
                    .iter()
                    .find(|b| b.tenant_id == ctx.tenant_id && b.route == *r)
                    .map(|b| b.display_name.clone())
            })
        } else {
            None
        };

        let (
            next_title,
            next_title_customized,
            next_pinned,
            next_group_mode,
            next_max_turns,
            next_coordinator_id,
            next_max_relay_hops,
            next_max_revisits,
            next_allow_relay_return,
        ) = {
            let conv = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .unwrap();
            if conv.primary_bot_route.is_none() {
                conv.primary_bot_route = primary_route_existing.clone();
            }
            if reset_title_to_default {
                conv.title_customized = false;
                if let Some(ref dt) = derived_default_dm_title {
                    conv.title = dt.clone();
                }
            } else if let Some(t) = title_opt {
                conv.title = t.trim().to_string();
                conv.title_customized = true;
            }
            if let Some(p) = pinned_opt {
                conv.pinned = Some(p);
            }
            if conv.kind == "group" {
                if let Some(gm) = group_mode_opt {
                    conv.group_mode = Some(gm.to_string());
                }
                if let Some(mt) = max_turns_opt {
                    conv.max_turns = Some(mt as u32);
                }
                if let Some(coord_val) = validated_coord {
                    conv.coordinator_id = coord_val;
                }
                if let Some(h) = valid_relay_hops {
                    conv.max_relay_hops = Some(h);
                }
                if let Some(r) = valid_revisits {
                    conv.max_revisits_per_member = Some(r);
                }
                if let Some(a) = allow_relay_return_opt {
                    conv.allow_relay_return = Some(a);
                }
            }
            conv.updated_at_ms = now;
            (
                conv.title.clone(),
                conv.title_customized,
                conv.pinned.unwrap_or(false),
                conv.group_mode.clone(),
                conv.max_turns,
                conv.coordinator_id.clone(),
                conv.max_relay_hops,
                conv.max_revisits_per_member,
                conv.allow_relay_return,
            )
        };

        let mut ev_payload = serde_json::Map::new();
        ev_payload.insert("conversationId".into(), json!(conversation_id));
        ev_payload.insert("title".into(), json!(next_title));
        ev_payload.insert("titleCustomized".into(), json!(next_title_customized));
        ev_payload.insert("pinned".into(), json!(next_pinned));
        if let Some(ref gm) = next_group_mode {
            ev_payload.insert("groupMode".into(), json!(gm));
        }
        if let Some(mt) = next_max_turns {
            ev_payload.insert("maxTurns".into(), json!(mt));
        }
        if let Some(ref cid) = next_coordinator_id {
            ev_payload.insert("coordinatorId".into(), json!(cid));
        }
        if let Some(h) = next_max_relay_hops {
            ev_payload.insert("maxRelayHops".into(), json!(h));
        }
        if let Some(r) = next_max_revisits {
            ev_payload.insert("maxRevisitsPerMember".into(), json!(r));
        }
        if let Some(a) = next_allow_relay_return {
            ev_payload.insert("allowRelayReturn".into(), json!(a));
        }
        if let Some(ref pbr) = primary_route_existing {
            ev_payload.insert("primaryBotRoute".into(), json!(pbr));
        }

        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &conv_owner_account,
            "conversation_participants",
            Some(conversation_id),
            "conversation",
            "conversation.updated",
            &format!("conv:{}", conversation_id),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            ev_payload,
            None,
        );

        let updated_conv = {
            let conv = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .unwrap();
            conv.config_version = cfg_seq;
            conv.clone()
        };

        Self::record_idempotency(
            &mut inner,
            ledger_key,
            payload_hash,
            format!("convupd_{}", cfg_seq),
            serde_json::to_value(&updated_conv).unwrap_or(Value::Null),
            now,
        );
        Self::push_audit(
            &mut inner,
            "conversation.updated",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(conversation_id),
            Some("conversation"),
            Some(conversation_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok((updated_conv, false, cfg_seq))
    }

    pub fn delete_conversation(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        reason: Option<&str>,
    ) -> HubResult<u64> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (conv_kind, conv_owner_account, caller_role, caller_muted) = {
            let (conv, caller) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            (
                conv.kind.clone(),
                conv.account_id.clone(),
                caller.role.clone(),
                caller.muted,
            )
        };
        if caller_role == "observer" || caller_muted == Some(true) {
            return Err(HubError::forbidden(
                "Observer or muted participants cannot delete conversations",
            ));
        }
        if conv_kind == "group" && caller_role != "owner" && caller_role != "admin" {
            return Err(HubError::forbidden(
                "Only group owner or admin may delete a group conversation",
            ));
        }

        let mut payload = serde_json::Map::new();
        payload.insert("conversationId".into(), json!(conversation_id));
        payload.insert("deleted".into(), json!(true));
        if let Some(r) = reason.map(str::trim).filter(|s| !s.is_empty()) {
            assert_no_secrets(r, None)?;
            payload.insert("reason".into(), json!(r.chars().take(64).collect::<String>()));
        }
        // Broadcast BEFORE removing conversation so active participants pass audience check
        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &conv_owner_account,
            "conversation_participants",
            Some(conversation_id),
            "conversation",
            "config.changed",
            &format!("conv:{}", conversation_id),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            payload,
            None,
        );

        inner
            .event_log
            .conversations
            .retain(|c| !(c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id));
        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        inner.event_log.messages_by_conversation.remove(&key);
        for msg in inner
            .event_log
            .messages_by_conversation
            .values_mut()
            .flatten()
        {
            if msg.tenant_id == ctx.tenant_id {
                for r in &mut msg.references {
                    if r.source_hub_id == self.config.hub_id
                        && r.source_conversation_id == conversation_id
                    {
                        r.redact("unavailable");
                    }
                }
            }
        }

        Self::push_audit(
            &mut inner,
            "conversation.deleted",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(conversation_id),
            Some("conversation"),
            Some(conversation_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok(cfg_seq)
    }

    pub fn list_conversation_previews(
        &self,
        ctx: &RequestContext,
    ) -> HubResult<Vec<LightweightConversationPreview>> {
        let (_, previews) = self.list_conversation_previews_filtered(ctx, None, None)?;
        Ok(previews)
    }

    pub fn list_conversation_previews_filtered(
        &self,
        ctx: &RequestContext,
        surface_param: Option<&str>,
        include_internal_param: Option<&str>,
    ) -> HubResult<(&'static str, Vec<LightweightConversationPreview>)> {
        let surface_filter: &'static str = if let Some(raw) = surface_param.map(str::trim).filter(|s| !s.is_empty()) {
            match raw {
                "inbox" => "inbox",
                "internal_collab" => "internal_collab",
                "all" => "all",
                other => {
                    return Err(HubError::invalid_input(format!(
                        "Unsupported surface filter: {}",
                        other
                    )));
                }
            }
        } else if let Some(raw) = include_internal_param.map(str::trim).filter(|s| !s.is_empty()) {
            match raw {
                "true" => "all",
                "false" => "inbox",
                other => {
                    return Err(HubError::invalid_input(format!(
                        "Invalid includeInternal boolean query parameter: {}",
                        other
                    )));
                }
            }
        } else {
            "inbox"
        };

        self.ensure_storage_consistent()?;
        let inner = self.inner.read().unwrap();
        let mut previews = Vec::new();
        for conv in &inner.event_log.conversations {
            if conv.tenant_id != ctx.tenant_id {
                continue;
            }
            if Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                &conv.conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )
            .is_err()
            {
                continue;
            }
            let resolved_surface =
                resolve_conversation_surface(&conv.kind, conv.surface.as_deref());
            match surface_filter {
                "inbox" if resolved_surface != "inbox" => continue,
                "internal_collab" if resolved_surface != "internal_collab" => continue,
                _ => {}
            }
            let key = conv_composite_key(&ctx.tenant_id, &conv.conversation_id);
            let visible_msgs: Vec<&HubMessageRecord> = inner
                .event_log
                .messages_by_conversation
                .get(&key)
                .map(|v| {
                    v.iter()
                        .filter(|m| m.status == "active" && m.visibility.can_see(&ctx.actor_id))
                        .collect()
                })
                .unwrap_or_default();
            let last_vis = visible_msgs.last().copied();
            let last_preview = last_vis.and_then(|m| {
                inner
                    .content_slots
                    .slots
                    .get(&m.current_content_slot_id)
                    .map(|t| t.chars().take(140).collect::<String>())
            });
            let wm = Self::build_watermark(&inner, conv, ctx);
            previews.push(LightweightConversationPreview {
                conversation_id: conv.conversation_id.clone(),
                kind: conv.kind.clone(),
                surface: Some(resolved_surface.to_string()),
                title: conv.title.clone(),
                title_customized: conv.title_customized,
                primary_bot_route: Self::derive_primary_bot_route(conv),
                group_mode: conv.group_mode.clone(),
                max_turns: conv.max_turns,
                config_version: conv.config_version,
                last_visible_seq: visible_msgs.len(),
                last_message_preview: last_preview,
                last_message_author: last_vis.map(|m| m.author_id.clone()),
                last_activity_at_ms: last_vis.map(|m| m.updated_at_ms).unwrap_or(conv.updated_at_ms),
                unread_count: wm.unread_count,
                pinned: conv.pinned.unwrap_or(false),
            });
        }
        previews.sort_by(|a, b| b.last_activity_at_ms.cmp(&a.last_activity_at_ms));
        Ok((surface_filter, previews))
    }

    pub fn get_conversation_snapshot(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
    ) -> HubResult<ConversationSnapshot> {
        self.ensure_storage_consistent()?;
        let inner = self.inner.read().unwrap();
        let (conv, _) = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let messages = inner
            .event_log
            .messages_by_conversation
            .get(&key)
            .map(|list| {
                list.iter()
                    .filter(|m| m.visibility.can_see(&ctx.actor_id))
                    .map(|m| self.hydrate_message_for_window(ctx, &inner, m))
                    .collect()
            })
            .unwrap_or_default();

        let visible_pos = inner
            .event_log
            .events
            .iter()
            .filter(|e| {
                e.tenant_id == ctx.tenant_id
                    && e.conversation_id == conversation_id
                    && e.visibility.can_see(&ctx.actor_id)
            })
            .count();
        let secret = decode_base64url_tolerant(&inner.security_state.cursor_secret_base64_url)
            .map_err(|_| HubError::internal("Invalid cursor secret"))?;
        let resume_cursor = seal_bound_cursor(
            &BoundCursorPayload {
                v: 1,
                tenant_id: ctx.tenant_id.clone(),
                actor_id: ctx.actor_id.clone(),
                device_id: ctx.device_id.clone(),
                scope: format!("conv:{}", conversation_id),
                visible_pos,
                internal_seq: conv.latest_seq,
            },
            &secret,
        )?;
        let watermark = Self::build_watermark(&inner, conv, ctx);
        let mut conv_out = conv.clone();
        if conv_out.primary_bot_route.is_none() {
            conv_out.primary_bot_route = Self::derive_primary_bot_route(&conv_out);
        }
        let relay_state = if conv_out.kind == "group" {
            let st = inner
                .event_log
                .room_relay_states
                .get(&key)
                .cloned()
                .unwrap_or_default();
            Some(st.public_view(&conv_out))
        } else {
            None
        };
        Ok(ConversationSnapshot {
            conversation: conv_out,
            resume_cursor,
            messages,
            watermark,
            relay_state,
        })
    }

    pub fn pull_conversation_events(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        after_cursor: Option<&str>,
        limit_opt: Option<usize>,
    ) -> HubResult<ConversationSyncPullResult> {
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (conv, _) = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        let scope = format!("conv:{}", conversation_id);
        let secret = decode_base64url_tolerant(&inner.security_state.cursor_secret_base64_url)
            .map_err(|_| HubError::internal("Invalid cursor secret"))?;

        let (after_seq, mut visible_pos) = match after_cursor {
            Some(cur) if !cur.trim().is_empty() => {
                let parsed = unseal_bound_cursor(
                    cur.trim(),
                    &ctx.tenant_id,
                    &ctx.actor_id,
                    &ctx.device_id,
                    &scope,
                    &secret,
                )?;
                (parsed.internal_seq, parsed.visible_pos)
            }
            _ => (0u64, 0usize),
        };

        let limit = limit_opt.unwrap_or(DEFAULT_PULL_LIMIT).clamp(1, MAX_PULL_LIMIT);
        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let min_retained = inner
            .event_log
            .min_retained_seq_by_conversation
            .get(&key)
            .copied()
            .unwrap_or(0);

        if after_seq < min_retained {
            let opaque_cursor = seal_bound_cursor(
                &BoundCursorPayload {
                    v: 1,
                    tenant_id: ctx.tenant_id.clone(),
                    actor_id: ctx.actor_id.clone(),
                    device_id: ctx.device_id.clone(),
                    scope,
                    visible_pos,
                    internal_seq: conv.latest_seq,
                },
                &secret,
            )?;
            return Ok(ConversationSyncPullResult {
                conversation_id: conversation_id.to_string(),
                opaque_cursor,
                requires_snapshot: true,
                has_more: false,
                events: Vec::new(),
            });
        }

        let mut visible = Vec::new();
        let mut next_seq = after_seq;
        let mut has_more = false;
        for ev in &inner.event_log.events {
            if ev.tenant_id != ctx.tenant_id || ev.conversation_id != conversation_id {
                continue;
            }
            if ev.conversation_seq <= after_seq {
                continue;
            }
            if !ev.visibility.can_see(&ctx.actor_id) {
                if visible.len() < limit {
                    next_seq = ev.conversation_seq;
                }
                continue;
            }
            if visible.len() >= limit {
                has_more = true;
                break;
            }
            visible_pos += 1;
            visible.push(self.project_event(ctx, &inner, ev, visible_pos));
            next_seq = ev.conversation_seq;
        }

        let opaque_cursor = seal_bound_cursor(
            &BoundCursorPayload {
                v: 1,
                tenant_id: ctx.tenant_id.clone(),
                actor_id: ctx.actor_id.clone(),
                device_id: ctx.device_id.clone(),
                scope,
                visible_pos,
                internal_seq: next_seq,
            },
            &secret,
        )?;
        Ok(ConversationSyncPullResult {
            conversation_id: conversation_id.to_string(),
            opaque_cursor,
            requires_snapshot: false,
            has_more,
            events: visible,
        })
    }

    pub fn pull_global_events(
        &self,
        ctx: &RequestContext,
        after_cursor: Option<&str>,
        limit_opt: Option<usize>,
    ) -> HubResult<GlobalSyncPullResult> {
        let inner = self.inner.read().unwrap();
        let scope = "global";
        let secret = decode_base64url_tolerant(&inner.security_state.cursor_secret_base64_url)
            .map_err(|_| HubError::internal("Invalid cursor secret"))?;

        let (after_log_seq, mut visible_pos) = match after_cursor {
            Some(cur) if !cur.trim().is_empty() => {
                let parsed = unseal_bound_cursor(
                    cur.trim(),
                    &ctx.tenant_id,
                    &ctx.actor_id,
                    &ctx.device_id,
                    scope,
                    &secret,
                )?;
                (parsed.internal_seq, parsed.visible_pos)
            }
            _ => (0u64, 0usize),
        };

        let limit = limit_opt.unwrap_or(DEFAULT_PULL_LIMIT).clamp(1, MAX_PULL_LIMIT);
        if after_log_seq < inner.event_log.min_retained_log_seq {
            let opaque_cursor = seal_bound_cursor(
                &BoundCursorPayload {
                    v: 1,
                    tenant_id: ctx.tenant_id.clone(),
                    actor_id: ctx.actor_id.clone(),
                    device_id: ctx.device_id.clone(),
                    scope: scope.to_string(),
                    visible_pos,
                    internal_seq: inner.event_log.latest_log_seq,
                },
                &secret,
            )?;
            return Ok(GlobalSyncPullResult {
                opaque_cursor,
                requires_snapshot: true,
                has_more: false,
                events: Vec::new(),
            });
        }

        let member_convs: HashSet<String> = inner
            .event_log
            .conversations
            .iter()
            .filter(|c| {
                c.tenant_id == ctx.tenant_id
                    && Self::require_active_participant(
                        &inner,
                        &ctx.tenant_id,
                        &c.conversation_id,
                        &ctx.actor_id,
                        &ctx.account_id,
                    )
                    .is_ok()
            })
            .map(|c| c.conversation_id.clone())
            .collect();

        let mut visible = Vec::new();
        let mut next_log_seq = after_log_seq;
        let mut has_more = false;
        for ev in &inner.event_log.events {
            if ev.log_seq <= after_log_seq {
                continue;
            }
            let in_scope = ev.tenant_id == ctx.tenant_id
                && (ev.conversation_id == "__hub__" || member_convs.contains(&ev.conversation_id));
            if !in_scope || !ev.visibility.can_see(&ctx.actor_id) {
                if visible.len() < limit {
                    next_log_seq = ev.log_seq;
                }
                continue;
            }
            if visible.len() >= limit {
                has_more = true;
                break;
            }
            visible_pos += 1;
            visible.push(self.project_event(ctx, &inner, ev, visible_pos));
            next_log_seq = ev.log_seq;
        }

        let opaque_cursor = seal_bound_cursor(
            &BoundCursorPayload {
                v: 1,
                tenant_id: ctx.tenant_id.clone(),
                actor_id: ctx.actor_id.clone(),
                device_id: ctx.device_id.clone(),
                scope: scope.to_string(),
                visible_pos,
                internal_seq: next_log_seq,
            },
            &secret,
        )?;
        Ok(GlobalSyncPullResult {
            opaque_cursor,
            requires_snapshot: false,
            has_more,
            events: visible,
        })
    }

    pub fn ack_cursor(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        last_acked_seq: u64,
        last_read_seq: Option<u64>,
    ) -> HubResult<DeviceCursorState> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;

        let read_seq = last_read_seq.unwrap_or(last_acked_seq).min(last_acked_seq);
        let state = if let Some(existing) = inner.event_log.cursors.iter_mut().find(|c| {
            c.tenant_id == ctx.tenant_id
                && c.device_id == ctx.device_id
                && c.participant_id == ctx.actor_id
                && c.conversation_id == conversation_id
        }) {
            existing.last_acked_seq = existing.last_acked_seq.max(last_acked_seq);
            existing.last_read_seq = existing.last_read_seq.max(read_seq);
            existing.updated_at_ms = now;
            existing.clone()
        } else {
            let s = DeviceCursorState {
                tenant_id: ctx.tenant_id.clone(),
                device_id: ctx.device_id.clone(),
                participant_id: ctx.actor_id.clone(),
                conversation_id: conversation_id.to_string(),
                last_acked_seq,
                last_read_seq: read_seq,
                updated_at_ms: now,
            };
            inner.event_log.cursors.push(s.clone());
            s
        };
        self.persist_event_log(&inner)?;
        Ok(state)
    }

    pub fn upload_attachment(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        raw_name: &str,
        declared_mime: &str,
        data_base64: &str,
        width: Option<u32>,
        height: Option<u32>,
        origin: Option<WorkspaceOriginMetadata>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(HubAttachmentSummary, bool)> {
        let now = now_ms();
        let norm_declared = declared_mime
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !is_allowed_attachment_mime(&norm_declared) {
            return Err(HubError::new(
                "UNSUPPORTED_MEDIA_TYPE",
                format!("Unsupported attachment MIME type: {}", norm_declared),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ));
        }

        let clean_b64: String = data_base64
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect();
        if clean_b64.is_empty() {
            return Err(HubError::new(
                "EMPTY_ATTACHMENT",
                "Attachment data cannot be empty",
                StatusCode::BAD_REQUEST,
            ));
        }
        // Pre-check decoded upper bound before full allocation (memory guardrail for 256M)
        let max_b64_len = (self.config.max_attachment_bytes / 3 + 2) * 4;
        if clean_b64.len() > max_b64_len {
            return Err(HubError::new(
                "ATTACHMENT_TOO_LARGE",
                format!(
                    "Attachment exceeds max size ({} bytes)",
                    self.config.max_attachment_bytes
                ),
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }
        let decoded_bytes = BASE64_STD.decode(clean_b64.as_bytes()).map_err(|_| {
            HubError::invalid_input("Attachment dataBase64 is not valid base64")
        })?;
        if decoded_bytes.is_empty() {
            return Err(HubError::new(
                "EMPTY_ATTACHMENT",
                "Attachment data cannot be empty",
                StatusCode::BAD_REQUEST,
            ));
        }
        if decoded_bytes.len() > self.config.max_attachment_bytes {
            return Err(HubError::new(
                "ATTACHMENT_TOO_LARGE",
                format!(
                    "Attachment exceeds max size ({} bytes)",
                    self.config.max_attachment_bytes
                ),
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }

        let sniffed_mime = verify_attachment_magic_and_mime(&norm_declared, &decoded_bytes)?;
        let safe_name = sanitize_attachment_filename(raw_name, &sniffed_mime);
        assert_no_secrets(&safe_name, None)?;
        if sniffed_mime.starts_with("text/") || sniffed_mime == "application/json" {
            let text_body = std::str::from_utf8(&decoded_bytes).map_err(|_| {
                HubError::new(
                    "MIME_MISMATCH",
                    "Text attachment must be valid UTF-8",
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                )
            })?;
            if let Err(err) = assert_no_secrets(text_body, None) {
                let mut inner = self.inner.write().unwrap();
                Self::push_audit(
                    &mut inner,
                    "secret.blocked",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(conversation_id),
                    Some("attachment"),
                    None,
                    Some("SECRET_REJECTED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(err);
            }
        }

        let sha256 = sha256_bytes_hex(&decoded_bytes);
        let mut inner = self.inner.write().unwrap();

        let caller = {
            let (_, participant) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            if participant.role == "observer" {
                return Err(HubError::forbidden(
                    "Observer participants cannot upload attachments",
                ));
            }
            if participant.muted == Some(true) {
                return Err(HubError::forbidden(
                    "Muted participants cannot upload attachments",
                ));
            }
            participant.clone()
        };
        let _ = caller;

        // Validate optional origin metadata (fail-closed)
        let validated_origin = if let Some(orig) = origin {
            Some(self.validate_workspace_origin_locked(&inner, ctx, conversation_id, orig, now)?)
        } else {
            Some(WorkspaceOriginMetadata {
                source_kind: "client_upload".to_string(),
                hub_id: Some(self.config.hub_id.clone()),
                node_id: None,
                node_display_name: None,
                workspace_id: None,
                workspace_label: None,
                conversation_id: Some(conversation_id.to_string()),
                access_mode: "read_only".to_string(),
                relative_path: None,
                trust_boundary: "client_ephemeral".to_string(),
            })
        };

        let ledger_key = match idempotency_key {
            Some(k) => {
                if !is_valid_idempotency_key(k) {
                    return Err(HubError::invalid_input("Invalid idempotencyKey format"));
                }
                Some(format!(
                    "uploadAttachment:{}:{}:{}:{}:{}",
                    ctx.tenant_id, ctx.actor_id, ctx.device_id, conversation_id, k
                ))
            }
            None => None,
        };
        let payload_hash = sha256_hex(
            &json!({
                "tenantId": ctx.tenant_id,
                "conversationId": conversation_id,
                "name": safe_name,
                "mimeType": sniffed_mime,
                "sha256": sha256
            })
            .to_string(),
        );
        if let Some(cached) =
            Self::lookup_idempotency(&inner, ledger_key.as_deref(), &payload_hash, now)?
        {
            if let Ok(summary) = serde_json::from_value::<HubAttachmentSummary>(cached) {
                return Ok((summary, true));
            }
        }

        // Prune expired staged attachments (> 24h TTL) & enforce per-account staged quota
        let mut expired_ids: Vec<String> = Vec::new();
        for att in &mut inner.event_log.attachments {
            if att.status.as_deref() == Some("staged")
                && now.saturating_sub(att.created_at_ms) > STAGED_ATTACHMENT_TTL_MS
            {
                att.status = Some("shredded".to_string());
                expired_ids.push(att.attachment_id.clone());
            }
        }
        for id in expired_ids {
            let _ = self.storage.delete_attachment_blob(&id);
        }

        let (staged_count, staged_bytes): (usize, usize) = inner
            .event_log
            .attachments
            .iter()
            .filter(|a| {
                a.tenant_id == ctx.tenant_id
                    && a.account_id == ctx.account_id
                    && a.status.as_deref() == Some("staged")
            })
            .fold((0usize, 0usize), |(c, b), a| (c + 1, b.saturating_add(a.size_bytes)));
        if staged_count >= self.config.max_staged_attachments_per_account
            || staged_bytes.saturating_add(decoded_bytes.len())
                > self.config.max_staged_bytes_per_account
        {
            return Err(HubError::new(
                "STAGED_QUOTA_EXCEEDED",
                "Too many pending staged attachments for this account; send or remove draft attachments first",
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }

        let attachment_id = format!("att_{}", random_hex(12));
        let aad = build_attachment_aad(&ctx.tenant_id, conversation_id, &attachment_id);
        self.storage
            .put_attachment_blob(&attachment_id, &aad, &decoded_bytes)?;

        let rec = HubAttachmentRecord {
            attachment_id: attachment_id.clone(),
            tenant_id: ctx.tenant_id.clone(),
            account_id: ctx.account_id.clone(),
            conversation_id: conversation_id.to_string(),
            parent_message_id: String::new(),
            name: safe_name,
            mime_type: sniffed_mime.clone(),
            sniffed_mime_type: Some(sniffed_mime),
            size_bytes: decoded_bytes.len(),
            content_slot_id: format!("blob:{}", attachment_id),
            sha256: Some(sha256),
            width,
            height,
            status: Some("staged".to_string()),
            origin: validated_origin,
            artifact_id: None,
            produced_by_route_key: None,
            collab_run_id: None,
            collab_thread_id: None,
            created_at_ms: now,
            created_by: ctx.actor_id.clone(),
        };
        let summary = HubAttachmentSummary::from(&rec);
        inner.event_log.attachments.push(rec);

        Self::push_audit(
            &mut inner,
            "attachment.uploaded",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(conversation_id),
            Some("attachment"),
            Some(&attachment_id),
            Some("OK"),
        );
        Self::record_idempotency(
            &mut inner,
            ledger_key,
            payload_hash,
            attachment_id.clone(),
            serde_json::to_value(&summary).unwrap_or(Value::Null),
            now,
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok((summary, false))
    }

    pub fn fetch_attachment(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        attachment_id: &str,
    ) -> HubResult<HubAttachmentView> {
        let (rec, raw_bytes_or_legacy) =
            self.authorize_and_read_attachment(ctx, conversation_id, attachment_id)?;
        let data = match raw_bytes_or_legacy {
            AttachmentReadData::Bytes(bytes) => BASE64_STD.encode(&bytes),
            AttachmentReadData::LegacySlotString(s) => s,
        };
        Ok(HubAttachmentView {
            attachment_id: rec.attachment_id,
            tenant_id: rec.tenant_id,
            account_id: rec.account_id,
            conversation_id: rec.conversation_id,
            parent_message_id: rec.parent_message_id,
            name: rec.name,
            mime_type: rec.mime_type,
            sniffed_mime_type: rec.sniffed_mime_type,
            size_bytes: rec.size_bytes,
            sha256: rec.sha256,
            width: rec.width,
            height: rec.height,
            status: rec.status,
            origin: rec.origin,
            data,
            created_at_ms: rec.created_at_ms,
            created_by: rec.created_by,
        })
    }

    pub fn fetch_attachment_binary(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        attachment_id: &str,
    ) -> HubResult<(HubAttachmentSummary, Vec<u8>)> {
        let (rec, raw_bytes_or_legacy) =
            self.authorize_and_read_attachment(ctx, conversation_id, attachment_id)?;
        let bytes = match raw_bytes_or_legacy {
            AttachmentReadData::Bytes(b) => b,
            AttachmentReadData::LegacySlotString(s) => BASE64_STD
                .decode(s.trim())
                .unwrap_or_else(|_| s.into_bytes()),
        };
        Ok((HubAttachmentSummary::from(&rec), bytes))
    }

    pub fn resolve_attachments_for_connector_run(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        explicit_attachment_ids: Option<&[String]>,
        trigger_message_id: Option<&str>,
    ) -> HubResult<Vec<ConnectorAttachmentInput>> {
        let mut target_ids: Vec<String> = Vec::new();
        if let Some(ids) = explicit_attachment_ids {
            if ids.len() > self.config.max_attachments_per_message {
                return Err(HubError::new(
                    "TOO_MANY_ATTACHMENTS",
                    format!(
                        "A single run supports at most {} attachments",
                        self.config.max_attachments_per_message
                    ),
                    StatusCode::BAD_REQUEST,
                ));
            }
            for raw in ids {
                let id = raw.trim().to_string();
                validate_attachment_id(&id)?;
                if !target_ids.contains(&id) {
                    target_ids.push(id);
                }
            }
        } else if let Some(msg_id) = trigger_message_id {
            let inner = self.inner.read().unwrap();
            let key = conv_composite_key(&ctx.tenant_id, conversation_id);
            if let Some(msg) = inner
                .event_log
                .messages_by_conversation
                .get(&key)
                .and_then(|list| list.iter().find(|m| m.message_id == msg_id && m.status == "active"))
            {
                for att in &msg.attachments {
                    if !target_ids.contains(&att.attachment_id) {
                        target_ids.push(att.attachment_id.clone());
                    }
                }
            }
        }

        let mut out = Vec::with_capacity(target_ids.len());
        for att_id in target_ids {
            let (rec, data) = self.authorize_and_read_attachment(ctx, conversation_id, &att_id)?;
            let (bytes, b64) = match data {
                AttachmentReadData::Bytes(b) => {
                    let encoded = BASE64_STD.encode(&b);
                    (b, encoded)
                }
                AttachmentReadData::LegacySlotString(s) => {
                    let b = BASE64_STD.decode(s.trim()).unwrap_or_else(|_| s.as_bytes().to_vec());
                    (b, s)
                }
            };
            if let Some(ref expected_sha) = rec.sha256 {
                if sha256_bytes_hex(&bytes) != *expected_sha {
                    return Err(HubError::internal("Attachment integrity digest mismatch"));
                }
            }
            let mime = rec
                .sniffed_mime_type
                .clone()
                .unwrap_or_else(|| rec.mime_type.clone());
            out.push(ConnectorAttachmentInput {
                attachment_id: rec.attachment_id,
                name: rec.name,
                mime_type: mime,
                data_base64: b64,
                size_bytes: bytes.len(),
            });
        }
        Ok(out)
    }

    fn authorize_and_read_attachment(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        attachment_id: &str,
    ) -> HubResult<(HubAttachmentRecord, AttachmentReadData)> {
        // Layer 1: strict attachment_id format check (blocks path traversal before any lookup)
        // Allow legacy non-att_ IDs ONLY if they contain strictly safe entity chars and exist in legacy content_slots.
        let strict_new = crate::storage::is_valid_attachment_id(attachment_id);
        if !strict_new {
            if attachment_id.contains('/')
                || attachment_id.contains('\\')
                || attachment_id.contains("..")
                || attachment_id.contains('\0')
                || !is_valid_entity_id(attachment_id)
            {
                return Err(HubError::new(
                    "INVALID_ATTACHMENT_ID",
                    "Invalid attachmentId format",
                    StatusCode::BAD_REQUEST,
                ));
            }
        }

        let mut inner = self.inner.write().unwrap();

        // Layer 2: active participant + tenant/account boundary
        if let Err(err) = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        ) {
            Self::push_audit(
                &mut inner,
                "attachment.denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("attachment"),
                Some(attachment_id),
                Some("ATTACHMENT_UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(err);
        }

        let att_opt = inner
            .event_log
            .attachments
            .iter()
            .find(|a| {
                a.tenant_id == ctx.tenant_id
                    && a.conversation_id == conversation_id
                    && a.attachment_id == attachment_id
            })
            .cloned();
        let Some(att) = att_opt else {
            Self::push_audit(
                &mut inner,
                "attachment.denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("attachment"),
                Some(attachment_id),
                Some("ATTACHMENT_UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::not_found("Attachment not found"));
        };

        // Account isolation check
        if att.account_id != ctx.account_id
            && !Self::can_accounts_collaborate_locked(
                &inner,
                &ctx.tenant_id,
                &ctx.account_id,
                &att.account_id,
            )
        {
            Self::push_audit(
                &mut inner,
                "attachment.denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("attachment"),
                Some(attachment_id),
                Some("ACCOUNT_ISOLATED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "ATTACHMENT_UNAUTHORIZED",
                "Cross-account attachment access denied",
                StatusCode::FORBIDDEN,
            ));
        }

        // Layer 3: status + staged ownership + parent message visibility & deletion check
        let status = att.status.as_deref().unwrap_or("bound");
        if status == "shredded" {
            return Err(HubError::not_found("Attachment content was shredded"));
        }
        if status == "staged" {
            if att.created_by != ctx.actor_id {
                Self::push_audit(
                    &mut inner,
                    "attachment.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(conversation_id),
                    Some("attachment"),
                    Some(attachment_id),
                    Some("ATTACHMENT_UNAUTHORIZED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "ATTACHMENT_UNAUTHORIZED",
                    "Staged attachment is private to its uploader",
                    StatusCode::FORBIDDEN,
                ));
            }
        } else if !att.parent_message_id.is_empty() {
            let key = conv_composite_key(&ctx.tenant_id, conversation_id);
            if let Some(parent_msg) = inner
                .event_log
                .messages_by_conversation
                .get(&key)
                .and_then(|list| list.iter().find(|m| m.message_id == att.parent_message_id))
            {
                if parent_msg.status == "deleted" {
                    return Err(HubError::not_found("Attachment content was shredded"));
                }
                if !parent_msg.visibility.can_see(&ctx.actor_id) {
                    Self::push_audit(
                        &mut inner,
                        "attachment.denied",
                        "deny",
                        Some(&ctx.tenant_id),
                        Some(&ctx.actor_id),
                        Some(&ctx.device_id),
                        Some(conversation_id),
                        Some("attachment"),
                        Some(attachment_id),
                        Some("ATTACHMENT_UNAUTHORIZED"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(HubError::new(
                        "ATTACHMENT_UNAUTHORIZED",
                        "Attachment belongs to a restricted message invisible to this actor",
                        StatusCode::FORBIDDEN,
                    ));
                }
            }
        }

        // Layer 4: read encrypted blob (with AAD) or read-only fallback to legacy content_slots
        let read_data = if att.content_slot_id.starts_with("blob:") {
            let aad = build_attachment_aad(&att.tenant_id, &att.conversation_id, &att.attachment_id);
            let bytes = self
                .storage
                .get_attachment_blob(&att.attachment_id, &aad)?
                .ok_or_else(|| HubError::not_found("Attachment content was shredded"))?;
            AttachmentReadData::Bytes(bytes)
        } else if let Some(legacy) = inner.content_slots.slots.get(&att.content_slot_id).cloned() {
            AttachmentReadData::LegacySlotString(legacy)
        } else {
            return Err(HubError::not_found("Attachment content was shredded"));
        };

        Ok((att, read_data))
    }

    pub fn register_active_run(
        &self,
        request_id: String,
        ctx: &RequestContext,
        conversation_id: &str,
        connector_id: &str,
        cancel_tx: watch::Sender<bool>,
        abort_handle: tokio::task::AbortHandle,
    ) {
        self.register_active_run_with_meta(
            request_id,
            ctx,
            conversation_id,
            connector_id,
            None,
            None,
            Arc::new(AtomicU8::new(connector_dedup::ABORT_REASON_NONE)),
            cancel_tx,
            abort_handle,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_active_run_with_meta(
        &self,
        request_id: String,
        ctx: &RequestContext,
        conversation_id: &str,
        connector_id: &str,
        source_message_id: Option<String>,
        caller_route_key: Option<String>,
        abort_reason: Arc<AtomicU8>,
        cancel_tx: watch::Sender<bool>,
        abort_handle: tokio::task::AbortHandle,
    ) {
        let inner = self.inner.read().unwrap();
        if Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false).is_err()
        {
            cancel_tx.send_replace(true);
            abort_handle.abort();
            return;
        }
        self.active_runs.write().unwrap().insert(
            request_id,
            ActiveRunEntry {
                tenant_id: ctx.tenant_id.clone(),
                account_id: ctx.account_id.clone(),
                actor_id: ctx.actor_id.clone(),
                device_id: ctx.device_id.clone(),
                connector_id: connector_id.to_string(),
                conversation_id: conversation_id.to_string(),
                source_message_id,
                caller_route_key,
                abort_reason,
                cancel_tx,
                abort_handle,
            },
        );
    }

    pub fn unregister_active_run(&self, request_id: &str) {
        self.active_runs.write().unwrap().remove(request_id);
    }

    pub fn abort_runs_for_connector(&self, tenant_id: &str, connector_id: &str) -> usize {
        let mut guard = self.active_runs.write().unwrap();
        let to_abort: Vec<String> = guard
            .iter()
            .filter(|(_, e)| e.tenant_id == tenant_id && e.connector_id == connector_id)
            .map(|(k, _)| k.clone())
            .collect();
        let count = to_abort.len();
        for rid in to_abort {
            if let Some(entry) = guard.remove(&rid) {
                entry
                    .abort_reason
                    .store(connector_dedup::ABORT_REASON_REVOKED, Ordering::SeqCst);
                let _ = entry.cancel_tx.send(true);
                entry.abort_handle.abort();
            }
        }
        count
    }

    pub fn abort_runs_for_device(&self, tenant_id: &str, device_id: &str) -> usize {
        let mut guard = self.active_runs.write().unwrap();
        let to_abort: Vec<String> = guard
            .iter()
            .filter(|(_, e)| e.tenant_id == tenant_id && e.device_id == device_id)
            .map(|(k, _)| k.clone())
            .collect();
        let count = to_abort.len();
        for rid in to_abort {
            if let Some(entry) = guard.remove(&rid) {
                entry
                    .abort_reason
                    .store(connector_dedup::ABORT_REASON_REVOKED, Ordering::SeqCst);
                let _ = entry.cancel_tx.send(true);
                entry.abort_handle.abort();
            }
        }
        count
    }

    pub fn abort_runs_for_participant(
        &self,
        tenant_id: &str,
        conversation_id: &str,
        participant_id: &str,
    ) -> usize {
        let mut guard = self.active_runs.write().unwrap();
        let to_abort: Vec<String> = guard
            .iter()
            .filter(|(_, e)| {
                e.tenant_id == tenant_id
                    && e.conversation_id == conversation_id
                    && (e.actor_id == participant_id
                        || e.caller_route_key.as_deref() == Some(participant_id))
            })
            .map(|(k, _)| k.clone())
            .collect();
        let count = to_abort.len();
        for rid in to_abort {
            if let Some(entry) = guard.remove(&rid) {
                entry
                    .abort_reason
                    .store(connector_dedup::ABORT_REASON_REVOKED, Ordering::SeqCst);
                let _ = entry.cancel_tx.send(true);
                entry.abort_handle.abort();
            }
        }
        count
    }

    /// P0-RS-1: Authorizes connector execution strictly against tenant/account isolation,
    /// shared-workspace collaboration policy, DIRECTORY/DELEGATE deny lists, bot enabled/delegatable
    /// flags, and active conversation membership/grant before unsealing the connector secret.
    pub fn authorize_and_open_connector_for_run(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        provider_id: &str,
        requested_account_id: &str,
        bot_id: &str,
        conn_id_opt: Option<&str>,
    ) -> HubResult<(
        CloudConnectorPublicView,
        CloudConnectorNonSecretConfig,
        CloudConnectorSecretPayload,
        Vec<String>,
        u64,
    )> {
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (conv_participants, _conv_kind) = {
            let (conv, _) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            (conv.participants.clone(), conv.kind.clone())
        };

        // Resolve target connector record metadata FIRST so cross-account attempts by connectorId
        // or (accountId, botId) are uniformly governed and audited.
        let (resolved_cid, target_route) = if let Some(cid) = conn_id_opt {
            let Some(rec_view) = inner.vault.inspect(&ctx.tenant_id, cid) else {
                return Err(HubError::not_found("Connector not found"));
            };
            let route = BotRouteTuple {
                hub_id: rec_view.hub_id.clone(),
                provider_id: rec_view.provider_id.clone(),
                account_id: rec_view.account_id.clone(),
                bot_id: rec_view.bot_id.clone(),
            };
            (cid.to_string(), route)
        } else {
            let route = BotRouteTuple {
                hub_id: self.config.hub_id.clone(),
                provider_id: provider_id.to_string(),
                account_id: requested_account_id.to_string(),
                bot_id: bot_id.to_string(),
            };
            if let Some(active) = inner.vault.find_active_by_route(&ctx.tenant_id, &route) {
                (active.connector_id, route)
            } else if requested_account_id != ctx.account_id {
                // Fail-closed with 403 + deny audit on unauthorized cross-account probe (never leak existence)
                Self::push_audit(
                    &mut inner,
                    "acl.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(conversation_id),
                    Some("tool"),
                    Some(&route.route_key()),
                    Some("FORBIDDEN"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::forbidden(
                    "Cross-account connector execution denied by isolation policy",
                ));
            } else {
                return Err(HubError::not_found(
                    "No active Hub cloud connector enrolled",
                ));
            }
        };

        let is_cross =
            target_route.account_id != ctx.account_id || requested_account_id != ctx.account_id;
        if is_cross {
            let target_acc = target_route.account_id.as_str();
            let target_key = target_route.route_key();
            let can_collab = Self::can_accounts_collaborate_locked(
                &inner,
                &ctx.tenant_id,
                &ctx.account_id,
                target_acc,
            );
            let caller_denies = Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id)
                .map(|p| {
                    p.denied
                        .iter()
                        .any(|d| d == "DIRECTORY" || d == "DELEGATE")
                })
                .unwrap_or(false);
            let target_denies = Self::find_account_policy(&inner, &ctx.tenant_id, target_acc)
                .map(|p| {
                    p.denied
                        .iter()
                        .any(|d| d == "DIRECTORY" || d == "DELEGATE")
                })
                .unwrap_or(false);
            let bot_ok = inner
                .event_log
                .bots
                .iter()
                .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == target_key)
                .map(|b| b.enabled && b.accepts_delegation)
                .unwrap_or(false);
            let is_conv_participant = conv_participants.iter().any(|p| {
                p.left_at_ms.is_none()
                    && (p.participant_id == target_key
                        || p.route.as_ref().is_some_and(|r| *r == target_route))
            });
            let now = now_ms();
            let has_active_grant = inner.event_log.workspace_grants.iter().any(|g| {
                g.tenant_id.as_deref() == Some(ctx.tenant_id.as_str())
                    && g.revoked_at_ms.is_none()
                    && g.expires_at_ms > now
                    && g.source.account_id == ctx.account_id
                    && g.target == target_route
                    && g.actions.iter().any(|a| a == "DELEGATE")
            });
            let has_active_delegation = inner.event_log.delegations.iter().any(|d| {
                d.tenant_id == ctx.tenant_id
                    && d.revoked_at_ms.is_none()
                    && d.caller_account_id == ctx.account_id
                    && d.target_route == target_route
                    && (d.source_conversation_id == conversation_id
                        || d.delegation_conversation_id == conversation_id)
            });

            if !can_collab
                || caller_denies
                || target_denies
                || !bot_ok
                || (!is_conv_participant && !has_active_grant && !has_active_delegation)
            {
                Self::push_audit(
                    &mut inner,
                    "acl.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(conversation_id),
                    Some("tool"),
                    Some(&target_key),
                    Some("FORBIDDEN"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::forbidden(
                    "Cross-account connector execution denied by isolation/collaboration policy",
                ));
            }
        }

        let res = inner.vault.open_secret_for_execution(
            &ctx.tenant_id,
            &resolved_cid,
            Some(&ctx.actor_id),
            Some(&ctx.account_id),
            is_cross,
            if is_cross {
                Some(&target_route.account_id)
            } else {
                None
            },
        );
        match res {
            Ok((view, cfg, secret, sensitive)) => {
                let cfg_seq = inner.event_log.config_seq;
                Ok((view, cfg, secret, sensitive, cfg_seq))
            }
            Err(e) => {
                if e.status == StatusCode::FORBIDDEN {
                    Self::push_audit(
                        &mut inner,
                        "acl.denied",
                        "deny",
                        Some(&ctx.tenant_id),
                        Some(&ctx.actor_id),
                        Some(&ctx.device_id),
                        Some(conversation_id),
                        Some("tool"),
                        Some(&resolved_cid),
                        Some("FORBIDDEN"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                }
                Err(e)
            }
        }
    }

    /// P1-3: Re-validates before writing back an assistant reply (or starting a second-hop loopback)
    /// that the device, conversation membership, and connector have not been revoked in flight.
    pub fn verify_run_writeback_authorized(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        connector_id: &str,
    ) -> HubResult<()> {
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        let Some(rec) = inner.vault.inspect(&ctx.tenant_id, connector_id) else {
            return Err(HubError::new(
                "REVOKED",
                "Connector no longer exists",
                StatusCode::FORBIDDEN,
            ));
        };
        if rec.revoked || !rec.has_credential {
            return Err(HubError::new(
                "REVOKED",
                "Connector was revoked while request was in flight",
                StatusCode::FORBIDDEN,
            ));
        }
        Ok(())
    }

    pub fn cancel_active_run(
        &self,
        ctx: &RequestContext,
        request_id: &str,
    ) -> HubResult<(bool, bool)> {
        let resolved_request_id = self.resolve_connector_run_request_alias(request_id);
        let entry = {
            let guard = self.active_runs.read().unwrap();
            let Some(e) = guard.get(&resolved_request_id) else {
                return Ok((false, true));
            };
            if e.tenant_id != ctx.tenant_id || e.account_id != ctx.account_id {
                return Err(HubError::forbidden(
                    "Cannot cancel a connector run owned by another account",
                ));
            }
            if e.actor_id != ctx.actor_id {
                let inner = self.inner.read().unwrap();
                let (_, caller) = Self::require_active_participant(
                    &inner,
                    &ctx.tenant_id,
                    &e.conversation_id,
                    &ctx.actor_id,
                    &ctx.account_id,
                )?;
                if caller.role != "owner" && caller.role != "admin" {
                    return Err(HubError::forbidden(
                        "Only the initiator or owner/admin may cancel this run",
                    ));
                }
            }
            true
        };
        let _ = entry;
        if let Some(removed) = self
            .active_runs
            .write()
            .unwrap()
            .remove(&resolved_request_id)
        {
            removed
                .abort_reason
                .store(connector_dedup::ABORT_REASON_CANCELLED, Ordering::SeqCst);
            let _ = removed.cancel_tx.send(true);
            removed.abort_handle.abort();
            // Also cancel any active FriendCollabRun associated with this connector run so
            // Active Runs drains cleanly to 0 when cancelled mid-collaboration.
            if let (Some(src_mid), Some(caller_rk)) = (
                removed.source_message_id.as_deref(),
                removed.caller_route_key.as_deref(),
            ) {
                let active_collab_ids: Vec<String> = {
                    let inner = self.inner.read().unwrap();
                    inner
                        .event_log
                        .collab_runs
                        .iter()
                        .filter(|r| {
                            r.tenant_id == removed.tenant_id
                                && r.source_conversation_id == removed.conversation_id
                                && r.source_message_id == src_mid
                                && r.caller_route_key == caller_rk
                                && r.initiated_by_actor_id == removed.actor_id
                                && r.state.is_active()
                        })
                        .map(|r| r.run_id.clone())
                        .collect()
                };
                for collab_rid in active_collab_ids {
                    let _ = self.cancel_collab_run(
                        ctx,
                        &collab_rid,
                        Some("connector_run_cancelled"),
                    );
                }
            }
            return Ok((true, false));
        }
        Ok((false, true))
    }

    pub fn authorize_resource_access(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        resource_kind: &str,
        resource_id: &str,
        agent_id: Option<&str>,
    ) -> HubResult<ResourcePermissionGrant> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        let grant = inner
            .security_state
            .resource_grants
            .iter()
            .find(|g| {
                g.tenant_id == ctx.tenant_id
                    && g.conversation_id == conversation_id
                    && g.resource_kind == resource_kind
                    && g.resource_id == resource_id
                    && g.participant_id == ctx.actor_id
                    && g.revoked_at_ms.is_none()
                    && g.expires_at_ms.is_none_or(|exp| exp > now)
                    && g.agent_id
                        .as_deref()
                        .is_none_or(|a| Some(a) == agent_id)
            })
            .cloned();
        let Some(g) = grant else {
            Self::push_audit(
                &mut inner,
                if resource_kind == "tool" {
                    "tool.denied"
                } else {
                    "attachment.denied"
                },
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some(resource_kind),
                Some(resource_id),
                Some("FORBIDDEN"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::forbidden("Resource access not authorized"));
        };
        Self::push_audit(
            &mut inner,
            if resource_kind == "tool" {
                "tool.authorized"
            } else {
                "attachment.authorized"
            },
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(conversation_id),
            Some(resource_kind),
            Some(resource_id),
            Some("OK"),
        );
        self.persist_security_state(&mut inner)?;
        Ok(g)
    }

    // -----------------------------------------------------------------------
    // Multi-Account Collaboration Policy, Directory, Nodes & Delegations
    // -----------------------------------------------------------------------

    pub(crate) fn find_account_policy<'a>(
        inner: &'a HubInner,
        tenant_id: &str,
        account_id: &str,
    ) -> Option<&'a HubAccountCollaborationPolicy> {
        inner
            .event_log
            .account_policies
            .iter()
            .find(|p| p.tenant_id == tenant_id && p.account_id == account_id)
    }

    pub(crate) fn can_accounts_collaborate_locked(
        inner: &HubInner,
        tenant_id: &str,
        acc_a: &str,
        acc_b: &str,
    ) -> bool {
        if acc_a == acc_b {
            return true;
        }
        let (Some(pa), Some(pb)) = (
            Self::find_account_policy(inner, tenant_id, acc_a),
            Self::find_account_policy(inner, tenant_id, acc_b),
        ) else {
            return false;
        };
        if pa.collaboration_mode != "shared_workspace"
            || pb.collaboration_mode != "shared_workspace"
        {
            return false;
        }
        let Some(ws_id) = pa.workspace_id.as_deref() else {
            return false;
        };
        if pb.workspace_id.as_deref() != Some(ws_id) {
            return false;
        }
        Self::is_active_workspace_member_locked(inner, tenant_id, ws_id, acc_a)
            && Self::is_active_workspace_member_locked(inner, tenant_id, ws_id, acc_b)
    }

    pub fn get_account_collaboration_policy(
        &self,
        ctx: &RequestContext,
        target_account_id: Option<&str>,
    ) -> HubResult<Option<HubAccountCollaborationPolicy>> {
        let target = target_account_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&ctx.account_id);
        if target != ctx.account_id {
            return Err(HubError::forbidden(
                "Cannot read another account collaboration policy directly",
            ));
        }
        let inner = self.inner.read().unwrap();
        Ok(Self::find_account_policy(&inner, &ctx.tenant_id, target).cloned())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_account_collaboration_policy(
        &self,
        ctx: &RequestContext,
        target_account_id: Option<&str>,
        account_alias: Option<&str>,
        provider_id: Option<&str>,
        mode_raw: &str,
        workspace_id_opt: Option<&str>,
        denied_opt: Option<Vec<String>>,
    ) -> HubResult<(HubAccountCollaborationPolicy, AccountCollaborationImpact, bool)> {
        let target = target_account_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&ctx.account_id);
        if target != ctx.account_id {
            return Err(HubError::forbidden(
                "Cannot update another account collaboration policy",
            ));
        }

        let norm_mode = match mode_raw.trim() {
            "shared_workspace" => "shared_workspace",
            "isolated_account" | "isolated" => "isolated_account",
            other => {
                return Err(HubError::invalid_input(format!(
                    "Invalid workspaceMode/collaborationMode: {}",
                    other
                )))
            }
        };

        let workspace_id = if norm_mode == "shared_workspace" {
            let ws = workspace_id_opt
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    HubError::invalid_input("workspaceId is required for shared_workspace mode")
                })?;
            // P0 Security Gate (RHEA-760 / RHEA-763): NEVER allow joining or switching into
            // an arbitrary workspaceId unless the caller is an authorized active member!
            let is_member = {
                let mut inner = self.inner.write().unwrap();
                let ok = Self::is_active_workspace_member_locked(
                    &inner,
                    &ctx.tenant_id,
                    ws,
                    target,
                );
                if !ok {
                    Self::push_audit(
                        &mut inner,
                        "acl.denied",
                        "deny",
                        Some(&ctx.tenant_id),
                        Some(&ctx.actor_id),
                        Some(&ctx.device_id),
                        None,
                        Some("workspace"),
                        Some(ws),
                        Some("WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                }
                ok
            };
            if !is_member {
                return Err(HubError::new(
                    "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                    "Account is not an authorized active member of this workspace",
                    StatusCode::FORBIDDEN,
                ));
            }
            Some(ws.to_string())
        } else {
            None
        };

        self.transition_account_collaboration_policy_internal(
            &ctx.tenant_id,
            &ctx.actor_id,
            &ctx.device_id,
            target,
            account_alias,
            provider_id,
            norm_mode,
            workspace_id,
            denied_opt,
            Vec::new(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn transition_account_collaboration_policy_internal(
        &self,
        tenant_id: &str,
        actor_id: &str,
        device_id: &str,
        target: &str,
        account_alias: Option<&str>,
        provider_id: Option<&str>,
        norm_mode: &str,
        workspace_id: Option<String>,
        denied_opt: Option<Vec<String>>,
        extra_former_collaborators: Vec<String>,
    ) -> HubResult<(HubAccountCollaborationPolicy, AccountCollaborationImpact, bool)> {
        let mut denied = Vec::new();
        if let Some(list) = denied_opt {
            for item in list {
                if !ALLOWED_WORKSPACE_ACTIONS.contains(&item.as_str()) {
                    return Err(HubError::invalid_input(format!(
                        "Unsupported workspace ContactAction: {}",
                        item
                    )));
                }
                if !denied.contains(&item) {
                    denied.push(item);
                }
            }
        }

        let now = now_ms();
        let next_rev = format!("rev_{}", generate_uuid_v7(now));
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;

        let prev = Self::find_account_policy(&inner, tenant_id, target).cloned();
        let mut former_collaborators: Vec<String> = inner
            .event_log
            .account_policies
            .iter()
            .filter(|p| {
                p.tenant_id == tenant_id
                    && p.account_id != target
                    && Self::can_accounts_collaborate_locked(
                        &inner,
                        tenant_id,
                        target,
                        &p.account_id,
                    )
            })
            .map(|p| p.account_id.clone())
            .collect();
        for extra in extra_former_collaborators {
            if extra != target && !former_collaborators.contains(&extra) {
                former_collaborators.push(extra);
            }
        }
        let target_shared_bot_keys: Vec<String> = inner
            .event_log
            .bots
            .iter()
            .filter(|b| {
                b.tenant_id == tenant_id
                    && b.route.account_id == target
                    && b.enabled
                    && b.visibility_scope.as_deref() != Some("owner_only")
            })
            .map(|b| b.route_key.clone())
            .collect();
        let alias = account_alias
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| prev.as_ref().map(|p| p.account_alias.clone()))
            .unwrap_or_else(|| target.to_string());
        let provider = provider_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| prev.as_ref().map(|p| p.provider_id.clone()))
            .unwrap_or_else(|| "gemini".to_string());

        let policy = HubAccountCollaborationPolicy {
            hub_id: self.config.hub_id.clone(),
            tenant_id: tenant_id.to_string(),
            account_id: target.to_string(),
            account_alias: alias.clone(),
            provider_id: provider,
            collaboration_mode: norm_mode.to_string(),
            workspace_mode: norm_mode.to_string(),
            workspace_id: workspace_id.clone(),
            revision: next_rev.clone(),
            denied,
            updated_at_ms: now,
            updated_by: actor_id.to_string(),
        };

        if let Some(pos) = inner
            .event_log
            .account_policies
            .iter()
            .position(|p| p.tenant_id == tenant_id && p.account_id == target)
        {
            inner.event_log.account_policies[pos] = policy.clone();
        } else {
            inner.event_log.account_policies.push(policy.clone());
        }

        // Propagate mode/workspace/alias to this account's bots (never promote owner_only bots;
        // when isolating or leaving a previous shared workspace, explicitly narrow previously
        // shared bots back to owner_only so entering any new workspace requires fresh opt-in).
        let leaving_prev_ws = prev.as_ref().is_some_and(|p| {
            p.collaboration_mode == "shared_workspace"
                && p.workspace_id.as_deref() != workspace_id.as_deref()
        });
        let workspace_changed =
            prev.as_ref().and_then(|p| p.workspace_id.as_deref()) != workspace_id.as_deref();
        let node_names: HashMap<String, String> = inner
            .event_log
            .execution_nodes
            .iter()
            .filter(|n| n.tenant_id == tenant_id && n.account_id == target)
            .map(|n| (n.node_id.clone(), n.display_name.clone()))
            .collect();
        for bot in &mut inner.event_log.bots {
            if bot.tenant_id == tenant_id && bot.route.account_id == target {
                bot.collaboration_mode = norm_mode.to_string();
                if norm_mode == "isolated_account" || leaving_prev_ws {
                    if bot.visibility_scope.as_deref() == Some("shared_workspace")
                        || leaving_prev_ws
                        || (bot.locality == "desktop_local_node"
                            && bot.visibility_scope.as_deref() != Some("owner_only"))
                    {
                        bot.visibility_scope = Some("owner_only".to_string());
                    }
                    bot.workspace_id = None;
                } else {
                    let is_owner_only = bot.visibility_scope.as_deref() == Some("owner_only");
                    bot.workspace_id = if is_owner_only {
                        None
                    } else {
                        workspace_id.clone()
                    };
                }
                bot.account_alias = alias.clone();
                let ndn = bot
                    .execution_node_id
                    .as_deref()
                    .and_then(|nid| node_names.get(nid))
                    .map(String::as_str);
                bot.node_display_name = ndn.map(String::from);
                bot.disambiguation_label = Self::build_bot_disambiguation_label(
                    &bot.route.hub_id,
                    &bot.provider_id,
                    &bot.route.bot_id,
                    &bot.display_name,
                    &alias,
                    &bot.locality,
                    bot.execution_node_id.as_deref(),
                    ndn,
                );
            }
        }

        let mut revoked_delegations = Vec::new();
        let mut revoked_grants = Vec::new();
        let mut revoked_group_conversation_ids = Vec::new();
        let mut closed_stream_count = 0usize;

        let still_collaborating: HashSet<String> = inner
            .event_log
            .account_policies
            .iter()
            .filter(|p| {
                p.tenant_id == tenant_id
                    && p.account_id != target
                    && Self::can_accounts_collaborate_locked(
                        &inner,
                        tenant_id,
                        target,
                        &p.account_id,
                    )
            })
            .map(|p| p.account_id.clone())
            .collect();

        if norm_mode == "isolated_account" || workspace_changed {
            let revoke_reason = if norm_mode == "isolated_account" {
                "account_isolated"
            } else {
                "workspace_changed"
            };
            let audit_reason = if norm_mode == "isolated_account" {
                "ACCOUNT_ISOLATED"
            } else {
                "WORKSPACE_CHANGED"
            };
            for del in &mut inner.event_log.delegations {
                if del.tenant_id == tenant_id
                    && (del.caller_account_id == target || del.target_route.account_id == target)
                    && del.caller_account_id != del.target_route.account_id
                    && del.status != "revoked"
                {
                    let other_acc = if del.caller_account_id == target {
                        del.target_route.account_id.as_str()
                    } else {
                        del.caller_account_id.as_str()
                    };
                    if !still_collaborating.contains(other_acc) {
                        del.status = "revoked".to_string();
                        del.revoked_at_ms = Some(now);
                        del.revoked_reason = Some(revoke_reason.to_string());
                        revoked_delegations.push(del.delegation_id.clone());
                    }
                }
            }
            for g in &mut inner.event_log.workspace_grants {
                if g.tenant_id.as_deref() == Some(tenant_id)
                    && (g.source.account_id == target || g.target.account_id == target)
                    && g.revoked_at_ms.is_none()
                {
                    let other_no_longer_collab = if g.source.account_id != g.target.account_id {
                        let other_acc = if g.source.account_id == target {
                            g.target.account_id.as_str()
                        } else {
                            g.source.account_id.as_str()
                        };
                        !still_collaborating.contains(other_acc)
                    } else {
                        false
                    };
                    let grant_ws_stale = workspace_id.as_deref() != Some(g.workspace_id.as_str());
                    if norm_mode == "isolated_account" || other_no_longer_collab || grant_ws_stale {
                        g.revoked_at_ms = Some(now);
                        revoked_grants.push(g.grant_id.clone());
                    }
                }
            }

            // P0-RS-3 / RHEA-763: Identify all cross-account group conversations affected by
            // switching to isolated_account or changing workspace, and immediately terminate
            // unauthorized WS streams subscribed to them.
            let mut revoked_group_map: HashMap<String, String> = HashMap::new();
            for conv in &inner.event_log.conversations {
                if conv.tenant_id != tenant_id || conv.kind != "group" {
                    continue;
                }
                let involves_target = conv.account_id == target
                    || conv.participants.iter().any(|p| {
                        p.left_at_ms.is_none()
                            && (p.account_id.as_deref() == Some(target)
                                || p.route.as_ref().is_some_and(|r| r.account_id == target))
                    });
                let has_uncollaborable_other = (conv.account_id != target
                    && !still_collaborating.contains(&conv.account_id))
                    || conv.participants.iter().any(|p| {
                        p.left_at_ms.is_none()
                            && (p.account_id.as_deref().is_some_and(|a| {
                                a != target && !still_collaborating.contains(a)
                            }) || p.route.as_ref().is_some_and(|r| {
                                r.account_id != target
                                    && !still_collaborating.contains(&r.account_id)
                            }))
                    });
                if involves_target && has_uncollaborable_other {
                    revoked_group_conversation_ids.push(conv.conversation_id.clone());
                    revoked_group_map
                        .insert(conv.conversation_id.clone(), conv.account_id.clone());
                }
            }

            let ws_to_close: Vec<(String, String)> = inner
                .ws_sessions
                .values()
                .filter_map(|s| {
                    if s.tenant_id != tenant_id {
                        return None;
                    }
                    for sub_cid in &s.subscribed_conversations {
                        if let Some(conv_owner_acc) = revoked_group_map.get(sub_cid) {
                            if s.account_id != *conv_owner_acc
                                && !Self::can_accounts_collaborate_locked(
                                    &inner,
                                    tenant_id,
                                    &s.account_id,
                                    conv_owner_acc,
                                )
                            {
                                return Some((s.ws_id.clone(), sub_cid.clone()));
                            }
                        }
                    }
                    None
                })
                .collect();

            for (ws_id, conv_id) in ws_to_close {
                if let Some(sess) = inner.ws_sessions.remove(&ws_id) {
                    closed_stream_count += 1;
                    let frame = json!({
                        "type": "session.revoked",
                        "reason": revoke_reason,
                        "code": revoke_reason,
                        "deviceId": sess.device_id,
                        "conversationId": conv_id,
                        "occurredAtMs": now,
                        "terminateStreams": true
                    })
                    .to_string();
                    let _ = sess.tx.send(WsOutgoingSignal::RevokeAndClose {
                        code: 4403,
                        reason: revoke_reason.to_string(),
                        frame_json: frame,
                    });
                    let _ = sess.revoke_tx.send(true);
                    Self::push_audit(
                        &mut inner,
                        "stream.closed",
                        "allow",
                        Some(tenant_id),
                        Some(&sess.owner_id),
                        Some(&sess.device_id),
                        Some(&conv_id),
                        Some("stream"),
                        Some(&ws_id),
                        Some(audit_reason),
                    );
                }
            }
        }

        let impact = AccountCollaborationImpact {
            previous_mode: prev.as_ref().map(|p| p.collaboration_mode.clone()),
            previous_workspace_id: prev.as_ref().and_then(|p| p.workspace_id.clone()),
            previous_revision: prev.as_ref().map(|p| p.revision.clone()),
            next_mode: norm_mode.to_string(),
            next_workspace_id: workspace_id.clone(),
            next_revision: next_rev,
            revoked_group_conversation_ids,
            revoked_delegation_ids: revoked_delegations,
            revoked_grant_ids: revoked_grants,
            closed_stream_count,
            dm_history_migrated: false,
            credentials_isolated: true,
        };

        let mut cfg_payload = serde_json::Map::new();
        cfg_payload.insert("accountId".into(), json!(policy.account_id));
        cfg_payload.insert("collaborationMode".into(), json!(policy.collaboration_mode));
        cfg_payload.insert("workspaceMode".into(), json!(policy.workspace_mode));
        cfg_payload.insert("workspaceId".into(), json!(policy.workspace_id));
        cfg_payload.insert("revision".into(), json!(policy.revision));
        cfg_payload.insert("denied".into(), json!(policy.denied));
        self.record_and_broadcast_config_event_locked(
            &mut inner,
            tenant_id,
            target,
            "account_only",
            None,
            "policy",
            "config.changed",
            &format!("policy:{}", target),
            actor_id,
            device_id,
            now,
            cfg_payload,
            None,
        );

        Self::push_audit(
            &mut inner,
            "account.policy_updated",
            "allow",
            Some(tenant_id),
            Some(actor_id),
            Some(device_id),
            None,
            Some("account"),
            Some(target),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        let delegate_denied = policy.denied.iter().any(|d| d == "DELEGATE");
        if norm_mode == "isolated_account" || workspace_changed || delegate_denied {
            let revoked_relay_events = Self::revoke_group_relay_jobs_matching_locked(
                &mut inner,
                tenant_id,
                now,
                "COLLAB_PERMISSION_REVOKED",
                "Account collaboration policy changed or isolated",
                |job| {
                    let cross = job.source_account_id != job.target_route.account_id;
                    cross
                        && (job.source_account_id == target
                            || job.target_route.account_id == target)
                },
            );
            for ev in &revoked_relay_events {
                self.broadcast_event_locked(&inner, ev);
            }
            if (norm_mode == "isolated_account" || workspace_changed)
                && !former_collaborators.is_empty()
                && !target_shared_bot_keys.is_empty()
            {
                let seq = inner.event_log.config_seq;
                let reason_str = if norm_mode == "isolated_account" {
                    "account_isolated"
                } else {
                    "workspace_changed"
                };
                let mut ev_payload = serde_json::Map::new();
                ev_payload.insert("hubId".into(), json!(self.config.hub_id));
                ev_payload.insert("configSeq".into(), json!(seq));
                ev_payload.insert("domain".into(), json!("bot"));
                ev_payload.insert("accountId".into(), json!(target));
                ev_payload.insert("reason".into(), json!(reason_str));
                ev_payload.insert("revoked".into(), json!(true));
                ev_payload.insert("revokedRouteKeys".into(), json!(target_shared_bot_keys));
                for sess in inner.ws_sessions.values() {
                    if sess.tenant_id != tenant_id
                        || still_collaborating.contains(&sess.account_id)
                        || !former_collaborators.iter().any(|acc| acc == &sess.account_id)
                        || Self::ensure_device_active_locked(
                            &inner,
                            &sess.tenant_id,
                            &sess.device_id,
                            true,
                        )
                        .is_err()
                    {
                        continue;
                    }
                    let projected = ProjectedHubEvent {
                        event_id: format!("cfgevt_{}", generate_uuid_v7(now)),
                        conversation_id: "__hub__".to_string(),
                        visible_seq: seq as usize,
                        event_type: "bot.revoked".to_string(),
                        actor_id: actor_id.to_string(),
                        occurred_at_ms: now,
                        payload: ev_payload.clone(),
                    };
                    let frame = json!({
                        "type": "event",
                        "kind": "event",
                        "hubId": self.config.hub_id,
                        "conversationId": "__hub__",
                        "opaqueCursor": "",
                        "configSeq": seq,
                        "event": projected
                    })
                    .to_string();
                    let _ = sess.tx.send(WsOutgoingSignal::Text(frame));
                }
            }
            self.persist_event_log(&inner)?;
        }
        drop(inner);
        if norm_mode == "isolated_account" || workspace_changed || delegate_denied {
            let reason = if norm_mode == "isolated_account" {
                "account_isolated"
            } else if delegate_denied {
                "delegate_action_denied"
            } else {
                "workspace_changed"
            };
            let target_acc = target.to_string();
            let _ = self.revoke_collab_runs_matching(
                tenant_id,
                reason,
                |run, _| {
                    let cross = run.caller_route.account_id != run.target_route.account_id;
                    cross
                        && (run.caller_route.account_id == target_acc
                            || run.target_route.account_id == target_acc)
                },
                |thread| {
                    let cross = thread.caller_route.account_id != thread.target_route.account_id;
                    cross
                        && (thread.caller_route.account_id == target_acc
                            || thread.target_route.account_id == target_acc)
                },
            );
        }
        Ok((policy, impact, false))
    }

    pub fn validate_route_tuple(&self, tuple: &BotRouteTuple) -> HubResult<()> {
        if tuple.hub_id.trim().is_empty()
            || tuple.provider_id.trim().is_empty()
            || tuple.account_id.trim().is_empty()
            || tuple.bot_id.trim().is_empty()
        {
            return Err(HubError::new(
                "AMBIGUOUS_NAME_ROUTING_FORBIDDEN",
                "Bot routing MUST specify full 4-tuple (hubId, providerId, accountId, botId)",
                StatusCode::BAD_REQUEST,
            ));
        }
        if !ALLOWED_BOT_PLATFORMS.contains(&tuple.provider_id.as_str()) {
            return Err(HubError::invalid_input(format!(
                "Unsupported providerId: {}",
                tuple.provider_id
            )));
        }
        if tuple.hub_id != self.config.hub_id {
            return Err(HubError::forbidden(format!(
                "Bot route hubId \"{}\" does not match this Hub \"{}\"",
                tuple.hub_id, self.config.hub_id
            )));
        }
        Ok(())
    }

    pub(crate) fn build_bot_disambiguation_label(
        hub_id: &str,
        provider_id: &str,
        bot_id: &str,
        display_name: &str,
        account_alias: &str,
        locality: &str,
        execution_node_id: Option<&str>,
        node_display_name: Option<&str>,
    ) -> String {
        if locality == "desktop_local_node" {
            let node_label = node_display_name
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| execution_node_id.map(str::trim).filter(|s| !s.is_empty()))
                .unwrap_or("local-node");
            format!(
                "{} · {} ({} · local:{} · {} · {})",
                display_name, account_alias, provider_id, node_label, bot_id, hub_id
            )
        } else {
            format!(
                "{} · {} ({} · cloud · {} · {})",
                display_name, account_alias, provider_id, bot_id, hub_id
            )
        }
    }

    pub(crate) fn find_matching_node_for_bot_locked<'a>(
        inner: &'a HubInner,
        tenant_id: &str,
        bot: &HubBotDirectoryItem,
    ) -> Option<&'a HubExecutionNodeStatus> {
        if !crate::availability::supports_local_auto_collab_relay(&bot.provider_id) {
            return None;
        }
        bot.execution_node_id
            .as_deref()
            .and_then(|nid| {
                inner.event_log.execution_nodes.iter().find(|n| {
                    n.tenant_id == tenant_id
                        && n.node_id == nid
                        && n.account_id == bot.route.account_id
                        && n.exposed_bot_keys.iter().any(|k| k == &bot.route_key)
                })
            })
            .or_else(|| {
                if bot.execution_node_id.is_some() {
                    None
                } else {
                    inner.event_log.execution_nodes.iter().find(|n| {
                        n.tenant_id == tenant_id
                            && n.account_id == bot.route.account_id
                            && n.exposed_bot_keys.iter().any(|k| k == &bot.route_key)
                    })
                }
            })
    }

    pub(crate) fn find_matching_node_for_main_session_direct_dm_bot_locked<'a>(
        inner: &'a HubInner,
        tenant_id: &str,
        bot: &HubBotDirectoryItem,
    ) -> Option<&'a HubExecutionNodeStatus> {
        if !crate::availability::supports_local_main_session_direct_dm(&bot.provider_id)
            || !bot.main_session_direct_dm_authorized
            || bot.visibility_scope.as_deref() != Some("owner_only")
        {
            return None;
        }
        bot.execution_node_id
            .as_deref()
            .and_then(|nid| {
                inner.event_log.execution_nodes.iter().find(|n| {
                    n.tenant_id == tenant_id
                        && n.node_id == nid
                        && n.account_id == bot.route.account_id
                        && n.main_session_direct_dm_bot_keys
                            .iter()
                            .any(|k| k == &bot.route_key)
                })
            })
            .or_else(|| {
                if bot.execution_node_id.is_some() {
                    None
                } else {
                    inner.event_log.execution_nodes.iter().find(|n| {
                        n.tenant_id == tenant_id
                            && n.account_id == bot.route.account_id
                            && n.main_session_direct_dm_bot_keys
                                .iter()
                                .any(|k| k == &bot.route_key)
                    })
                }
            })
    }

    pub(crate) fn find_matching_node_for_direct_dm_bot_locked<'a>(
        inner: &'a HubInner,
        tenant_id: &str,
        bot: &HubBotDirectoryItem,
    ) -> Option<&'a HubExecutionNodeStatus> {
        if crate::availability::requires_main_session_for_direct_dm(&bot.provider_id) {
            // P1-3: Main session NEVER falls back to exposed_bot_keys or direct_dm_bot_keys.
            return Self::find_matching_node_for_main_session_direct_dm_bot_locked(
                inner, tenant_id, bot,
            );
        }
        if !crate::availability::supports_local_direct_dm_relay(&bot.provider_id) {
            return None;
        }
        bot.execution_node_id
            .as_deref()
            .and_then(|nid| {
                inner.event_log.execution_nodes.iter().find(|n| {
                    n.tenant_id == tenant_id
                        && n.node_id == nid
                        && n.account_id == bot.route.account_id
                        && (n.direct_dm_bot_keys.iter().any(|k| k == &bot.route_key)
                            || n.exposed_bot_keys.iter().any(|k| k == &bot.route_key))
                })
            })
            .or_else(|| {
                if bot.execution_node_id.is_some() {
                    None
                } else {
                    inner.event_log.execution_nodes.iter().find(|n| {
                        n.tenant_id == tenant_id
                            && n.account_id == bot.route.account_id
                            && (n.direct_dm_bot_keys.iter().any(|k| k == &bot.route_key)
                                || n.exposed_bot_keys.iter().any(|k| k == &bot.route_key))
                    })
                }
            })
    }

    pub(crate) fn find_catalog_node_for_bot_locked<'a>(
        inner: &'a HubInner,
        tenant_id: &str,
        bot: &HubBotDirectoryItem,
    ) -> Option<&'a HubExecutionNodeStatus> {
        bot.execution_node_id
            .as_deref()
            .and_then(|nid| {
                inner.event_log.execution_nodes.iter().find(|n| {
                    n.tenant_id == tenant_id
                        && n.node_id == nid
                        && n.account_id == bot.route.account_id
                        && (n.catalog_bot_keys.iter().any(|k| k == &bot.route_key)
                            || n.direct_dm_bot_keys.iter().any(|k| k == &bot.route_key)
                            || n.main_session_direct_dm_bot_keys
                                .iter()
                                .any(|k| k == &bot.route_key)
                            || n.exposed_bot_keys.iter().any(|k| k == &bot.route_key))
                })
            })
            .or_else(|| {
                if bot.execution_node_id.is_some() {
                    None
                } else {
                    inner.event_log.execution_nodes.iter().find(|n| {
                        n.tenant_id == tenant_id
                            && n.account_id == bot.route.account_id
                            && (n.catalog_bot_keys.iter().any(|k| k == &bot.route_key)
                                || n.direct_dm_bot_keys.iter().any(|k| k == &bot.route_key)
                                || n.main_session_direct_dm_bot_keys
                                    .iter()
                                    .any(|k| k == &bot.route_key)
                                || n.exposed_bot_keys.iter().any(|k| k == &bot.route_key))
                    })
                }
            })
    }

    pub(crate) fn find_pinned_node_display_name_locked(
        inner: &HubInner,
        tenant_id: &str,
        bot: &HubBotDirectoryItem,
    ) -> Option<String> {
        if let Some(n) = Self::find_matching_node_for_bot_locked(inner, tenant_id, bot)
            .or_else(|| Self::find_catalog_node_for_bot_locked(inner, tenant_id, bot))
        {
            return Some(n.display_name.clone());
        }
        bot.execution_node_id.as_deref().and_then(|nid| {
            inner
                .event_log
                .execution_nodes
                .iter()
                .find(|n| {
                    n.tenant_id == tenant_id
                        && n.node_id == nid
                        && n.account_id == bot.route.account_id
                })
                .map(|n| n.display_name.clone())
        })
    }

    /// The owner's account, not the caller's, identifies a Bot.
    fn bot_name_key(bot: &HubBotDirectoryItem) -> user_fields::BotKey<'_> {
        user_fields::BotKey {
            tenant_id: &bot.tenant_id,
            account_id: &bot.route.account_id,
            route_key: &bot.route_key,
        }
    }

    /// The Bot, if its name is protected and the caller may see it.
    fn find_protected_bot_locked<'a>(
        inner: &'a HubInner,
        ctx: &RequestContext,
        route_key: &str,
    ) -> Option<&'a HubBotDirectoryItem> {
        inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == route_key)
            .filter(|b| {
                inner
                    .event_log
                    .protected_bot_names
                    .is_protected(Self::bot_name_key(b))
                    && (b.route.account_id == ctx.account_id
                        || Self::authorize_bot_target_locked(inner, ctx, b).is_ok())
            })
    }

    /// Name for a Bot participant. An old client sends the name it still sees, which must not
    /// reach the other members of the conversation.
    fn protected_participant_name_locked(
        inner: &HubInner,
        ctx: &RequestContext,
        participant_id: &str,
        route: Option<&BotRouteTuple>,
    ) -> Option<String> {
        let route_key = route.map_or_else(|| participant_id.to_string(), |r| r.route_key());
        Self::find_protected_bot_locked(inner, ctx, &route_key).map(|b| b.display_name.clone())
    }

    /// Whether automatic name pushes for one of the caller's own Bots are ignored.
    pub fn is_bot_name_protected(&self, ctx: &RequestContext, route_key: &str) -> bool {
        self.inner
            .read()
            .unwrap()
            .event_log
            .protected_bot_names
            .is_protected(user_fields::BotKey {
                tenant_id: &ctx.tenant_id,
                account_id: &ctx.account_id,
                route_key,
            })
    }

    /// Shows an old client the name and group it pushed, so that it stops pushing. Only for
    /// directory reads that go straight to a client: anything used inside the Hub needs the real
    /// values.
    pub fn apply_directory_reader_view(
        &self,
        ctx: &RequestContext,
        client_capabilities: &[String],
        bots: &mut [HubBotDirectoryItem],
    ) {
        let supports_user_fields = user_fields::supports_user_fields(client_capabilities);
        let supports_group_sync = bot_groups::supports_group_sync(client_capabilities);
        let reader = user_fields::DirectoryReader {
            tenant_id: &ctx.tenant_id,
            account_id: &ctx.account_id,
            device_id: &ctx.device_id,
            supports_user_fields,
        };
        let inner = self.inner.read().unwrap();
        for bot in bots {
            if !supports_group_sync && bot.route.account_id == ctx.account_id {
                if let Some(reported) = inner
                    .event_log
                    .reported_bot_groups
                    .find(ctx, &bot.route_key)
                {
                    bot.group_id = reported.group_id.clone();
                }
            }
            let name = inner
                .event_log
                .protected_bot_names
                .name_for_reader(Self::bot_name_key(bot), &bot.display_name, reader)
                .to_string();
            if name == bot.display_name {
                continue;
            }
            bot.disambiguation_label = Self::build_bot_disambiguation_label(
                &bot.route.hub_id,
                &bot.provider_id,
                &bot.route.bot_id,
                &name,
                &bot.account_alias,
                &bot.locality,
                bot.execution_node_id.as_deref(),
                bot.node_display_name.as_deref(),
            );
            bot.display_name = name;
        }
    }

    pub(crate) fn hydrate_bot_directory_item_locked(
        inner: &HubInner,
        tenant_id: &str,
        bot: &HubBotDirectoryItem,
    ) -> HubBotDirectoryItem {
        let mut item = bot.clone();
        item.group_id = Self::existing_bot_group_locked(
            inner,
            tenant_id,
            &bot.route.account_id,
            bot.group_id.as_deref(),
        );
        let tier = crate::availability::resolve_platform_tier(&item.provider_id, None);
        let eff_loc =
            crate::availability::resolve_effective_locality(tier, Some(&item.locality), false);
        let exec_cap = crate::availability::resolve_execution_capability(
            &item.provider_id,
            Some(&item.locality),
            false,
        );
        let direct_dm_cap = crate::availability::resolve_direct_dm_execution_capability(
            &item.provider_id,
            Some(&item.locality),
            false,
        );
        item.effective_locality = Some(eff_loc.to_string());
        item.execution_capability = Some(exec_cap.to_string());
        item.direct_dm_capability = Some(direct_dm_cap.to_string());
        item.isolated_fresh_session_supported =
            crate::availability::resolve_isolated_fresh_session_supported(
                &item.provider_id,
                Some(&item.locality),
            );
        if exec_cap == "catalog_only_manual_bridge" {
            // Server-authoritative enforcement: catalog-only local providers NEVER accept remote delegation
            item.accepts_delegation = false;
        }
        if item.locality == "desktop_local_node" || item.connector_state.is_some() {
            item.connector_state = Some(crate::availability::effective_connector_state_for_bot(&item));
        }
        let ndn = if item.locality == "desktop_local_node" {
            Self::find_pinned_node_display_name_locked(inner, tenant_id, &item)
        } else {
            None
        };
        item.node_display_name = ndn.clone();
        item.online_status = Self::resolve_bot_online_status_locked(inner, tenant_id, &item);
        item.disambiguation_label = Self::build_bot_disambiguation_label(
            &item.route.hub_id,
            &item.provider_id,
            &item.route.bot_id,
            &item.display_name,
            &item.account_alias,
            &item.locality,
            item.execution_node_id.as_deref(),
            ndn.as_deref(),
        );
        item
    }

    fn resolve_server_human_account_locked<'a>(
        inner: &'a HubInner,
        tenant_id: &str,
        participant_id: &str,
    ) -> Option<&'a str> {
        if let Some(u) = inner
            .users_state
            .users
            .iter()
            .find(|u| u.tenant_id == tenant_id && u.user_id == participant_id)
        {
            return Some(u.account_id.as_str());
        }
        if let Some(d) = inner
            .security_state
            .devices
            .iter()
            .find(|d| d.tenant_id == tenant_id && d.owner_id == participant_id)
        {
            return Some(d.account_id.as_str());
        }
        None
    }

    fn validate_participant_kind_and_identity_locked(
        inner: &HubInner,
        tenant_id: &str,
        participant: &HubParticipant,
    ) -> HubResult<()> {
        if !matches!(participant.kind.as_str(), "human" | "bot") {
            return Err(HubError::invalid_input(
                "Participant kind must be \"human\" or \"bot\"",
            ));
        }
        let known_human =
            Self::resolve_server_human_account_locked(inner, tenant_id, &participant.participant_id);
        let bot_by_pid = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == tenant_id && b.route_key == participant.participant_id);
        let bot_by_route = participant.route.as_ref().and_then(|r| {
            let rk = r.route_key();
            inner
                .event_log
                .bots
                .iter()
                .find(|b| b.tenant_id == tenant_id && b.route_key == rk)
        });
        if participant.kind == "bot" {
            if known_human.is_some() {
                return Err(HubError::invalid_input(
                    "Participant kind \"bot\" conflicts with server user identity",
                ));
            }
            if let (Some(pid_bot), Some(route)) = (bot_by_pid, participant.route.as_ref()) {
                if route.route_key() != pid_bot.route_key {
                    return Err(HubError::invalid_input(
                        "Participant route conflicts with registered bot participantId",
                    ));
                }
            }
        }
        if participant.kind == "human" && (bot_by_pid.is_some() || bot_by_route.is_some()) {
            return Err(HubError::invalid_input(
                "Participant kind \"human\" conflicts with server bot identity",
            ));
        }
        Ok(())
    }

    fn participant_proven_same_account_locked(
        inner: &HubInner,
        tenant_id: &str,
        owner_account_id: &str,
        participant: &HubParticipant,
        creator_actor_id: Option<&str>,
    ) -> bool {
        if participant
            .account_id
            .as_deref()
            .is_some_and(|a| !a.is_empty() && a != owner_account_id)
        {
            return false;
        }
        if participant
            .route
            .as_ref()
            .is_some_and(|r| r.account_id != owner_account_id)
        {
            return false;
        }
        if let Some(human_acct) =
            Self::resolve_server_human_account_locked(inner, tenant_id, &participant.participant_id)
        {
            return human_acct == owner_account_id;
        }
        let bot_by_pid = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == tenant_id && b.route_key == participant.participant_id);
        let bot_by_route = participant.route.as_ref().and_then(|r| {
            let rk = r.route_key();
            inner
                .event_log
                .bots
                .iter()
                .find(|b| b.tenant_id == tenant_id && b.route_key == rk)
        });
        if bot_by_pid.is_some() || bot_by_route.is_some() {
            if let Some(b) = bot_by_pid {
                if b.route.account_id != owner_account_id {
                    return false;
                }
            }
            if let Some(b) = bot_by_route {
                if b.route.account_id != owner_account_id {
                    return false;
                }
            }
            return true;
        }
        participant.kind == "human"
            && creator_actor_id == Some(participant.participant_id.as_str())
    }

    pub(crate) fn conversation_has_other_account_participants_locked(
        inner: &HubInner,
        conv: &HubConversation,
        owner_account_id: &str,
    ) -> bool {
        if conv.account_id != owner_account_id {
            return true;
        }
        conv.participants.iter().any(|p| {
            p.left_at_ms.is_none()
                && !Self::participant_proven_same_account_locked(
                    inner,
                    &conv.tenant_id,
                    owner_account_id,
                    p,
                    Some(conv.created_by.as_str()),
                )
        })
    }

    pub(crate) fn authorize_bot_target_in_conversation_locked(
        inner: &HubInner,
        ctx: &RequestContext,
        conv: &HubConversation,
        bot: &HubBotDirectoryItem,
    ) -> HubResult<()> {
        Self::authorize_bot_target_locked(inner, ctx, bot)?;
        if bot.visibility_scope.as_deref() == Some("owner_only")
            && Self::conversation_has_other_account_participants_locked(
                inner,
                conv,
                &bot.route.account_id,
            )
        {
            return Err(HubError::new(
                "ISOLATED_ACCOUNT_DENIED",
                "owner_only local bot cannot be dispatched or used in a shared conversation containing other accounts",
                StatusCode::FORBIDDEN,
            ));
        }
        Ok(())
    }

    pub(crate) fn authorize_bot_target_locked(
        inner: &HubInner,
        ctx: &RequestContext,
        bot: &HubBotDirectoryItem,
    ) -> HubResult<()> {
        if !bot.enabled {
            return Err(HubError::new(
                "COLLAB_PERMISSION_REVOKED",
                format!("Target bot has been revoked or disabled: {}", bot.route_key),
                StatusCode::FORBIDDEN,
            ));
        }
        if bot.route.account_id != ctx.account_id {
            if bot.visibility_scope.as_deref() == Some("owner_only") {
                return Err(HubError::new(
                    "ISOLATED_ACCOUNT_DENIED",
                    "Target local bot is owner-only and not authorized for shared workspace collaboration",
                    StatusCode::FORBIDDEN,
                ));
            }
            if !Self::can_accounts_collaborate_locked(
                inner,
                &ctx.tenant_id,
                &ctx.account_id,
                &bot.route.account_id,
            ) {
                return Err(HubError::new(
                    "ISOLATED_ACCOUNT_DENIED",
                    "Target bot account is isolated or outside this shared workspace",
                    StatusCode::FORBIDDEN,
                ));
            }
            if let Some(cp) = Self::find_account_policy(inner, &ctx.tenant_id, &ctx.account_id) {
                if cp.denied.iter().any(|d| d == "DIRECTORY" || d == "DELEGATE") {
                    return Err(HubError::new(
                        "COLLAB_PERMISSION_REVOKED",
                        "Caller workspace policy denies DIRECTORY/DELEGATE collaboration",
                        StatusCode::FORBIDDEN,
                    ));
                }
            }
            if let Some(tp) =
                Self::find_account_policy(inner, &ctx.tenant_id, &bot.route.account_id)
            {
                if tp.denied.iter().any(|d| d == "DIRECTORY" || d == "DELEGATE") {
                    return Err(HubError::new(
                        "COLLAB_PERMISSION_REVOKED",
                        "Target account workspace policy denies DIRECTORY/DELEGATE collaboration",
                        StatusCode::FORBIDDEN,
                    ));
                }
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_bot(
        &self,
        ctx: &RequestContext,
        provider_id: &str,
        bot_id: &str,
        display_name: &str,
        locality_opt: Option<&str>,
        execution_node_id: Option<&str>,
        online_status_opt: Option<&str>,
        capabilities: Option<Vec<String>>,
        accepts_delegation: Option<bool>,
        enabled: Option<bool>,
    ) -> HubResult<HubBotDirectoryItem> {
        let (bot, _) = self.register_bot_with_options(
            ctx,
            provider_id,
            bot_id,
            display_name,
            locality_opt,
            execution_node_id,
            online_status_opt,
            capabilities,
            accepts_delegation,
            enabled,
            None,
            None,
        )?;
        Ok(bot)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_bot_with_options(
        &self,
        ctx: &RequestContext,
        provider_id: &str,
        bot_id: &str,
        display_name: &str,
        locality_opt: Option<&str>,
        execution_node_id: Option<&str>,
        online_status_opt: Option<&str>,
        capabilities: Option<Vec<String>>,
        accepts_delegation: Option<bool>,
        enabled: Option<bool>,
        visibility_scope_opt: Option<&str>,
        requested_workspace_id_opt: Option<&str>,
    ) -> HubResult<(HubBotDirectoryItem, u64)> {
        self.register_bot_full(
            ctx,
            provider_id,
            bot_id,
            display_name,
            locality_opt,
            execution_node_id,
            online_status_opt,
            capabilities,
            accepts_delegation,
            enabled,
            visibility_scope_opt,
            requested_workspace_id_opt,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_bot_full(
        &self,
        ctx: &RequestContext,
        provider_id: &str,
        bot_id: &str,
        display_name: &str,
        locality_opt: Option<&str>,
        execution_node_id: Option<&str>,
        online_status_opt: Option<&str>,
        capabilities: Option<Vec<String>>,
        accepts_delegation: Option<bool>,
        enabled: Option<bool>,
        visibility_scope_opt: Option<&str>,
        requested_workspace_id_opt: Option<&str>,
        connector_state_opt: Option<&str>,
        requested_execution_capability_opt: Option<&str>,
    ) -> HubResult<(HubBotDirectoryItem, u64)> {
        self.register_bot_with_metadata(
            ctx,
            provider_id,
            bot_id,
            display_name,
            locality_opt,
            execution_node_id,
            online_status_opt,
            capabilities,
            accepts_delegation,
            enabled,
            visibility_scope_opt,
            requested_workspace_id_opt,
            connector_state_opt,
            requested_execution_capability_opt,
            None,
            None,
            None,
            false,
            None,
        )
    }

    /// Extends directory registration with safe incremental metadata (`avatar`, `role`, `groupId`)
    /// and monotonic `expectedConfigVersion` concurrency protection (`RHEA-769` P1-3).
    #[allow(clippy::too_many_arguments)]
    pub fn register_bot_with_metadata(
        &self,
        ctx: &RequestContext,
        provider_id: &str,
        bot_id: &str,
        display_name: &str,
        locality_opt: Option<&str>,
        execution_node_id: Option<&str>,
        online_status_opt: Option<&str>,
        capabilities: Option<Vec<String>>,
        accepts_delegation: Option<bool>,
        enabled: Option<bool>,
        visibility_scope_opt: Option<&str>,
        requested_workspace_id_opt: Option<&str>,
        connector_state_opt: Option<&str>,
        requested_execution_capability_opt: Option<&str>,
        avatar_val_opt: Option<&Value>,
        role_patch_opt: Option<Option<&str>>,
        group_id_patch_opt: Option<Option<&str>>,
        client_syncs_groups: bool,
        expected_config_version_opt: Option<u64>,
    ) -> HubResult<(HubBotDirectoryItem, u64)> {
        let dname = display_name.trim();
        if dname.is_empty() || dname.len() > 120 {
            return Err(HubError::invalid_input(
                "Bot displayName must be 1-120 characters",
            ));
        }
        assert_no_secrets(dname, None)?;
        let parsed_avatar_patch: Option<Option<BotAvatarConfig>> = match avatar_val_opt {
            None => None,
            Some(v) => Some(parse_and_validate_bot_avatar(v)?),
        };
        let parsed_role_patch: Option<Option<String>> = match role_patch_opt {
            None => None,
            Some(None) => Some(None),
            Some(Some(raw)) => {
                let clean = raw.trim();
                if clean.is_empty() {
                    Some(None)
                } else {
                    assert_no_secrets(clean, None)?;
                    Some(Some(clean.chars().take(120).collect()))
                }
            }
        };
        let requested_group: Option<Option<String>> = group_id_patch_opt
            .map(bot_groups::parse_bot_group_id)
            .transpose()?;
        if !ALLOWED_BOT_PLATFORMS.contains(&provider_id) {
            return Err(HubError::invalid_input(format!(
                "Unsupported providerId: {}",
                provider_id
            )));
        }
        let bid = bot_id.trim();
        if bid.is_empty() || bid.contains("::") || bid.len() > 128 {
            return Err(HubError::invalid_input("Invalid botId"));
        }
        assert_no_secrets(bid, None)?;
        let locality = locality_opt.unwrap_or("cloud_bot");
        if locality != "cloud_bot" && locality != "desktop_local_node" {
            return Err(HubError::invalid_input(format!(
                "Unsupported bot locality: {}",
                locality
            )));
        }
        let clean_node_id: Option<String> = execution_node_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        if locality == "desktop_local_node" {
            let Some(ref nid) = clean_node_id else {
                return Err(HubError::invalid_input(
                    "executionNodeId is required for desktop_local_node bots",
                ));
            };
            if !is_valid_entity_id(nid) {
                return Err(HubError::invalid_input("Invalid executionNodeId"));
            }
            assert_no_secrets(nid, None)?;
        }
        if let Some(ref caps) = capabilities {
            for c in caps {
                assert_no_secrets(c, None)?;
            }
        }
        let norm_conn_state = crate::availability::normalize_connector_state(connector_state_opt)?;
        // Validate syntax if client passed executionCapability/channelMode, but ALWAYS compute authoritative value server-side
        let _ = crate::availability::validate_requested_execution_capability(
            requested_execution_capability_opt,
        )?;
        let norm_auth_scope: Option<String> = match visibility_scope_opt
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            None => None,
            Some("owner_only") => Some("owner_only".to_string()),
            Some("shared_workspace") => Some("shared_workspace".to_string()),
            Some(other) => {
                return Err(HubError::invalid_input(format!(
                    "Unsupported visibilityScope: {}",
                    other
                )));
            }
        };

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;

        // Fail-closed ownership check when binding to an existing executionNodeId
        if let Some(ref nid) = clean_node_id {
            if let Some(existing_node) = inner
                .event_log
                .execution_nodes
                .iter()
                .find(|n| n.tenant_id == ctx.tenant_id && n.node_id == *nid)
            {
                if existing_node.account_id != ctx.account_id
                    || existing_node.owner_id != ctx.actor_id
                {
                    return Err(HubError::forbidden(
                        "Cannot bind bot to an execution node owned by another account",
                    ));
                }
            }
        }

        let policy = Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id).cloned();
        let account_alias = policy
            .as_ref()
            .map(|p| p.account_alias.clone())
            .unwrap_or_else(|| ctx.account_id.clone());
        let collab_mode = policy
            .as_ref()
            .map(|p| p.collaboration_mode.clone())
            .unwrap_or_else(|| "isolated_account".to_string());
        let policy_workspace_id = policy.and_then(|p| p.workspace_id);

        let policy_ws_authorized = policy_workspace_id
            .as_deref()
            .filter(|_| collab_mode == "shared_workspace")
            .is_some_and(|ws| {
                Self::is_active_workspace_member_locked(&inner, &ctx.tenant_id, ws, &ctx.account_id)
            });

        if norm_auth_scope.as_deref() == Some("shared_workspace") {
            if collab_mode != "shared_workspace" || policy_workspace_id.is_none() {
                return Err(HubError::new(
                    "ISOLATED_ACCOUNT_DENIED",
                    "Account is in isolated_account mode; switch to shared_workspace before authorizing a bot for shared collaboration",
                    StatusCode::FORBIDDEN,
                ));
            }
            if !policy_ws_authorized {
                return Err(HubError::new(
                    "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                    "Account is not an authorized active member of this workspace",
                    StatusCode::FORBIDDEN,
                ));
            }
        }
        if let Some(req_ws) = requested_workspace_id_opt
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if norm_auth_scope.as_deref() == Some("owner_only") {
                return Err(HubError::new(
                    "WORKSPACE_MISMATCH",
                    "owner_only bots cannot be bound to a shared workspaceId",
                    StatusCode::FORBIDDEN,
                ));
            }
            if policy_workspace_id.as_deref() != Some(req_ws) {
                return Err(HubError::new(
                    "WORKSPACE_MISMATCH",
                    "Requested workspaceId does not match this account's active shared workspace",
                    StatusCode::FORBIDDEN,
                ));
            }
            if !policy_ws_authorized {
                return Err(HubError::new(
                    "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                    "Account is not an authorized active member of this workspace",
                    StatusCode::FORBIDDEN,
                ));
            }
        }

        let effective_workspace_id =
            if norm_auth_scope.as_deref() == Some("owner_only") || !policy_ws_authorized {
                None
            } else {
                policy_workspace_id
            };

        let route = BotRouteTuple {
            hub_id: self.config.hub_id.clone(),
            provider_id: provider_id.to_string(),
            account_id: ctx.account_id.clone(),
            bot_id: bid.to_string(),
        };
        let route_key = route.route_key();
        let existing_pos = inner
            .event_log
            .bots
            .iter()
            .position(|b| b.tenant_id == ctx.tenant_id && b.route_key == route_key);
        let mut reg_undo = existing_pos.map(|p| undo::BotUndo::capture(&inner.event_log, p, ctx));
        let existing_meta = existing_pos.map(|p| {
            let b = &inner.event_log.bots[p];
            (
                b.avatar.clone(),
                b.role.clone(),
                b.group_id.clone(),
                b.config_version,
                b.display_name.clone(),
                b.visibility_scope.clone(),
                b.connector_state.clone(),
                b.execution_node_id.clone(),
                b.main_session_direct_dm_authorized,
                b.main_session_auth_version,
            )
        });
        let (
            prev_avatar,
            prev_role,
            prev_group_id,
            prev_cfg_ver,
            prev_name,
            prev_scope,
            prev_conn_state,
            prev_exec_node_id,
            prev_main_auth,
            prev_main_auth_ver,
            existed,
        ) = match existing_meta {
            Some((av, role, gid, cv, dn, sc, cs, nid, ma, mav)) => {
                (av, role, gid, cv, Some(dn), sc, cs, nid, ma, mav, true)
            }
            None => (
                None,
                None,
                None,
                inner.event_log.config_seq,
                None,
                None,
                None,
                None,
                false,
                0,
                false,
            ),
        };
        if let Some(expected_cv) = expected_config_version_opt {
            if existed && prev_cfg_ver > expected_cv {
                return Err(HubError::with_details(
                    "CONFIG_VERSION_CONFLICT",
                    format!(
                        "Stale configVersion {} cannot overwrite newer bot configVersion {}",
                        expected_cv, prev_cfg_ver
                    ),
                    StatusCode::CONFLICT,
                    json!({
                        "routeKey": route_key,
                        "expectedConfigVersion": expected_cv,
                        "currentConfigVersion": prev_cfg_ver
                    }),
                ));
            }
        }
        // Registration is never a user edit, so it cannot rename a Bot whose name is protected.
        let name_status = inner.event_log.protected_bot_names.receive_automatic_name(
            user_fields::BotKey {
                tenant_id: &ctx.tenant_id,
                account_id: &ctx.account_id,
                route_key: &route_key,
            },
            &ctx.device_id,
            display_name,
        );
        let effective_name = match name_status {
            user_fields::AutomaticName::Apply => dname.to_string(),
            user_fields::AutomaticName::Ignore { .. } => {
                prev_name.clone().unwrap_or_else(|| dname.to_string())
            }
        };
        let final_avatar = match parsed_avatar_patch {
            Some(av) => av,
            None => prev_avatar,
        };
        let final_role = match parsed_role_patch {
            Some(r) => r,
            None => prev_role,
        };
        // Only an explicit move changes the group of a Bot that is already in the directory.
        let final_group_id = if existed {
            prev_group_id
        } else {
            requested_group.as_ref().and_then(|requested| {
                Self::accepted_bot_group_locked(&inner, ctx, client_syncs_groups, requested)
                    .flatten()
            })
        };
        if let Some(requested) = requested_group.filter(|_| !client_syncs_groups) {
            inner
                .event_log
                .reported_bot_groups
                .record(ctx, &route_key, requested);
        }
        // Under `isolated_account`, `desktop_local_node` bots default to `owner_only` without erroring
        let final_scope = norm_auth_scope.or(prev_scope).or_else(|| {
            if locality == "desktop_local_node" && collab_mode != "shared_workspace" {
                Some("owner_only".to_string())
            } else {
                None
            }
        });
        let final_ws = if final_scope.as_deref() == Some("owner_only") {
            None
        } else {
            effective_workspace_id
        };
        let is_enabled = enabled.unwrap_or(true);
        let tier = crate::availability::resolve_platform_tier(provider_id, None);
        let eff_loc = crate::availability::resolve_effective_locality(tier, Some(locality), false);
        let exec_cap =
            crate::availability::resolve_execution_capability(provider_id, Some(locality), false);
        let direct_dm_cap = crate::availability::resolve_direct_dm_execution_capability(
            provider_id,
            Some(locality),
            false,
        );
        let enforced_accepts_delegation = if exec_cap == "catalog_only_manual_bridge" {
            false
        } else {
            accepts_delegation.unwrap_or(true)
        };
        let final_connector_state = norm_conn_state.or(prev_conn_state).or_else(|| {
            if locality == "desktop_local_node" {
                Some(
                    match online_status_opt.unwrap_or("online") {
                        "error" => "error",
                        "offline" => "unknown",
                        _ => "ready",
                    }
                    .to_string(),
                )
            } else {
                None
            }
        });
        let ndn = clean_node_id.as_deref().and_then(|nid| {
            inner
                .event_log
                .execution_nodes
                .iter()
                .find(|n| {
                    n.tenant_id == ctx.tenant_id
                        && n.node_id == nid
                        && n.account_id == ctx.account_id
                })
                .map(|n| n.display_name.clone())
        });
        let scope_widened_from_owner_only =
            final_scope.as_deref() != Some("owner_only");
        let node_rebound = existed && prev_exec_node_id != clean_node_id;
        let should_revoke_main =
            prev_main_auth && (scope_widened_from_owner_only || node_rebound || !is_enabled);
        let isolated_fresh_supported =
            crate::availability::resolve_isolated_fresh_session_supported(
                provider_id,
                Some(locality),
            );
        let record = HubBotDirectoryItem {
            route,
            route_key: route_key.clone(),
            tenant_id: ctx.tenant_id.clone(),
            display_name: effective_name.clone(),
            avatar: final_avatar,
            role: final_role,
            group_id: final_group_id,
            config_version: prev_cfg_ver,
            account_alias: account_alias.clone(),
            provider_id: provider_id.to_string(),
            collaboration_mode: collab_mode,
            workspace_id: final_ws,
            locality: locality.to_string(),
            effective_locality: Some(eff_loc.to_string()),
            execution_node_id: clean_node_id,
            node_display_name: ndn.clone(),
            visibility_scope: final_scope,
            connector_state: final_connector_state,
            execution_capability: Some(exec_cap.to_string()),
            direct_dm_capability: Some(direct_dm_cap.to_string()),
            main_session_direct_dm_authorized: prev_main_auth,
            main_session_auth_version: prev_main_auth_ver,
            isolated_fresh_session_supported: isolated_fresh_supported,
            online_status: online_status_opt.unwrap_or("online").to_string(),
            capabilities: capabilities.unwrap_or_else(|| vec!["reasoning".to_string()]),
            accepts_delegation: enforced_accepts_delegation,
            enabled: is_enabled,
            revoked_at_ms: if is_enabled { None } else { Some(now) },
            tombstoned_at_ms: None,
            disambiguation_label: Self::build_bot_disambiguation_label(
                &self.config.hub_id,
                provider_id,
                bid,
                &effective_name,
                &account_alias,
                locality,
                execution_node_id.map(str::trim).filter(|s| !s.is_empty()),
                ndn.as_deref(),
            ),
        };

        let leaves_source = existed && (node_rebound || !is_enabled);
        if leaves_source {
            let _ = self.manage_begin_bot(&mut inner, &ctx.tenant_id, &route_key);
        }
        inner.evicted_config = Some(Vec::new());
        let pos = if let Some(pos) = existing_pos {
            inner.event_log.bots[pos] = record.clone();
            pos
        } else {
            inner.event_log.bots.push(record.clone());
            inner.event_log.bots.len() - 1
        };

        // P1-1: Atomically revoke main-session authorization on scope widening, node rebind, or disable.
        let mut staged_hub_events: Vec<HubEvent> = Vec::new();
        let mut staged_config_events: Vec<ConfigSyncEventRecord> = Vec::new();
        if should_revoke_main {
            let reason = if node_rebound {
                "bot_execution_node_rebound"
            } else if scope_widened_from_owner_only {
                "bot_scope_widened_on_register"
            } else {
                "bot_disabled_on_register"
            };
            let main_staged = self.revoke_main_session_locked(
                &mut inner,
                &ctx.tenant_id,
                &ctx.account_id,
                &ctx.actor_id,
                &ctx.device_id,
                &route_key,
                reason,
                false,
                now,
            );
            if let Some(ref mut undo) = reg_undo {
                undo.main_session_nodes
                    .extend(main_staged.pruned_node_keys);
            }
            staged_hub_events.extend(main_staged.hub_events);
            staged_config_events.extend(main_staged.config_events);
        }

        let bot_after_revoke = inner.event_log.bots[pos].clone();
        let hydrated_for_event =
            Self::hydrate_bot_directory_item_locked(&inner, &ctx.tenant_id, &bot_after_revoke);
        let (cfg_seq, projected_cfg_events) = self.project_bot_update_staged_locked(
            &mut inner,
            ctx,
            &hydrated_for_event,
            prev_name.as_deref(),
            None,
            false,
            now,
        );
        staged_config_events.extend(projected_cfg_events);
        inner.event_log.bots[pos].config_version = cfg_seq;
        if let Err(e) = self.persist_event_log(&inner) {
            if let Some(undo) = reg_undo {
                undo.restore(&mut inner, ctx);
            } else {
                inner.evicted_config = None;
            }
            return Err(e);
        }
        inner.evicted_config = None;
        let out = Self::hydrate_bot_directory_item_locked(
            &inner,
            &ctx.tenant_id,
            &inner.event_log.bots[pos],
        );
        for ev in &staged_hub_events {
            self.broadcast_event_locked(&inner, ev);
        }
        for cfg_rec in &staged_config_events {
            self.broadcast_config_event_locked(&inner, cfg_rec);
        }
        if leaves_source {
            self.manage_end(&mut inner)?;
        }
        Ok((out, cfg_seq))
    }

    /// Unified write-lock revocation helper for Main Session Direct DM (`RHEA-919` P1-1).
    /// Shared by PATCH (`update_bot_directory_metadata`), registration (`register_bot_with_metadata` /
    /// `batch_register_bots`), bot disable/tombstone (`revoke_bot_directory_entry_with_options`),
    /// and device revocation (`revoke_device`).
    ///
    /// Atomically under the caller's exclusive `inner` write lock:
    /// 1. Sets `main_session_direct_dm_authorized = false` and increments `main_session_auth_version`;
    /// 2. Prunes `route_key` from `execution_nodes[*].main_session_direct_dm_bot_keys`;
    /// 3. Cancels all active & `QueuedOffline` `Main` relay jobs as `RevokedCancelled` (`MAIN_SESSION_AUTH_REVOKED`);
    /// 4. Stages `account_only` `bot.updated` (when requested), `node.updated`, and `group_relay.job_updated` events.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn revoke_main_session_locked(
        &self,
        inner: &mut HubInner,
        tenant_id: &str,
        account_id: &str,
        actor_id: &str,
        device_id: &str,
        route_key: &str,
        reason: &str,
        emit_bot_updated: bool,
        now: i64,
    ) -> MainSessionRevocationStaged {
        let mut was_authorized = false;
        let mut updated_bot_snap: Option<HubBotDirectoryItem> = None;
        if let Some(bot) = inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.tenant_id == tenant_id && b.route_key == route_key)
        {
            if bot.main_session_direct_dm_authorized {
                was_authorized = true;
                bot.main_session_direct_dm_authorized = false;
                bot.main_session_auth_version = bot.main_session_auth_version.saturating_add(1);
            }
            updated_bot_snap = Some(bot.clone());
        }

        let mut pruned_node_keys: Vec<(usize, usize)> = Vec::new();
        let mut pruned_nodes: Vec<(String, Vec<String>, Vec<String>, Vec<String>, Vec<String>)> =
            Vec::new();
        for (i, node) in inner.event_log.execution_nodes.iter_mut().enumerate() {
            if node.tenant_id == tenant_id && node.account_id == account_id {
                let before = node.main_session_direct_dm_bot_keys.len();
                pruned_node_keys.extend(
                    node.main_session_direct_dm_bot_keys
                        .iter()
                        .enumerate()
                        .filter(|(_, k)| *k == route_key)
                        .map(|(k, _)| (i, k)),
                );
                node.main_session_direct_dm_bot_keys
                    .retain(|k| k != route_key);
                if node.main_session_direct_dm_bot_keys.len() != before {
                    pruned_nodes.push((
                        node.node_id.clone(),
                        node.exposed_bot_keys.clone(),
                        node.direct_dm_bot_keys.clone(),
                        node.main_session_direct_dm_bot_keys.clone(),
                        node.catalog_bot_keys.clone(),
                    ));
                }
            }
        }

        let hub_events = Self::revoke_group_relay_jobs_matching_locked(
            inner,
            tenant_id,
            now,
            "MAIN_SESSION_AUTH_REVOKED",
            reason,
            |job| job.target_route_key == route_key && job.is_main_session(),
        );

        let mut config_events: Vec<ConfigSyncEventRecord> = Vec::new();
        for (nid, exposed, direct_dm, main_dm, catalog) in &pruned_nodes {
            let mut np = serde_json::Map::new();
            np.insert("nodeId".into(), json!(nid));
            np.insert("accountId".into(), json!(account_id));
            np.insert("prunedBotRouteKey".into(), json!(route_key));
            np.insert("exposedBotKeys".into(), json!(exposed));
            np.insert("directDmBotKeys".into(), json!(direct_dm));
            np.insert("mainSessionDirectDmBotKeys".into(), json!(main_dm));
            np.insert("catalogBotKeys".into(), json!(catalog));
            np.insert("reason".into(), json!(reason));
            let (_, node_cfg_rec) = self.record_config_event_locked(
                inner,
                tenant_id,
                account_id,
                "account_only",
                None,
                "node",
                "node.updated",
                &format!("node:{}", nid),
                actor_id,
                device_id,
                now,
                np,
                None,
            );
            config_events.push(node_cfg_rec);
        }

        let revoked = was_authorized || !pruned_nodes.is_empty() || !hub_events.is_empty();
        if emit_bot_updated && revoked {
            if let Some(ref bot_snap) = updated_bot_snap {
                let mut bp = serde_json::Map::new();
                bp.insert("route".into(), json!(bot_snap.route));
                bp.insert("routeKey".into(), json!(bot_snap.route_key));
                bp.insert(
                    "mainSessionDirectDmAuthorized".into(),
                    json!(bot_snap.main_session_direct_dm_authorized),
                );
                bp.insert(
                    "mainSessionAuthVersion".into(),
                    json!(bot_snap.main_session_auth_version),
                );
                bp.insert("reason".into(), json!(reason));
                let (_, bot_cfg_rec) = self.record_config_event_locked(
                    inner,
                    tenant_id,
                    account_id,
                    "account_only",
                    None,
                    "bot",
                    "bot.updated",
                    &format!("bot:{}", bot_snap.route_key),
                    actor_id,
                    device_id,
                    now,
                    bp,
                    None,
                );
                config_events.push(bot_cfg_rec);
            }
        }
        if revoked {
            self.relay_signal(tenant_id).notify_waiters();
        }
        MainSessionRevocationStaged {
            hub_events,
            config_events,
            pruned_node_keys,
        }
    }

    /// Updates a registered Bot's shared metadata (displayName, avatar, role, groupId, enabled,
    /// acceptsDelegation, capabilities, onlineStatus, visibilityScope, workspaceId,
    /// mainSessionDirectDmAuthorized) atomically, triggering atomic revocation cascades when
    /// `enabled` becomes `false`, `mainSessionDirectDmAuthorized` becomes `false`, or
    /// `visibilityScope` switches away from `owner_only`.
    pub fn update_bot_directory_metadata(
        &self,
        ctx: &RequestContext,
        route_key: &str,
        body: &Value,
        client_syncs_groups: bool,
    ) -> HubResult<(HubBotDirectoryItem, u64)> {
        let main_auth_patch: Option<bool> = match body.get("mainSessionDirectDmAuthorized") {
            None => None,
            Some(Value::Bool(b)) => Some(*b),
            Some(_) => {
                return Err(HubError::invalid_input(
                    "mainSessionDirectDmAuthorized must be a boolean",
                ));
            }
        };
        // P1-1: PATCH combining visibilityScope=shared_workspace with mainSessionDirectDmAuthorized=true
        // MUST fail-closed with 403 MAIN_SESSION_SHARED_SCOPE_FORBIDDEN.
        if main_auth_patch == Some(true)
            && body
                .get("visibilityScope")
                .and_then(|v| v.as_str())
                .map(str::trim)
                == Some("shared_workspace")
        {
            return Err(HubError::new(
                "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN",
                "mainSessionDirectDmAuthorized cannot be combined with shared_workspace visibilityScope",
                StatusCode::FORBIDDEN,
            ));
        }
        if main_auth_patch == Some(true)
            && body.get("enabled").and_then(|v| v.as_bool()) == Some(false)
        {
            return Err(HubError::new(
                "MAIN_SESSION_NOT_AUTHORIZED",
                "Cannot enable mainSessionDirectDmAuthorized while disabling the bot",
                StatusCode::FORBIDDEN,
            ));
        }
        if body.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
            let revoke_res =
                self.revoke_bot_directory_entry(ctx, route_key, Some("bot_disabled_via_patch"))?;
            let bot: HubBotDirectoryItem = serde_json::from_value(revoke_res["bot"].clone())
                .map_err(|_| HubError::internal("Failed to project revoked bot"))?;
            let cfg_seq = revoke_res["configSeq"].as_u64().unwrap_or(0);
            return Ok((bot, cfg_seq));
        }

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let pos = inner
            .event_log
            .bots
            .iter()
            .position(|b| b.tenant_id == ctx.tenant_id && b.route_key == route_key)
            .ok_or_else(|| HubError::not_found("Bot not found"))?;
        if inner.event_log.bots[pos].route.account_id != ctx.account_id {
            return Err(HubError::forbidden("Cannot modify a bot owned by another account"));
        }

        let mut next = inner.event_log.bots[pos].clone();
        if let Some(expected_cv) = body
            .get("expectedConfigVersion")
            .or_else(|| body.get("baseConfigVersion"))
            .and_then(|v| v.as_u64())
        {
            if next.config_version > expected_cv {
                return Err(HubError::with_details(
                    "CONFIG_VERSION_CONFLICT",
                    format!(
                        "Stale configVersion {} cannot overwrite newer bot configVersion {}",
                        expected_cv, next.config_version
                    ),
                    StatusCode::CONFLICT,
                    json!({
                        "routeKey": route_key,
                        "expectedConfigVersion": expected_cv,
                        "currentConfigVersion": next.config_version
                    }),
                ));
            }
        }
        let prev_name = next.display_name.clone();
        let prev_scope = next.visibility_scope.clone();
        let prev_accepts_delegation = next.accepts_delegation;
        let prev_main_auth = next.main_session_direct_dm_authorized;
        let mut narrowed_to_owner_only = false;
        // Only local Bots have a client that pushes names on its own.
        let user_rename =
            user_fields::is_user_edit(body) && next.locality == "desktop_local_node";
        let mut ignored_name: Option<&str> = None;

        if let Some(dn) = body.get("displayName").and_then(|v| v.as_str()) {
            let clean = dn.trim();
            if clean.is_empty() || clean.len() > 120 {
                return Err(HubError::invalid_input("displayName must be 1-120 characters"));
            }
            assert_no_secrets(clean, None)?;
            if !user_rename
                && inner
                    .event_log
                    .protected_bot_names
                    .is_protected(Self::bot_name_key(&next))
            {
                ignored_name = Some(dn);
            } else {
                next.display_name = clean.to_string();
            }
        }
        if let Some(av) = body.get("avatar") {
            next.avatar = parse_and_validate_bot_avatar(av)?;
        }
        if let Some(rv) = body.get("role") {
            if rv.is_null() {
                next.role = None;
            } else if let Some(s) = rv.as_str() {
                let clean = s.trim();
                if clean.is_empty() {
                    next.role = None;
                } else {
                    assert_no_secrets(clean, None)?;
                    next.role = Some(clean.chars().take(120).collect());
                }
            } else {
                return Err(HubError::invalid_input("role must be a string or null"));
            }
        }
        let requested_group: Option<Option<String>> = match body.get("groupId") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(raw)) => Some(bot_groups::parse_bot_group_id(Some(raw.as_str()))?),
            Some(_) => return Err(HubError::invalid_input("groupId must be a string or null")),
        };
        if let Some(accepted) = requested_group.as_ref().and_then(|requested| {
            Self::accepted_bot_group_locked(&inner, ctx, client_syncs_groups, requested)
        }) {
            next.group_id = accepted;
        }
        if let Some(sc) = body.get("visibilityScope").and_then(|v| v.as_str()) {
            let clean = sc.trim();
            match clean {
                "owner_only" => {
                    if prev_scope.as_deref() != Some("owner_only") {
                        narrowed_to_owner_only = true;
                    }
                    next.visibility_scope = Some("owner_only".to_string());
                    next.workspace_id = None;
                }
                "shared_workspace" => {
                    let pol = Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id);
                    let pol_ws = pol
                        .filter(|p| p.collaboration_mode == "shared_workspace")
                        .and_then(|p| p.workspace_id.clone());
                    let Some(active_ws) = pol_ws else {
                        return Err(HubError::new(
                            "ISOLATED_ACCOUNT_DENIED",
                            "Account must be in shared_workspace mode to authorize shared bot visibility",
                            StatusCode::FORBIDDEN,
                        ));
                    };
                    if !Self::is_active_workspace_member_locked(
                        &inner,
                        &ctx.tenant_id,
                        &active_ws,
                        &ctx.account_id,
                    ) {
                        return Err(HubError::new(
                            "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                            "Account is not an authorized active member of this workspace",
                            StatusCode::FORBIDDEN,
                        ));
                    }
                    if let Some(req_ws) = body
                        .get("workspaceId")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        if active_ws != req_ws {
                            return Err(HubError::new(
                                "WORKSPACE_MISMATCH",
                                "Requested workspaceId does not match account workspace",
                                StatusCode::FORBIDDEN,
                            ));
                        }
                    }
                    next.visibility_scope = Some("shared_workspace".to_string());
                    next.workspace_id = Some(active_ws);
                }
                _ => {
                    return Err(HubError::invalid_input(format!(
                        "Unsupported visibilityScope: {}",
                        clean
                    )));
                }
            }
        }
        if let Some(en) = body.get("enabled").and_then(|v| v.as_bool()) {
            next.enabled = en;
            if en {
                next.revoked_at_ms = None;
            }
        }
        if let Some(cs_raw) = body.get("connectorState").and_then(|v| v.as_str()) {
            next.connector_state = crate::availability::normalize_connector_state(Some(cs_raw))?;
        }
        if let Some(ec_raw) = body
            .get("executionCapability")
            .or_else(|| body.get("channelMode"))
            .and_then(|v| v.as_str())
        {
            let _ = crate::availability::validate_requested_execution_capability(Some(ec_raw))?;
        }
        let enforced_cap = crate::availability::resolve_execution_capability(
            &next.provider_id,
            Some(&next.locality),
            false,
        );
        let direct_dm_cap = crate::availability::resolve_direct_dm_execution_capability(
            &next.provider_id,
            Some(&next.locality),
            false,
        );
        next.execution_capability = Some(enforced_cap.to_string());
        next.direct_dm_capability = Some(direct_dm_cap.to_string());
        if let Some(ad) = body.get("acceptsDelegation").and_then(|v| v.as_bool()) {
            next.accepts_delegation = ad;
        }
        if enforced_cap == "catalog_only_manual_bridge" {
            next.accepts_delegation = false;
        }
        if let Some(st) = body.get("onlineStatus").and_then(|v| v.as_str()) {
            let clean = st.trim();
            if matches!(clean, "online" | "offline" | "busy" | "error") {
                next.online_status = clean.to_string();
            }
        }
        next.isolated_fresh_session_supported =
            crate::availability::resolve_isolated_fresh_session_supported(
                &next.provider_id,
                Some(&next.locality),
            );

        // P1-1 & P1-2: Explicit per-bot Main Session Direct DM enable / revoke enforcement.
        let mut revoke_main_session_reason: Option<&'static str> = None;
        if main_auth_patch == Some(true) {
            if next.visibility_scope.as_deref() != Some("owner_only") {
                return Err(HubError::new(
                    "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN",
                    "Main session direct DM requires visibilityScope=owner_only",
                    StatusCode::FORBIDDEN,
                ));
            }
            if !next.enabled
                || next.locality != "desktop_local_node"
                || !crate::availability::supports_local_main_session_direct_dm(&next.provider_id)
            {
                return Err(HubError::new(
                    "MAIN_SESSION_NOT_AUTHORIZED",
                    "Target bot is not eligible for main session direct DM authorization",
                    StatusCode::FORBIDDEN,
                ));
            }
            if ctx.device_id.trim().is_empty() {
                return Err(HubError::new(
                    "MAIN_SESSION_NOT_AUTHORIZED",
                    "Enabling main session direct DM requires an authenticated desktop device",
                    StatusCode::FORBIDDEN,
                ));
            }
            // Verify caller device is active and is NOT a mobile/web/unknown platform.
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
            let caller_device = inner
                .security_state
                .devices
                .iter()
                .find(|d| d.tenant_id == ctx.tenant_id && d.device_id == ctx.device_id);
            let device_platform_ok = caller_device.is_some_and(|d| {
                let p = d.platform.trim().to_ascii_lowercase();
                !p.is_empty()
                    && !matches!(
                        p.as_str(),
                        "web" | "android" | "ios" | "mobile" | "unknown"
                    )
            });
            if !device_platform_ok {
                return Err(HubError::new(
                    "MAIN_SESSION_NOT_AUTHORIZED",
                    "Main session direct DM can only be enabled from the bound desktop device",
                    StatusCode::FORBIDDEN,
                ));
            }
            let Some(bound_nid) = next.execution_node_id.as_deref() else {
                return Err(HubError::new(
                    "MAIN_SESSION_NOT_AUTHORIZED",
                    "Target bot has no bound executionNodeId",
                    StatusCode::FORBIDDEN,
                ));
            };
            let bound_node_ok = inner.event_log.execution_nodes.iter().any(|n| {
                n.tenant_id == ctx.tenant_id
                    && n.node_id == bound_nid
                    && n.account_id == ctx.account_id
                    && n.owner_id == ctx.actor_id
                    && !n.device_id.is_empty()
                    && n.device_id == ctx.device_id
                    && n.status == "online"
                    && now - n.heartbeat_ms() <= DEFAULT_DESKTOP_NODE_TTL_MS
            });
            if !bound_node_ok {
                return Err(HubError::new(
                    "MAIN_SESSION_NOT_AUTHORIZED",
                    "Main session direct DM can only be enabled by the bot's online bound desktop node device",
                    StatusCode::FORBIDDEN,
                ));
            }
            if !next.main_session_direct_dm_authorized {
                next.main_session_direct_dm_authorized = true;
                next.main_session_auth_version =
                    next.main_session_auth_version.saturating_add(1);
            }
        } else if main_auth_patch == Some(false) {
            // Revocation is allowed from any active authenticated device of the same owner/account.
            revoke_main_session_reason = Some("main_session_auth_revoked_via_patch");
        }
        if next.visibility_scope.as_deref() != Some("owner_only") && prev_main_auth {
            revoke_main_session_reason = Some("bot_scope_changed_to_shared_workspace");
        }
        if let Some(caps) = body.get("capabilities").and_then(|v| v.as_array()) {
            let parsed: Vec<String> = caps
                .iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .take(32)
                .collect();
            for c in &parsed {
                assert_no_secrets(c, None)?;
            }
            next.capabilities = parsed;
        }

        let ndn = Self::find_pinned_node_display_name_locked(&inner, &ctx.tenant_id, &next);
        next.node_display_name = ndn.clone();
        next.disambiguation_label = Self::build_bot_disambiguation_label(
            &next.route.hub_id,
            &next.provider_id,
            &next.route.bot_id,
            &next.display_name,
            &next.account_alias,
            &next.locality,
            next.execution_node_id.as_deref(),
            ndn.as_deref(),
        );

        let mut undo = undo::BotUndo::capture(&inner.event_log, pos, ctx);
        let group_requested = requested_group.is_some();
        let mut record_changed = false;
        if let Some(requested) = requested_group.filter(|_| !client_syncs_groups) {
            record_changed |= inner
                .event_log
                .reported_bot_groups
                .record(ctx, route_key, requested);
        }
        let stores_user_name =
            user_rename && body.get("displayName").is_some_and(|v| v.is_string());
        if let Some(raw_name) = ignored_name {
            record_changed |= matches!(
                inner.event_log.protected_bot_names.receive_automatic_name(
                    Self::bot_name_key(&next),
                    &ctx.device_id,
                    raw_name,
                ),
                user_fields::AutomaticName::Ignore {
                    record_changed: true
                }
            );
        }
        if !stores_user_name
            && (ignored_name.is_some() || group_requested)
            && revoke_main_session_reason.is_none()
        {
            // Compare without the fields the Hub derives itself.
            let mut current = inner.event_log.bots[pos].clone();
            current.execution_capability = next.execution_capability.clone();
            current.direct_dm_capability = next.direct_dm_capability.clone();
            current.node_display_name = next.node_display_name.clone();
            current.disambiguation_label = next.disambiguation_label.clone();
            if json!(current) == json!(next) {
                // A new version or a broadcast would make the old client sync and push again.
                if record_changed {
                    if let Err(e) = self.persist_event_log(&inner) {
                        undo.restore(&mut inner, ctx);
                        return Err(e);
                    }
                }
                let out = Self::hydrate_bot_directory_item_locked(
                    &inner,
                    &ctx.tenant_id,
                    &inner.event_log.bots[pos],
                );
                let version = out.config_version;
                return Ok((out, version));
            }
        }
        if stores_user_name {
            let host_device_id = next.execution_node_id.as_deref().and_then(|nid| {
                inner
                    .event_log
                    .execution_nodes
                    .iter()
                    .find(|n| {
                        n.tenant_id == ctx.tenant_id
                            && n.node_id == nid
                            && n.account_id == ctx.account_id
                            && !n.device_id.is_empty()
                    })
                    .map(|n| n.device_id.clone())
            });
            inner.event_log.protected_bot_names.record_user_edit(
                Self::bot_name_key(&next),
                user_fields::UserNameEdit {
                    editor_device_id: &ctx.device_id,
                    host_device_id: host_device_id.as_deref(),
                    previous_name: &prev_name,
                },
            );
        }

        inner.evicted_config = Some(Vec::new());
        let delegation_disabled = prev_accepts_delegation && !next.accepts_delegation;
        let mut staged_hub_events: Vec<HubEvent> = Vec::new();
        let mut staged_config_events: Vec<ConfigSyncEventRecord> = Vec::new();

        inner.event_log.bots[pos] = next.clone();
        if let Some(reason) = revoke_main_session_reason {
            let main_staged = self.revoke_main_session_locked(
                &mut inner,
                &ctx.tenant_id,
                &ctx.account_id,
                &ctx.actor_id,
                &ctx.device_id,
                route_key,
                reason,
                false,
                now,
            );
            undo.main_session_nodes
                .extend(main_staged.pruned_node_keys);
            staged_hub_events.extend(main_staged.hub_events);
            staged_config_events.extend(main_staged.config_events);
            next = inner.event_log.bots[pos].clone();
        }
        if delegation_disabled {
            // Server-authoritative orthogonal teardown (`RHEA-789` Round 1 P0):
            // Prune ONLY `exposed_bot_keys` (NEVER `direct_dm_bot_keys` or `catalog_bot_keys`)
            // and cancel only non-DirectDm group/collab relay jobs targeting this bot.
            let mut pruned_nodes: Vec<(String, Vec<String>, Vec<String>, Vec<String>)> = Vec::new();
            for (i, node) in inner.event_log.execution_nodes.iter_mut().enumerate() {
                if node.tenant_id == ctx.tenant_id && node.account_id == ctx.account_id {
                    let before_exp = node.exposed_bot_keys.len();
                    undo.nodes.extend(
                        node.exposed_bot_keys
                            .iter()
                            .enumerate()
                            .filter(|(_, k)| *k == route_key)
                            .map(|(k, _)| (i, k)),
                    );
                    node.exposed_bot_keys.retain(|k| k != route_key);
                    if node.exposed_bot_keys.len() != before_exp {
                        pruned_nodes.push((
                            node.node_id.clone(),
                            node.exposed_bot_keys.clone(),
                            node.direct_dm_bot_keys.clone(),
                            node.catalog_bot_keys.clone(),
                        ));
                    }
                }
            }
            let revoked_relay_evs = Self::revoke_group_relay_jobs_matching_locked(
                &mut inner,
                &ctx.tenant_id,
                now,
                "COLLAB_PERMISSION_REVOKED",
                "Bot acceptsDelegation disabled",
                |job| {
                    job.target_route_key == route_key
                        && job.job_purpose != RelayJobPurpose::DirectDm
                },
            );
            staged_hub_events.extend(revoked_relay_evs);
            if !pruned_nodes.is_empty() {
                let is_owner_only = next.visibility_scope.as_deref() == Some("owner_only");
                let owner_is_isolated =
                    Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id)
                        .map(|p| {
                            p.collaboration_mode != "shared_workspace"
                                || !p.workspace_id.as_deref().is_some_and(|ws| {
                                    Self::is_active_workspace_member_locked(
                                        &inner,
                                        &ctx.tenant_id,
                                        ws,
                                        &ctx.account_id,
                                    )
                                })
                        })
                        .unwrap_or(true);
                let node_audience = if is_owner_only || owner_is_isolated {
                    "account_only"
                } else {
                    "collaborators"
                };
                for (nid, remaining_exposed, remaining_dm, remaining_catalog) in &pruned_nodes {
                    let mut np = serde_json::Map::new();
                    np.insert("nodeId".into(), json!(nid));
                    np.insert("accountId".into(), json!(ctx.account_id));
                    np.insert("prunedBotRouteKey".into(), json!(route_key));
                    np.insert("exposedBotKeys".into(), json!(remaining_exposed));
                    np.insert("directDmBotKeys".into(), json!(remaining_dm));
                    np.insert("catalogBotKeys".into(), json!(remaining_catalog));
                    let cnp_opt = if node_audience == "account_only" {
                        None
                    } else {
                        let shared_exposed = Self::filter_shared_exposed_bot_keys_locked(
                            &inner,
                            &ctx.tenant_id,
                            &ctx.account_id,
                            remaining_exposed,
                        );
                        let shared_dm = Self::filter_shared_exposed_bot_keys_locked(
                            &inner,
                            &ctx.tenant_id,
                            &ctx.account_id,
                            remaining_dm,
                        );
                        let shared_catalog = Self::filter_shared_exposed_bot_keys_locked(
                            &inner,
                            &ctx.tenant_id,
                            &ctx.account_id,
                            remaining_catalog,
                        );
                        let mut cnp = np.clone();
                        cnp.insert("exposedBotKeys".into(), json!(shared_exposed));
                        cnp.insert("directDmBotKeys".into(), json!(shared_dm));
                        cnp.insert("catalogBotKeys".into(), json!(shared_catalog));
                        Some(cnp)
                    };
                    let (_, node_cfg_rec) = self.record_config_event_locked(
                        &mut inner,
                        &ctx.tenant_id,
                        &ctx.account_id,
                        node_audience,
                        None,
                        "node",
                        "config.changed",
                        &format!("node:{}", nid),
                        &ctx.actor_id,
                        &ctx.device_id,
                        now,
                        np,
                        cnp_opt,
                    );
                    staged_config_events.push(node_cfg_rec);
                }
            }
        }
        if narrowed_to_owner_only {
            for (i, g) in inner.event_log.workspace_grants.iter_mut().enumerate() {
                if g.tenant_id.as_deref() == Some(ctx.tenant_id.as_str())
                    && (g.source.route_key() == route_key || g.target.route_key() == route_key)
                    && g.revoked_at_ms.is_none()
                {
                    undo.grants.push(i);
                    g.revoked_at_ms = Some(now);
                }
            }
            let revoked_relay_evs = Self::revoke_group_relay_jobs_matching_locked(
                &mut inner,
                &ctx.tenant_id,
                now,
                "COLLAB_PERMISSION_REVOKED",
                "Bot scope narrowed to owner_only",
                |job| {
                    job.target_route_key == route_key
                        && job.source_account_id != job.target_route.account_id
                },
            );
            staged_hub_events.extend(revoked_relay_evs);
            let mut rev_payload = serde_json::Map::new();
            rev_payload.insert("route".into(), json!(next.route));
            rev_payload.insert("routeKey".into(), json!(next.route_key));
            rev_payload.insert("revoked".into(), json!(true));
            rev_payload.insert("reason".into(), json!("bot_scope_owner_only"));
            let collab_rev = rev_payload.clone();
            let (_, rev_cfg_rec) = self.record_config_event_locked(
                &mut inner,
                &ctx.tenant_id,
                &ctx.account_id,
                "collaborators",
                None,
                "bot",
                "bot.revoked",
                &format!("bot:{}", next.route_key),
                &ctx.actor_id,
                &ctx.device_id,
                now,
                rev_payload,
                Some(collab_rev),
            );
            staged_config_events.push(rev_cfg_rec);
        }
        // Stage shared non-secret metadata sync to any active backing cloud connector record so
        // `/directory/bots` and `/connectors` remain a single source of truth (RHEA-791).
        // Snapshot the pre-change record for atomic compensating rollback if either persist fails.
        let prev_connector: Option<(String, StoredConnectorRecord)> = inner
            .vault
            .records
            .values()
            .find(|r| {
                !r.revoked
                    && r.tenant_id == ctx.tenant_id
                    && r.owner_id == ctx.actor_id
                    && r.hub_id == next.route.hub_id
                    && r.provider_id == next.route.provider_id
                    && r.account_id == next.route.account_id
                    && r.bot_id == next.route.bot_id
            })
            .map(|r| (r.connector_id.clone(), r.clone()));
        let synced_connector_id: Option<String> =
            prev_connector.as_ref().map(|(cid, _)| cid.clone());
        let synced_connector_view: Option<CloudConnectorPublicView> = synced_connector_id
            .as_deref()
            .and_then(|cid| inner.vault.records.get_mut(cid))
            .map(|rec| {
                if rec.alias != next.display_name {
                    rec.alias = next.display_name.clone();
                }
                if body.get("avatar").is_some() {
                    rec.config.avatar = next.avatar.clone();
                }
                if body.get("role").is_some() {
                    rec.config.role = next.role.clone();
                }
                if group_requested {
                    rec.config.group_id = next.group_id.clone();
                }
                rec.updated_at_ms = now;
                ConnectorVaultState::to_public_view(rec)
            });

        let hydrated_next =
            Self::hydrate_bot_directory_item_locked(&inner, &ctx.tenant_id, &next);
        let (cfg_seq, projected_cfg_events) = self.project_bot_update_staged_locked(
            &mut inner,
            ctx,
            &hydrated_next,
            Some(&prev_name),
            synced_connector_view.as_ref(),
            false,
            now,
        );
        staged_config_events.extend(projected_cfg_events);
        inner.event_log.bots[pos].config_version = cfg_seq;
        if let Some(ref cid) = synced_connector_id {
            if let Some(rec) = inner.vault.records.get_mut(cid) {
                rec.config_version = cfg_seq;
            }
            if let Err(e) = self.persist_vault(&inner) {
                undo.restore(&mut inner, ctx);
                if let Some((prev_cid, prev_rec)) = prev_connector {
                    inner.vault.records.insert(prev_cid, prev_rec);
                }
                return Err(e);
            }
            if let Err(e) = self.persist_event_log(&inner) {
                undo.restore(&mut inner, ctx);
                if let Some((prev_cid, prev_rec)) = prev_connector {
                    inner.vault.records.insert(prev_cid, prev_rec);
                }
                if let Err(comp_err) = self.persist_vault(&inner) {
                    inner.pending_compensation.vault_rollback_pending = true;
                    return Err(HubError::internal(format!(
                        "Event log persist failed ({}) and compensating vault rollback failed ({}); locked fail-closed until storage recovery completes",
                        e.message, comp_err.message
                    )));
                }
                return Err(e);
            }
        } else if let Err(e) = self.persist_event_log(&inner) {
            undo.restore(&mut inner, ctx);
            return Err(e);
        }

        inner.evicted_config = None;
        // Broadcast ONLY after all durable persistence has succeeded.
        for ev in &staged_hub_events {
            self.broadcast_event_locked(&inner, ev);
        }
        for cfg_rec in &staged_config_events {
            self.broadcast_config_event_locked(&inner, cfg_rec);
        }
        let out = Self::hydrate_bot_directory_item_locked(
            &inner,
            &ctx.tenant_id,
            &inner.event_log.bots[pos],
        );
        drop(inner);

        if delegation_disabled {
            let rk = route_key.to_string();
            let _ = self.revoke_collab_runs_matching(
                &ctx.tenant_id,
                "delegation_disabled",
                |run, _| run.target_route_key == rk,
                |thread| thread.target_route_key == rk,
            );
        }
        if narrowed_to_owner_only {
            let rk = route_key.to_string();
            let _ = self.revoke_collab_runs_matching(
                &ctx.tenant_id,
                "bot_scope_owner_only",
                |run, _| {
                    let cross = run.caller_route.account_id != run.target_route.account_id;
                    cross && (run.target_route_key == rk || run.caller_route_key == rk)
                },
                |thread| {
                    let cross = thread.caller_route.account_id != thread.target_route.account_id;
                    cross && (thread.target_route_key == rk || thread.caller_route_key == rk)
                },
            );
        }
        Ok((out, cfg_seq))
    }

    /// Atomic Bot directory revocation & unbind (`RHEA-745` / `RHEA-750` Gap #5):
    /// 1. Immediately disables the bot & removes it from all shared directory/contact/friend/availability views;
    /// 2. Synchronously prunes `route_key` from every owned `execution_nodes[*].exposed_bot_keys`;
    /// 3. Immediately revokes active `group_relay_jobs` and `FriendCollabRun`s (`revoked_cancelled` / `COLLAB_PERMISSION_REVOKED`);
    /// 4. Broadcasts `bot.revoked`, `node` `config.changed`, and `group_relay.job_updated` over WS;
    /// 5. Preserves owner private DM history & local credentials untouched.
    pub fn revoke_bot_directory_entry(
        &self,
        ctx: &RequestContext,
        route_key: &str,
        reason_opt: Option<&str>,
    ) -> HubResult<Value> {
        self.revoke_bot_directory_entry_with_options(ctx, route_key, reason_opt, None, false)
    }

    /// Atomic Bot directory revocation / explicit single-entry tombstone (`RHEA-769` P1-3).
    /// When `is_tombstone == true` or `caller_node_id_opt.is_some()`, enforces strict
    /// `bot.execution_node_id == caller_node_id` verification for `desktop_local_node` bots
    /// to prevent accidental cross-device / empty-list diff deletions.
    pub fn revoke_bot_directory_entry_with_options(
        &self,
        ctx: &RequestContext,
        route_key: &str,
        reason_opt: Option<&str>,
        caller_node_id_opt: Option<&str>,
        is_tombstone: bool,
    ) -> HubResult<Value> {
        let reason = reason_opt
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(if is_tombstone {
                "bot_directory_tombstoned"
            } else {
                "bot_directory_revoked"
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
        let now = now_ms();

        let manage_saved;
        let (
            bot_out,
            already_revoked,
            pruned_node_ids,
            revoked_grant_count,
            revoked_group_relay_count,
            cfg_seq,
        ) = {
            let mut inner = self.inner.write().unwrap();
            self.reconcile_pending_compensation_locked(&mut inner)?;
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

            let pos = inner
                .event_log
                .bots
                .iter()
                .position(|b| b.tenant_id == ctx.tenant_id && b.route_key == route_key)
                .ok_or_else(|| HubError::not_found("Bot not found"))?;
            if inner.event_log.bots[pos].route.account_id != ctx.account_id {
                return Err(HubError::forbidden(
                    "Cannot revoke a bot owned by another account",
                ));
            }

            if is_tombstone || clean_caller_node_id.is_some() {
                let target_bot = &inner.event_log.bots[pos];
                if target_bot.locality == "desktop_local_node" {
                    let Some(cnid) = clean_caller_node_id else {
                        return Err(HubError::with_details(
                            "EXECUTION_NODE_MISMATCH",
                            "Explicit tombstone of a desktop_local_node bot requires callerNodeId / executionNodeId matching the bound node",
                            StatusCode::FORBIDDEN,
                            json!({
                                "routeKey": route_key,
                                "expectedExecutionNodeId": target_bot.execution_node_id
                            }),
                        ));
                    };
                    if target_bot.execution_node_id.as_deref() != Some(cnid) {
                        return Err(HubError::with_details(
                            "EXECUTION_NODE_MISMATCH",
                            "Tombstone caller executionNodeId does not match bot's bound executionNodeId",
                            StatusCode::FORBIDDEN,
                            json!({
                                "routeKey": route_key,
                                "callerNodeId": cnid,
                                "expectedExecutionNodeId": target_bot.execution_node_id
                            }),
                        ));
                    }
                    if let Some(node_rec) = inner.event_log.execution_nodes.iter().find(|n| {
                        n.tenant_id == ctx.tenant_id && n.node_id == cnid
                    }) {
                        if node_rec.account_id != ctx.account_id
                            || node_rec.owner_id != ctx.actor_id
                            || (!node_rec.device_id.is_empty()
                                && node_rec.device_id != ctx.device_id)
                        {
                            return Err(HubError::new(
                                "EXECUTION_NODE_MISMATCH",
                                "Caller device does not own the target executionNodeId",
                                StatusCode::FORBIDDEN,
                            ));
                        }
                    }
                }
            }

            let already_revoked = !inner.event_log.bots[pos].enabled;
            // Capture pre-revocation visibility BEFORE mutating `visibility_scope` so we never
            // broadcast private `owner_only` routeKeys/displayNames to workspace collaborators!
            let was_owner_only =
                inner.event_log.bots[pos].visibility_scope.as_deref() == Some("owner_only");
            let owner_is_isolated =
                Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id)
                    .map(|p| {
                        p.collaboration_mode != "shared_workspace"
                            || !p.workspace_id.as_deref().is_some_and(|ws| {
                                Self::is_active_workspace_member_locked(
                                    &inner,
                                    &ctx.tenant_id,
                                    ws,
                                    &ctx.account_id,
                                )
                            })
                    })
                    .unwrap_or(true);
            let revoke_audience = if was_owner_only || owner_is_isolated {
                "account_only"
            } else {
                "collaborators"
            };
            // The bot goes away even if this fails; `manage_end` below then reports it.
            let _ = self.manage_begin_bot(&mut inner, &ctx.tenant_id, route_key);
            // P1-1: Atomically revoke main-session direct DM authorization before generic bot disable teardown.
            let main_revoke_staged = self.revoke_main_session_locked(
                &mut inner,
                &ctx.tenant_id,
                &ctx.account_id,
                &ctx.actor_id,
                &ctx.device_id,
                route_key,
                reason,
                false,
                now,
            );
            {
                let bot = &mut inner.event_log.bots[pos];
                bot.enabled = false;
                bot.accepts_delegation = false;
                bot.online_status = "offline".to_string();
                bot.visibility_scope = Some("owner_only".to_string());
                bot.workspace_id = None;
                bot.revoked_at_ms = bot.revoked_at_ms.or(Some(now));
                if is_tombstone {
                    bot.tombstoned_at_ms = bot.tombstoned_at_ms.or(Some(now));
                }
            }
            let bot_snap = inner.event_log.bots[pos].clone();

            // 2. Prune from `exposed_bot_keys`, `direct_dm_bot_keys`, and `catalog_bot_keys` of all owned execution nodes
            let mut pruned_nodes: Vec<(String, Vec<String>, Vec<String>, Vec<String>)> = Vec::new();
            for node in &mut inner.event_log.execution_nodes {
                if node.tenant_id == ctx.tenant_id && node.account_id == ctx.account_id {
                    let before_exp = node.exposed_bot_keys.len();
                    let before_dm = node.direct_dm_bot_keys.len();
                    let before_cat = node.catalog_bot_keys.len();
                    node.exposed_bot_keys.retain(|k| k != route_key);
                    node.direct_dm_bot_keys.retain(|k| k != route_key);
                    node.catalog_bot_keys.retain(|k| k != route_key);
                    if node.exposed_bot_keys.len() != before_exp
                        || node.direct_dm_bot_keys.len() != before_dm
                        || node.catalog_bot_keys.len() != before_cat
                    {
                        pruned_nodes.push((
                            node.node_id.clone(),
                            node.exposed_bot_keys.clone(),
                            node.direct_dm_bot_keys.clone(),
                            node.catalog_bot_keys.clone(),
                        ));
                    }
                }
            }

            // Revoke matching workspace grants & delegations
            let mut revoked_grant_count = 0usize;
            for g in &mut inner.event_log.workspace_grants {
                if g.tenant_id.as_deref() == Some(ctx.tenant_id.as_str())
                    && (g.source.route_key() == route_key || g.target.route_key() == route_key)
                    && g.revoked_at_ms.is_none()
                {
                    g.revoked_at_ms = Some(now);
                    revoked_grant_count += 1;
                }
            }
            for del in &mut inner.event_log.delegations {
                if del.tenant_id == ctx.tenant_id
                    && (del.target_route_key == route_key
                        || del
                            .caller_route
                            .as_ref()
                            .is_some_and(|r| r.route_key() == route_key))
                    && del.status != "revoked"
                {
                    del.status = "revoked".to_string();
                    del.revoked_at_ms = Some(now);
                    del.revoked_reason = Some(reason.to_string());
                }
            }

            // 3a. Immediately cancel active group_relay_jobs targeting this bot
            let revoked_relay_events = Self::revoke_group_relay_jobs_matching_locked(
                &mut inner,
                &ctx.tenant_id,
                now,
                "COLLAB_PERMISSION_REVOKED",
                &format!("Bot revoked ({})", reason),
                |job| job.target_route_key == route_key,
            );
            let revoked_group_relay_count =
                main_revoke_staged.hub_events.len() + revoked_relay_events.len();
            for ev in &main_revoke_staged.hub_events {
                self.broadcast_event_locked(&inner, ev);
            }
            for ev in &revoked_relay_events {
                self.broadcast_event_locked(&inner, ev);
            }
            for cfg_rec in &main_revoke_staged.config_events {
                self.broadcast_config_event_locked(&inner, cfg_rec);
            }

            // 4. Broadcast bot.revoked & node config.changed with strict audience isolation
            let pruned_node_ids: Vec<String> =
                pruned_nodes.iter().map(|(nid, _, _, _)| nid.clone()).collect();
            let mut rev_payload = serde_json::Map::new();
            rev_payload.insert("route".into(), json!(bot_snap.route));
            rev_payload.insert("routeKey".into(), json!(bot_snap.route_key));
            rev_payload.insert("displayName".into(), json!(bot_snap.display_name));
            rev_payload.insert("enabled".into(), json!(false));
            rev_payload.insert("acceptsDelegation".into(), json!(false));
            rev_payload.insert("onlineStatus".into(), json!("offline"));
            rev_payload.insert("revoked".into(), json!(true));
            if is_tombstone {
                rev_payload.insert("tombstone".into(), json!(true));
                if let Some(ts) = bot_snap.tombstoned_at_ms {
                    rev_payload.insert("tombstonedAtMs".into(), json!(ts));
                }
            }
            rev_payload.insert("reason".into(), json!(reason));
            rev_payload.insert("prunedNodeIds".into(), json!(pruned_node_ids));
            let collab_rev_payload = if revoke_audience == "account_only" {
                None
            } else {
                Some(rev_payload.clone())
            };
            let cfg_seq = self.record_and_broadcast_config_event_locked(
                &mut inner,
                &ctx.tenant_id,
                &ctx.account_id,
                revoke_audience,
                None,
                "bot",
                "bot.revoked",
                &format!("bot:{}", bot_snap.route_key),
                &ctx.actor_id,
                &ctx.device_id,
                now,
                rev_payload,
                collab_rev_payload,
            );
            inner.event_log.bots[pos].config_version = cfg_seq;

            for (nid, remaining_exposed, remaining_dm, remaining_catalog) in &pruned_nodes {
                let mut np = serde_json::Map::new();
                np.insert("nodeId".into(), json!(nid));
                np.insert("accountId".into(), json!(ctx.account_id));
                np.insert("prunedBotRouteKey".into(), json!(route_key));
                np.insert("exposedBotKeys".into(), json!(remaining_exposed));
                np.insert("directDmBotKeys".into(), json!(remaining_dm));
                np.insert("catalogBotKeys".into(), json!(remaining_catalog));
                let cnp_opt = if revoke_audience == "account_only" {
                    None
                } else {
                    let shared_exposed = Self::filter_shared_exposed_bot_keys_locked(
                        &inner,
                        &ctx.tenant_id,
                        &ctx.account_id,
                        remaining_exposed,
                    );
                    let shared_dm = Self::filter_shared_exposed_bot_keys_locked(
                        &inner,
                        &ctx.tenant_id,
                        &ctx.account_id,
                        remaining_dm,
                    );
                    let shared_catalog = Self::filter_shared_exposed_bot_keys_locked(
                        &inner,
                        &ctx.tenant_id,
                        &ctx.account_id,
                        remaining_catalog,
                    );
                    let mut cnp = np.clone();
                    cnp.insert("exposedBotKeys".into(), json!(shared_exposed));
                    cnp.insert("directDmBotKeys".into(), json!(shared_dm));
                    cnp.insert("catalogBotKeys".into(), json!(shared_catalog));
                    Some(cnp)
                };
                self.record_and_broadcast_config_event_locked(
                    &mut inner,
                    &ctx.tenant_id,
                    &ctx.account_id,
                    revoke_audience,
                    None,
                    "node",
                    "config.changed",
                    &format!("node:{}", nid),
                    &ctx.actor_id,
                    &ctx.device_id,
                    now,
                    np,
                    cnp_opt,
                );
            }

            Self::push_audit(
                &mut inner,
                "bot.revoked",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("bot"),
                Some(route_key),
                Some("COLLAB_PERMISSION_REVOKED"),
            );
            let out = Self::hydrate_bot_directory_item_locked(
                &inner,
                &ctx.tenant_id,
                &inner.event_log.bots[pos],
            );
            self.persist_event_log(&inner)?;
            self.persist_security_state(&mut inner)?;
            manage_saved = self.manage_end(&mut inner);
            (
                out,
                already_revoked,
                pruned_node_ids,
                revoked_grant_count,
                revoked_group_relay_count,
                cfg_seq,
            )
        };

        // 3b. Immediately cancel matching FriendCollabRuns & Local Relay collab leases outside lock
        let rk_owned = route_key.to_string();
        let (revoked_collab_run_count, revoked_collab_thread_count) = self
            .revoke_collab_runs_matching(
                &ctx.tenant_id,
                reason,
                |run, _| run.target_route_key == rk_owned || run.caller_route_key == rk_owned,
                |thread| {
                    thread.target_route_key == rk_owned || thread.caller_route_key == rk_owned
                },
            )?;
        manage_saved?;

        Ok(json!({
            "ok": true,
            "revoked": true,
            "tombstone": is_tombstone,
            "alreadyRevoked": already_revoked,
            "routeKey": route_key,
            "bot": bot_out,
            "prunedNodeIds": pruned_node_ids,
            "revokedCollabRunCount": revoked_collab_run_count,
            "revokedCollabThreadCount": revoked_collab_thread_count,
            "revokedGroupRelayJobCount": revoked_group_relay_count,
            "revokedGrantCount": revoked_grant_count,
            "dmHistoryPreserved": true,
            "credentialsIsolated": true,
            "configSeq": cfg_seq
        }))
    }

    /// Persisted friend-pair isolation (`EventLogSnapshot.isolated_friend_pairs`).
    pub fn friend_pair_storage_key(tenant_id: &str, a_key: &str, b_key: &str) -> String {
        if a_key <= b_key {
            format!("{}::{}::{}", tenant_id, a_key, b_key)
        } else {
            format!("{}::{}::{}", tenant_id, b_key, a_key)
        }
    }

    pub fn is_friend_pair_isolated(&self, tenant_id: &str, a_key: &str, b_key: &str) -> bool {
        let key = Self::friend_pair_storage_key(tenant_id, a_key, b_key);
        let inner = self.inner.read().unwrap();
        inner
            .event_log
            .isolated_friend_pairs
            .iter()
            .any(|k| k == &key)
    }

    pub fn set_friend_pair_isolation(
        &self,
        ctx: &RequestContext,
        caller_route: &BotRouteTuple,
        target_route: &BotRouteTuple,
        isolated: bool,
    ) -> HubResult<Value> {
        if caller_route.account_id != ctx.account_id && target_route.account_id != ctx.account_id {
            return Err(HubError::forbidden(
                "Caller may only modify friend isolation policies involving their own account",
            ));
        }
        let caller_key = caller_route.route_key();
        let target_key = target_route.route_key();
        let pair_key = Self::friend_pair_storage_key(&ctx.tenant_id, &caller_key, &target_key);
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        if isolated {
            if !inner
                .event_log
                .isolated_friend_pairs
                .iter()
                .any(|k| k == &pair_key)
            {
                inner.event_log.isolated_friend_pairs.push(pair_key);
            }
        } else {
            inner
                .event_log
                .isolated_friend_pairs
                .retain(|k| k != &pair_key);
        }

        let mut payload = serde_json::Map::new();
        payload.insert("callerRouteKey".into(), json!(caller_key));
        payload.insert("targetRouteKey".into(), json!(target_key));
        payload.insert("isolated".into(), json!(isolated));
        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &ctx.account_id,
            "account_only",
            None,
            "friends",
            "config.changed",
            &format!("friends:{}", caller_key),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            payload,
            None,
        );
        Self::push_audit(
            &mut inner,
            "friends.updated",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("bot"),
            Some(&target_key),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        drop(inner);
        if isolated {
            let ck = caller_key.clone();
            let tk = target_key.clone();
            let _ = self.revoke_collab_runs_matching(
                &ctx.tenant_id,
                "friend_relationship_isolated",
                |run, _| {
                    (run.caller_route_key == ck && run.target_route_key == tk)
                        || (run.caller_route_key == tk && run.target_route_key == ck)
                },
                |thread| {
                    (thread.caller_route_key == ck && thread.target_route_key == tk)
                        || (thread.caller_route_key == tk && thread.target_route_key == ck)
                },
            );
        }
        Ok(json!({
            "callerRouteKey": caller_key,
            "targetRouteKey": target_key,
            "isolated": isolated,
            "configSeq": cfg_seq
        }))
    }

    pub fn list_bot_groups(&self, ctx: &RequestContext) -> Vec<BotGroupRecord> {
        let inner = self.inner.read().unwrap();
        let mut out: Vec<BotGroupRecord> = inner
            .event_log
            .bot_groups
            .iter()
            .filter(|g| g.tenant_id == ctx.tenant_id && g.account_id == ctx.account_id)
            .cloned()
            .collect();
        out.sort_by(BotGroupRecord::display_order);
        out
    }

    /// Lightweight atomic batch reorder within the existing `/api/hub/v1/bot-groups` table (`RHEA-769` P1-1).
    /// Enforces cross-account 403, `assert_no_secrets`, `account_only` broadcast, and monotonic `configVersion`.
    pub fn reorder_bot_groups(
        &self,
        ctx: &RequestContext,
        orders: Vec<(String, i32)>,
    ) -> HubResult<(Vec<BotGroupRecord>, u64)> {
        if orders.is_empty() || orders.len() > 128 {
            return Err(HubError::invalid_input(
                "orders must contain 1-128 { groupId, sortOrder } items",
            ));
        }
        for (gid, _) in &orders {
            let clean = gid.trim();
            if !is_valid_entity_id(clean) {
                return Err(HubError::invalid_input("Invalid groupId in orders"));
            }
            assert_no_secrets(clean, None)?;
        }

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        // Atomic pre-validation of existence & account ownership
        let mut indices: Vec<(usize, i32)> = Vec::with_capacity(orders.len());
        for (gid, sort_order) in &orders {
            let clean = gid.trim();
            let idx = inner
                .event_log
                .bot_groups
                .iter()
                .position(|g| g.tenant_id == ctx.tenant_id && g.group_id == clean)
                .ok_or_else(|| HubError::not_found(format!("Bot group not found: {}", clean)))?;
            if inner.event_log.bot_groups[idx].account_id != ctx.account_id {
                return Err(HubError::forbidden(
                    "Cannot reorder a bot group owned by another account",
                ));
            }
            indices.push((idx, *sort_order));
        }

        let mut reordered_summary: Vec<Value> = Vec::with_capacity(indices.len());
        for &(idx, sort_order) in &indices {
            let g = &mut inner.event_log.bot_groups[idx];
            g.sort_order = sort_order;
            g.updated_at_ms = now;
            reordered_summary.push(json!({
                "groupId": g.group_id,
                "sortOrder": g.sort_order
            }));
        }

        let mut payload = serde_json::Map::new();
        payload.insert("reordered".into(), json!(true));
        payload.insert("orders".into(), json!(reordered_summary));
        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &ctx.account_id,
            "account_only",
            None,
            "bot_group",
            "config.changed",
            &format!("bot_groups:reorder:{}", ctx.account_id),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            payload,
            None,
        );
        for &(idx, _) in &indices {
            inner.event_log.bot_groups[idx].config_version = cfg_seq;
        }
        Self::push_audit(
            &mut inner,
            "bot_group.updated",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("bot_group"),
            None,
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        let mut out: Vec<BotGroupRecord> = inner
            .event_log
            .bot_groups
            .iter()
            .filter(|g| g.tenant_id == ctx.tenant_id && g.account_id == ctx.account_id)
            .cloned()
            .collect();
        out.sort_by(BotGroupRecord::display_order);
        Ok((out, cfg_seq))
    }

    pub(crate) fn filter_shared_exposed_bot_keys_locked(
        inner: &HubInner,
        tenant_id: &str,
        owner_account_id: &str,
        keys: &[String],
    ) -> Vec<String> {
        keys.iter()
            .filter(|k| {
                inner.event_log.bots.iter().any(|b| {
                    b.tenant_id == tenant_id
                        && b.route.account_id == owner_account_id
                        && b.route_key == **k
                        && b.enabled
                        && b.visibility_scope.as_deref() != Some("owner_only")
                })
            })
            .cloned()
            .collect()
    }

    fn resolve_bot_online_status_locked(
        inner: &HubInner,
        tenant_id: &str,
        bot: &HubBotDirectoryItem,
    ) -> String {
        if !bot.enabled {
            return "offline".to_string();
        }
        if bot.locality == "cloud_bot" {
            return bot.online_status.clone();
        }
        let now = now_ms();
        let conn_state = crate::availability::effective_connector_state_for_bot(bot);
        let node = Self::find_matching_node_for_bot_locked(inner, tenant_id, bot)
            .or_else(|| Self::find_matching_node_for_direct_dm_bot_locked(inner, tenant_id, bot))
            .or_else(|| Self::find_catalog_node_for_bot_locked(inner, tenant_id, bot));
        match node {
            None => "offline".to_string(),
            Some(n) if n.status == "offline" => "offline".to_string(),
            Some(n) if now - n.heartbeat_ms() > DEFAULT_DESKTOP_NODE_TTL_MS => {
                "offline".to_string()
            }
            Some(n)
                if !n.device_id.is_empty()
                    && Self::ensure_device_active_locked(inner, tenant_id, &n.device_id, true)
                        .is_err() =>
            {
                "offline".to_string()
            }
            Some(n) if n.status == "degraded" => "busy".to_string(),
            Some(n) if n.status == "online" => match conn_state.as_str() {
                "ready" => "online".to_string(),
                "error" => "error".to_string(),
                _ => "offline".to_string(),
            },
            Some(_) => "offline".to_string(),
        }
    }

    pub fn list_visible_bots(
        &self,
        ctx: &RequestContext,
        provider_filter: Option<&str>,
        display_name_filter: Option<&str>,
    ) -> Vec<HubBotDirectoryItem> {
        self.list_visible_bots_with_scope(ctx, provider_filter, display_name_filter, None)
    }

    pub fn list_visible_bots_with_scope(
        &self,
        ctx: &RequestContext,
        provider_filter: Option<&str>,
        display_name_filter: Option<&str>,
        scope_filter: Option<&str>,
    ) -> Vec<HubBotDirectoryItem> {
        let inner = self.inner.read().unwrap();
        let caller_policy = Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id);
        let caller_denies_dir = caller_policy
            .map(|p| p.denied.iter().any(|d| d == "DIRECTORY"))
            .unwrap_or(false);
        let shared_only = scope_filter
            .map(str::trim)
            .is_some_and(|s| s.eq_ignore_ascii_case("shared"));

        let mut seen_route_keys: HashSet<String> = HashSet::new();
        let mut out = Vec::new();
        for bot in &inner.event_log.bots {
            if bot.tenant_id != ctx.tenant_id || !bot.enabled {
                continue;
            }
            if !seen_route_keys.insert(bot.route_key.clone()) {
                continue;
            }
            let is_owner_only = bot.visibility_scope.as_deref() == Some("owner_only");
            let is_self = bot.route.account_id == ctx.account_id;
            if shared_only
                && (is_owner_only
                    || bot.collaboration_mode != "shared_workspace"
                    || bot.workspace_id.is_none())
            {
                continue;
            }
            if !is_self {
                if is_owner_only || caller_denies_dir {
                    continue;
                }
                if !Self::can_accounts_collaborate_locked(
                    &inner,
                    &ctx.tenant_id,
                    &ctx.account_id,
                    &bot.route.account_id,
                ) {
                    continue;
                }
                if let Some(tp) =
                    Self::find_account_policy(&inner, &ctx.tenant_id, &bot.route.account_id)
                {
                    if tp.denied.iter().any(|d| d == "DIRECTORY") {
                        continue;
                    }
                }
            }
            if let Some(pf) = provider_filter {
                if bot.provider_id != pf {
                    continue;
                }
            }
            if let Some(df) = display_name_filter {
                if bot.display_name != df {
                    continue;
                }
            }
            let mut item = Self::hydrate_bot_directory_item_locked(&inner, &ctx.tenant_id, bot);
            if !is_self {
                item.group_id = None;
                item.main_session_direct_dm_authorized = false;
                item.main_session_auth_version = 0;
            }
            out.push(item);
        }
        out
    }

    pub fn report_execution_node_status(
        &self,
        ctx: &RequestContext,
        node_id: &str,
        display_name: &str,
        platform: &str,
        status: &str,
        exposed_bot_keys: Vec<String>,
        offline_reason: Option<String>,
    ) -> HubResult<HubExecutionNodeStatus> {
        self.report_execution_node_status_with_workspaces(
            ctx,
            node_id,
            display_name,
            platform,
            status,
            exposed_bot_keys,
            offline_reason,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn report_execution_node_status_with_workspaces(
        &self,
        ctx: &RequestContext,
        node_id: &str,
        display_name: &str,
        platform: &str,
        status: &str,
        exposed_bot_keys: Vec<String>,
        offline_reason: Option<String>,
        authorized_workspaces_opt: Option<Vec<AuthorizedNodeWorkspace>>,
    ) -> HubResult<HubExecutionNodeStatus> {
        self.report_execution_node_status_full(
            ctx,
            node_id,
            display_name,
            platform,
            status,
            exposed_bot_keys,
            offline_reason,
            authorized_workspaces_opt,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn report_execution_node_status_full(
        &self,
        ctx: &RequestContext,
        node_id: &str,
        display_name: &str,
        platform: &str,
        status: &str,
        exposed_bot_keys: Vec<String>,
        offline_reason: Option<String>,
        authorized_workspaces_opt: Option<Vec<AuthorizedNodeWorkspace>>,
        relay_media_capabilities_opt: Option<RelayMediaCapabilities>,
    ) -> HubResult<HubExecutionNodeStatus> {
        self.report_execution_node_status_v2(
            ctx,
            node_id,
            display_name,
            platform,
            status,
            exposed_bot_keys,
            Vec::new(),
            offline_reason,
            authorized_workspaces_opt,
            relay_media_capabilities_opt,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn report_execution_node_status_v2(
        &self,
        ctx: &RequestContext,
        node_id: &str,
        display_name: &str,
        platform: &str,
        status: &str,
        exposed_bot_keys: Vec<String>,
        catalog_bot_keys: Vec<String>,
        offline_reason: Option<String>,
        authorized_workspaces_opt: Option<Vec<AuthorizedNodeWorkspace>>,
        relay_media_capabilities_opt: Option<RelayMediaCapabilities>,
    ) -> HubResult<HubExecutionNodeStatus> {
        self.report_execution_node_status_v3(
            ctx,
            node_id,
            display_name,
            platform,
            status,
            exposed_bot_keys,
            Vec::new(),
            catalog_bot_keys,
            offline_reason,
            authorized_workspaces_opt,
            relay_media_capabilities_opt,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn report_execution_node_status_v3(
        &self,
        ctx: &RequestContext,
        node_id: &str,
        display_name: &str,
        platform: &str,
        status: &str,
        exposed_bot_keys: Vec<String>,
        direct_dm_bot_keys: Vec<String>,
        catalog_bot_keys: Vec<String>,
        offline_reason: Option<String>,
        authorized_workspaces_opt: Option<Vec<AuthorizedNodeWorkspace>>,
        relay_media_capabilities_opt: Option<RelayMediaCapabilities>,
    ) -> HubResult<HubExecutionNodeStatus> {
        self.report_execution_node_status_v4(
            ctx,
            node_id,
            display_name,
            platform,
            status,
            exposed_bot_keys,
            direct_dm_bot_keys,
            Vec::new(),
            catalog_bot_keys,
            offline_reason,
            authorized_workspaces_opt,
            relay_media_capabilities_opt,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn report_execution_node_status_v4(
        &self,
        ctx: &RequestContext,
        node_id: &str,
        display_name: &str,
        platform: &str,
        status: &str,
        exposed_bot_keys: Vec<String>,
        direct_dm_bot_keys: Vec<String>,
        main_session_direct_dm_bot_keys: Vec<String>,
        catalog_bot_keys: Vec<String>,
        offline_reason: Option<String>,
        authorized_workspaces_opt: Option<Vec<AuthorizedNodeWorkspace>>,
        relay_media_capabilities_opt: Option<RelayMediaCapabilities>,
    ) -> HubResult<HubExecutionNodeStatus> {
        let nid = node_id.trim();
        if !is_valid_entity_id(nid) {
            return Err(HubError::invalid_input("Invalid execution nodeId"));
        }
        if !matches!(platform, "mac" | "windows" | "linux") {
            return Err(HubError::invalid_input(format!(
                "Unsupported node platform: {}",
                platform
            )));
        }
        if !matches!(status, "online" | "offline" | "degraded") {
            return Err(HubError::invalid_input(format!(
                "Unsupported node status: {}",
                status
            )));
        }
        let dname = if display_name.trim().is_empty() {
            nid.to_string()
        } else {
            display_name.trim().to_string()
        };
        assert_no_secrets(&dname, None)?;
        if let Some(ref r) = offline_reason {
            assert_no_secrets(r, None)?;
        }
        if let Some(ref caps) = relay_media_capabilities_opt {
            let v = serde_json::to_value(caps)
                .map_err(|_| HubError::invalid_input("Invalid relayMediaCapabilities"))?;
            assert_no_secrets("", Some(&v))?;
        }

        let mut deduped_exposed_keys: Vec<String> = Vec::with_capacity(exposed_bot_keys.len());
        let mut deduped_direct_dm_keys: Vec<String> = Vec::with_capacity(direct_dm_bot_keys.len());
        let mut deduped_main_session_keys: Vec<String> =
            Vec::with_capacity(main_session_direct_dm_bot_keys.len());
        let mut deduped_catalog_keys: Vec<String> = Vec::with_capacity(catalog_bot_keys.len());
        // P0-1: Legacy desktops require every reported Grok key in `directDmBotKeys` / `exposedBotKeys`
        // to be echoed back in the owner heartbeat response or they call `relay.stop()` and kill
        // co-hosted `meta-muse` / `gemini-web` relays. Track those legacy keys ONLY for the owner's
        // heartbeat response echo; persisted node records, effective routing, claim grants, and
        // collaborator views NEVER retain them.
        let mut legacy_ack_direct_dm_keys: Vec<String> = Vec::new();
        let mut legacy_ack_exposed_keys: Vec<String> = Vec::new();
        for raw_k in catalog_bot_keys {
            let clean_k = raw_k.trim().to_string();
            if clean_k.is_empty() {
                continue;
            }
            assert_no_secrets(&clean_k, None)?;
            if !deduped_catalog_keys.contains(&clean_k) {
                deduped_catalog_keys.push(clean_k);
            }
        }
        for raw_k in main_session_direct_dm_bot_keys {
            let clean_k = raw_k.trim().to_string();
            if clean_k.is_empty() {
                continue;
            }
            assert_no_secrets(&clean_k, None)?;
            let provider_from_key = clean_k.split("::").nth(1).unwrap_or("");
            if !provider_from_key.is_empty()
                && !crate::availability::supports_local_main_session_direct_dm(provider_from_key)
            {
                if !deduped_catalog_keys.contains(&clean_k) {
                    deduped_catalog_keys.push(clean_k);
                }
                continue;
            }
            if !deduped_main_session_keys.contains(&clean_k) {
                deduped_main_session_keys.push(clean_k.clone());
            }
            if !deduped_catalog_keys.contains(&clean_k) {
                deduped_catalog_keys.push(clean_k);
            }
        }
        for raw_k in direct_dm_bot_keys {
            let clean_k = raw_k.trim().to_string();
            if clean_k.is_empty() {
                continue;
            }
            assert_no_secrets(&clean_k, None)?;
            // Server-authoritative enforcement (`RHEA-769` P1-2 / `RHEA-923` P0-1 & P1-3):
            // ONLY isolated fresh-session Direct DM providers (`gemini-web`, `meta-muse`) may appear
            // in persisted `direct_dm_bot_keys`; `grok` (main-session-only) is downgraded to
            // `catalog_bot_keys` in persisted state and echoed as a no-authority ack ONLY in the
            // reporting owner's heartbeat response.
            let provider_from_key = clean_k.split("::").nth(1).unwrap_or("");
            if !provider_from_key.is_empty()
                && crate::availability::requires_main_session_for_direct_dm(provider_from_key)
            {
                if !legacy_ack_direct_dm_keys.contains(&clean_k) {
                    legacy_ack_direct_dm_keys.push(clean_k.clone());
                }
                if !deduped_catalog_keys.contains(&clean_k) {
                    deduped_catalog_keys.push(clean_k);
                }
                continue;
            }
            if !provider_from_key.is_empty()
                && !crate::availability::supports_local_direct_dm_relay(provider_from_key)
            {
                if !deduped_catalog_keys.contains(&clean_k) {
                    deduped_catalog_keys.push(clean_k);
                }
                continue;
            }
            if !deduped_direct_dm_keys.contains(&clean_k) {
                deduped_direct_dm_keys.push(clean_k.clone());
            }
            if !deduped_catalog_keys.contains(&clean_k) {
                deduped_catalog_keys.push(clean_k);
            }
        }
        for raw_k in exposed_bot_keys {
            let clean_k = raw_k.trim().to_string();
            if clean_k.is_empty() {
                continue;
            }
            assert_no_secrets(&clean_k, None)?;
            // Server-authoritative enforcement (`RHEA-760` / `RHEA-789` / `RHEA-923` P0-1):
            // Only verified isolated auto-collab relay providers (`gemini-web`, `meta-muse`) with
            // `enabled && accepts_delegation` may appear in persisted `exposed_bot_keys`. Legacy
            // main-session-only keys (`grok`) with `enabled && accepts_delegation` are echoed ONLY
            // in the owner's heartbeat response (zero execution authority) so legacy desktops stay up.
            let provider_from_key = clean_k.split("::").nth(1).unwrap_or("");
            if !provider_from_key.is_empty()
                && crate::availability::requires_main_session_for_direct_dm(provider_from_key)
            {
                if !legacy_ack_exposed_keys.contains(&clean_k) {
                    legacy_ack_exposed_keys.push(clean_k.clone());
                }
                if !deduped_catalog_keys.contains(&clean_k) {
                    deduped_catalog_keys.push(clean_k);
                }
                continue;
            }
            if !provider_from_key.is_empty()
                && !crate::availability::supports_local_auto_collab_relay(provider_from_key)
            {
                if !deduped_catalog_keys.contains(&clean_k) {
                    deduped_catalog_keys.push(clean_k);
                }
                continue;
            }
            if !deduped_exposed_keys.contains(&clean_k) {
                deduped_exposed_keys.push(clean_k.clone());
            }
            if !deduped_catalog_keys.contains(&clean_k) {
                deduped_catalog_keys.push(clean_k);
            }
        }
        let validated_workspaces = match authorized_workspaces_opt {
            Some(list) => validate_authorized_workspaces(list)?,
            None => Vec::new(),
        };

        // Server-authoritative per-bot opt-out gate (`RHEA-789` Round 1 P0):
        // Any registered bot in this tenant with `!enabled || !accepts_delegation` is stripped
        // from `deduped_exposed_keys` and retained only in `deduped_catalog_keys` (leaving
        // `deduped_direct_dm_keys` completely orthogonal).
        let allowed = |inner: &HubInner, k: &str| {
            match inner
                .event_log
                .bots
                .iter()
                .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == k)
            {
                Some(bot) => bot.enabled && bot.accepts_delegation,
                None => true,
            }
        };
        // P1-4: Any key whose Hub `main_session_direct_dm_authorized` is false (or non-owner_only /
        // disabled / different account / different node) MUST be stripped from `main_session_direct_dm_bot_keys`.
        let main_session_allowed = |inner: &HubInner, k: &str| {
            inner
                .event_log
                .bots
                .iter()
                .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == k)
                .is_some_and(|bot| {
                    bot.enabled
                        && bot.route.account_id == ctx.account_id
                        && bot.visibility_scope.as_deref() == Some("owner_only")
                        && bot.main_session_direct_dm_authorized
                        && crate::availability::supports_local_main_session_direct_dm(
                            &bot.provider_id,
                        )
                        && bot
                            .execution_node_id
                            .as_deref()
                            .is_none_or(|enid| enid == nid)
                })
        };
        // A renewal changes only the live timestamp. Re-evaluate the gate under
        // the exclusive lock on any difference (including ownership/capability).
        if status == "online" {
            let inner = self.inner.read().unwrap();
            let now = now_ms();
            if !inner.pending_compensation.vault_rollback_pending
                && !inner.pending_compensation.security_state_rollback_pending
            {
                if let Some(n) = inner.event_log.execution_nodes.iter().find(|n|
                    n.tenant_id == ctx.tenant_id && n.node_id == nid
                    && n.hub_id == self.config.hub_id && n.account_id == ctx.account_id
                    && n.owner_id == ctx.actor_id && n.device_id == ctx.device_id
                    // A stale node becoming reachable must publish config.changed
                    // and wake queued claims, including after a cold restart.
                    && now.saturating_sub(n.heartbeat_ms()) <= DEFAULT_DESKTOP_NODE_TTL_MS
                    && n.status == status && n.display_name == dname && n.platform == platform
                    && n.offline_reason == offline_reason
                    && n.catalog_bot_keys == deduped_catalog_keys
                    && n.direct_dm_bot_keys == deduped_direct_dm_keys
                    && n.main_session_direct_dm_bot_keys
                        .iter()
                        .eq(deduped_main_session_keys.iter().filter(|k| main_session_allowed(&inner, k)))
                    && n.exposed_bot_keys.iter().eq(deduped_exposed_keys.iter().filter(|k| allowed(&inner, k)))
                    && (validated_workspaces.is_empty() || n.authorized_workspaces == validated_workspaces)
                    && (relay_media_capabilities_opt.is_none() || n.relay_media_capabilities == relay_media_capabilities_opt))
                {
                    Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;
                    n.live_heartbeat.fetch_max(now, Ordering::Relaxed);
                    let mut view = n.clone();
                    view.last_heartbeat_at_ms = n.heartbeat_ms();
                    for k in &legacy_ack_direct_dm_keys {
                        if !view.direct_dm_bot_keys.contains(k) {
                            view.direct_dm_bot_keys.push(k.clone());
                        }
                    }
                    for k in &legacy_ack_exposed_keys {
                        if allowed(&inner, k) && !view.exposed_bot_keys.contains(k) {
                            view.exposed_bot_keys.push(k.clone());
                        }
                    }
                    return Ok(view);
                }
            }
        }
        let (rec, removed_keys) = {
            let mut inner = self.inner.write().unwrap();
            self.reconcile_pending_compensation_locked(&mut inner)?;
            let now = now_ms();
            deduped_exposed_keys.retain(|k| allowed(&inner, k));
            legacy_ack_exposed_keys.retain(|k| allowed(&inner, k));
            deduped_main_session_keys.retain(|k| main_session_allowed(&inner, k));

            let (
                existing_workspaces,
                existing_relay_media_caps,
                prev_exposed_keys,
                prev_direct_dm_keys,
                prev_main_session_keys,
            ) = inner
                .event_log
                .execution_nodes
                .iter()
                .find(|n| n.tenant_id == ctx.tenant_id && n.node_id == nid)
                .map(|n| {
                    (
                        n.authorized_workspaces.clone(),
                        n.relay_media_capabilities.clone(),
                        n.exposed_bot_keys.clone(),
                        n.direct_dm_bot_keys.clone(),
                        n.main_session_direct_dm_bot_keys.clone(),
                    )
                })
                .unwrap_or((Vec::new(), None, Vec::new(), Vec::new(), Vec::new()));

            let removed_keys: Vec<String> = prev_exposed_keys
                .into_iter()
                .filter(|k| !deduped_exposed_keys.contains(k))
                .collect();
            let removed_direct_dm_keys: Vec<String> = prev_direct_dm_keys
                .into_iter()
                .filter(|k| !deduped_direct_dm_keys.contains(k) && !deduped_exposed_keys.contains(k))
                .collect();
            let removed_main_session_keys: Vec<String> = prev_main_session_keys
                .into_iter()
                .filter(|k| !deduped_main_session_keys.contains(k))
                .collect();

            let rec = HubExecutionNodeStatus {
                device_id: ctx.device_id.clone(),
                hub_id: self.config.hub_id.clone(),
                tenant_id: ctx.tenant_id.clone(),
                node_id: nid.to_string(),
                account_id: ctx.account_id.clone(),
                owner_id: ctx.actor_id.clone(),
                display_name: dname,
                platform: platform.to_string(),
                status: status.to_string(),
                exposed_bot_keys: deduped_exposed_keys,
                direct_dm_bot_keys: deduped_direct_dm_keys,
                main_session_direct_dm_bot_keys: deduped_main_session_keys,
                catalog_bot_keys: deduped_catalog_keys,
                last_heartbeat_at_ms: now,
                live_heartbeat: Default::default(),
                offline_reason: offline_reason.clone(),
                authorized_workspaces: if validated_workspaces.is_empty() {
                    existing_workspaces
                } else {
                    validated_workspaces
                },
                relay_media_capabilities: relay_media_capabilities_opt
                    .or(existing_relay_media_caps),
            };

            let mut taken_over = false;
            if let Some(pos) = inner
                .event_log
                .execution_nodes
                .iter()
                .position(|n| n.tenant_id == ctx.tenant_id && n.node_id == nid)
            {
                let old = &inner.event_log.execution_nodes[pos];
                taken_over = !old.device_id.is_empty() && old.device_id != ctx.device_id;
                if old.account_id != ctx.account_id
                    || old.owner_id != ctx.actor_id
                    || (taken_over && !self.manage_may_take_over(&inner, ctx, old, platform))
                {
                    return Err(HubError::forbidden(
                        "Cannot update execution node owned by another account",
                    ));
                }
                if taken_over {
                    // An expired login was never revoked: what it had shared goes away now.
                    let old = old.device_id.clone();
                    let _ = self.manage_begin_device(&mut inner, &ctx.tenant_id, &old);
                }
                inner.event_log.execution_nodes[pos] = rec.clone();
            } else {
                inner.event_log.execution_nodes.push(rec.clone());
            }

            if !removed_keys.is_empty() {
                let revoked_evs = Self::revoke_group_relay_jobs_matching_locked(
                    &mut inner,
                    &ctx.tenant_id,
                    now,
                    "COLLAB_PERMISSION_REVOKED",
                    "Bot removed from execution node exposedBotKeys",
                    |job| {
                        job.job_purpose != RelayJobPurpose::DirectDm
                            && removed_keys.iter().any(|k| k == &job.target_route_key)
                            && (job.execution_node_id == nid
                                || job.claimed_node_id.as_deref() == Some(nid))
                    },
                );
                for ev in &revoked_evs {
                    self.broadcast_event_locked(&inner, ev);
                }
            }
            if !removed_direct_dm_keys.is_empty() {
                let revoked_evs = Self::revoke_group_relay_jobs_matching_locked(
                    &mut inner,
                    &ctx.tenant_id,
                    now,
                    "COLLAB_PERMISSION_REVOKED",
                    "Bot removed from execution node directDmBotKeys",
                    |job| {
                        job.job_purpose == RelayJobPurpose::DirectDm
                            && !job.is_main_session()
                            && removed_direct_dm_keys
                                .iter()
                                .any(|k| k == &job.target_route_key)
                            && (job.execution_node_id == nid
                                || job.claimed_node_id.as_deref() == Some(nid))
                    },
                );
                for ev in &revoked_evs {
                    self.broadcast_event_locked(&inner, ev);
                }
            }
            if !removed_main_session_keys.is_empty() {
                let revoked_evs = Self::revoke_group_relay_jobs_matching_locked(
                    &mut inner,
                    &ctx.tenant_id,
                    now,
                    "MAIN_SESSION_AUTH_REVOKED",
                    "Bot removed from execution node mainSessionDirectDmBotKeys",
                    |job| {
                        job.job_purpose == RelayJobPurpose::DirectDm
                            && job.is_main_session()
                            && removed_main_session_keys
                                .iter()
                                .any(|k| k == &job.target_route_key)
                            && (job.execution_node_id == nid
                                || job.claimed_node_id.as_deref() == Some(nid))
                    },
                );
                for ev in &revoked_evs {
                    self.broadcast_event_locked(&inner, ev);
                }
            }

            if rec.status == "offline" {
                let offline_evs = Self::fail_group_relay_jobs_node_offline_locked(
                    &mut inner,
                    &ctx.tenant_id,
                    nid,
                    now,
                );
                for ev in &offline_evs {
                    self.broadcast_event_locked(&inner, ev);
                }
            }

            let owner_is_isolated =
                Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id)
                    .map(|p| {
                        p.collaboration_mode != "shared_workspace"
                            || !p.workspace_id.as_deref().is_some_and(|ws| {
                                Self::is_active_workspace_member_locked(
                                    &inner,
                                    &ctx.tenant_id,
                                    ws,
                                    &ctx.account_id,
                                )
                            })
                    })
                    .unwrap_or(true);
            let shared_exposed = Self::filter_shared_exposed_bot_keys_locked(
                &inner,
                &ctx.tenant_id,
                &ctx.account_id,
                &rec.exposed_bot_keys,
            );
            let shared_direct_dm = Self::filter_shared_exposed_bot_keys_locked(
                &inner,
                &ctx.tenant_id,
                &ctx.account_id,
                &rec.direct_dm_bot_keys,
            );
            let shared_catalog = Self::filter_shared_exposed_bot_keys_locked(
                &inner,
                &ctx.tenant_id,
                &ctx.account_id,
                &rec.catalog_bot_keys,
            );
            let mut node_payload = serde_json::Map::new();
            node_payload.insert("nodeId".into(), json!(rec.node_id));
            node_payload.insert("displayName".into(), json!(rec.display_name));
            node_payload.insert("platform".into(), json!(rec.platform));
            node_payload.insert("accountId".into(), json!(rec.account_id));
            node_payload.insert("status".into(), json!(rec.status));
            node_payload.insert("lastHeartbeatAtMs".into(), json!(rec.last_heartbeat_at_ms));
            node_payload.insert("exposedBotKeys".into(), json!(rec.exposed_bot_keys));
            node_payload.insert("directDmBotKeys".into(), json!(rec.direct_dm_bot_keys));
            node_payload.insert(
                "mainSessionDirectDmBotKeys".into(),
                json!(rec.main_session_direct_dm_bot_keys),
            );
            node_payload.insert("catalogBotKeys".into(), json!(rec.catalog_bot_keys));
            if let Some(ref or) = rec.offline_reason {
                node_payload.insert("offlineReason".into(), json!(or));
            }
            let node_audience = if owner_is_isolated {
                "account_only"
            } else {
                "collaborators"
            };
            let collab_node_payload = if node_audience == "account_only" {
                None
            } else {
                let mut cnp = node_payload.clone();
                cnp.insert("exposedBotKeys".into(), json!(shared_exposed));
                cnp.insert("directDmBotKeys".into(), json!(shared_direct_dm));
                cnp.remove("mainSessionDirectDmBotKeys");
                cnp.insert("catalogBotKeys".into(), json!(shared_catalog));
                Some(cnp)
            };
            self.record_and_broadcast_config_event_locked(
                &mut inner,
                &ctx.tenant_id,
                &ctx.account_id,
                node_audience,
                None,
                "node",
                "config.changed",
                &format!("node:{}", rec.node_id),
                &ctx.actor_id,
                &ctx.device_id,
                now,
                node_payload,
                collab_node_payload,
            );

            Self::push_audit(
                &mut inner,
                "node.status_updated",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("node"),
                Some(nid),
                Some(if status == "offline" {
                    "EXECUTION_NODE_OFFLINE"
                } else {
                    "OK"
                }),
            );
            self.persist_event_log(&inner)?;
            self.persist_security_state(&mut inner)?;
            if taken_over {
                self.manage_end(&mut inner)?;
            }
            self.relay_signal(&ctx.tenant_id).notify_waiters();
            // P0-1: Echo legacy main-only keys ONLY in the owner's heartbeat HTTP response
            // (persisted `execution_nodes` and WS/collaborator payloads remain strictly stripped).
            let mut owner_view = rec;
            for k in &legacy_ack_direct_dm_keys {
                if !owner_view.direct_dm_bot_keys.contains(k) {
                    owner_view.direct_dm_bot_keys.push(k.clone());
                }
            }
            for k in &legacy_ack_exposed_keys {
                if !owner_view.exposed_bot_keys.contains(k) {
                    owner_view.exposed_bot_keys.push(k.clone());
                }
            }
            (owner_view, removed_keys)
        };

        if !removed_keys.is_empty() {
            let nid_owned = nid.to_string();
            let _ = self.revoke_collab_runs_matching(
                &ctx.tenant_id,
                "exposed_bot_key_removed",
                |run, internal| {
                    removed_keys.iter().any(|k| k == &run.target_route_key)
                        && internal
                            .and_then(|m| m.relay_node_id.as_deref())
                            .is_none_or(|rn| rn == nid_owned)
                },
                |_| false,
            );
        }
        Ok(rec)
    }

    pub fn list_conversation_workspaces(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
    ) -> HubResult<ConversationWorkspacesView> {
        let now = now_ms();
        let inner = self.inner.read().unwrap();
        let (conv, _) = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;

        let mut local_workspaces = Vec::new();
        for node in &inner.event_log.execution_nodes {
            if node.tenant_id != ctx.tenant_id || node.account_id != ctx.account_id {
                continue;
            }
            let node_online = node.status == "online"
                && (now - node.heartbeat_ms()) <= DEFAULT_DESKTOP_NODE_TTL_MS;
            for ws in &node.authorized_workspaces {
                if ws.expires_at_ms.is_some_and(|exp| exp <= now) {
                    continue;
                }
                if !ws.bound_conversation_ids.iter().any(|cid| cid == conversation_id) {
                    continue;
                }
                let origin = WorkspaceOriginMetadata {
                    source_kind: "local_authorized_node".to_string(),
                    hub_id: Some(self.config.hub_id.clone()),
                    node_id: Some(node.node_id.clone()),
                    node_display_name: Some(node.display_name.clone()),
                    workspace_id: Some(ws.workspace_id.clone()),
                    workspace_label: Some(ws.label.clone()),
                    conversation_id: Some(conversation_id.to_string()),
                    access_mode: ws.access_mode.clone(),
                    relative_path: None,
                    trust_boundary: "desktop_local_node".to_string(),
                };
                local_workspaces.push(LocalWorkspaceEntry {
                    workspace_id: ws.workspace_id.clone(),
                    label: ws.label.clone(),
                    root_display_hint: ws.root_display_hint.clone(),
                    node_id: node.node_id.clone(),
                    node_display_name: node.display_name.clone(),
                    node_platform: node.platform.clone(),
                    node_online,
                    node_status: if node_online {
                        "online".to_string()
                    } else if node.status == "online" {
                        "offline".to_string()
                    } else {
                        node.status.clone()
                    },
                    node_offline_reason: if node_online {
                        None
                    } else {
                        node.offline_reason.clone().or_else(|| {
                            Some("Desktop execution node heartbeat expired".to_string())
                        })
                    },
                    access_mode: ws.access_mode.clone(),
                    allowed_tools: ws.allowed_tools.clone(),
                    authorized_at_ms: ws.authorized_at_ms,
                    expires_at_ms: ws.expires_at_ms,
                    origin,
                });
            }
        }

        // Remote workspaces: Hub conversation artifact store + remote provider sandboxes
        let conv_attachment_count = inner
            .event_log
            .attachments
            .iter()
            .filter(|a| {
                a.tenant_id == ctx.tenant_id
                    && a.conversation_id == conversation_id
                    && a.status.as_deref() == Some("bound")
            })
            .count();

        let mut remote_workspaces = vec![RemoteWorkspaceEntry {
            workspace_id: format!("ws_hub_{}", conversation_id),
            label: "Hub 会话附件与远端产物".to_string(),
            source_kind: "remote_hub_artifact".to_string(),
            trust_boundary: "hub_server".to_string(),
            access_mode: "read_only".to_string(),
            provider_id: None,
            attachment_count: Some(conv_attachment_count),
            origin: WorkspaceOriginMetadata {
                source_kind: "remote_hub_artifact".to_string(),
                hub_id: Some(self.config.hub_id.clone()),
                node_id: None,
                node_display_name: None,
                workspace_id: Some(format!("ws_hub_{}", conversation_id)),
                workspace_label: Some("Hub 会话附件与远端产物".to_string()),
                conversation_id: Some(conversation_id.to_string()),
                access_mode: "read_only".to_string(),
                relative_path: None,
                trust_boundary: "hub_server".to_string(),
            },
        }];

        let mut seen_providers = HashSet::new();
        for p in &conv.participants {
            if p.kind != "bot" {
                continue;
            }
            let pid = p
                .route
                .as_ref()
                .map(|r| r.provider_id.as_str())
                .or(p.platform_id.as_deref())
                .unwrap_or("");
            if pid.is_empty() || !seen_providers.insert(pid.to_string()) {
                continue;
            }
            if let Some(cat) = get_catalog_entry(pid) {
                if cat.workspace_capabilities.supports_remote_sandbox {
                    let ws_id = format!("ws_provider_{}", pid);
                    let label = format!("{} 远端沙箱 / 网关", cat.display_name);
                    remote_workspaces.push(RemoteWorkspaceEntry {
                        workspace_id: ws_id.clone(),
                        label: label.clone(),
                        source_kind: "remote_provider_sandbox".to_string(),
                        trust_boundary: "provider_remote".to_string(),
                        access_mode: "read_only".to_string(),
                        provider_id: Some(pid.to_string()),
                        attachment_count: None,
                        origin: WorkspaceOriginMetadata {
                            source_kind: "remote_provider_sandbox".to_string(),
                            hub_id: Some(self.config.hub_id.clone()),
                            node_id: None,
                            node_display_name: None,
                            workspace_id: Some(ws_id),
                            workspace_label: Some(label),
                            conversation_id: Some(conversation_id.to_string()),
                            access_mode: "read_only".to_string(),
                            relative_path: None,
                            trust_boundary: "provider_remote".to_string(),
                        },
                    });
                }
            }
        }

        Ok(ConversationWorkspacesView {
            conversation_id: conversation_id.to_string(),
            hub_id: self.config.hub_id.clone(),
            local_workspaces,
            remote_workspaces,
        })
    }

    pub fn authorize_workspace_op(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        workspace_id: &str,
        op: &str,
        relative_path: Option<&str>,
        origin_opt: Option<WorkspaceOriginMetadata>,
    ) -> HubResult<WorkspaceOpAuthorizationResult> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();

        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;

        if let Some(ref orig) = origin_opt {
            self.validate_workspace_origin_locked(&inner, ctx, conversation_id, orig.clone(), now)?;
        }

        let op_clean = op.trim().to_ascii_lowercase();
        if !matches!(op_clean.as_str(), "list" | "read" | "search" | "write" | "patch") {
            return Err(HubError::invalid_input(format!(
                "Unsupported workspace operation: {}",
                op
            )));
        }

        if let Some(rel) = relative_path {
            if let Err(err) = validate_relative_workspace_path(rel) {
                Self::push_audit(
                    &mut inner,
                    "workspace.op_denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(conversation_id),
                    Some("workspace"),
                    Some(workspace_id),
                    Some("WORKSPACE_PATH_OUT_OF_BOUNDS"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(err);
            }
        }

        if !is_valid_workspace_id(workspace_id) {
            Self::push_audit(
                &mut inner,
                "workspace.op_denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("workspace"),
                Some(workspace_id),
                Some("WORKSPACE_ROOT_UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "WORKSPACE_ROOT_UNAUTHORIZED",
                "Workspace root is not authorized",
                StatusCode::FORBIDDEN,
            ));
        }

        // Locate matching node & authorized workspace strictly within (tenant_id, account_id)
        let matched = inner
            .event_log
            .execution_nodes
            .iter()
            .filter(|n| n.tenant_id == ctx.tenant_id && n.account_id == ctx.account_id)
            .find_map(|n| {
                n.authorized_workspaces
                    .iter()
                    .find(|w| w.workspace_id == workspace_id)
                    .map(|w| (n.clone(), w.clone()))
            });

        let Some((node, ws)) = matched else {
            Self::push_audit(
                &mut inner,
                "workspace.op_denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("workspace"),
                Some(workspace_id),
                Some("WORKSPACE_ROOT_UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "WORKSPACE_ROOT_UNAUTHORIZED",
                "Workspace root is not authorized for this account",
                StatusCode::FORBIDDEN,
            ));
        };

        if ws.expires_at_ms.is_some_and(|exp| exp <= now)
            || !ws.bound_conversation_ids.iter().any(|c| c == conversation_id)
        {
            Self::push_audit(
                &mut inner,
                "workspace.op_denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("workspace"),
                Some(workspace_id),
                Some("WORKSPACE_ROOT_UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "WORKSPACE_ROOT_UNAUTHORIZED",
                "Workspace authorization expired or is not bound to this conversation",
                StatusCode::FORBIDDEN,
            ));
        }

        let node_online =
            node.status == "online" && (now - node.heartbeat_ms()) <= DEFAULT_DESKTOP_NODE_TTL_MS;
        if !node_online {
            Self::push_audit(
                &mut inner,
                "workspace.op_denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("workspace"),
                Some(workspace_id),
                Some("EXECUTION_NODE_OFFLINE"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::with_details(
                "EXECUTION_NODE_OFFLINE",
                format!(
                    "Authorized local execution node \"{}\" is offline; local workspace operations fail closed",
                    node.display_name
                ),
                StatusCode::SERVICE_UNAVAILABLE,
                json!({
                    "nodeId": node.node_id,
                    "nodeDisplayName": node.display_name,
                    "workspaceId": ws.workspace_id
                }),
            ));
        }

        let is_write_op = matches!(op_clean.as_str(), "write" | "patch");
        if is_write_op && ws.access_mode != "read_write" {
            Self::push_audit(
                &mut inner,
                "workspace.op_denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("workspace"),
                Some(workspace_id),
                Some("WORKSPACE_READ_ONLY"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "WORKSPACE_READ_ONLY",
                "Workspace is authorized as read_only; write/patch operations are forbidden",
                StatusCode::FORBIDDEN,
            ));
        }

        if !ws.allowed_tools.iter().any(|t| t == &op_clean) {
            Self::push_audit(
                &mut inner,
                "workspace.op_denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("workspace"),
                Some(workspace_id),
                Some("WORKSPACE_ROOT_UNAUTHORIZED"),
            );
            let _ = self.persist_security_state(&mut inner);
            return Err(HubError::new(
                "WORKSPACE_ROOT_UNAUTHORIZED",
                format!("Operation \"{}\" is not enabled for this workspace", op_clean),
                StatusCode::FORBIDDEN,
            ));
        }

        let origin = WorkspaceOriginMetadata {
            source_kind: "local_authorized_node".to_string(),
            hub_id: Some(self.config.hub_id.clone()),
            node_id: Some(node.node_id.clone()),
            node_display_name: Some(node.display_name.clone()),
            workspace_id: Some(ws.workspace_id.clone()),
            workspace_label: Some(ws.label.clone()),
            conversation_id: Some(conversation_id.to_string()),
            access_mode: ws.access_mode.clone(),
            relative_path: relative_path.map(|s| s.trim().to_string()),
            trust_boundary: "desktop_local_node".to_string(),
        };

        Self::push_audit(
            &mut inner,
            "workspace.op_authorized",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(conversation_id),
            Some("workspace"),
            Some(workspace_id),
            Some("OK"),
        );
        self.persist_security_state(&mut inner)?;

        Ok(WorkspaceOpAuthorizationResult {
            authorized: true,
            workspace_id: ws.workspace_id,
            conversation_id: conversation_id.to_string(),
            op: op_clean,
            relative_path: relative_path.map(|s| s.trim().to_string()),
            origin,
        })
    }

    fn validate_workspace_origin_locked(
        &self,
        inner: &HubInner,
        ctx: &RequestContext,
        conversation_id: &str,
        mut origin: WorkspaceOriginMetadata,
        now: i64,
    ) -> HubResult<WorkspaceOriginMetadata> {
        if let Some(ref rel) = origin.relative_path {
            validate_relative_workspace_path(rel)?;
        }
        if !matches!(origin.access_mode.as_str(), "read_only" | "read_write") {
            return Err(HubError::new(
                "INVALID_WORKSPACE_ORIGIN",
                "origin.accessMode must be read_only or read_write",
                StatusCode::BAD_REQUEST,
            ));
        }
        match origin.source_kind.as_str() {
            "client_upload" => {
                if origin.node_id.is_some() {
                    return Err(HubError::new(
                        "INVALID_WORKSPACE_ORIGIN",
                        "client_upload origin cannot declare a nodeId",
                        StatusCode::BAD_REQUEST,
                    ));
                }
                origin.trust_boundary = "client_ephemeral".to_string();
                origin.hub_id = Some(self.config.hub_id.clone());
                origin.conversation_id = Some(conversation_id.to_string());
                Ok(origin)
            }
            "remote_hub_artifact" | "remote_provider_sandbox" => {
                if origin.node_id.is_some() || origin.access_mode == "read_write" {
                    return Err(HubError::new(
                        "INVALID_WORKSPACE_ORIGIN",
                        "Remote workspace origin cannot claim a local nodeId or local read_write scope",
                        StatusCode::BAD_REQUEST,
                    ));
                }
                origin.trust_boundary = if origin.source_kind == "remote_hub_artifact" {
                    "hub_server".to_string()
                } else {
                    "provider_remote".to_string()
                };
                origin.hub_id = Some(self.config.hub_id.clone());
                origin.conversation_id = Some(conversation_id.to_string());
                Ok(origin)
            }
            "local_authorized_node" => {
                let node_id = origin.node_id.as_deref().unwrap_or("").trim();
                let ws_id = origin.workspace_id.as_deref().unwrap_or("").trim();
                if node_id.is_empty() || !is_valid_workspace_id(ws_id) {
                    return Err(HubError::new(
                        "INVALID_WORKSPACE_ORIGIN",
                        "local_authorized_node origin requires valid nodeId and workspaceId",
                        StatusCode::BAD_REQUEST,
                    ));
                }
                let node = inner
                    .event_log
                    .execution_nodes
                    .iter()
                    .find(|n| {
                        n.tenant_id == ctx.tenant_id
                            && n.account_id == ctx.account_id
                            && n.node_id == node_id
                    })
                    .ok_or_else(|| {
                        HubError::new(
                            "WORKSPACE_ROOT_UNAUTHORIZED",
                            "Referenced local node is not authorized for this account",
                            StatusCode::FORBIDDEN,
                        )
                    })?;
                let node_online = node.status == "online"
                    && (now - node.heartbeat_ms()) <= DEFAULT_DESKTOP_NODE_TTL_MS;
                if !node_online {
                    return Err(HubError::new(
                        "EXECUTION_NODE_OFFLINE",
                        "Referenced local execution node is offline",
                        StatusCode::SERVICE_UNAVAILABLE,
                    ));
                }
                let ws = node
                    .authorized_workspaces
                    .iter()
                    .find(|w| w.workspace_id == ws_id)
                    .ok_or_else(|| {
                        HubError::new(
                            "WORKSPACE_ROOT_UNAUTHORIZED",
                            "Referenced workspaceId is not authorized on this local node",
                            StatusCode::FORBIDDEN,
                        )
                    })?;
                if ws.expires_at_ms.is_some_and(|exp| exp <= now)
                    || !ws.bound_conversation_ids.iter().any(|c| c == conversation_id)
                {
                    return Err(HubError::new(
                        "WORKSPACE_ROOT_UNAUTHORIZED",
                        "Referenced workspace is expired or not bound to this conversation",
                        StatusCode::FORBIDDEN,
                    ));
                }
                origin.trust_boundary = "desktop_local_node".to_string();
                origin.hub_id = Some(self.config.hub_id.clone());
                origin.node_display_name = Some(node.display_name.clone());
                origin.workspace_label = Some(ws.label.clone());
                origin.access_mode = ws.access_mode.clone();
                origin.conversation_id = Some(conversation_id.to_string());
                Ok(origin)
            }
            _ => Err(HubError::new(
                "INVALID_WORKSPACE_ORIGIN",
                format!("Unsupported workspace origin sourceKind: {}", origin.source_kind),
                StatusCode::BAD_REQUEST,
            )),
        }
    }

    pub fn list_execution_nodes(&self, ctx: &RequestContext) -> Vec<HubExecutionNodeStatus> {
        let inner = self.inner.read().unwrap();
        inner
            .event_log
            .execution_nodes
            .iter()
            .filter(|n| {
                n.tenant_id == ctx.tenant_id
                    && Self::can_accounts_collaborate_locked(
                        &inner,
                        &ctx.tenant_id,
                        &ctx.account_id,
                        &n.account_id,
                    )
            })
            .map(|n| {
                let mut cloned = n.clone();
                cloned.last_heartbeat_at_ms = n.heartbeat_ms();
                if cloned.account_id != ctx.account_id {
                    cloned.exposed_bot_keys = Self::filter_shared_exposed_bot_keys_locked(
                        &inner,
                        &ctx.tenant_id,
                        &cloned.account_id,
                        &cloned.exposed_bot_keys,
                    );
                    cloned.direct_dm_bot_keys = Self::filter_shared_exposed_bot_keys_locked(
                        &inner,
                        &ctx.tenant_id,
                        &cloned.account_id,
                        &cloned.direct_dm_bot_keys,
                    );
                    cloned.main_session_direct_dm_bot_keys.clear();
                    cloned.catalog_bot_keys = Self::filter_shared_exposed_bot_keys_locked(
                        &inner,
                        &ctx.tenant_id,
                        &cloned.account_id,
                        &cloned.catalog_bot_keys,
                    );
                }
                cloned
            })
            .collect()
    }

    pub fn check_desktop_execution_node(
        &self,
        ctx: &RequestContext,
        provider_id: &str,
        target_bot_key: Option<&str>,
    ) -> HubResult<Value> {
        let catalog = get_catalog_entry(provider_id)
            .ok_or_else(|| HubError::invalid_input("Valid providerId query parameter is required"))?;
        let nodes = self.list_execution_nodes(ctx);
        let now = now_ms();
        let live = nodes.into_iter().find(|n| {
            n.status == "online"
                && (now - n.heartbeat_ms()) <= DEFAULT_DESKTOP_NODE_TTL_MS
                && target_bot_key.is_none_or(|k| {
                    n.exposed_bot_keys.is_empty() || n.exposed_bot_keys.iter().any(|x| x == k)
                })
        });
        if let Some(node) = live {
            Ok(json!({
                "ok": true,
                "code": "OK",
                "online": true,
                "providerId": provider_id,
                "tier": catalog.tier,
                "locality": "desktop_local_node",
                "state": "ready",
                "node": node,
                "nativeWebUrl": catalog.native_web_url
            }))
        } else {
            let guidance = match &catalog.native_web_url {
                Some(url) => format!(
                    "Desktop execution node is offline for {}. Start BotArk Desktop to execute locally, or open the official web app at {}.",
                    provider_id, url
                ),
                None => format!(
                    "Desktop execution node is offline for {}. Start BotArk Desktop to execute locally.",
                    provider_id
                ),
            };
            Ok(json!({
                "ok": false,
                "code": "EXECUTION_NODE_OFFLINE",
                "online": false,
                "providerId": provider_id,
                "tier": catalog.tier,
                "locality": "desktop_local_node",
                "state": "desktop_offline",
                "nativeWebUrl": catalog.native_web_url,
                "guidance": guidance
            }))
        }
    }

    fn build_routing_receipt_locked(
        inner: &HubInner,
        tenant_id: &str,
        bot: &HubBotDirectoryItem,
        now: i64,
    ) -> HubBotRouteReceipt {
        Self::build_routing_receipt_for_purpose_locked(
            inner,
            tenant_id,
            bot,
            RelayJobPurpose::GroupChatRelay,
            now,
        )
    }

    fn build_routing_receipt_for_purpose_locked(
        inner: &HubInner,
        tenant_id: &str,
        bot: &HubBotDirectoryItem,
        purpose: RelayJobPurpose,
        now: i64,
    ) -> HubBotRouteReceipt {
        let tier = crate::availability::resolve_platform_tier(&bot.provider_id, None);
        let eff_loc =
            crate::availability::resolve_effective_locality(tier, Some(&bot.locality), false);
        let ndn = if eff_loc == "desktop_local_node" {
            Self::find_pinned_node_display_name_locked(inner, tenant_id, bot)
        } else {
            None
        };
        if eff_loc != "desktop_local_node" {
            return HubBotRouteReceipt {
                route: bot.route.clone(),
                route_key: bot.route_key.clone(),
                display_name: bot.display_name.clone(),
                account_alias: bot.account_alias.clone(),
                provider_id: bot.provider_id.clone(),
                locality: bot.locality.clone(),
                effective_locality: Some(eff_loc.to_string()),
                execution_node_id: bot.execution_node_id.clone(),
                node_display_name: None,
                delivery_status: "routed_cloud".to_string(),
                queueable: false,
                relay_job_id: None,
                relay_state: None,
                expires_at_ms: None,
                job_purpose: Some(purpose.as_str().to_string()),
                session_kind: None,
                offline_queue_policy: None,
                queueable_hint: None,
                error_code: None,
                error_message: None,
                closed_platform_collab_capability: None,
            };
        }
        // Orthogonal capability gate (`RHEA-769` P1-2 / `RHEA-789` Round 1 P0 / `RHEA-923`):
        // - DirectDm uses `resolve_direct_dm_execution_capability` (`gemini-web`, `grok`, `meta-muse`)
        //   with explicit per-bot `main_session_direct_dm_authorized` + `owner_only` for `grok`
        // - GroupChatRelay / AutoFriendCollab uses `resolve_execution_capability` + `bot.accepts_delegation == true`
        let requires_main = purpose == RelayJobPurpose::DirectDm
            && crate::availability::requires_main_session_for_direct_dm(&bot.provider_id);
        let receipt_session_kind = if purpose == RelayJobPurpose::DirectDm {
            if requires_main {
                Some(RelaySessionKind::Main)
            } else if crate::availability::supports_local_isolated_fresh_session(&bot.provider_id) {
                Some(RelaySessionKind::Named)
            } else {
                None
            }
        } else {
            None
        };
        let exec_cap = match purpose {
            RelayJobPurpose::DirectDm => crate::availability::resolve_direct_dm_execution_capability(
                &bot.provider_id,
                Some(&bot.locality),
                false,
            ),
            RelayJobPurpose::GroupChatRelay | RelayJobPurpose::AutoFriendCollab => {
                crate::availability::resolve_execution_capability(
                    &bot.provider_id,
                    Some(&bot.locality),
                    false,
                )
            }
        };
        if exec_cap == "catalog_only_manual_bridge" {
            let cap = crate::availability::capability(
                &bot.provider_id,
                tier,
                eff_loc,
                false,
                false,
            );
            let (err_code, err_msg) = if crate::availability::no_isolated_session(&bot.provider_id) {
                (
                    "TARGET_NO_ISOLATED_SESSION",
                    "Target platform lacks an isolated execution session; use official MCP or manual bridge instead of polluting main thread",
                )
            } else {
                (
                    "CAPABILITY_RESTRICTED_MANUAL_BRIDGE",
                    "Local provider is catalog-only (manual bridge); no verified isolated remote relay channel is available",
                )
            };
            return HubBotRouteReceipt {
                route: bot.route.clone(),
                route_key: bot.route_key.clone(),
                display_name: bot.display_name.clone(),
                account_alias: bot.account_alias.clone(),
                provider_id: bot.provider_id.clone(),
                locality: bot.locality.clone(),
                effective_locality: Some(eff_loc.to_string()),
                execution_node_id: bot.execution_node_id.clone(),
                node_display_name: ndn,
                delivery_status: "capability_restricted".to_string(),
                queueable: false,
                relay_job_id: None,
                relay_state: None,
                expires_at_ms: None,
                job_purpose: Some(purpose.as_str().to_string()),
                session_kind: None,
                offline_queue_policy: None,
                queueable_hint: None,
                error_code: Some(err_code.to_string()),
                error_message: Some(err_msg.to_string()),
                closed_platform_collab_capability: Some(json!(cap)),
            };
        }

        if requires_main {
            if bot.visibility_scope.as_deref() != Some("owner_only") {
                let cap = crate::availability::capability(
                    &bot.provider_id,
                    tier,
                    eff_loc,
                    false,
                    false,
                );
                return HubBotRouteReceipt {
                    route: bot.route.clone(),
                    route_key: bot.route_key.clone(),
                    display_name: bot.display_name.clone(),
                    account_alias: bot.account_alias.clone(),
                    provider_id: bot.provider_id.clone(),
                    locality: bot.locality.clone(),
                    effective_locality: Some(eff_loc.to_string()),
                    execution_node_id: bot.execution_node_id.clone(),
                    node_display_name: ndn,
                    delivery_status: "capability_restricted".to_string(),
                    queueable: false,
                    relay_job_id: None,
                    relay_state: None,
                    expires_at_ms: None,
                    job_purpose: Some(purpose.as_str().to_string()),
                    session_kind: receipt_session_kind,
                    offline_queue_policy: None,
                    queueable_hint: None,
                    error_code: Some("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN".to_string()),
                    error_message: Some(
                        "Main session direct DM is forbidden when visibilityScope is not owner_only"
                            .to_string(),
                    ),
                    closed_platform_collab_capability: Some(json!(cap)),
                };
            }
            if !bot.main_session_direct_dm_authorized {
                let cap = crate::availability::capability(
                    &bot.provider_id,
                    tier,
                    eff_loc,
                    false,
                    false,
                );
                return HubBotRouteReceipt {
                    route: bot.route.clone(),
                    route_key: bot.route_key.clone(),
                    display_name: bot.display_name.clone(),
                    account_alias: bot.account_alias.clone(),
                    provider_id: bot.provider_id.clone(),
                    locality: bot.locality.clone(),
                    effective_locality: Some(eff_loc.to_string()),
                    execution_node_id: bot.execution_node_id.clone(),
                    node_display_name: ndn,
                    delivery_status: "capability_restricted".to_string(),
                    queueable: false,
                    relay_job_id: None,
                    relay_state: None,
                    expires_at_ms: None,
                    job_purpose: Some(purpose.as_str().to_string()),
                    session_kind: receipt_session_kind,
                    offline_queue_policy: None,
                    queueable_hint: None,
                    error_code: Some("MAIN_SESSION_NOT_AUTHORIZED".to_string()),
                    error_message: Some(
                        "Main session direct DM is not authorized for this bot; enable it on the bound desktop node first"
                            .to_string(),
                    ),
                    closed_platform_collab_capability: Some(json!(cap)),
                };
            }
        }

        if matches!(
            purpose,
            RelayJobPurpose::GroupChatRelay | RelayJobPurpose::AutoFriendCollab
        ) && !bot.accepts_delegation
        {
            let cap = crate::availability::capability(
                &bot.provider_id,
                tier,
                eff_loc,
                false,
                false,
            );
            return HubBotRouteReceipt {
                route: bot.route.clone(),
                route_key: bot.route_key.clone(),
                display_name: bot.display_name.clone(),
                account_alias: bot.account_alias.clone(),
                provider_id: bot.provider_id.clone(),
                locality: bot.locality.clone(),
                effective_locality: Some(eff_loc.to_string()),
                execution_node_id: bot.execution_node_id.clone(),
                node_display_name: ndn,
                delivery_status: "capability_restricted".to_string(),
                queueable: false,
                relay_job_id: None,
                relay_state: None,
                expires_at_ms: None,
                job_purpose: Some(purpose.as_str().to_string()),
                session_kind: None,
                offline_queue_policy: None,
                queueable_hint: None,
                error_code: Some("DELEGATION_DISABLED".to_string()),
                error_message: Some(
                    "Target bot does not accept group/autonomous collaboration (acceptsDelegation=false); Direct DM remains orthogonal"
                        .to_string(),
                ),
                closed_platform_collab_capability: Some(json!(cap)),
            };
        }

        // Local connector MUST be `ready` before any remote dispatch / Local Relay enqueue
        let conn_state = crate::availability::effective_connector_state_for_bot(bot);
        if conn_state != "ready" {
            let cap = crate::availability::capability(
                &bot.provider_id,
                tier,
                eff_loc,
                false,
                false,
            );
            let (err_code, err_msg) = if conn_state == "auth_expired" {
                (
                    "PROVIDER_AUTH_EXPIRED",
                    "Local connector authentication expired; re-login on desktop node before remote execution",
                )
            } else {
                (
                    "CONNECTOR_NOT_READY",
                    "Local connector is not ready; complete local login/setup on desktop node first",
                )
            };
            return HubBotRouteReceipt {
                route: bot.route.clone(),
                route_key: bot.route_key.clone(),
                display_name: bot.display_name.clone(),
                account_alias: bot.account_alias.clone(),
                provider_id: bot.provider_id.clone(),
                locality: bot.locality.clone(),
                effective_locality: Some(eff_loc.to_string()),
                execution_node_id: bot.execution_node_id.clone(),
                node_display_name: ndn,
                delivery_status: "connector_not_ready".to_string(),
                queueable: false,
                relay_job_id: None,
                relay_state: None,
                expires_at_ms: None,
                job_purpose: Some(purpose.as_str().to_string()),
                session_kind: receipt_session_kind,
                offline_queue_policy: None,
                queueable_hint: None,
                error_code: Some(err_code.to_string()),
                error_message: Some(err_msg.to_string()),
                closed_platform_collab_capability: Some(json!(cap)),
            };
        }

        let matched_node = match purpose {
            RelayJobPurpose::DirectDm => {
                Self::find_matching_node_for_direct_dm_bot_locked(inner, tenant_id, bot)
            }
            RelayJobPurpose::GroupChatRelay | RelayJobPurpose::AutoFriendCollab => {
                Self::find_matching_node_for_bot_locked(inner, tenant_id, bot)
            }
        };
        let heartbeat_timed_out = matched_node.is_some_and(|n| {
            n.status == "online" && now - n.heartbeat_ms() > DEFAULT_DESKTOP_NODE_TTL_MS
        });
        let online = matched_node.is_some_and(|n| {
            n.status == "online"
                && now - n.heartbeat_ms() <= DEFAULT_DESKTOP_NODE_TTL_MS
                && (n.device_id.is_empty()
                    || Self::ensure_device_active_locked(inner, tenant_id, &n.device_id, true)
                        .is_ok())
        });
        if online {
            let node = matched_node.unwrap();
            let cap = crate::availability::capability_with_node_media(
                &bot.provider_id,
                tier,
                eff_loc,
                true,
                false,
                Some(node),
                Some(&bot.route_key),
            );
            HubBotRouteReceipt {
                route: bot.route.clone(),
                route_key: bot.route_key.clone(),
                display_name: bot.display_name.clone(),
                account_alias: bot.account_alias.clone(),
                provider_id: bot.provider_id.clone(),
                locality: bot.locality.clone(),
                effective_locality: Some(eff_loc.to_string()),
                execution_node_id: Some(node.node_id.clone()),
                node_display_name: Some(node.display_name.clone()),
                delivery_status: "routed_local_node".to_string(),
                queueable: false,
                relay_job_id: None,
                relay_state: None,
                expires_at_ms: None,
                job_purpose: Some(purpose.as_str().to_string()),
                session_kind: receipt_session_kind,
                offline_queue_policy: None,
                queueable_hint: None,
                error_code: None,
                error_message: None,
                closed_platform_collab_capability: Some(json!(cap)),
            }
        } else {
            let (err_code, err_msg) = if heartbeat_timed_out {
                (
                    "NODE_HEARTBEAT_TIMEOUT",
                    "Target desktop execution node heartbeat timed out",
                )
            } else if purpose == RelayJobPurpose::DirectDm {
                (
                    "NODE_OFFLINE",
                    "Target desktop execution node is currently offline",
                )
            } else {
                (
                    "EXECUTION_NODE_OFFLINE",
                    "Target desktop execution node is currently offline",
                )
            };
            let cap = crate::availability::capability(
                &bot.provider_id,
                tier,
                eff_loc,
                false,
                false,
            );
            HubBotRouteReceipt {
                route: bot.route.clone(),
                route_key: bot.route_key.clone(),
                display_name: bot.display_name.clone(),
                account_alias: bot.account_alias.clone(),
                provider_id: bot.provider_id.clone(),
                locality: bot.locality.clone(),
                effective_locality: Some(eff_loc.to_string()),
                execution_node_id: bot.execution_node_id.clone(),
                node_display_name: ndn,
                delivery_status: "node_offline_queueable".to_string(),
                queueable: true,
                relay_job_id: None,
                relay_state: None,
                expires_at_ms: None,
                job_purpose: Some(purpose.as_str().to_string()),
                session_kind: receipt_session_kind,
                offline_queue_policy: None,
                queueable_hint: Some(
                    "Execution node is offline. Confirm and resubmit with offlineQueuePolicy=\"queue_cancellable\" to queue for up to 15 minutes."
                        .to_string(),
                ),
                error_code: Some(err_code.to_string()),
                error_message: Some(err_msg.to_string()),
                closed_platform_collab_capability: Some(json!(cap)),
            }
        }
    }

    pub fn dispatch_to_bots(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        target_routes: Vec<BotRouteTuple>,
        fail_on_all_offline: bool,
    ) -> HubResult<Value> {
        self.dispatch_to_bots_with_options(
            ctx,
            conversation_id,
            target_routes,
            fail_on_all_offline,
            None,
            None,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn dispatch_to_bots_with_options(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        target_routes: Vec<BotRouteTuple>,
        fail_on_all_offline: bool,
        prompt_opt: Option<&str>,
        source_message_id_opt: Option<&str>,
        enqueue_local_relay_opt: Option<bool>,
        timeout_ms_opt: Option<u64>,
    ) -> HubResult<Value> {
        self.dispatch_to_bots_with_relay_options(
            ctx,
            conversation_id,
            target_routes,
            fail_on_all_offline,
            prompt_opt,
            source_message_id_opt,
            enqueue_local_relay_opt,
            timeout_ms_opt,
            OfflineQueuePolicy::FailClosed,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn dispatch_to_bots_with_relay_options(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        target_routes: Vec<BotRouteTuple>,
        fail_on_all_offline: bool,
        prompt_opt: Option<&str>,
        source_message_id_opt: Option<&str>,
        enqueue_local_relay_opt: Option<bool>,
        timeout_ms_opt: Option<u64>,
        offline_queue_policy: OfflineQueuePolicy,
        offline_queue_ttl_ms: Option<i64>,
    ) -> HubResult<Value> {
        if let Some(p) = prompt_opt {
            assert_no_secrets(p, None)?;
        }
        let effective_offline_ttl_ms = match offline_queue_ttl_ms {
            None => DEFAULT_OFFLINE_QUEUE_TTL_MS,
            Some(ttl) if (1_000..=MAX_OFFLINE_QUEUE_TTL_MS).contains(&ttl) => ttl,
            Some(_) => {
                return Err(HubError::invalid_input(format!(
                    "offlineQueueTtlMs must be between 1000 and {} ms (15 minutes)",
                    MAX_OFFLINE_QUEUE_TTL_MS
                )));
            }
        };
        let now = now_ms();
        let timeout_ms = timeout_ms_opt
            .unwrap_or(DEFAULT_GROUP_RELAY_TIMEOUT_MS)
            .clamp(5_000, 180_000);
        let should_enqueue = enqueue_local_relay_opt
            .unwrap_or(prompt_opt.is_some() || source_message_id_opt.is_some());

        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (conv_snap, caller) = {
            let (c, p) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            (c.clone(), p.clone())
        };
        if should_enqueue && (caller.role == "observer" || caller.muted == Some(true)) {
            return Err(HubError::forbidden(
                "Observer or muted participants cannot enqueue bot execution",
            ));
        }

        // Resolve optional source message text / reply reference inside THIS conversation only
        let (effective_prompt, source_reply_to): (String, Option<String>) =
            if let Some(src_mid) = source_message_id_opt
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let key = conv_composite_key(&ctx.tenant_id, conversation_id);
                let msg_rec = inner
                    .event_log
                    .messages_by_conversation
                    .get(&key)
                    .and_then(|list| {
                        list.iter()
                            .find(|m| m.message_id == src_mid && m.status == "active")
                    })
                    .filter(|m| m.visibility.can_see(&ctx.actor_id))
                    .ok_or_else(|| {
                        HubError::not_found(format!("sourceMessageId not found: {}", src_mid))
                    })?;
                let hydrated = Self::hydrate_message(&inner, msg_rec);
                if msg_rec.consult_intent.is_some() || consult::is_command(&hydrated.text) {
                    return Err(consult::not_for_the_bot());
                }
                let p = prompt_opt
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or(hydrated.text);
                (p, hydrated.reply_to_message_id)
            } else {
                (
                    prompt_opt.map(str::trim).unwrap_or("").to_string(),
                    None,
                )
            };

        if should_enqueue && !effective_prompt.is_empty() {
            assert_no_secrets(&effective_prompt, None)?;
        }

        let job_purpose = if conv_snap.kind == "dm" {
            RelayJobPurpose::DirectDm
        } else {
            RelayJobPurpose::GroupChatRelay
        };

        let mut receipts = Vec::new();
        let undo = relay::RelayUndo::begin(&inner);
        let mut enqueued_jobs: Vec<GroupRelayJobRecord> = Vec::new();
        let mut pending_events: Vec<HubEvent> = Vec::new();

        for r in &target_routes {
            self.validate_route_tuple(r)?;
            let bot = inner
                .event_log
                .bots
                .iter()
                .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == r.route_key())
                .cloned()
                .ok_or_else(|| HubError::not_found(format!("Bot not found: {}", r.route_key())))?;
            Self::authorize_bot_target_in_conversation_locked(&inner, ctx, &conv_snap, &bot)?;
            // P1-6: For Main-session Direct DM targets, enforce real human-authored sourceMessageId,
            // forbid any prompt/text override, and enforce canonical DM primary-bot binding.
            let is_main_dm_target = job_purpose == RelayJobPurpose::DirectDm
                && crate::availability::requires_main_session_for_direct_dm(&bot.provider_id);
            if is_main_dm_target {
                if prompt_opt.map(str::trim).is_some_and(|s| !s.is_empty()) {
                    return Err(HubError::new(
                        "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                        "Main session direct DM dispatch forbids prompt/text override; text must come from stored sourceMessageId",
                        StatusCode::FORBIDDEN,
                    ));
                }
                let Some(src_mid) = source_message_id_opt
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return Err(HubError::new(
                        "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                        "Main session direct DM dispatch requires a human-authored sourceMessageId",
                        StatusCode::FORBIDDEN,
                    ));
                };
                if conv_snap.kind != "dm"
                    || !conv_snap.direct_dm_canonical
                    || conv_snap
                        .primary_bot_route
                        .as_ref()
                        .map(|pr| pr.route_key())
                        .as_deref()
                        != Some(bot.route_key.as_str())
                {
                    return Err(HubError::new(
                        "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                        "Main session direct DM dispatch requires the target bot's own canonical DM",
                        StatusCode::FORBIDDEN,
                    ));
                }
                let msg_key = conv_composite_key(&ctx.tenant_id, conversation_id);
                let human_source_ok = inner
                    .event_log
                    .messages_by_conversation
                    .get(&msg_key)
                    .and_then(|list| {
                        list.iter()
                            .find(|m| m.message_id == src_mid && m.status == "active")
                    })
                    .is_some_and(|m| m.author_kind != "bot" && m.author_id == ctx.actor_id);
                if !human_source_ok {
                    return Err(HubError::new(
                        "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                        "Main session direct DM dispatch requires a stored message authored by the human caller",
                        StatusCode::FORBIDDEN,
                    ));
                }
            }
            let mut receipt = Self::build_routing_receipt_for_purpose_locked(
                &inner,
                &ctx.tenant_id,
                &bot,
                job_purpose,
                now,
            );
            receipt.offline_queue_policy = Some(offline_queue_policy.as_str().to_string());
            let should_enqueue_this = should_enqueue
                && (receipt.delivery_status == "routed_local_node"
                    || (receipt.delivery_status == "node_offline_queueable"
                        && offline_queue_policy == OfflineQueuePolicy::QueueCancellable));
            if should_enqueue_this {
                let prompt_text = if effective_prompt.is_empty() {
                    return Err(HubError::invalid_input(
                        "prompt or sourceMessageId is required when enqueueing Local Relay execution",
                    ));
                } else {
                    effective_prompt.as_str()
                };
                let (job, ev_opt) = self.enqueue_group_relay_job_locked(
                    &mut inner,
                    ctx,
                    conversation_id,
                    &bot,
                    prompt_text,
                    source_message_id_opt
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    source_reply_to.as_deref(),
                    timeout_ms,
                    job_purpose,
                    true,
                    offline_queue_policy,
                    effective_offline_ttl_ms,
                    now,
                    None,
                )?;
                if job.state == GroupRelayJobState::QueuedOffline {
                    receipt.delivery_status = "queued_offline".to_string();
                    receipt.queueable = true;
                    receipt.error_code = Some("NODE_OFFLINE".to_string());
                }
                receipt.relay_job_id = Some(job.job_id.clone());
                receipt.relay_state = Some(job.state.as_str().to_string());
                receipt.expires_at_ms = job.expires_at_ms;
                enqueued_jobs.push(job);
                if let Some(ev) = ev_opt {
                    pending_events.push(ev);
                }
            }
            receipts.push(receipt);
        }

        if !pending_events.is_empty() {
            self.commit_relay_locked(&mut inner, undo, &pending_events)?;
        }

        let any_offline = receipts
            .iter()
            .any(|r| r.delivery_status == "node_offline_queueable");
        let any_restricted = receipts
            .iter()
            .any(|r| r.delivery_status == "capability_restricted");
        let any_not_ready = receipts
            .iter()
            .any(|r| r.delivery_status == "connector_not_ready");
        if fail_on_all_offline && !receipts.is_empty() {
            if receipts
                .iter()
                .all(|r| r.delivery_status == "capability_restricted")
            {
                let code = if receipts
                    .iter()
                    .all(|r| r.error_code.as_deref() == Some("MAIN_SESSION_NOT_AUTHORIZED"))
                {
                    "MAIN_SESSION_NOT_AUTHORIZED"
                } else if receipts.iter().all(|r| {
                    r.error_code.as_deref() == Some("MAIN_SESSION_SHARED_SCOPE_FORBIDDEN")
                }) {
                    "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN"
                } else if receipts
                    .iter()
                    .all(|r| r.error_code.as_deref() == Some("DELEGATION_DISABLED"))
                {
                    "DELEGATION_DISABLED"
                } else if receipts
                    .iter()
                    .all(|r| r.error_code.as_deref() == Some("TARGET_NO_ISOLATED_SESSION"))
                {
                    "TARGET_NO_ISOLATED_SESSION"
                } else {
                    "CAPABILITY_RESTRICTED_MANUAL_BRIDGE"
                };
                return Err(HubError::with_details(
                    code,
                    if code == "MAIN_SESSION_NOT_AUTHORIZED" {
                        "Target bot requires explicit per-bot main-session direct DM authorization on its desktop node"
                    } else if code == "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN" {
                        "Main session direct DM is forbidden for shared_workspace bots"
                    } else if code == "DELEGATION_DISABLED" {
                        "All target bots have group/autonomous collaboration disabled (acceptsDelegation=false)"
                    } else {
                        "All target bots lack verified isolated remote execution capability"
                    },
                    StatusCode::FORBIDDEN,
                    json!({ "receipts": receipts }),
                ));
            }
            if receipts
                .iter()
                .all(|r| r.delivery_status == "connector_not_ready")
            {
                let code = if receipts
                    .iter()
                    .all(|r| r.error_code.as_deref() == Some("PROVIDER_AUTH_EXPIRED"))
                {
                    "PROVIDER_AUTH_EXPIRED"
                } else {
                    "CONNECTOR_NOT_READY"
                };
                return Err(HubError::with_details(
                    code,
                    "All target local connectors are not ready",
                    StatusCode::CONFLICT,
                    json!({ "receipts": receipts }),
                ));
            }
            if receipts.iter().all(|r| {
                r.delivery_status == "node_offline_queueable"
                    || r.delivery_status == "capability_restricted"
                    || r.delivery_status == "connector_not_ready"
            }) {
                let code = if receipts
                    .iter()
                    .all(|r| r.error_code.as_deref() == Some("NODE_HEARTBEAT_TIMEOUT"))
                {
                    "NODE_HEARTBEAT_TIMEOUT"
                } else {
                    "EXECUTION_NODE_OFFLINE"
                };
                return Err(HubError::with_details(
                    code,
                    "All target desktop execution nodes are offline",
                    StatusCode::SERVICE_UNAVAILABLE,
                    json!({ "receipts": receipts }),
                ));
            }
        }
        Ok(json!({
            "ok": true,
            "receipts": receipts,
            "relayJobs": enqueued_jobs,
            "anyNodeOffline": any_offline,
            "anyCapabilityRestricted": any_restricted,
            "anyConnectorNotReady": any_not_ready
        }))
    }

    pub fn list_workspace_contact_grants(&self, ctx: &RequestContext) -> Vec<WorkspaceContactGrant> {
        let inner = self.inner.read().unwrap();
        let now = now_ms();
        let Some(caller_pol) = Self::find_account_policy(&inner, &ctx.tenant_id, &ctx.account_id) else {
            return Vec::new();
        };
        if caller_pol.collaboration_mode != "shared_workspace" || caller_pol.workspace_id.is_none() {
            return Vec::new();
        }
        let ws_id = caller_pol.workspace_id.as_deref().unwrap();
        let my_bots: Vec<&HubBotDirectoryItem> = inner
            .event_log
            .bots
            .iter()
            .filter(|b| {
                b.tenant_id == ctx.tenant_id
                    && b.enabled
                    && b.route.account_id == ctx.account_id
                    && b.visibility_scope.as_deref() != Some("owner_only")
            })
            .collect();
        let peer_bots: Vec<&HubBotDirectoryItem> = inner
            .event_log
            .bots
            .iter()
            .filter(|b| {
                b.tenant_id == ctx.tenant_id
                    && b.enabled
                    && b.route.account_id != ctx.account_id
                    && b.visibility_scope.as_deref() != Some("owner_only")
                    && Self::can_accounts_collaborate_locked(
                        &inner,
                        &ctx.tenant_id,
                        &ctx.account_id,
                        &b.route.account_id,
                    )
            })
            .collect();

        let mut grants = Vec::new();
        for src in &my_bots {
            for tgt in &peer_bots {
                let actions: Vec<String> = ALLOWED_WORKSPACE_ACTIONS
                    .iter()
                    .filter(|a| !caller_pol.denied.iter().any(|d| d == *a))
                    .map(|s| (*s).to_string())
                    .collect();
                grants.push(WorkspaceContactGrant {
                    grant_id: format!(
                        "grant_{}",
                        &sha256_hex(&format!("{}|{}|{}", ws_id, src.route_key, tgt.route_key))[..16]
                    ),
                    workspace_id: ws_id.to_string(),
                    source: src.route.clone(),
                    target: tgt.route.clone(),
                    actions,
                    expires_at_ms: now + 5 * 60 * 1000,
                    tenant_id: Some(ctx.tenant_id.clone()),
                    revoked_at_ms: None,
                });
            }
        }
        grants
    }

    pub fn list_delegations(&self, ctx: &RequestContext) -> Vec<HubDelegationRecord> {
        let inner = self.inner.read().unwrap();
        inner
            .event_log
            .delegations
            .iter()
            .filter(|d| {
                d.tenant_id == ctx.tenant_id
                    && (d.caller_account_id == ctx.account_id || d.caller_actor_id == ctx.actor_id)
            })
            .cloned()
            .collect()
    }

    pub fn create_delegation_record(
        &self,
        ctx: &RequestContext,
        source_conversation_id: &str,
        target_route: &BotRouteTuple,
        caller_route: Option<&BotRouteTuple>,
        instruction: &str,
        reply_text: Option<String>,
        status: &str,
    ) -> HubResult<(HubDelegationRecord, HubBotRouteReceipt)> {
        self.validate_route_tuple(target_route)?;
        assert_no_secrets(instruction, None)?;
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            source_conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        let bot = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == target_route.route_key())
            .cloned()
            .ok_or_else(|| HubError::not_found("Target bot not found in directory"))?;
        if bot.route.account_id != ctx.account_id
            && !Self::can_accounts_collaborate_locked(
                &inner,
                &ctx.tenant_id,
                &ctx.account_id,
                &bot.route.account_id,
            )
        {
            return Err(HubError::forbidden(
                "Target bot belongs to an isolated account",
            ));
        }

        let receipt = Self::build_routing_receipt_locked(&inner, &ctx.tenant_id, &bot, now);
        let delegation_id = format!("delg_{}", generate_uuid_v7(now));
        let rec = HubDelegationRecord {
            delegation_id: delegation_id.clone(),
            tenant_id: ctx.tenant_id.clone(),
            hub_id: self.config.hub_id.clone(),
            source_conversation_id: source_conversation_id.to_string(),
            delegation_conversation_id: format!("conv_delg_{}", random_hex(6)),
            caller_account_id: ctx.account_id.clone(),
            caller_actor_id: ctx.actor_id.clone(),
            caller_route: caller_route.cloned(),
            target_route: target_route.clone(),
            target_route_key: bot.route_key.clone(),
            target_display_name: bot.display_name.clone(),
            target_account_alias: bot.account_alias.clone(),
            target_provider_id: bot.provider_id.clone(),
            locality: bot.locality.clone(),
            execution_node_id: bot.execution_node_id.clone(),
            instruction: instruction.to_string(),
            status: status.to_string(),
            reply_text,
            created_at_ms: now,
            updated_at_ms: now,
            revoked_at_ms: None,
            revoked_reason: None,
            provenance: HubDelegationProvenance {
                hub_id: target_route.hub_id.clone(),
                provider_id: target_route.provider_id.clone(),
                account_id: target_route.account_id.clone(),
                bot_id: target_route.bot_id.clone(),
                account_alias: bot.account_alias.clone(),
                display_name: bot.display_name.clone(),
                impersonation_forbidden: true,
            },
        };
        inner.event_log.delegations.push(rec.clone());
        Self::push_audit(
            &mut inner,
            "delegation.created",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(source_conversation_id),
            Some("delegation"),
            Some(&delegation_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok((rec, receipt))
    }

    // -----------------------------------------------------------------------
    // Server-Side Unforgeable Delegation Approval Tickets
    // -----------------------------------------------------------------------

    pub fn create_delegation_approval_ticket(
        &self,
        ctx: &RequestContext,
        source_conversation_id: &str,
        target_route_key: &str,
        caller_route_key: Option<&str>,
        instruction_hash: &str,
        reasons: Vec<String>,
    ) -> HubResult<PersistedDelegationApproval> {
        let now = now_ms();
        let approval_id = format!("appr_{}", generate_uuid_v7(now));
        let ticket = PersistedDelegationApproval {
            approval_id: approval_id.clone(),
            tenant_id: ctx.tenant_id.clone(),
            account_id: ctx.account_id.clone(),
            requested_by_actor_id: ctx.actor_id.clone(),
            source_conversation_id: source_conversation_id.to_string(),
            target_route_key: target_route_key.to_string(),
            caller_route_key: caller_route_key.map(String::from),
            instruction_hash: instruction_hash.to_string(),
            reasons,
            status: "pending".to_string(),
            created_at_ms: now,
            expires_at_ms: now + DEFAULT_APPROVAL_TTL_MS,
            decided_at_ms: None,
            decided_by_actor_id: None,
            consumed_at_ms: None,
        };
        let mut inner = self.inner.write().unwrap();
        inner.security_state.delegation_approvals.push(ticket.clone());
        Self::push_audit(
            &mut inner,
            "delegation.denied",
            "deny",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(source_conversation_id),
            Some("delegation"),
            Some(&approval_id),
            Some("APPROVAL_REQUIRED"),
        );
        self.persist_security_state(&mut inner)?;
        Ok(ticket)
    }

    pub fn decide_delegation_approval_ticket(
        &self,
        ctx: &RequestContext,
        approval_id: &str,
        decision: &str,
    ) -> HubResult<PersistedDelegationApproval> {
        if ctx.actor_id.starts_with("bot:") || ctx.actor_id.starts_with("service:") {
            return Err(HubError::forbidden(
                "Only an authenticated human session may decide delegation approvals",
            ));
        }
        if decision != "approved" && decision != "rejected" {
            return Err(HubError::invalid_input(
                "decision must be \"approved\" or \"rejected\"",
            ));
        }
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        let idx = inner
            .security_state
            .delegation_approvals
            .iter()
            .position(|t| t.tenant_id == ctx.tenant_id && t.approval_id == approval_id)
            .ok_or_else(|| HubError::not_found("Approval ticket not found"))?;
        {
            let t = &inner.security_state.delegation_approvals[idx];
            if t.account_id != ctx.account_id {
                return Err(HubError::forbidden(
                    "Cannot decide an approval ticket belonging to another account",
                ));
            }
            if t.expires_at_ms <= now {
                return Err(HubError::forbidden("Approval ticket has expired"));
            }
            if t.status != "pending" {
                return Err(HubError::conflict(
                    "CONFLICT",
                    format!("Approval ticket is already {}", t.status),
                ));
            }
        }
        let updated = {
            let t = &mut inner.security_state.delegation_approvals[idx];
            t.status = decision.to_string();
            t.decided_at_ms = Some(now);
            t.decided_by_actor_id = Some(ctx.actor_id.clone());
            t.clone()
        };
        Self::push_audit(
            &mut inner,
            if decision == "approved" { "acl.allowed" } else { "acl.denied" },
            if decision == "approved" { "allow" } else { "deny" },
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("delegation"),
            Some(approval_id),
            Some(if decision == "approved" {
                "APPROVAL_GRANTED"
            } else {
                "APPROVAL_REJECTED"
            }),
        );
        self.persist_security_state(&mut inner)?;
        Ok(updated)
    }

    pub fn consume_approved_delegation_ticket(
        &self,
        ctx: &RequestContext,
        approval_id: &str,
        source_conversation_id: &str,
        target_route_key: &str,
        caller_route_key: Option<&str>,
        instruction_hash: &str,
    ) -> HubResult<PersistedDelegationApproval> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        let idx = inner
            .security_state
            .delegation_approvals
            .iter()
            .position(|t| t.tenant_id == ctx.tenant_id && t.approval_id == approval_id)
            .ok_or_else(|| HubError::forbidden("Approval ticket not found or invalid"))?;
        {
            let t = &inner.security_state.delegation_approvals[idx];
            if t.account_id != ctx.account_id {
                return Err(HubError::forbidden(
                    "Approval ticket does not belong to authenticated account",
                ));
            }
            if t.expires_at_ms <= now {
                return Err(HubError::forbidden("Approval ticket has expired"));
            }
            if t.status != "approved" {
                return Err(HubError::forbidden(format!(
                    "Approval ticket cannot be used (status={})",
                    t.status
                )));
            }
            if t.source_conversation_id != source_conversation_id
                || t.target_route_key != target_route_key
                || t.caller_route_key.as_deref().unwrap_or("") != caller_route_key.unwrap_or("")
                || t.instruction_hash != instruction_hash
            {
                return Err(HubError::forbidden(
                    "Approval ticket binding mismatch (conversation, target, caller, or instruction changed)",
                ));
            }
        }
        let consumed = {
            let t = &mut inner.security_state.delegation_approvals[idx];
            t.status = "consumed".to_string();
            t.consumed_at_ms = Some(now);
            t.clone()
        };
        self.persist_security_state(&mut inner)?;
        Ok(consumed)
    }

    // -----------------------------------------------------------------------
    // Cloud Connector Vault Facade (persists & syncs directory)
    // -----------------------------------------------------------------------

    /// Upserts a Bot directory entry inside an already-held write lock (atomic with Vault ops).
    #[allow(clippy::too_many_arguments)]
    fn upsert_bot_directory_locked(
        &self,
        inner: &mut HubInner,
        ctx: &RequestContext,
        provider_id: &str,
        bot_id: &str,
        display_name: &str,
        locality: &str,
        online_status: &str,
        capabilities: Vec<String>,
        accepts_delegation: bool,
        enabled: bool,
        avatar: Option<BotAvatarConfig>,
        role: Option<String>,
        group_id: Option<String>,
    ) -> (HubBotDirectoryItem, Option<String>) {
        let policy = Self::find_account_policy(inner, &ctx.tenant_id, &ctx.account_id).cloned();
        let account_alias = policy
            .as_ref()
            .map(|p| p.account_alias.clone())
            .unwrap_or_else(|| ctx.account_id.clone());
        let collab_mode = policy
            .as_ref()
            .map(|p| p.collaboration_mode.clone())
            .unwrap_or_else(|| "isolated_account".to_string());
        let workspace_id = policy.and_then(|p| p.workspace_id);

        let route = BotRouteTuple {
            hub_id: self.config.hub_id.clone(),
            provider_id: provider_id.to_string(),
            account_id: ctx.account_id.clone(),
            bot_id: bot_id.to_string(),
        };
        let route_key = route.route_key();
        let prev_pos = inner
            .event_log
            .bots
            .iter()
            .position(|b| b.tenant_id == ctx.tenant_id && b.route_key == route_key);
        let prev_name = prev_pos.map(|p| inner.event_log.bots[p].display_name.clone());
        // The connector's own setting only applies to the first directory entry. After that the
        // directory decides, otherwise every connector update would undo a move.
        let group_id = match prev_pos {
            Some(p) => inner.event_log.bots[p].group_id.clone(),
            None => Self::existing_bot_group_locked(
                inner,
                &ctx.tenant_id,
                &ctx.account_id,
                group_id.as_deref(),
            ),
        };
        let tier = crate::availability::resolve_platform_tier(provider_id, None);
        let eff_loc = crate::availability::resolve_effective_locality(tier, Some(locality), false);
        let exec_cap =
            crate::availability::resolve_execution_capability(provider_id, Some(locality), false);
        let direct_dm_cap = crate::availability::resolve_direct_dm_execution_capability(
            provider_id,
            Some(locality),
            false,
        );
        let enforced_accepts_delegation = if exec_cap == "catalog_only_manual_bridge" {
            false
        } else {
            accepts_delegation
        };
        let record = HubBotDirectoryItem {
            route,
            route_key: route_key.clone(),
            tenant_id: ctx.tenant_id.clone(),
            display_name: display_name.to_string(),
            avatar,
            role,
            group_id,
            config_version: inner.event_log.config_seq,
            account_alias: account_alias.clone(),
            provider_id: provider_id.to_string(),
            collaboration_mode: collab_mode,
            workspace_id,
            locality: locality.to_string(),
            effective_locality: Some(eff_loc.to_string()),
            execution_node_id: None,
            node_display_name: None,
            visibility_scope: None,
            connector_state: None,
            execution_capability: Some(exec_cap.to_string()),
            direct_dm_capability: Some(direct_dm_cap.to_string()),
            main_session_direct_dm_authorized: false,
            main_session_auth_version: 0,
            isolated_fresh_session_supported:
                crate::availability::resolve_isolated_fresh_session_supported(
                    provider_id,
                    Some(locality),
                ),
            online_status: online_status.to_string(),
            capabilities,
            accepts_delegation: enforced_accepts_delegation,
            enabled,
            revoked_at_ms: if enabled { None } else { Some(now_ms()) },
            tombstoned_at_ms: None,
            disambiguation_label: Self::build_bot_disambiguation_label(
                &self.config.hub_id,
                provider_id,
                bot_id,
                display_name,
                &account_alias,
                locality,
                None,
                None,
            ),
        };
        if let Some(pos) = prev_pos {
            inner.event_log.bots[pos] = record.clone();
        } else {
            inner.event_log.bots.push(record.clone());
        }
        (record, prev_name)
    }

    /// Synchronizes a Bot update (displayName, avatar, role, groupId, model/params, health/revoke)
    /// into matching conversations (preserving `titleCustomized == true` and immutable message history)
    /// and emits allowlisted, zero-secret `bot.updated` + `conversation.updated` events.
    #[allow(clippy::too_many_arguments)]
    fn project_bot_update_staged_locked(
        &self,
        inner: &mut HubInner,
        ctx: &RequestContext,
        bot: &HubBotDirectoryItem,
        previous_display_name: Option<&str>,
        connector_view: Option<&CloudConnectorPublicView>,
        credential_rotated: bool,
        now: i64,
    ) -> (u64, Vec<ConfigSyncEventRecord>) {
        let mut staged: Vec<ConfigSyncEventRecord> = Vec::new();
        let mut owner_payload = serde_json::Map::new();
        owner_payload.insert("route".into(), json!(bot.route));
        owner_payload.insert("routeKey".into(), json!(bot.route_key));
        owner_payload.insert("displayName".into(), json!(bot.display_name));
        if let Some(prev) = previous_display_name {
            if prev != bot.display_name {
                owner_payload.insert("previousDisplayName".into(), json!(prev));
            }
        }
        if let Some(ref av) = bot.avatar {
            owner_payload.insert("avatar".into(), json!(av));
        }
        if let Some(ref role) = bot.role {
            owner_payload.insert("role".into(), json!(role));
        }
        // `null` tells the client that the Bot has no group any more.
        let group_id = Self::existing_bot_group_locked(
            inner,
            &ctx.tenant_id,
            &bot.route.account_id,
            bot.group_id.as_deref(),
        );
        owner_payload.insert("groupId".into(), json!(group_id));
        owner_payload.insert("enabled".into(), json!(bot.enabled));
        owner_payload.insert("onlineStatus".into(), json!(bot.online_status));
        owner_payload.insert("acceptsDelegation".into(), json!(bot.accepts_delegation));
        owner_payload.insert("locality".into(), json!(bot.locality));
        if let Some(ref el) = bot.effective_locality {
            owner_payload.insert("effectiveLocality".into(), json!(el));
        }
        if let Some(ref nid) = bot.execution_node_id {
            owner_payload.insert("executionNodeId".into(), json!(nid));
        }
        if let Some(ref ndn) = bot.node_display_name {
            owner_payload.insert("nodeDisplayName".into(), json!(ndn));
        }
        if let Some(ref sc) = bot.visibility_scope {
            owner_payload.insert("visibilityScope".into(), json!(sc));
        }
        if let Some(ref cs) = bot.connector_state {
            owner_payload.insert("connectorState".into(), json!(cs));
        }
        if let Some(ref ec) = bot.execution_capability {
            owner_payload.insert("executionCapability".into(), json!(ec));
        }
        if let Some(ref dc) = bot.direct_dm_capability {
            owner_payload.insert("directDmCapability".into(), json!(dc));
        }
        owner_payload.insert(
            "mainSessionDirectDmAuthorized".into(),
            json!(bot.main_session_direct_dm_authorized),
        );
        owner_payload.insert(
            "mainSessionAuthVersion".into(),
            json!(bot.main_session_auth_version),
        );
        if let Some(iso) = bot.isolated_fresh_session_supported {
            owner_payload.insert("isolatedFreshSessionSupported".into(), json!(iso));
        }
        owner_payload.insert("disambiguationLabel".into(), json!(bot.disambiguation_label));
        owner_payload.insert("capabilities".into(), json!(bot.capabilities));

        // Collaborator payload strictly strips private model/systemInstruction/fingerprint/endpoint
        // and owner-only main-session authorization details.
        let mut collab_payload = owner_payload.clone();
        collab_payload.remove("groupId");
        collab_payload.remove("mainSessionDirectDmAuthorized");
        collab_payload.remove("mainSessionAuthVersion");

        if let Some(cv) = connector_view {
            owner_payload.insert("connectorId".into(), json!(cv.connector_id));
            owner_payload.insert("state".into(), json!(cv.state));
            owner_payload.insert("revoked".into(), json!(cv.revoked));
            owner_payload.insert("hasCredential".into(), json!(cv.has_credential));
            owner_payload.insert("keyVersion".into(), json!(cv.key_version));
            owner_payload.insert("keyFingerprint".into(), json!(cv.key_fingerprint));
            owner_payload.insert("credentialRotated".into(), json!(credential_rotated));
            owner_payload.insert("lastTestStatus".into(), json!(cv.last_test_status));
            if let Some(ref ec) = cv.last_test_error_code {
                owner_payload.insert("lastTestErrorCode".into(), json!(ec));
            }
            if let Some(ref m) = cv.config.model {
                owner_payload.insert("model".into(), json!(m));
            }
            if let Some(t) = cv.config.temperature {
                owner_payload.insert("temperature".into(), json!(t));
            }
            if let Some(ref tl) = cv.config.thinking_level {
                owner_payload.insert("thinkingLevel".into(), json!(tl));
            }
            if let Some(st) = cv.config.show_thinking {
                owner_payload.insert("showThinking".into(), json!(st));
            }
            if let Some(gs) = cv.config.enable_search_grounding {
                owner_payload.insert("enableSearchGrounding".into(), json!(gs));
            }
            owner_payload.insert(
                "hasSystemInstruction".into(),
                json!(cv
                    .config
                    .system_instruction
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty())),
            );
        }

        let owner_is_isolated =
            Self::find_account_policy(inner, &ctx.tenant_id, &bot.route.account_id)
                .map(|p| {
                    p.collaboration_mode != "shared_workspace"
                        || !p.workspace_id.as_deref().is_some_and(|ws| {
                            Self::is_active_workspace_member_locked(
                                inner,
                                &ctx.tenant_id,
                                ws,
                                &bot.route.account_id,
                            )
                        })
                })
                .unwrap_or(true);
        let audience_scope =
            if bot.visibility_scope.as_deref() == Some("owner_only") || owner_is_isolated {
                "account_only"
            } else {
                "collaborators"
            };
        let (bot_cfg_seq, bot_cfg_rec) = self.record_config_event_locked(
            inner,
            &ctx.tenant_id,
            &bot.route.account_id,
            audience_scope,
            None,
            "bot",
            "bot.updated",
            &format!("bot:{}", bot.route_key),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            owner_payload,
            if audience_scope == "account_only" {
                None
            } else {
                Some(collab_payload)
            },
        );
        staged.push(bot_cfg_rec);

        // Update matching conversation participants & non-customized DM titles by exact 4-tuple
        let mut affected_convs: Vec<(String, String, String, bool, bool)> = Vec::new();
        for conv in &mut inner.event_log.conversations {
            if conv.tenant_id != ctx.tenant_id {
                continue;
            }
            let mut changed = false;
            for p in &mut conv.participants {
                if p.kind == "bot"
                    && p.left_at_ms.is_none()
                    && (p.route.as_ref().is_some_and(|r| *r == bot.route)
                        || p.participant_id == bot.route_key)
                {
                    if p.display_name != bot.display_name {
                        p.display_name = bot.display_name.clone();
                        changed = true;
                    }
                    if p.route.is_none() {
                        p.route = Some(bot.route.clone());
                    }
                }
            }
            let primary_route = Self::derive_primary_bot_route(conv);
            if conv.kind == "dm"
                && primary_route.as_ref().is_some_and(|r| *r == bot.route)
            {
                if conv.primary_bot_route.is_none() {
                    conv.primary_bot_route = Some(bot.route.clone());
                }
                if !conv.title_customized && conv.title != bot.display_name {
                    conv.title = bot.display_name.clone();
                    changed = true;
                }
            }
            if changed {
                conv.updated_at_ms = now;
                affected_convs.push((
                    conv.conversation_id.clone(),
                    conv.account_id.clone(),
                    conv.title.clone(),
                    conv.title_customized,
                    conv.pinned.unwrap_or(false),
                ));
            }
        }

        for (cid, owner_acc, title, title_customized, pinned) in affected_convs {
            let mut c_payload = serde_json::Map::new();
            c_payload.insert("conversationId".into(), json!(cid));
            c_payload.insert("title".into(), json!(title));
            c_payload.insert("titleCustomized".into(), json!(title_customized));
            c_payload.insert("pinned".into(), json!(pinned));
            c_payload.insert("updatedBotRoute".into(), json!(bot.route));
            c_payload.insert("updatedBotDisplayName".into(), json!(bot.display_name));
            let (conv_seq, conv_cfg_rec) = self.record_config_event_locked(
                inner,
                &ctx.tenant_id,
                &owner_acc,
                "conversation_participants",
                Some(&cid),
                "conversation",
                "conversation.updated",
                &format!("conv:{}", cid),
                &ctx.actor_id,
                &ctx.device_id,
                now,
                c_payload,
                None,
            );
            staged.push(conv_cfg_rec);
            if let Some(conv) = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == cid)
            {
                conv.config_version = conv_seq;
            }
        }

        (bot_cfg_seq, staged)
    }

    #[allow(clippy::too_many_arguments)]
    fn project_bot_update_and_broadcast_locked(
        &self,
        inner: &mut HubInner,
        ctx: &RequestContext,
        bot: &HubBotDirectoryItem,
        previous_display_name: Option<&str>,
        connector_view: Option<&CloudConnectorPublicView>,
        credential_rotated: bool,
        now: i64,
    ) -> u64 {
        let (bot_cfg_seq, staged) = self.project_bot_update_staged_locked(
            inner,
            ctx,
            bot,
            previous_display_name,
            connector_view,
            credential_rotated,
            now,
        );
        for rec in &staged {
            self.broadcast_config_event_locked(inner, rec);
        }
        bot_cfg_seq
    }

    pub fn enroll_connector(
        &self,
        ctx: &RequestContext,
        input: &EnrollConnectorInput,
    ) -> HubResult<CloudConnectorPublicView> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let res = inner.vault.enroll(ctx, input);
        let mut view = match res {
            Ok(v) => v,
            Err(e) => {
                Self::push_audit(
                    &mut inner,
                    if e.code == "SECRET_REJECTED" {
                        "secret.blocked"
                    } else {
                        "acl.denied"
                    },
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    None,
                    Some("tool"),
                    Some(&input.provider_id),
                    Some(&e.code),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(e);
            }
        };

        let catalog = get_catalog_entry(&view.provider_id);
        let (bot_rec, prev_name) = self.upsert_bot_directory_locked(
            &mut inner,
            ctx,
            &view.provider_id,
            &view.bot_id,
            &view.alias,
            if view.locality == "desktop_local_node" {
                "desktop_local_node"
            } else {
                "cloud_bot"
            },
            "online",
            default_capabilities_for_provider(&view.provider_id),
            catalog.is_some_and(|c| c.isolated_delegation != "none"),
            true,
            view.config.avatar.clone(),
            view.config.role.clone(),
            view.config.group_id.clone(),
        );
        let cfg_seq = self.project_bot_update_and_broadcast_locked(
            &mut inner,
            ctx,
            &bot_rec,
            prev_name.as_deref(),
            Some(&view),
            false,
            now,
        );
        if let Some(rec) = inner.vault.records.get_mut(&view.connector_id) {
            rec.config_version = cfg_seq;
            view.config_version = cfg_seq;
        }
        if let Some(b) = inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == bot_rec.route_key)
        {
            b.config_version = cfg_seq;
        }

        Self::push_audit(
            &mut inner,
            "connector.enrolled",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("tool"),
            Some(&view.connector_id),
            Some("OK"),
        );
        self.persist_vault(&inner)?;
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok(view)
    }

    /// Enrolls a T1/T3 cloud connector idempotently and ensures a DM conversation
    /// (`idempotencyKey: "connector_dm_" + connectorId`) exists for `(owner, bot)` (RHEA-665 §2.4).
    pub fn enroll_connector_with_conversation(
        &self,
        ctx: &RequestContext,
        input: &EnrollConnectorInput,
    ) -> HubResult<(CloudConnectorPublicView, Option<String>)> {
        let view = self.enroll_connector(ctx, input)?;
        let bot_route = BotRouteTuple {
            hub_id: view.hub_id.clone(),
            provider_id: view.provider_id.clone(),
            account_id: view.account_id.clone(),
            bot_id: view.bot_id.clone(),
        };
        let bot_participant_id = bot_route.route_key();
        let dm_participants = vec![
            json!({
                "participantId": ctx.actor_id,
                "kind": "human",
                "role": "owner",
                "displayName": ctx.actor_id
            }),
            json!({
                "participantId": bot_participant_id,
                "kind": "bot",
                "role": "bot",
                "displayName": view.alias,
                "platformId": view.provider_id,
                "accountId": view.account_id,
                "route": bot_route
            }),
        ];
        let idem_key = format!("connector_dm_{}", view.connector_id);
        let conv_id = self
            .create_conversation(
                ctx,
                None,
                "dm",
                &view.alias,
                dm_participants,
                None,
                None,
                Some(&idem_key),
            )
            .ok()
            .map(|(c, _)| c.conversation_id);
        Ok((view, conv_id))
    }

    /// Updates non-secret connector config (preserving sealed key unless rotated) and atomically
    /// syncs Bot directory, non-customized DM titles, conversation participants, and WS broadcasts.
    pub fn update_connector_config(
        &self,
        ctx: &RequestContext,
        connector_id: &str,
        input: &UpdateConnectorConfigInput,
    ) -> HubResult<CloudConnectorPublicView> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let prev_key_version = inner
            .vault
            .inspect(&ctx.tenant_id, connector_id)
            .map(|v| v.key_version);
        let mut view = match inner.vault.update_config(ctx, connector_id, input) {
            Ok(v) => v,
            Err(e) => {
                Self::push_audit(
                    &mut inner,
                    if e.code == "SECRET_REJECTED" {
                        "secret.blocked"
                    } else {
                        "acl.denied"
                    },
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    None,
                    Some("tool"),
                    Some(connector_id),
                    Some(&e.code),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(e);
            }
        };
        let credential_rotated = prev_key_version.is_some_and(|pv| view.key_version > pv);

        let catalog = get_catalog_entry(&view.provider_id);
        let (bot_rec, prev_name) = self.upsert_bot_directory_locked(
            &mut inner,
            ctx,
            &view.provider_id,
            &view.bot_id,
            &view.alias,
            if view.locality == "desktop_local_node" {
                "desktop_local_node"
            } else {
                "cloud_bot"
            },
            if view.revoked { "offline" } else { "online" },
            default_capabilities_for_provider(&view.provider_id),
            catalog.is_some_and(|c| c.isolated_delegation != "none"),
            !view.revoked,
            view.config.avatar.clone(),
            view.config.role.clone(),
            view.config.group_id.clone(),
        );
        let cfg_seq = self.project_bot_update_and_broadcast_locked(
            &mut inner,
            ctx,
            &bot_rec,
            prev_name.as_deref(),
            Some(&view),
            credential_rotated,
            now,
        );
        if let Some(rec) = inner.vault.records.get_mut(&view.connector_id) {
            rec.config_version = cfg_seq;
            view.config_version = cfg_seq;
        }
        if let Some(b) = inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == bot_rec.route_key)
        {
            b.config_version = cfg_seq;
        }

        Self::push_audit(
            &mut inner,
            "connector.updated",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("tool"),
            Some(&view.connector_id),
            Some("OK"),
        );
        self.persist_vault(&inner)?;
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok(view)
    }

    pub fn update_connector_test_result(
        &self,
        ctx: &RequestContext,
        connector_id: &str,
        ok: bool,
        error_code: Option<String>,
        fetched_models: Option<&[GeminiModel]>,
    ) -> HubResult<CloudConnectorPublicView> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        if let Some(fm) = fetched_models {
            let _ = inner.vault.save_models_cache(ctx, connector_id, fm);
        }
        let mut view = inner
            .vault
            .record_test_result(ctx, connector_id, ok, error_code)?;

        let catalog = get_catalog_entry(&view.provider_id);
        let (bot_rec, prev_name) = self.upsert_bot_directory_locked(
            &mut inner,
            ctx,
            &view.provider_id,
            &view.bot_id,
            &view.alias,
            if view.locality == "desktop_local_node" {
                "desktop_local_node"
            } else {
                "cloud_bot"
            },
            if ok { "online" } else { "error" },
            default_capabilities_for_provider(&view.provider_id),
            catalog.is_some_and(|c| c.isolated_delegation != "none"),
            !view.revoked,
            view.config.avatar.clone(),
            view.config.role.clone(),
            view.config.group_id.clone(),
        );
        let cfg_seq = self.project_bot_update_and_broadcast_locked(
            &mut inner,
            ctx,
            &bot_rec,
            prev_name.as_deref(),
            Some(&view),
            false,
            now,
        );
        if let Some(rec) = inner.vault.records.get_mut(&view.connector_id) {
            rec.config_version = cfg_seq;
            view.config_version = cfg_seq;
        }
        if let Some(b) = inner
            .event_log
            .bots
            .iter_mut()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == bot_rec.route_key)
        {
            b.config_version = cfg_seq;
        }

        Self::push_audit(
            &mut inner,
            "connector.tested",
            if ok { "allow" } else { "deny" },
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("tool"),
            Some(&view.connector_id),
            Some(if ok { "OK" } else { "FORBIDDEN" }),
        );
        self.persist_vault(&inner)?;
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        Ok(view)
    }

    pub fn save_connector_models_cache(
        &self,
        ctx: &RequestContext,
        connector_id: &str,
        models: &[GeminiModel],
    ) -> HubResult<CloudConnectorPublicView> {
        let mut inner = self.inner.write().unwrap();
        let v = inner.vault.save_models_cache(ctx, connector_id, models)?;
        self.persist_vault(&inner)?;
        Ok(v)
    }

    // -----------------------------------------------------------------------
    // Per-Bot Incremental Cursors, Persisted RoomMemory & Offline Replay (RHEA-668)
    // -----------------------------------------------------------------------

    pub fn get_bot_cursor(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        bot_route_key: &str,
    ) -> HubResult<Option<BotConversationCursor>> {
        let inner = self.inner.read().unwrap();
        let _ = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        let composite = format!("{}::{}::{}", ctx.tenant_id, conversation_id, bot_route_key);
        Ok(inner.event_log.bot_cursors.get(&composite).cloned())
    }

    pub fn save_bot_cursor(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        bot_route_key: &str,
        cursor: BotConversationCursor,
    ) -> HubResult<BotConversationCursor> {
        let mut inner = self.inner.write().unwrap();
        let _ = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        let composite = format!("{}::{}::{}", ctx.tenant_id, conversation_id, bot_route_key);
        inner
            .event_log
            .bot_cursors
            .insert(composite, cursor.clone());
        self.persist_event_log(&inner)?;
        Ok(cursor)
    }

    pub fn get_persisted_room_memory(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
    ) -> HubResult<Option<PersistedHubRoomMemory>> {
        let inner = self.inner.read().unwrap();
        let _ = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        let composite = conv_composite_key(&ctx.tenant_id, conversation_id);
        Ok(inner.event_log.room_memories.get(&composite).cloned())
    }

    pub fn save_persisted_room_memory(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        memory: PersistedHubRoomMemory,
    ) -> HubResult<PersistedHubRoomMemory> {
        let mut inner = self.inner.write().unwrap();
        let _ = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        let composite = conv_composite_key(&ctx.tenant_id, conversation_id);
        inner
            .event_log
            .room_memories
            .insert(composite, memory.clone());
        self.persist_event_log(&inner)?;
        Ok(memory)
    }

    /// Replays an offline client mutation queue (`create`, `edit`, `retract`) idempotently
    /// in order, returning per-item outcomes and a fresh opaque `resumeCursor` (RHEA-668 §3.4).
    pub fn replay_offline_queue(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        items: &[OfflineQueueReplayItem],
    ) -> HubResult<OfflineQueueReplayResult> {
        let _ = self.get_conversation_snapshot(ctx, conversation_id)?;
        let mut outcomes = Vec::with_capacity(items.len());

        for item in items {
            match item {
                OfflineQueueReplayItem::Create {
                    mutation_id,
                    message_id,
                    idempotency_key,
                    text,
                    thread_id,
                    parent_message_id,
                    reply_to_message_id,
                    visibility,
                } => {
                    match self.post_message_with_id(
                        ctx,
                        conversation_id,
                        message_id.as_deref(),
                        text,
                        thread_id.clone(),
                        parent_message_id.clone(),
                        reply_to_message_id.clone(),
                        visibility.clone(),
                        None,
                        None,
                        Some(idempotency_key.as_str()),
                    ) {
                        Ok((msg, dedup, _)) => outcomes.push(OfflineQueueReplayItemOutcome {
                            mutation_id: mutation_id.clone(),
                            kind: "create".to_string(),
                            status: if dedup { "deduplicated" } else { "applied" }.to_string(),
                            message_id: Some(msg.message_id),
                            seq: Some(msg.seq),
                            version: Some(msg.version),
                            current_version: None,
                            server_text: None,
                            error_code: None,
                            error_message: None,
                        }),
                        Err(err) => {
                            let st = if err.code == "IDEMPOTENCY_CONFLICT" {
                                "idempotency_conflict"
                            } else {
                                "error"
                            };
                            outcomes.push(OfflineQueueReplayItemOutcome {
                                mutation_id: mutation_id.clone(),
                                kind: "create".to_string(),
                                status: st.to_string(),
                                message_id: message_id.clone(),
                                seq: None,
                                version: None,
                                current_version: None,
                                server_text: None,
                                error_code: Some(err.code),
                                error_message: Some(err.message),
                            });
                        }
                    }
                }
                OfflineQueueReplayItem::Edit {
                    mutation_id,
                    idempotency_key,
                    message_id,
                    base_version,
                    next_text,
                } => {
                    match self.edit_message(
                        ctx,
                        conversation_id,
                        message_id,
                        next_text,
                        *base_version,
                        Some(idempotency_key.as_str()),
                    ) {
                        Ok((msg, dedup)) => outcomes.push(OfflineQueueReplayItemOutcome {
                            mutation_id: mutation_id.clone(),
                            kind: "edit".to_string(),
                            status: if dedup { "deduplicated" } else { "applied" }.to_string(),
                            message_id: Some(msg.message_id),
                            seq: None,
                            version: Some(msg.version),
                            current_version: None,
                            server_text: None,
                            error_code: None,
                            error_message: None,
                        }),
                        Err(err) => {
                            let (status_str, cur_ver, srv_text) = match err.code.as_str() {
                                "DELETED_CONFLICT" => ("rejected_tombstoned", None, None),
                                "VERSION_CONFLICT" => {
                                    let snap = self.get_conversation_snapshot(ctx, conversation_id).ok();
                                    let found = snap.and_then(|s| {
                                        s.messages.into_iter().find(|m| &m.message_id == message_id)
                                    });
                                    (
                                        "conflict_version_mismatch",
                                        found.as_ref().map(|m| m.version),
                                        found.map(|m| m.text),
                                    )
                                }
                                "IDEMPOTENCY_CONFLICT" => ("idempotency_conflict", None, None),
                                _ => ("error", None, None),
                            };
                            outcomes.push(OfflineQueueReplayItemOutcome {
                                mutation_id: mutation_id.clone(),
                                kind: "edit".to_string(),
                                status: status_str.to_string(),
                                message_id: Some(message_id.clone()),
                                seq: None,
                                version: None,
                                current_version: cur_ver,
                                server_text: srv_text,
                                error_code: Some(err.code),
                                error_message: Some(err.message),
                            });
                        }
                    }
                }
                OfflineQueueReplayItem::Retract {
                    mutation_id,
                    idempotency_key,
                    message_id,
                    base_version,
                    reason,
                } => {
                    // Check if already deleted (tombstoned) vs version mismatch
                    let pre_check = {
                        let inner = self.inner.read().unwrap();
                        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
                        inner
                            .event_log
                            .messages_by_conversation
                            .get(&key)
                            .and_then(|list| list.iter().find(|m| &m.message_id == message_id))
                            .map(|m| (m.status.clone(), m.version))
                    };
                    if let Some((ref st, cur_v)) = pre_check {
                        if st == "deleted" {
                            // Check if this exact idempotency_key was already committed
                            let was_same_idem = {
                                let inner = self.inner.read().unwrap();
                                let lk = format!(
                                    "deleteMessage:{}:{}:{}:{}:{}",
                                    ctx.tenant_id,
                                    ctx.actor_id,
                                    ctx.device_id,
                                    conversation_id,
                                    idempotency_key
                                );
                                inner
                                    .security_state
                                    .idempotency
                                    .iter()
                                    .any(|e| e.key == lk)
                            };
                            if was_same_idem {
                                outcomes.push(OfflineQueueReplayItemOutcome {
                                    mutation_id: mutation_id.clone(),
                                    kind: "retract".to_string(),
                                    status: "deduplicated".to_string(),
                                    message_id: Some(message_id.clone()),
                                    seq: None,
                                    version: Some(cur_v),
                                    current_version: None,
                                    server_text: None,
                                    error_code: None,
                                    error_message: None,
                                });
                            } else {
                                outcomes.push(OfflineQueueReplayItemOutcome {
                                    mutation_id: mutation_id.clone(),
                                    kind: "retract".to_string(),
                                    status: "rejected_tombstoned".to_string(),
                                    message_id: Some(message_id.clone()),
                                    seq: None,
                                    version: None,
                                    current_version: Some(cur_v),
                                    server_text: None,
                                    error_code: Some("DELETED_CONFLICT".to_string()),
                                    error_message: Some("Message was already deleted".to_string()),
                                });
                            }
                            continue;
                        }
                        if *base_version > 0 && cur_v != *base_version {
                            outcomes.push(OfflineQueueReplayItemOutcome {
                                mutation_id: mutation_id.clone(),
                                kind: "retract".to_string(),
                                status: "conflict_version_mismatch".to_string(),
                                message_id: Some(message_id.clone()),
                                seq: None,
                                version: None,
                                current_version: Some(cur_v),
                                server_text: None,
                                error_code: Some("VERSION_CONFLICT".to_string()),
                                error_message: Some("Message version mismatch".to_string()),
                            });
                            continue;
                        }
                    }

                    match self.delete_message(
                        ctx,
                        conversation_id,
                        message_id,
                        reason.as_deref(),
                        Some(idempotency_key.as_str()),
                    ) {
                        Ok((msg, dedup)) => outcomes.push(OfflineQueueReplayItemOutcome {
                            mutation_id: mutation_id.clone(),
                            kind: "retract".to_string(),
                            status: if dedup { "deduplicated" } else { "applied" }.to_string(),
                            message_id: Some(msg.message_id),
                            seq: None,
                            version: Some(msg.version),
                            current_version: None,
                            server_text: None,
                            error_code: None,
                            error_message: None,
                        }),
                        Err(err) => outcomes.push(OfflineQueueReplayItemOutcome {
                            mutation_id: mutation_id.clone(),
                            kind: "retract".to_string(),
                            status: if err.code == "DELETED_CONFLICT" {
                                "rejected_tombstoned"
                            } else if err.code == "IDEMPOTENCY_CONFLICT" {
                                "idempotency_conflict"
                            } else {
                                "error"
                            }
                            .to_string(),
                            message_id: Some(message_id.clone()),
                            seq: None,
                            version: None,
                            current_version: None,
                            server_text: None,
                            error_code: Some(err.code),
                            error_message: Some(err.message),
                        }),
                    }
                }
            }
        }

        let snap = self.get_conversation_snapshot(ctx, conversation_id)?;
        Ok(OfflineQueueReplayResult {
            conversation_id: conversation_id.to_string(),
            resume_cursor: snap.resume_cursor,
            latest_seq: snap.conversation.latest_seq,
            outcomes,
        })
    }

    pub fn list_connectors(
        &self,
        ctx: &RequestContext,
        include_revoked: bool,
    ) -> Vec<CloudConnectorPublicView> {
        let inner = self.inner.read().unwrap();
        inner.vault.list(ctx, include_revoked)
    }

    pub fn get_connector(
        &self,
        ctx: &RequestContext,
        connector_id: &str,
    ) -> HubResult<CloudConnectorPublicView> {
        self.ensure_storage_consistent()?;
        let inner = self.inner.read().unwrap();
        inner.vault.get(ctx, connector_id)
    }

    pub fn revoke_connector(
        &self,
        ctx: &RequestContext,
        connector_id: &str,
    ) -> HubResult<CloudConnectorPublicView> {
        let now = now_ms();
        let view = {
            let mut inner = self.inner.write().unwrap();
            self.reconcile_pending_compensation_locked(&mut inner)?;
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
            let mut v = inner.vault.revoke(ctx, connector_id)?;
            let (bot_rec, prev_name) = self.upsert_bot_directory_locked(
                &mut inner,
                ctx,
                &v.provider_id,
                &v.bot_id,
                &v.alias,
                if v.locality == "desktop_local_node" {
                    "desktop_local_node"
                } else {
                    "cloud_bot"
                },
                "offline",
                default_capabilities_for_provider(&v.provider_id),
                false,
                false,
                v.config.avatar.clone(),
                v.config.role.clone(),
                v.config.group_id.clone(),
            );
            let cfg_seq = self.project_bot_update_and_broadcast_locked(
                &mut inner,
                ctx,
                &bot_rec,
                prev_name.as_deref(),
                Some(&v),
                false,
                now,
            );
            if let Some(rec) = inner.vault.records.get_mut(&v.connector_id) {
                rec.config_version = cfg_seq;
                v.config_version = cfg_seq;
            }
            if let Some(b) = inner
                .event_log
                .bots
                .iter_mut()
                .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == bot_rec.route_key)
            {
                b.config_version = cfg_seq;
            }
            Self::push_audit(
                &mut inner,
                "connector.revoked",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                None,
                Some("tool"),
                Some(&v.connector_id),
                Some("OK"),
            );
            self.persist_vault(&inner)?;
            self.persist_event_log(&inner)?;
            self.persist_security_state(&mut inner)?;
            v
        };
        // P1-3: Immediately abort any in-flight upstream runs bound to this revoked connector
        self.abort_runs_for_connector(&ctx.tenant_id, connector_id);
        let revoked_route_key = BotRouteTuple {
            hub_id: view.hub_id.clone(),
            provider_id: view.provider_id.clone(),
            account_id: view.account_id.clone(),
            bot_id: view.bot_id.clone(),
        }
        .route_key();
        let cid_owned = connector_id.to_string();
        let _ = self.revoke_collab_runs_matching(
            &ctx.tenant_id,
            "connector_revoked",
            |run, internal| {
                run.caller_route_key == revoked_route_key
                    || run.target_route_key == revoked_route_key
                    || internal.is_some_and(|m| {
                        m.caller_connector_id.as_deref() == Some(cid_owned.as_str())
                            || m.target_connector_id.as_deref() == Some(cid_owned.as_str())
                    })
            },
            |thread| {
                thread.caller_route_key == revoked_route_key
                    || thread.target_route_key == revoked_route_key
            },
        );
        Ok(view)
    }

    // -----------------------------------------------------------------------
    // Idempotent Synthetic Lab Seeder (matches `scripts/hub-lab/server.mjs`)
    // -----------------------------------------------------------------------

    pub fn seed_synthetic_lab_fixtures(
        &self,
        username: &str,
        password: &str,
        tenant_id: &str,
        user_id: &str,
        account_id: &str,
        display_name: &str,
    ) -> HubResult<bool> {
        let (user, created) = self.ensure_user(
            username,
            password,
            Some(display_name),
            Some(tenant_id),
            Some(account_id),
            Some(user_id),
            Some("admin"),
        )?;

        let seed_ctx = RequestContext {
            tenant_id: user.tenant_id.clone(),
            account_id: user.account_id.clone(),
            actor_id: user.user_id.clone(),
            device_id: "hub-lab-seeder".to_string(),
            peer_id: None,
        };

        let is_empty = self.inner.read().unwrap().event_log.conversations.is_empty();
        if is_empty {
            let hub_id = self.config.hub_id.clone();
            let local_grok = BotRouteTuple {
                hub_id: hub_id.clone(),
                provider_id: "grok".into(),
                account_id: user.account_id.clone(),
                bot_id: "synth-grok".into(),
            };
            let cloud_gemini = BotRouteTuple {
                hub_id: hub_id.clone(),
                provider_id: "gemini".into(),
                account_id: user.account_id.clone(),
                bot_id: "synth-gemini".into(),
            };
            let local_desktop = BotRouteTuple {
                hub_id: hub_id.clone(),
                provider_id: "hermes".into(),
                account_id: user.account_id.clone(),
                bot_id: "synth-local-desktop".into(),
            };

            self.register_bot(
                &seed_ctx,
                "grok",
                "synth-grok",
                "Grok (Desktop Node · Pending Auth)",
                Some("desktop_local_node"),
                Some("node_synth_desktop"),
                Some("offline"),
                Some(vec!["search".into(), "analysis".into()]),
                Some(true),
                Some(true),
            )?;
            self.register_bot(
                &seed_ctx,
                "gemini",
                "synth-gemini",
                "Gemini (Synthetic Cloud)",
                Some("cloud_bot"),
                None,
                Some("online"),
                Some(vec!["analysis".into(), "coding".into()]),
                Some(true),
                Some(true),
            )?;
            self.register_bot(
                &seed_ctx,
                "hermes",
                "synth-local-desktop",
                "Local Desktop Node (Synthetic Offline)",
                Some("desktop_local_node"),
                Some("node_synth_desktop"),
                Some("offline"),
                Some(vec!["execution".into()]),
                Some(true),
                Some(true),
            )?;
            self.report_execution_node_status(
                &seed_ctx,
                "node_synth_desktop",
                "Synthetic Desktop Node",
                "windows",
                "offline",
                vec![local_grok.route_key(), local_desktop.route_key()],
                Some("Synthetic lab fixture: desktop execution node offline".into()),
            )?;

            self.create_conversation(
                &seed_ctx,
                Some("conv_lab_welcome_dm"),
                "dm",
                "Grok (Desktop Node · Pending Auth)",
                vec![
                    json!({
                        "participantId": user.user_id,
                        "kind": "human",
                        "role": "owner",
                        "displayName": user.display_name
                    }),
                    json!({
                        "participantId": local_grok.route_key(),
                        "kind": "bot",
                        "role": "bot",
                        "displayName": "Grok (Desktop Node · Pending Auth)",
                        "platformId": "grok",
                        "accountId": user.account_id,
                        "route": local_grok
                    }),
                ],
                None,
                None,
                Some("seed-lab-welcome-dm"),
            )?;
            self.post_message(
                &seed_ctx,
                "conv_lab_welcome_dm",
                "[Synthetic Fixture] BotArk Rust Hub initialized. Zero real provider credentials stored.",
                None,
                None,
                None,
                None,
                None,
                None,
                Some("seed-lab-welcome-dm-msg-1"),
            )?;

            self.create_conversation(
                &seed_ctx,
                Some("conv_lab_boardroom"),
                "group",
                "Synthetic Boardroom (Cloud + Local Node)",
                vec![
                    json!({
                        "participantId": user.user_id,
                        "kind": "human",
                        "role": "owner",
                        "displayName": user.display_name
                    }),
                    json!({
                        "participantId": local_grok.route_key(),
                        "kind": "bot",
                        "role": "bot",
                        "displayName": "Grok (Desktop Node · Pending Auth)",
                        "platformId": "grok",
                        "accountId": user.account_id,
                        "route": local_grok
                    }),
                    json!({
                        "participantId": cloud_gemini.route_key(),
                        "kind": "bot",
                        "role": "bot",
                        "displayName": "Gemini (Synthetic Cloud)",
                        "platformId": "gemini",
                        "accountId": user.account_id,
                        "route": cloud_gemini
                    }),
                    json!({
                        "participantId": local_desktop.route_key(),
                        "kind": "bot",
                        "role": "bot",
                        "displayName": "Local Desktop Node (Synthetic Offline)",
                        "platformId": "hermes",
                        "accountId": user.account_id,
                        "route": local_desktop
                    }),
                ],
                None,
                None,
                Some("seed-lab-boardroom"),
            )?;
            self.post_message(
                &seed_ctx,
                "conv_lab_boardroom",
                "[Synthetic Fixture] Multi-device incremental sync verification room ready.",
                None,
                None,
                None,
                None,
                None,
                None,
                Some("seed-lab-boardroom-msg-1"),
            )?;
        }

        // Idempotent Friend Network fixtures (shared_workspace + isolated_account control)
        let partner_ctx = RequestContext {
            tenant_id: user.tenant_id.clone(),
            account_id: "acct_lab_partner".to_string(),
            actor_id: "usr_lab_partner".to_string(),
            device_id: "hub-lab-seeder".to_string(),
            peer_id: None,
        };
        let isolated_ctx = RequestContext {
            tenant_id: user.tenant_id.clone(),
            account_id: "acct_lab_isolated".to_string(),
            actor_id: "usr_lab_isolated".to_string(),
            device_id: "hub-lab-seeder".to_string(),
            peer_id: None,
        };

        let existing_lab_pol = self.get_account_collaboration_policy(&seed_ctx, None)?;
        let ws_id = existing_lab_pol
            .as_ref()
            .filter(|p| p.collaboration_mode == "shared_workspace")
            .and_then(|p| p.workspace_id.clone())
            .unwrap_or_else(|| "ws_lab_boardroom".to_string());
        // Seed authoritative workspace membership record for synthetic lab fixtures (no policy bypass!)
        {
            let now_seed = now_ms();
            let mut inner = self.inner.write().unwrap();
            if !inner
                .event_log
                .shared_workspaces
                .iter()
                .any(|w| w.tenant_id == user.tenant_id && w.workspace_id == ws_id)
            {
                inner.event_log.shared_workspaces.push(HubWorkspaceRecord {
                    workspace_id: ws_id.clone(),
                    tenant_id: user.tenant_id.clone(),
                    name: "Lab Boardroom (Synthetic)".to_string(),
                    description: Some("Synthetic lab workspace fixture".to_string()),
                    owner_account_id: seed_ctx.account_id.clone(),
                    created_by_actor_id: seed_ctx.actor_id.clone(),
                    created_at_ms: now_seed,
                    updated_at_ms: now_seed,
                    members: vec![
                        HubWorkspaceMemberRecord {
                            account_id: seed_ctx.account_id.clone(),
                            actor_id: Some(seed_ctx.actor_id.clone()),
                            username: Some(user.username.clone()),
                            display_name: Some("Lab 主账号".to_string()),
                            role: "owner".to_string(),
                            status: "active".to_string(),
                            joined_at_ms: now_seed,
                            invited_by_account_id: None,
                            revoked_at_ms: None,
                            revoked_by_account_id: None,
                            left_at_ms: None,
                        },
                        HubWorkspaceMemberRecord {
                            account_id: partner_ctx.account_id.clone(),
                            actor_id: Some(partner_ctx.actor_id.clone()),
                            username: None,
                            display_name: Some("协作伙伴账号".to_string()),
                            role: "member".to_string(),
                            status: "active".to_string(),
                            joined_at_ms: now_seed,
                            invited_by_account_id: Some(seed_ctx.account_id.clone()),
                            revoked_at_ms: None,
                            revoked_by_account_id: None,
                            left_at_ms: None,
                        },
                    ],
                });
                self.persist_event_log(&inner)?;
            }
        }
        if existing_lab_pol.is_none() {
            self.set_account_collaboration_policy(
                &seed_ctx,
                None,
                Some("Lab 主账号"),
                Some("gemini"),
                "shared_workspace",
                Some(&ws_id),
                None,
            )?;
        }
        if self
            .get_account_collaboration_policy(&partner_ctx, None)?
            .is_none()
        {
            self.set_account_collaboration_policy(
                &partner_ctx,
                None,
                Some("协作伙伴账号"),
                Some("gemini"),
                "shared_workspace",
                Some(&ws_id),
                None,
            )?;
        }
        if self
            .get_account_collaboration_policy(&isolated_ctx, None)?
            .is_none()
        {
            self.set_account_collaboration_policy(
                &isolated_ctx,
                None,
                Some("隔离对照账号"),
                Some("gemini"),
                "isolated_account",
                None,
                None,
            )?;
        }

        self.register_bot(
            &partner_ctx,
            "gemini",
            "synth-gemini-partner",
            "Gemini (Synthetic Cloud)",
            Some("cloud_bot"),
            None,
            Some("online"),
            Some(vec!["analysis".into(), "reasoning".into()]),
            Some(true),
            Some(true),
        )?;
        self.register_bot(
            &partner_ctx,
            "qwen",
            "synth-qwen-partner",
            "Qwen Advisor (Partner Cloud)",
            Some("cloud_bot"),
            None,
            Some("online"),
            Some(vec!["coding".into(), "analysis".into()]),
            Some(true),
            Some(true),
        )?;
        self.register_bot(
            &partner_ctx,
            "meta-muse",
            "synth-muse-offline",
            "Muse Desktop (Synthetic Offline)",
            Some("desktop_local_node"),
            Some("node_synth_partner_desktop"),
            Some("offline"),
            Some(vec!["design".into(), "execution".into()]),
            Some(true),
            Some(true),
        )?;
        self.register_bot_full(
            &partner_ctx,
            "gemini-web",
            "synth-gemini-web-offline",
            "Gemini Web Desktop (Synthetic Offline)",
            Some("desktop_local_node"),
            Some("node_synth_partner_desktop"),
            Some("offline"),
            Some(vec!["reasoning".into(), "analysis".into()]),
            Some(true),
            Some(true),
            Some("shared_workspace"),
            Some(&ws_id),
            Some("ready"),
            None,
        )?;
        self.register_bot(
            &isolated_ctx,
            "gemini",
            "synth-isolated-bot",
            "Isolated Control Bot (Hidden)",
            Some("cloud_bot"),
            None,
            Some("online"),
            Some(vec!["analysis".into()]),
            Some(true),
            Some(true),
        )?;

        Ok(created)
    }
}

fn normalize_platform(raw: Option<&str>) -> HubResult<String> {
    let s = raw
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or("web")
        .to_ascii_lowercase();
    if !ALLOWED_PLATFORMS.contains(&s.as_str()) {
        return Err(HubError::invalid_input(format!(
            "Unsupported device platform: {}",
            s
        )));
    }
    Ok(s)
}

fn resolve_requested_scopes(raw: Option<Vec<String>>) -> HubResult<Vec<String>> {
    match raw {
        None => Ok(ALLOWED_SCOPES.iter().map(|s| (*s).to_string()).collect()),
        Some(list) => {
            if list.is_empty() {
                return Err(HubError::invalid_input(
                    "requestedScopes must be a non-empty array when provided",
                ));
            }
            let mut out = Vec::new();
            for item in list {
                if !ALLOWED_SCOPES.contains(&item.as_str()) {
                    return Err(HubError::invalid_input(format!(
                        "Unsupported device scope: {}",
                        item
                    )));
                }
                if !out.contains(&item) {
                    out.push(item);
                }
            }
            Ok(out)
        }
    }
}

enum AttachmentReadData {
    Bytes(Vec<u8>),
    LegacySlotString(String),
}

const ALLOWED_ATTACHMENT_MIMES: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "application/pdf",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "audio/wav",
    "audio/mpeg",
    "audio/mp4",
    "audio/ogg",
    "audio/aac",
];

fn is_allowed_attachment_mime(mime: &str) -> bool {
    ALLOWED_ATTACHMENT_MIMES.contains(&mime)
}

fn sniff_binary_attachment_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8
        && bytes[0..8] == [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
    {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0..3] == [0xff, 0xd8, 0xff] {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" {
        if &bytes[8..12] == b"WEBP" {
            return Some("image/webp");
        }
        if &bytes[8..12] == b"WAVE" {
            return Some("audio/wav");
        }
    }
    if bytes.len() >= 5 && &bytes[0..5] == b"%PDF-" {
        return Some("application/pdf");
    }
    if bytes.len() >= 4 && &bytes[0..4] == b"OggS" {
        return Some("audio/ogg");
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        return Some("audio/mp4");
    }
    if bytes.len() >= 7
        && bytes[0] == 0xff
        && (bytes[1] & 0xf6) == 0xf0
        && ((bytes[2] >> 2) & 0x0f) <= 12
    {
        return Some("audio/aac");
    }
    if (bytes.len() >= 3 && &bytes[0..3] == b"ID3")
        || (bytes.len() >= 2 && bytes[0] == 0xff && (bytes[1] & 0xe0) == 0xe0)
    {
        return Some("audio/mpeg");
    }
    // Detect SVG active content even if disguised
    if bytes.len() >= 4 {
        let head = String::from_utf8_lossy(&bytes[..bytes.len().min(256)]);
        let trimmed = head.trim_start().to_ascii_lowercase();
        if trimmed.starts_with("<svg")
            || (trimmed.starts_with("<?xml") && trimmed.contains("<svg"))
        {
            return Some("image/svg+xml");
        }
    }
    None
}

fn verify_attachment_magic_and_mime(declared_mime: &str, bytes: &[u8]) -> HubResult<String> {
    let sniffed = sniff_binary_attachment_mime(bytes);
    if sniffed == Some("image/svg+xml") {
        return Err(HubError::new(
            "UNSUPPORTED_MEDIA_TYPE",
            "SVG attachments are forbidden due to active script content risk",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ));
    }

    let is_text_declared = matches!(
        declared_mime,
        "text/plain" | "text/markdown" | "text/csv" | "application/json"
    );
    if is_text_declared {
        if sniffed.is_some() || bytes.contains(&0) {
            return Err(HubError::new(
                "MIME_MISMATCH",
                format!(
                    "Declared text MIME \"{}\" conflicts with binary file bytes",
                    declared_mime
                ),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ));
        }
        let text = std::str::from_utf8(bytes).map_err(|_| {
            HubError::new(
                "MIME_MISMATCH",
                format!("Declared MIME \"{}\" is not valid UTF-8 text", declared_mime),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            )
        })?;
        if declared_mime == "application/json" && serde_json::from_str::<Value>(text).is_err() {
            return Err(HubError::new(
                "MIME_MISMATCH",
                "Declared application/json payload is not valid JSON",
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ));
        }
        return Ok(declared_mime.to_string());
    }

    match sniffed {
        Some(actual) if actual == declared_mime => Ok(actual.to_string()),
        Some(actual) => Err(HubError::new(
            "MIME_MISMATCH",
            format!(
                "Declared MIME \"{}\" does not match sniffed file signature \"{}\"",
                declared_mime, actual
            ),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        )),
        None => Err(HubError::new(
            "MIME_MISMATCH",
            format!(
                "File bytes do not match required magic signature for \"{}\"",
                declared_mime
            ),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        )),
    }
}

pub fn sanitize_attachment_filename(raw_name: &str, mime_type: &str) -> String {
    let base_only = raw_name
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("attachment");
    let mut cleaned: String = base_only
        .chars()
        .map(|ch| {
            if ch.is_control()
                || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | ';')
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "_");
    }
    cleaned = cleaned
        .trim_matches(|c: char| c == '.' || c.is_whitespace())
        .to_string();
    if cleaned.is_empty() {
        cleaned = "attachment".to_string();
    }
    let upper_stem = cleaned
        .split('.')
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    if matches!(
        upper_stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        cleaned = format!("_{}", cleaned);
    }

    let has_ext = cleaned
        .rfind('.')
        .is_some_and(|idx| idx > 0 && idx < cleaned.len() - 1 && cleaned.len() - idx <= 11);
    if !has_ext {
        let ext = match mime_type {
            "image/png" => ".png",
            "image/jpeg" => ".jpg",
            "image/webp" => ".webp",
            "image/gif" => ".gif",
            "application/pdf" => ".pdf",
            "text/plain" => ".txt",
            "text/markdown" => ".md",
            "text/csv" => ".csv",
            "application/json" => ".json",
            "audio/wav" => ".wav",
            "audio/mpeg" => ".mp3",
            "audio/mp4" => ".m4a",
            "audio/ogg" => ".ogg",
            "audio/aac" => ".aac",
            _ => "",
        };
        if !ext.is_empty() {
            cleaned.push_str(ext);
        }
    }

    // Truncate to <= 255 UTF-8 bytes preserving char boundaries
    if cleaned.len() > 255 {
        let mut out = String::new();
        for ch in cleaned.chars() {
            if out.len() + ch.len_utf8() > 255 {
                break;
            }
            out.push(ch);
        }
        cleaned = out;
    }
    cleaned
}

fn is_valid_workspace_id(ws_id: &str) -> bool {
    let Some(suffix) = ws_id.strip_prefix("ws_") else {
        return false;
    };
    let len = suffix.len();
    (6..=64).contains(&len)
        && suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn validate_relative_workspace_path(raw: &str) -> HubResult<()> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(());
    }
    if trimmed.contains('\0')
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.contains('\\')
        || (trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':')
    {
        return Err(HubError::new(
            "WORKSPACE_PATH_OUT_OF_BOUNDS",
            "Workspace relativePath must stay within authorized root (no absolute paths, backslashes, or NUL bytes)",
            StatusCode::FORBIDDEN,
        ));
    }
    for seg in trimmed.split('/') {
        if seg == ".." {
            return Err(HubError::new(
                "WORKSPACE_PATH_OUT_OF_BOUNDS",
                "Workspace relativePath cannot traverse outside authorized root via '..'",
                StatusCode::FORBIDDEN,
            ));
        }
    }
    Ok(())
}

fn validate_authorized_workspaces(
    list: Vec<AuthorizedNodeWorkspace>,
) -> HubResult<Vec<AuthorizedNodeWorkspace>> {
    if list.len() > 32 {
        return Err(HubError::invalid_input(
            "At most 32 authorized workspaces may be registered per execution node",
        ));
    }
    let mut out = Vec::with_capacity(list.len());
    for mut ws in list {
        ws.workspace_id = ws.workspace_id.trim().to_string();
        if !is_valid_workspace_id(&ws.workspace_id) {
            return Err(HubError::invalid_input(format!(
                "Invalid workspaceId format: {}",
                ws.workspace_id
            )));
        }
        ws.label = ws.label.trim().to_string();
        if ws.label.is_empty() || ws.label.len() > 128 {
            return Err(HubError::invalid_input("Workspace label must be 1..128 chars"));
        }
        assert_no_secrets(&ws.label, None)?;
        assert_no_secrets(&ws.root_display_hint, None)?;
        if !matches!(ws.access_mode.as_str(), "read_only" | "read_write") {
            return Err(HubError::invalid_input(format!(
                "Invalid workspace accessMode: {}",
                ws.access_mode
            )));
        }
        if ws.allowed_tools.is_empty() {
            ws.allowed_tools = vec!["list".into(), "read".into(), "search".into()];
        }
        for tool in &ws.allowed_tools {
            if !matches!(tool.as_str(), "list" | "read" | "search" | "write" | "patch") {
                return Err(HubError::invalid_input(format!(
                    "Unsupported workspace tool: {}",
                    tool
                )));
            }
            if ws.access_mode == "read_only" && matches!(tool.as_str(), "write" | "patch") {
                return Err(HubError::invalid_input(
                    "read_only workspace cannot declare write or patch in allowedTools",
                ));
            }
        }
        out.push(ws);
    }
    Ok(out)
}

// ===========================================================================
// RHEA-680 Background Friend Collaboration Engine State & Governance
// ===========================================================================

pub const COLLAB_DEDUP_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const LEGACY_THREAD_PREFIX: &str = "cth_legacy_";

#[derive(Debug, Clone)]
pub struct LiveCollabPermission {
    pub caller_route: BotRouteTuple,
    pub caller_route_key: String,
    pub caller_display_name: String,
    pub target_route: BotRouteTuple,
    pub target_route_key: String,
    pub target_display_name: String,
    pub target_account_alias: Option<String>,
    pub target_locality: String,
    pub target_online_status: String,
    pub caller_connector_id: Option<String>,
    pub target_connector_id: Option<String>,
    pub permission_boundary_hash: String,
}

#[derive(Debug, Clone)]
pub struct PreparedCollabRun {
    pub run: FriendCollabRun,
    pub thread: FriendCollabThread,
    pub deduplicated: bool,
    pub permission: LiveCollabPermission,
    pub prompt_for_friend: String,
    pub excerpts: Vec<Value>,
    pub authorized_excerpt_ids: Vec<String>,
    pub authorized_artifact_ids: Vec<String>,
    pub authorized_attachment_ids: Vec<String>,
    pub forwarded_attachments: Vec<CollabMediaRefSummary>,
}

#[derive(Debug, Clone)]
pub struct ResolvedCollabMedia {
    pub connector_inputs: Vec<ConnectorAttachmentInput>,
    pub summaries: Vec<CollabMediaRefSummary>,
    pub digest_bindings: Vec<CollabAttachmentDigestBinding>,
    pub total_bytes: usize,
}

#[derive(Debug, Clone)]
pub struct StagedOutputArtifact {
    pub record: HubAttachmentRecord,
    pub summary: CollabMediaRefSummary,
}

#[derive(Debug, Clone)]
pub enum PreflightCollabSubmission {
    Deduplicated {
        run: FriendCollabRun,
        thread: FriendCollabThread,
        permission: LiveCollabPermission,
    },
    New {
        permission: LiveCollabPermission,
        existing_active_thread_id: Option<String>,
    },
}

#[derive(Debug, Clone)]
pub struct CollabThreadContextInputs {
    pub thread: FriendCollabThread,
    pub memory: Option<CollabThreadMemory>,
    pub backing_messages: Vec<HubMessage>,
    pub completed_run_ids: HashSet<String>,
}

impl HubEngine {
    fn sanitize_route_value(v: &Value) -> Value {
        let Some(obj) = v.as_object() else {
            return Value::Null;
        };
        let mut clean = serde_json::Map::new();
        for key in ["hubId", "providerId", "accountId", "botId"] {
            if let Some(val) = obj.get(key).and_then(|x| x.as_str()) {
                clean.insert(key.to_string(), Value::String(val.to_string()));
            }
        }
        Value::Object(clean)
    }

    /// Strict WS event projection whitelist (`rhea-680-collab-contract/v1` §5.4).
    /// Strips all non-allowlisted keys (including prompts, replies, summaries, provider sessions,
    /// API keys, tokens, cookies, stack traces, and extra nested route properties).
    pub fn project_collab_ws_payload(
        event_type: &str,
        raw: &serde_json::Map<String, Value>,
    ) -> serde_json::Map<String, Value> {
        let allow_keys: &[&str] = match event_type {
            "collab_run.updated" => COLLAB_RUN_WS_ALLOWLIST_KEYS,
            "collab_thread.updated" => COLLAB_THREAD_WS_ALLOWLIST_KEYS,
            _ => &[],
        };
        let mut out = serde_json::Map::new();
        for &k in allow_keys {
            let Some(v) = raw.get(k) else {
                continue;
            };
            if v.is_null() {
                continue;
            }
            let sanitized = match k {
                "callerRoute" | "targetRoute" => Self::sanitize_route_value(v),
                "stageLabel" | "topicLabel" | "callerDisplayName" | "targetDisplayName"
                | "targetAccountAlias" => {
                    if let Some(s) = v.as_str() {
                        Value::String(redact_secrets_in_text(s).0)
                    } else {
                        v.clone()
                    }
                }
                "unsupportedMediaReason" => {
                    if let Some(s) = v.as_str() {
                        let clean = redact_secrets_in_text(s).0;
                        Value::String(clean.chars().take(200).collect())
                    } else {
                        v.clone()
                    }
                }
                _ => v.clone(),
            };
            out.insert(k.to_string(), sanitized);
        }
        out
    }

    pub fn build_collab_run_ws_payload(run: &FriendCollabRun) -> serde_json::Map<String, Value> {
        let mut raw = serde_json::Map::new();
        raw.insert("runId".into(), json!(run.run_id));
        raw.insert("collabThreadId".into(), json!(run.collab_thread_id));
        raw.insert("collabScopeKey".into(), json!(run.collab_scope_key));
        if let Some(ref b) = run.batch_id {
            raw.insert("batchId".into(), json!(b));
        }
        raw.insert("sourceConversationId".into(), json!(run.source_conversation_id));
        raw.insert("sourceMessageId".into(), json!(run.source_message_id));
        raw.insert("callerRoute".into(), json!(run.caller_route));
        raw.insert("callerDisplayName".into(), json!(run.caller_display_name));
        raw.insert("targetRoute".into(), json!(run.target_route));
        raw.insert("targetDisplayName".into(), json!(run.target_display_name));
        if let Some(ref alias) = run.target_account_alias {
            raw.insert("targetAccountAlias".into(), json!(alias));
        }
        raw.insert("topicKey".into(), json!(run.topic_key));
        raw.insert("turnIndex".into(), json!(run.turn_index));
        raw.insert("state".into(), json!(run.state.as_str()));
        raw.insert("stageLabel".into(), json!(run.stage_label));
        raw.insert("isActive".into(), json!(run.state.is_active()));
        raw.insert("retryable".into(), json!(run.retryable));
        if let Some(ref ec) = run.error_code {
            raw.insert("errorCode".into(), json!(ec));
        }
        if let Some(ref ra) = run.recovery_action {
            raw.insert("recoveryAction".into(), json!(ra));
        }
        if let Some(s) = run.started_at_ms {
            raw.insert("startedAtMs".into(), json!(s));
        }
        raw.insert("updatedAtMs".into(), json!(run.updated_at_ms));
        if let Some(c) = run.completed_at_ms {
            raw.insert("completedAtMs".into(), json!(c));
        }
        if let Some(cnt) = run.forwarded_attachment_count {
            raw.insert("forwardedAttachmentCount".into(), json!(cnt));
        }
        if let Some(cnt) = run.output_artifact_count {
            raw.insert("outputArtifactCount".into(), json!(cnt));
        }
        if let Some(status) = run.media_delivery_status {
            raw.insert("mediaDeliveryStatus".into(), json!(status.as_str()));
        }
        if let Some(ref reason) = run.unsupported_media_reason {
            raw.insert("unsupportedMediaReason".into(), json!(reason));
        }
        Self::project_collab_ws_payload("collab_run.updated", &raw)
    }

    pub fn build_collab_thread_ws_payload(
        thread: &FriendCollabThread,
    ) -> serde_json::Map<String, Value> {
        let mut raw = serde_json::Map::new();
        raw.insert("collabThreadId".into(), json!(thread.collab_thread_id));
        raw.insert("collabScopeKey".into(), json!(thread.collab_scope_key));
        raw.insert(
            "sourceConversationId".into(),
            json!(thread.source_conversation_id),
        );
        raw.insert("callerRoute".into(), json!(thread.caller_route));
        raw.insert("targetRoute".into(), json!(thread.target_route));
        raw.insert("topicKey".into(), json!(thread.topic_key));
        if let Some(ref tl) = thread.topic_label {
            raw.insert("topicLabel".into(), json!(tl));
        }
        raw.insert("status".into(), json!(thread.status.as_str()));
        raw.insert("turnCount".into(), json!(thread.turn_count));
        if let Some(ref lr) = thread.last_run_id {
            raw.insert("lastRunId".into(), json!(lr));
        }
        raw.insert("memoryVersion".into(), json!(thread.memory_version));
        raw.insert("updatedAtMs".into(), json!(thread.updated_at_ms));
        if let Some(a) = thread.archived_at_ms {
            raw.insert("archivedAtMs".into(), json!(a));
        }
        if let Some(r) = thread.revoked_at_ms {
            raw.insert("revokedAtMs".into(), json!(r));
        }
        Self::project_collab_ws_payload("collab_thread.updated", &raw)
    }

    /// Deterministic startup reconciliation (`rhea-680-collab-contract/v1` §5.5):
    /// - All 6 active states converge to `failed` (`HUB_RESTART_INTERRUPTED`, `retryable: true`,
    ///   `recoveryAction: "retry_turn"`, `completedAtMs = updatedAtMs = at_ms`).
    /// - Zero upstream re-dispatch; `bot_cursors` are NEVER advanced.
    /// - All 6 terminal states remain untouched.
    /// - Appends exactly one `collab_run.updated` event per interrupted run.
    pub fn reconcile_collab_runs_on_startup_locked(
        event_log: &mut EventLogSnapshot,
        at_ms: i64,
    ) -> usize {
        let mut interrupted_events: Vec<(String, String, String, serde_json::Map<String, Value>)> =
            Vec::new();
        for run in &mut event_log.collab_runs {
            if run.state.is_active() {
                run.state = FriendCollabRunState::Failed;
                run.stage_label = "Hub 重启中断（可重试）".to_string();
                run.error_code = Some("HUB_RESTART_INTERRUPTED".to_string());
                run.error_message = Some(
                    "Background collaboration interrupted by Hub restart; explicit retry required."
                        .to_string(),
                );
                run.retryable = true;
                run.recovery_action = Some("retry_turn".to_string());
                run.completed_at_ms = Some(at_ms);
                run.updated_at_ms = at_ms;
                let payload = Self::build_collab_run_ws_payload(run);
                interrupted_events.push((
                    run.tenant_id.clone(),
                    run.source_conversation_id.clone(),
                    run.initiated_by_actor_id.clone(),
                    payload,
                ));
            }
        }
        let count = interrupted_events.len();
        for (tenant_id, source_conv_id, actor_id, payload) in interrupted_events {
            event_log.latest_log_seq += 1;
            let conv_seq = event_log
                .conversations
                .iter()
                .find(|c| c.tenant_id == tenant_id && c.conversation_id == source_conv_id)
                .map(|c| c.latest_seq)
                .unwrap_or(0);
            event_log.events.push(HubEvent {
                event_id: format!("evt_{}", generate_uuid_v7(at_ms)),
                tenant_id,
                log_seq: event_log.latest_log_seq,
                conversation_id: source_conv_id,
                conversation_seq: conv_seq,
                event_type: "collab_run.updated".to_string(),
                actor_id,
                device_id: "hub-startup-recovery".to_string(),
                occurred_at_ms: at_ms,
                idempotency_key: None,
                visibility: MessageVisibility::All,
                content_slot_id: None,
                payload,
            });
        }
        count
    }

    /// Runs startup reconciliation with an explicit clock timestamp (for deterministic tests).
    pub fn reconcile_collab_runs_at(&self, at_ms: i64) -> HubResult<usize> {
        let mut inner = self.inner.write().unwrap();
        let count = Self::reconcile_collab_runs_on_startup_locked(&mut inner.event_log, at_ms);
        if count > 0 {
            self.persist_event_log(&inner)?;
        }
        Ok(count)
    }

    fn append_collab_run_event_locked(
        inner: &mut HubInner,
        run: &FriendCollabRun,
        device_id: &str,
        at_ms: i64,
    ) -> HubEvent {
        let conv_seq = inner
            .event_log
            .conversations
            .iter()
            .find(|c| {
                c.tenant_id == run.tenant_id && c.conversation_id == run.source_conversation_id
            })
            .map(|c| c.latest_seq)
            .unwrap_or(0);
        let payload = Self::build_collab_run_ws_payload(run);
        Self::append_event_locked(
            inner,
            &run.tenant_id,
            &run.source_conversation_id,
            conv_seq,
            "collab_run.updated",
            &run.initiated_by_actor_id,
            device_id,
            at_ms,
            None,
            MessageVisibility::All,
            None,
            payload,
        )
    }

    fn append_collab_thread_event_locked(
        inner: &mut HubInner,
        thread: &FriendCollabThread,
        actor_id: &str,
        device_id: &str,
        at_ms: i64,
    ) -> HubEvent {
        let conv_seq = inner
            .event_log
            .conversations
            .iter()
            .find(|c| {
                c.tenant_id == thread.tenant_id
                    && c.conversation_id == thread.source_conversation_id
            })
            .map(|c| c.latest_seq)
            .unwrap_or(0);
        let payload = Self::build_collab_thread_ws_payload(thread);
        Self::append_event_locked(
            inner,
            &thread.tenant_id,
            &thread.source_conversation_id,
            conv_seq,
            "collab_thread.updated",
            actor_id,
            device_id,
            at_ms,
            None,
            MessageVisibility::All,
            None,
            payload,
        )
    }

    pub fn register_collab_cancel_handle(&self, handle: ActiveCollabRunHandle) {
        let inner = self.inner.read().unwrap();
        if Self::ensure_device_active_locked(
            &inner,
            &handle.tenant_id,
            &handle.initiated_device_id,
            false,
        )
        .is_err()
        {
            handle.cancel_tx.send_replace(true);
            return;
        }
        self.collab_cancel_tokens
            .write()
            .unwrap()
            .insert(handle.run_id.clone(), handle);
    }

    pub fn unregister_collab_cancel_handle(&self, run_id: &str) {
        self.collab_cancel_tokens.write().unwrap().remove(run_id);
    }

    /// Evaluates live authorization & computes canonical `permissionBoundaryHash` (`§2.3`, `§5.3`).
    pub fn evaluate_collab_permission_locked(
        &self,
        inner: &HubInner,
        ctx: &RequestContext,
        caller_route_raw: &BotRouteTuple,
        target_route_raw: &BotRouteTuple,
        caller_display_override: Option<&str>,
    ) -> HubResult<LiveCollabPermission> {
        self.evaluate_collab_permission_with_channel_locked(
            inner,
            ctx,
            caller_route_raw,
            target_route_raw,
            caller_display_override,
            false,
        )
    }

    pub fn evaluate_collab_permission_with_channel_locked(
        &self,
        inner: &HubInner,
        ctx: &RequestContext,
        caller_route_raw: &BotRouteTuple,
        target_route_raw: &BotRouteTuple,
        caller_display_override: Option<&str>,
        via_grok_routine_webhook: bool,
    ) -> HubResult<LiveCollabPermission> {
        let (caller_route, caller_rk) = normalize_collab_route_tuple(caller_route_raw)?;
        let (target_route, target_rk) = normalize_collab_route_tuple(target_route_raw)?;

        if caller_route.account_id != ctx.account_id {
            return Err(HubError::forbidden(
                "callerRoute.accountId does not match authenticated account",
            ));
        }
        if caller_route.hub_id != self.config.hub_id || target_route.hub_id != self.config.hub_id {
            return Err(HubError::invalid_input(
                "Bot route hubId does not match this Hub",
            ));
        }
        if caller_rk == target_rk {
            return Err(HubError::with_details(
                "DELEGATION_GUARD_BLOCKED",
                "Self-delegation is forbidden",
                StatusCode::FORBIDDEN,
                json!({ "denyCode": "self_delegation_forbidden" }),
            ));
        }

        crate::availability::require_isolation(&target_route.provider_id)?;
        // Check per-relationship isolation (persisted in EventLogSnapshot)
        let pair_key = Self::friend_pair_storage_key(&ctx.tenant_id, &caller_rk, &target_rk);
        if inner
            .event_log
            .isolated_friend_pairs
            .iter()
            .any(|k| k == &pair_key)
        {
            return Err(HubError::new(
                "FRIEND_RELATIONSHIP_ISOLATED",
                "This friend relationship is isolated; background collaboration is blocked",
                StatusCode::FORBIDDEN,
            ));
        }

        let same_account = caller_route.account_id == target_route.account_id;
        let caller_pol = Self::find_account_policy(inner, &ctx.tenant_id, &caller_route.account_id);
        let target_pol = Self::find_account_policy(inner, &ctx.tenant_id, &target_route.account_id);
        let now = now_ms();

        let (caller_mode, target_mode, workspace_id, grant_version) = if same_account {
            let ws = caller_pol
                .and_then(|p| p.workspace_id.as_deref())
                .unwrap_or("");
            ("shared_workspace", "shared_workspace", ws.to_string(), String::new())
        } else {
            let c_mode = caller_pol
                .map(|p| p.collaboration_mode.as_str())
                .unwrap_or("isolated_account");
            let t_mode = target_pol
                .map(|p| p.collaboration_mode.as_str())
                .unwrap_or("isolated_account");
            let c_ws = caller_pol
                .and_then(|p| p.workspace_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let t_ws = target_pol
                .and_then(|p| p.workspace_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty());

            if c_mode != "shared_workspace"
                || t_mode != "shared_workspace"
                || c_ws.is_none()
                || c_ws != t_ws
            {
                return Err(HubError::new(
                    "ISOLATED_ACCOUNT_DENIED",
                    "Cross-account collaboration denied by account isolation policy",
                    StatusCode::FORBIDDEN,
                ));
            }
            if !Self::can_accounts_collaborate_locked(
                inner,
                &ctx.tenant_id,
                &caller_route.account_id,
                &target_route.account_id,
            ) {
                return Err(HubError::new(
                    "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED",
                    "Cross-account collaboration denied: account is not an authorized active member of this workspace",
                    StatusCode::FORBIDDEN,
                ));
            }
            if caller_pol.is_some_and(|p| p.denied.iter().any(|d| d == "DELEGATE"))
                || target_pol.is_some_and(|p| p.denied.iter().any(|d| d == "DELEGATE"))
            {
                return Err(HubError::new(
                    "COLLAB_PERMISSION_REVOKED",
                    "DELEGATE action is denied by workspace collaboration policy",
                    StatusCode::FORBIDDEN,
                ));
            }

            let ws_id = c_ws.unwrap().to_string();
            let matching_grants: Vec<&WorkspaceContactGrant> = inner
                .event_log
                .workspace_grants
                .iter()
                .filter(|g| {
                    g.tenant_id.as_deref().unwrap_or(&ctx.tenant_id) == ctx.tenant_id
                        && g.workspace_id == ws_id
                        && g.source.route_key() == caller_rk
                        && g.target.route_key() == target_rk
                        && g.actions.iter().any(|a| a == "DELEGATE")
                })
                .collect();
            let active_grant = matching_grants
                .iter()
                .find(|g| g.revoked_at_ms.is_none() && g.expires_at_ms > now);
            if !matching_grants.is_empty() && active_grant.is_none() {
                return Err(HubError::new(
                    "COLLAB_PERMISSION_REVOKED",
                    "Workspace contact grant has been revoked or expired",
                    StatusCode::FORBIDDEN,
                ));
            }
            let c_rev = caller_pol.map(|p| p.revision.as_str()).unwrap_or("");
            let t_rev = target_pol.map(|p| p.revision.as_str()).unwrap_or("");
            let gv = if let Some(g) = active_grant {
                format!("{}:{}:{}", c_rev, t_rev, g.grant_id)
            } else {
                format!("{}:{}", c_rev, t_rev)
            };
            ("shared_workspace", "shared_workspace", ws_id, gv)
        };

        // Check caller connector not revoked (if enrolled in vault)
        let caller_conn = inner
            .vault
            .records
            .values()
            .filter(|r| {
                r.tenant_id == ctx.tenant_id
                    && r.hub_id == caller_route.hub_id
                    && r.provider_id == caller_route.provider_id
                    && r.account_id == caller_route.account_id
                    && r.bot_id == caller_route.bot_id
            })
            .max_by_key(|r| r.updated_at_ms);
        if let Some(cc) = caller_conn {
            if cc.revoked {
                return Err(HubError::new(
                    "COLLAB_PERMISSION_REVOKED",
                    "Caller connector has been revoked",
                    StatusCode::FORBIDDEN,
                ));
            }
        }

        // Check target bot directory & connector status
        let target_bot = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == target_rk);
        let target_conn = inner
            .vault
            .records
            .values()
            .filter(|r| {
                r.tenant_id == ctx.tenant_id
                    && r.hub_id == target_route.hub_id
                    && r.provider_id == target_route.provider_id
                    && r.account_id == target_route.account_id
                    && r.bot_id == target_route.bot_id
            })
            .max_by_key(|r| r.updated_at_ms);

        if let Some(tc) = target_conn {
            if tc.revoked {
                return Err(HubError::new(
                    "COLLAB_PERMISSION_REVOKED",
                    "Target connector has been revoked",
                    StatusCode::FORBIDDEN,
                ));
            }
        }
        if let Some(tb) = target_bot {
            if !same_account && tb.visibility_scope.as_deref() == Some("owner_only") {
                return Err(HubError::new(
                    "ISOLATED_ACCOUNT_DENIED",
                    "Target local bot is owner-only and not authorized for shared collaboration",
                    StatusCode::FORBIDDEN,
                ));
            }
            if !tb.enabled {
                return Err(HubError::new(
                    "COLLAB_PERMISSION_REVOKED",
                    "Target bot is disabled or revoked",
                    StatusCode::FORBIDDEN,
                ));
            }
            // Enforce 4-layer execution capability BEFORE generic accepts_delegation check so
            // `catalog_only_manual_bridge` returns honest capability_restricted error codes!
            // Official Grok Routine Webhook (`via_grok_routine_webhook == true`, provider == "grok")
            // runs over its explicit signed webhook channel rather than desktop Local Relay.
            let is_official_grok_routine =
                via_grok_routine_webhook && tb.provider_id.eq_ignore_ascii_case("grok");
            if tb.locality == "desktop_local_node" && !is_official_grok_routine {
                crate::availability::require_remote_relay_capability(
                    &tb.provider_id,
                    Some(&tb.locality),
                )?;
                let cs = crate::availability::effective_connector_state_for_bot(tb);
                if cs != "ready" {
                    let code = if cs == "auth_expired" {
                        "PROVIDER_AUTH_EXPIRED"
                    } else {
                        "CONNECTOR_NOT_READY"
                    };
                    return Err(HubError::new(
                        code,
                        format!(
                            "Target local connector is not ready (connectorState={})",
                            cs
                        ),
                        StatusCode::CONFLICT,
                    ));
                }
            }
            if !tb.accepts_delegation && !is_official_grok_routine {
                return Err(HubError::new(
                    "COLLAB_PERMISSION_REVOKED",
                    "Target bot is disabled or does not accept delegation",
                    StatusCode::FORBIDDEN,
                ));
            }
        } else if target_conn.is_none() {
            return Err(HubError::new(
                "FORBIDDEN",
                "Target bot is not authorized or visible in directory",
                StatusCode::FORBIDDEN,
            ));
        }

        let caller_bot = inner
            .event_log
            .bots
            .iter()
            .find(|b| b.tenant_id == ctx.tenant_id && b.route_key == caller_rk);
        let caller_display_name = caller_display_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| caller_bot.map(|b| b.display_name.clone()))
            .or_else(|| caller_conn.map(|c| c.alias.clone()))
            .unwrap_or_else(|| caller_route.bot_id.clone());

        let target_display_name = target_bot
            .map(|b| b.display_name.clone())
            .or_else(|| target_conn.map(|c| c.alias.clone()))
            .unwrap_or_else(|| target_route.bot_id.clone());
        let target_account_alias = target_bot
            .map(|b| b.account_alias.clone())
            .or_else(|| target_pol.map(|p| p.account_alias.clone()));
        let target_locality = target_bot
            .map(|b| b.locality.clone())
            .or_else(|| target_conn.map(|c| c.locality.clone()))
            .unwrap_or_else(|| "cloud_bot".to_string());
        let target_online_status = target_bot
            .map(|b| b.online_status.clone())
            .unwrap_or_else(|| "online".to_string());

        let (_, permission_boundary_hash) = compute_permission_boundary_hash(
            caller_mode,
            target_mode,
            Some(workspace_id.as_str()),
            "allowed",
            Some(grant_version.as_str()),
        )?;

        Ok(LiveCollabPermission {
            caller_route,
            caller_route_key: caller_rk,
            caller_display_name,
            target_route,
            target_route_key: target_rk,
            target_display_name,
            target_account_alias,
            target_locality,
            target_online_status,
            caller_connector_id: caller_conn.map(|c| c.connector_id.clone()),
            target_connector_id: target_conn.map(|c| c.connector_id.clone()),
            permission_boundary_hash,
        })
    }

    /// Immediately cancels matching active collab runs (`revoked_cancelled`) and closes matching
    /// threads (`closed_revoked`), aborting in-flight upstream requests via `watch::Sender<bool>`.
    pub fn revoke_collab_runs_matching<FR, FT>(
        &self,
        tenant_id: &str,
        revoked_reason: &str,
        run_pred: FR,
        thread_pred: FT,
    ) -> HubResult<(usize, usize)>
    where
        FR: Fn(&FriendCollabRun, Option<&PersistedCollabRunInternal>) -> bool,
        FT: Fn(&FriendCollabThread) -> bool,
    {
        let now = now_ms();
        let mut cancelled_run_ids: Vec<String> = Vec::new();
        let mut revoked_grok_routines: Vec<(String, String)> = Vec::new();
        let mut revoked_runs_count = 0usize;
        let mut revoked_threads_count = 0usize;

        {
            let mut inner = self.inner.write().unwrap();
            let internals_snapshot = inner.event_log.collab_run_internals.clone();
            let mut updated_runs: Vec<FriendCollabRun> = Vec::new();
            let mut affected_thread_ids: HashSet<String> = HashSet::new();

            for run in &mut inner.event_log.collab_runs {
                if run.tenant_id != tenant_id || !run.state.is_active() {
                    continue;
                }
                let internal = internals_snapshot.get(&run.run_id);
                if run_pred(run, internal) {
                    if let Some(req_id) = internal.and_then(|m| m.grok_routine_request_id.as_ref()) {
                        revoked_grok_routines.push((run.caller_route.account_id.clone(), req_id.clone()));
                    }
                    run.state = FriendCollabRunState::RevokedCancelled;
                    run.stage_label = "权限变更已中止".to_string();
                    run.retryable = false;
                    run.error_code = Some("COLLAB_PERMISSION_REVOKED".to_string());
                    run.error_message = Some(format!(
                        "Collaboration aborted due to permission revocation ({})",
                        revoked_reason
                    ));
                    run.recovery_action = Some("reauthorize_connector".to_string());
                    run.completed_at_ms = Some(now);
                    run.updated_at_ms = now;
                    cancelled_run_ids.push(run.run_id.clone());
                    affected_thread_ids.insert(run.collab_thread_id.clone());
                    updated_runs.push(run.clone());
                    revoked_runs_count += 1;
                }
            }

            let mut updated_threads: Vec<FriendCollabThread> = Vec::new();
            for thread in &mut inner.event_log.collab_threads {
                if thread.tenant_id != tenant_id
                    || thread.status == FriendCollabThreadStatus::ClosedRevoked
                {
                    continue;
                }
                if thread_pred(thread) || affected_thread_ids.contains(&thread.collab_thread_id) {
                    thread.status = FriendCollabThreadStatus::ClosedRevoked;
                    thread.revoked_at_ms = Some(now);
                    thread.revoked_reason = Some(revoked_reason.to_string());
                    thread.updated_at_ms = now;
                    updated_threads.push(thread.clone());
                    revoked_threads_count += 1;
                }
            }

            let mut pending_broadcasts: Vec<HubEvent> = Vec::new();
            for run in &updated_runs {
                pending_broadcasts.push(Self::append_collab_run_event_locked(
                    &mut inner,
                    run,
                    "hub-revocation",
                    now,
                ));
                Self::push_audit(
                    &mut inner,
                    "collab.run_revoked",
                    "allow",
                    Some(tenant_id),
                    Some(&run.initiated_by_actor_id),
                    None,
                    Some(&run.source_conversation_id),
                    Some("collab_run"),
                    Some(&run.run_id),
                    Some("COLLAB_PERMISSION_REVOKED"),
                );
            }
            for thread in &updated_threads {
                pending_broadcasts.push(Self::append_collab_thread_event_locked(
                    &mut inner,
                    thread,
                    &thread.created_by_actor_id,
                    "hub-revocation",
                    now,
                ));
            }
            if revoked_runs_count > 0 || revoked_threads_count > 0 {
                self.persist_event_log(&inner)?;
                self.persist_security_state(&mut inner)?;
                for ev in &pending_broadcasts {
                    self.broadcast_event_locked(&inner, ev);
                }
            }
        }

        // Signal in-flight tokio tasks and invalidate relay attachment grants immediately outside the write lock
        if !cancelled_run_ids.is_empty() {
            for rid in &cancelled_run_ids {
                self.invalidate_relay_grants_for_run(tenant_id, rid);
            }
            let handles = self.collab_cancel_tokens.read().unwrap();
            for rid in &cancelled_run_ids {
                if let Some(h) = handles.get(rid) {
                    let _ = h.cancel_tx.send(true);
                }
            }
        }
        for (acct_id, req_id) in &revoked_grok_routines {
            self.abort_linked_grok_routine_best_effort(
                tenant_id,
                acct_id,
                req_id,
                Some("COLLAB_PERMISSION_REVOKED"),
            );
        }

        Ok((revoked_runs_count, revoked_threads_count))
    }

    /// Revokes a workspace contact grant by ID and immediately aborts affected collab runs/threads.
    pub fn revoke_workspace_contact_grant(
        &self,
        ctx: &RequestContext,
        grant_id: &str,
    ) -> HubResult<WorkspaceContactGrant> {
        let now = now_ms();
        let grant = {
            let mut inner = self.inner.write().unwrap();
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
            let g = inner
                .event_log
                .workspace_grants
                .iter_mut()
                .find(|g| {
                    g.grant_id == grant_id
                        && g.tenant_id.as_deref().unwrap_or(&ctx.tenant_id) == ctx.tenant_id
                })
                .ok_or_else(|| HubError::not_found(format!("Workspace grant not found: {}", grant_id)))?;
            if g.source.account_id != ctx.account_id && g.target.account_id != ctx.account_id {
                return Err(HubError::forbidden(
                    "Only source or target account may revoke this workspace grant",
                ));
            }
            if g.revoked_at_ms.is_none() {
                g.revoked_at_ms = Some(now);
            }
            let cloned = g.clone();
            self.persist_event_log(&inner)?;
            cloned
        };
        let src_rk = grant.source.route_key();
        let tgt_rk = grant.target.route_key();
        let _ = self.revoke_collab_runs_matching(
            &ctx.tenant_id,
            "workspace_grant_revoked",
            |run, _| run.caller_route_key == src_rk && run.target_route_key == tgt_rk,
            |thread| thread.caller_route_key == src_rk && thread.target_route_key == tgt_rk,
        );
        Ok(grant)
    }

    /// Projects a legacy `kind == "delegation"` conversation (not owned by any `FriendCollabThread`)
    /// into a read-only archived `FriendCollabThread` view (`rhea-680-collab-contract/v1` §1.3).
    fn project_legacy_delegation_thread(
        &self,
        inner: &HubInner,
        conv: &HubConversation,
    ) -> FriendCollabThread {
        let delg = inner.event_log.delegations.iter().find(|d| {
            d.tenant_id == conv.tenant_id && d.delegation_conversation_id == conv.conversation_id
        });
        let target_route = delg
            .map(|d| d.target_route.clone())
            .or_else(|| {
                conv.participants
                    .iter()
                    .find(|p| p.kind == "bot" && p.route.is_some())
                    .and_then(|p| p.route.clone())
            })
            .unwrap_or_else(|| BotRouteTuple {
                hub_id: self.config.hub_id.clone(),
                provider_id: "unknown".to_string(),
                account_id: conv.account_id.clone(),
                bot_id: "legacy-target".to_string(),
            });
        let caller_route = delg
            .and_then(|d| d.caller_route.clone())
            .unwrap_or_else(|| BotRouteTuple {
                hub_id: self.config.hub_id.clone(),
                provider_id: "legacy".to_string(),
                account_id: conv.account_id.clone(),
                bot_id: conv.created_by.clone(),
            });
        let caller_rk = caller_route.route_key();
        let target_rk = target_route.route_key();
        let source_conv_id = delg
            .map(|d| d.source_conversation_id.clone())
            .or_else(|| conv.parent_conversation_id.clone())
            .unwrap_or_else(|| conv.conversation_id.clone());
        let perm_hash = sha256_hex(&format!("legacy:{}", conv.conversation_id));
        let scope_key = sha256_hex(&format!("legacy_scope:{}", conv.conversation_id));
        let msg_count = inner
            .event_log
            .messages_by_conversation
            .get(&conv_composite_key(&conv.tenant_id, &conv.conversation_id))
            .map(|v| v.len() as u64)
            .unwrap_or(0);
        FriendCollabThread {
            collab_thread_id: format!("{}{}", LEGACY_THREAD_PREFIX, conv.conversation_id),
            tenant_id: conv.tenant_id.clone(),
            hub_id: self.config.hub_id.clone(),
            collab_scope_key: scope_key,
            source_conversation_id: source_conv_id,
            backing_conversation_id: conv.conversation_id.clone(),
            caller_route: caller_route.clone(),
            caller_route_key: caller_rk,
            caller_display_name: caller_route.bot_id.clone(),
            target_route: target_route.clone(),
            target_route_key: target_rk,
            target_display_name: delg
                .map(|d| d.target_display_name.clone())
                .unwrap_or_else(|| conv.title.clone()),
            target_account_alias: delg.map(|d| d.target_account_alias.clone()),
            topic_key: "legacy".to_string(),
            topic_label: Some(conv.title.clone()),
            permission_boundary_hash: perm_hash,
            status: FriendCollabThreadStatus::Archived,
            turn_count: (msg_count + 1) / 2,
            memory_version: 0,
            last_run_id: None,
            collab_provider_session_id: None,
            legacy_delegation: Some(true),
            created_by_actor_id: conv.created_by.clone(),
            created_at_ms: conv.created_at_ms,
            updated_at_ms: conv.updated_at_ms,
            archived_at_ms: Some(conv.updated_at_ms),
            revoked_at_ms: None,
            revoked_reason: None,
        }
    }

    /// Endpoint #2: `GET /api/hub/v1/collab/runs`
    pub fn list_collab_runs(
        &self,
        ctx: &RequestContext,
        active_only: bool,
        source_conversation_id: Option<&str>,
        collab_thread_id: Option<&str>,
        limit_opt: Option<usize>,
    ) -> HubResult<(usize, Vec<FriendCollabRun>)> {
        let limit = limit_opt.unwrap_or(DEFAULT_PULL_LIMIT).clamp(1, MAX_PULL_LIMIT);
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;

        if let Some(src_cid) = source_conversation_id.map(str::trim).filter(|s| !s.is_empty()) {
            Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                src_cid,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
        }
        if let Some(tid) = collab_thread_id.map(str::trim).filter(|s| !s.is_empty()) {
            let thread = inner
                .event_log
                .collab_threads
                .iter()
                .find(|t| t.tenant_id == ctx.tenant_id && t.collab_thread_id == tid)
                .ok_or_else(|| HubError::forbidden("Collaboration thread not accessible"))?;
            Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                &thread.source_conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
        }

        let mut visible: Vec<FriendCollabRun> = Vec::new();
        let mut active_count = 0usize;
        for run in &inner.event_log.collab_runs {
            if run.tenant_id != ctx.tenant_id {
                continue;
            }
            if let Some(src_cid) = source_conversation_id.map(str::trim).filter(|s| !s.is_empty()) {
                if run.source_conversation_id != src_cid {
                    continue;
                }
            }
            if let Some(tid) = collab_thread_id.map(str::trim).filter(|s| !s.is_empty()) {
                if run.collab_thread_id != tid {
                    continue;
                }
            }
            if Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                &run.source_conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )
            .is_err()
            {
                continue;
            }
            if run.state.is_active() {
                active_count += 1;
            }
            if active_only && !run.state.is_active() {
                continue;
            }
            visible.push(run.clone());
        }

        visible.sort_by(|a, b| {
            b.updated_at_ms
                .cmp(&a.updated_at_ms)
                .then_with(|| b.run_id.cmp(&a.run_id))
        });
        visible.truncate(limit);
        Ok((active_count, visible))
    }

    /// Endpoint #3: `POST /api/hub/v1/collab/runs/:runId/cancel`
    pub fn cancel_collab_run(
        &self,
        ctx: &RequestContext,
        run_id: &str,
        reason_opt: Option<&str>,
    ) -> HubResult<(FriendCollabRun, bool, bool)> {
        let now = now_ms();
        let (run_out, already_terminal, need_abort, linked_grok_req_id) = {
            let mut inner = self.inner.write().unwrap();
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

            let idx = inner
                .event_log
                .collab_runs
                .iter()
                .position(|r| r.tenant_id == ctx.tenant_id && r.run_id == run_id)
                .ok_or_else(|| HubError::not_found(format!("Collab run not found: {}", run_id)))?;
            let src_conv_id = inner.event_log.collab_runs[idx]
                .source_conversation_id
                .clone();
            Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                &src_conv_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;

            let current_state = inner.event_log.collab_runs[idx].state;
            if current_state == FriendCollabRunState::Cancelled {
                return Ok((inner.event_log.collab_runs[idx].clone(), true, false));
            }
            if current_state.is_terminal() {
                return Err(HubError::conflict(
                    "RUN_ALREADY_TERMINAL",
                    format!(
                        "Cannot cancel collab run in terminal state \"{}\"",
                        current_state.as_str()
                    ),
                ));
            }

            let grok_req_id = inner
                .event_log
                .collab_run_internals
                .get(run_id)
                .and_then(|m| m.grok_routine_request_id.clone());

            if let Some(meta) = inner.event_log.collab_run_internals.get_mut(run_id) {
                if meta.lease_binding.is_some()
                    && current_state != FriendCollabRunState::Synthesizing
                {
                    meta.cancel_requested = true;
                    self.persist_event_log(&inner)?;
                    let snap = inner.event_log.collab_runs[idx].clone();
                    drop(inner);
                    self.invalidate_relay_grants_for_run(&ctx.tenant_id, run_id);
                    return Ok((snap, false, false));
                }
            }
            {
                let run = &mut inner.event_log.collab_runs[idx];
                if grok_req_id.is_some() {
                    run.cancellation_outcome = Some("local_wait_aborted".into());
                } else if matches!(
                    current_state,
                    FriendCollabRunState::Queued | FriendCollabRunState::CompilingContext
                ) {
                    run.cancellation_outcome = Some("queued_cancelled".into());
                }
                run.state = FriendCollabRunState::Cancelled;
                run.stage_label = "已取消".to_string();
                run.retryable = false;
                run.error_code = None;
                run.error_message = reason_opt
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| redact_secrets_in_text(s).0);
                run.completed_at_ms = Some(now);
                run.updated_at_ms = now;
            }
            let updated = inner.event_log.collab_runs[idx].clone();
            let ev = Self::append_collab_run_event_locked(&mut inner, &updated, &ctx.device_id, now);
            Self::push_audit(
                &mut inner,
                "collab.run_cancelled",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(&updated.source_conversation_id),
                Some("collab_run"),
                Some(&updated.run_id),
                Some("OK"),
            );
            self.persist_event_log(&inner)?;
            self.persist_security_state(&mut inner)?;
            self.broadcast_event_locked(&inner, &ev);
            self.relay_signal(&ctx.tenant_id).notify_waiters();
            (updated, false, true, grok_req_id)
        };

        self.invalidate_relay_grants_for_run(&ctx.tenant_id, run_id);

        if let Some(ref req_id) = linked_grok_req_id {
            self.abort_linked_grok_routine_best_effort(
                &ctx.tenant_id,
                &ctx.account_id,
                req_id,
                reason_opt,
            );
        }

        let mut aborted_upstream = false;
        if need_abort {
            let handles = self.collab_cancel_tokens.read().unwrap();
            if let Some(h) = handles.get(run_id) {
                let _ = h.cancel_tx.send(true);
                aborted_upstream = true;
            }
        }
        Ok((run_out, already_terminal, aborted_upstream))
    }

    /// Endpoint #5: `GET /api/hub/v1/collab/threads`
    pub fn list_collab_threads(
        &self,
        ctx: &RequestContext,
        source_conversation_id: Option<&str>,
        status_filter: Option<&str>,
        include_legacy: bool,
        limit_opt: Option<usize>,
    ) -> HubResult<Vec<FriendCollabThread>> {
        let status = match status_filter.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("all") => "all",
            Some("active") => "active",
            Some("archived") => "archived",
            Some("closed_revoked") => "closed_revoked",
            Some(other) => {
                return Err(HubError::invalid_input(format!(
                    "Unsupported collab thread status filter: {}",
                    other
                )));
            }
        };
        let limit = limit_opt.unwrap_or(DEFAULT_PULL_LIMIT).clamp(1, MAX_PULL_LIMIT);
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;

        if let Some(src_cid) = source_conversation_id.map(str::trim).filter(|s| !s.is_empty()) {
            Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                src_cid,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
        }

        let mut owned_backing_ids: HashSet<&str> = HashSet::new();
        let mut out: Vec<FriendCollabThread> = Vec::new();
        for t in &inner.event_log.collab_threads {
            if t.tenant_id != ctx.tenant_id {
                continue;
            }
            owned_backing_ids.insert(t.backing_conversation_id.as_str());
            if let Some(src_cid) = source_conversation_id.map(str::trim).filter(|s| !s.is_empty()) {
                if t.source_conversation_id != src_cid {
                    continue;
                }
            }
            if status != "all" && t.status.as_str() != status {
                continue;
            }
            if Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                &t.source_conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )
            .is_err()
            {
                continue;
            }
            out.push(t.clone());
        }

        if include_legacy && matches!(status, "all" | "archived") {
            for conv in &inner.event_log.conversations {
                if conv.tenant_id != ctx.tenant_id || conv.kind != "delegation" {
                    continue;
                }
                if owned_backing_ids.contains(conv.conversation_id.as_str()) {
                    continue;
                }
                if Self::require_active_participant(
                    &inner,
                    &ctx.tenant_id,
                    &conv.conversation_id,
                    &ctx.actor_id,
                    &ctx.account_id,
                )
                .is_err()
                {
                    continue;
                }
                let projected = self.project_legacy_delegation_thread(&inner, conv);
                if let Some(src_cid) =
                    source_conversation_id.map(str::trim).filter(|s| !s.is_empty())
                {
                    if projected.source_conversation_id != src_cid {
                        continue;
                    }
                }
                out.push(projected);
            }
        }

        out.sort_by(|a, b| {
            b.updated_at_ms
                .cmp(&a.updated_at_ms)
                .then_with(|| b.collab_thread_id.cmp(&a.collab_thread_id))
        });
        out.truncate(limit);
        Ok(out)
    }

    /// Endpoint #6: `GET /api/hub/v1/collab/threads/:collabThreadId`
    pub fn get_collab_thread_detail(
        &self,
        ctx: &RequestContext,
        collab_thread_id: &str,
        include_turns: bool,
        runs_limit_opt: Option<usize>,
    ) -> HubResult<(
        FriendCollabThread,
        Option<CollabThreadMemory>,
        Vec<FriendCollabRun>,
        Option<Vec<HubMessage>>,
    )> {
        let runs_limit = runs_limit_opt
            .unwrap_or(DEFAULT_PULL_LIMIT)
            .clamp(1, MAX_PULL_LIMIT);
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, true)?;

        if let Some(legacy_conv_id) = collab_thread_id.strip_prefix(LEGACY_THREAD_PREFIX) {
            let conv = inner
                .event_log
                .conversations
                .iter()
                .find(|c| {
                    c.tenant_id == ctx.tenant_id
                        && c.conversation_id == legacy_conv_id
                        && c.kind == "delegation"
                })
                .ok_or_else(|| {
                    HubError::not_found(format!(
                        "Legacy collab thread not found: {}",
                        collab_thread_id
                    ))
                })?;
            Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                &conv.conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            let projected = self.project_legacy_delegation_thread(&inner, conv);
            let msgs = if include_turns {
                let key = conv_composite_key(&ctx.tenant_id, &conv.conversation_id);
                Some(
                    inner
                        .event_log
                        .messages_by_conversation
                        .get(&key)
                        .map(|list| {
                            list.iter()
                                .filter(|m| m.visibility.can_see(&ctx.actor_id))
                                .map(|m| Self::hydrate_message(&inner, m))
                                .collect()
                        })
                        .unwrap_or_default(),
                )
            } else {
                None
            };
            return Ok((projected, None, Vec::new(), msgs));
        }

        let thread = inner
            .event_log
            .collab_threads
            .iter()
            .find(|t| t.tenant_id == ctx.tenant_id && t.collab_thread_id == collab_thread_id)
            .ok_or_else(|| {
                HubError::not_found(format!("Collab thread not found: {}", collab_thread_id))
            })?
            .clone();

        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            &thread.source_conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;

        let mem_key = format!("{}::{}", ctx.tenant_id, thread.collab_thread_id);
        let memory = inner.event_log.collab_thread_memories.get(&mem_key).cloned();

        let mut runs: Vec<FriendCollabRun> = inner
            .event_log
            .collab_runs
            .iter()
            .filter(|r| {
                r.tenant_id == ctx.tenant_id && r.collab_thread_id == thread.collab_thread_id
            })
            .cloned()
            .collect();
        runs.sort_by(|a, b| {
            b.turn_index
                .cmp(&a.turn_index)
                .then_with(|| b.created_at_ms.cmp(&a.created_at_ms))
        });
        runs.truncate(runs_limit);

        let messages = if include_turns {
            let key = conv_composite_key(&ctx.tenant_id, &thread.backing_conversation_id);
            Some(
                inner
                    .event_log
                    .messages_by_conversation
                    .get(&key)
                    .map(|list| list.iter().map(|m| Self::hydrate_message(&inner, m)).collect())
                    .unwrap_or_default(),
            )
        } else {
            None
        };

        Ok((thread, memory, runs, messages))
    }

    fn create_backing_conversation_locked(
        &self,
        inner: &mut HubInner,
        ctx: &RequestContext,
        source_conversation_id: &str,
        perm: &LiveCollabPermission,
        topic_key: &str,
        now: i64,
    ) -> String {
        let backing_id = format!("conv_{}", generate_uuid_v7(now));
        let participants = vec![
            HubParticipant {
                participant_id: ctx.actor_id.clone(),
                kind: "human".to_string(),
                role: "owner".to_string(),
                display_name: ctx.actor_id.clone(),
                platform_id: None,
                account_id: Some(ctx.account_id.clone()),
                account_alias: None,
                route: None,
                muted: None,
                joined_at_ms: now,
                left_at_ms: None,
            },
            HubParticipant {
                participant_id: perm.caller_route_key.clone(),
                kind: "bot".to_string(),
                role: "bot".to_string(),
                display_name: perm.caller_display_name.clone(),
                platform_id: Some(perm.caller_route.provider_id.clone()),
                account_id: Some(perm.caller_route.account_id.clone()),
                account_alias: None,
                route: Some(perm.caller_route.clone()),
                muted: None,
                joined_at_ms: now,
                left_at_ms: None,
            },
            HubParticipant {
                participant_id: perm.target_route_key.clone(),
                kind: "bot".to_string(),
                role: "bot".to_string(),
                display_name: perm.target_display_name.clone(),
                platform_id: Some(perm.target_route.provider_id.clone()),
                account_id: Some(perm.target_route.account_id.clone()),
                account_alias: perm.target_account_alias.clone(),
                route: Some(perm.target_route.clone()),
                muted: None,
                joined_at_ms: now,
                left_at_ms: None,
            },
        ];
        let conv = HubConversation {
            tenant_id: ctx.tenant_id.clone(),
            account_id: ctx.account_id.clone(),
            conversation_id: backing_id.clone(),
            kind: "delegation".to_string(),
            surface: Some(COLLAB_SURFACE_INTERNAL.to_string()),
            title: format!(
                "Collab · {} → {} ({})",
                perm.caller_display_name, perm.target_display_name, topic_key
            ),
            title_customized: false,
            primary_bot_route: Some(perm.target_route.clone()),
            direct_dm_canonical: false,
            config_version: inner.event_log.config_seq,
            created_by: ctx.actor_id.clone(),
            created_at_ms: now,
            updated_at_ms: now,
            latest_seq: 0,
            pinned: Some(false),
            group_mode: None,
            max_turns: None,
            coordinator_id: None,
            max_relay_hops: None,
            max_revisits_per_member: None,
            allow_relay_return: None,
            parent_conversation_id: Some(source_conversation_id.to_string()),
            parent_message_id: None,
            participants,
        };
        inner.event_log.conversations.push(conv);
        backing_id
    }

    /// Endpoint #7: `POST /api/hub/v1/collab/threads`
    #[allow(clippy::too_many_arguments)]
    pub fn create_collab_thread(
        &self,
        ctx: &RequestContext,
        source_conversation_id: &str,
        caller_route: &BotRouteTuple,
        target_route: &BotRouteTuple,
        topic_key_opt: Option<&str>,
        topic_label_opt: Option<&str>,
        idempotency_key: Option<&str>,
    ) -> HubResult<(FriendCollabThread, bool)> {
        if let Some(label) = topic_label_opt {
            if label.chars().count() > 80 {
                return Err(HubError::invalid_input(
                    "topicLabel must be at most 80 characters",
                ));
            }
            assert_no_secrets(label, None)?;
        }
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            source_conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;

        let perm = self.evaluate_collab_permission_locked(
            &inner,
            ctx,
            caller_route,
            target_route,
            None,
        )?;

        let ledger_key = match idempotency_key {
            Some(k) => {
                if !is_valid_idempotency_key(k) {
                    return Err(HubError::invalid_input("Invalid idempotencyKey format"));
                }
                Some(format!(
                    "createCollabThread:{}:{}:{}:{}",
                    ctx.tenant_id, ctx.actor_id, ctx.device_id, k
                ))
            }
            None => None,
        };
        let payload_hash = sha256_hex(
            &json!({
                "sourceConversationId": source_conversation_id,
                "callerRouteKey": perm.caller_route_key,
                "targetRouteKey": perm.target_route_key,
                "topicKey": topic_key_opt,
                "topicLabel": topic_label_opt
            })
            .to_string(),
        );
        if let Some(cached) =
            Self::lookup_idempotency(&inner, ledger_key.as_deref(), &payload_hash, now)?
        {
            if let Ok(t) = serde_json::from_value::<FriendCollabThread>(cached) {
                return Ok((t, false));
            }
        }

        let explicit_topic = topic_key_opt
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut chosen_topic = normalize_collab_topic_key(explicit_topic)?;
        let (_, mut scope_key, _, _, _) = compute_collab_scope_key(
            &ctx.tenant_id,
            &self.config.hub_id,
            &perm.caller_route,
            &perm.target_route,
            source_conversation_id,
            Some(&chosen_topic),
            &perm.permission_boundary_hash,
        )?;

        // If caller explicitly called POST /collab/threads without topicKey and a default thread
        // already exists, allocate a fresh `topic_<uuidv7>` per Contract §6.1 #7!
        if explicit_topic.is_none() {
            let default_exists = inner
                .event_log
                .collab_threads
                .iter()
                .any(|t| t.tenant_id == ctx.tenant_id && t.collab_scope_key == scope_key);
            if default_exists {
                chosen_topic = format!("topic_{}", generate_uuid_v7(now));
                let (_, fresh_scope, _, _, _) = compute_collab_scope_key(
                    &ctx.tenant_id,
                    &self.config.hub_id,
                    &perm.caller_route,
                    &perm.target_route,
                    source_conversation_id,
                    Some(&chosen_topic),
                    &perm.permission_boundary_hash,
                )?;
                scope_key = fresh_scope;
            }
        } else if let Some(existing_active) = inner.event_log.collab_threads.iter().find(|t| {
            t.tenant_id == ctx.tenant_id
                && t.collab_scope_key == scope_key
                && t.status == FriendCollabThreadStatus::Active
        }) {
            return Ok((existing_active.clone(), false));
        }

        let backing_id = self.create_backing_conversation_locked(
            &mut inner,
            ctx,
            source_conversation_id,
            &perm,
            &chosen_topic,
            now,
        );
        let thread = FriendCollabThread {
            collab_thread_id: format!("cth_{}", generate_uuid_v7(now)),
            tenant_id: ctx.tenant_id.clone(),
            hub_id: self.config.hub_id.clone(),
            collab_scope_key: scope_key,
            source_conversation_id: source_conversation_id.to_string(),
            backing_conversation_id: backing_id,
            caller_route: perm.caller_route.clone(),
            caller_route_key: perm.caller_route_key.clone(),
            caller_display_name: perm.caller_display_name.clone(),
            target_route: perm.target_route.clone(),
            target_route_key: perm.target_route_key.clone(),
            target_display_name: perm.target_display_name.clone(),
            target_account_alias: perm.target_account_alias.clone(),
            topic_key: chosen_topic,
            topic_label: topic_label_opt
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
            permission_boundary_hash: perm.permission_boundary_hash.clone(),
            status: FriendCollabThreadStatus::Active,
            turn_count: 0,
            memory_version: 0,
            last_run_id: None,
            collab_provider_session_id: None,
            legacy_delegation: None,
            created_by_actor_id: ctx.actor_id.clone(),
            created_at_ms: now,
            updated_at_ms: now,
            archived_at_ms: None,
            revoked_at_ms: None,
            revoked_reason: None,
        };
        inner.event_log.collab_threads.push(thread.clone());
        let ev = Self::append_collab_thread_event_locked(
            &mut inner,
            &thread,
            &ctx.actor_id,
            &ctx.device_id,
            now,
        );
        if let Some(lk) = ledger_key {
            Self::record_idempotency(
                &mut inner,
                Some(lk),
                payload_hash,
                thread.collab_thread_id.clone(),
                serde_json::to_value(&thread).unwrap_or(Value::Null),
                now,
            );
        }
        Self::push_audit(
            &mut inner,
            "collab.thread_created",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(source_conversation_id),
            Some("collab_thread"),
            Some(&thread.collab_thread_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        self.broadcast_event_locked(&inner, &ev);
        Ok((thread, true))
    }

    /// Endpoint #8a: `POST /api/hub/v1/collab/threads/:collabThreadId/archive`
    pub fn archive_collab_thread(
        &self,
        ctx: &RequestContext,
        collab_thread_id: &str,
        _reason_opt: Option<&str>,
    ) -> HubResult<(FriendCollabThread, bool)> {
        if collab_thread_id.starts_with(LEGACY_THREAD_PREFIX) {
            return Err(HubError::conflict(
                "LEGACY_THREAD_READ_ONLY",
                "Legacy delegation threads are already archived and read-only",
            ));
        }
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let idx = inner
            .event_log
            .collab_threads
            .iter()
            .position(|t| t.tenant_id == ctx.tenant_id && t.collab_thread_id == collab_thread_id)
            .ok_or_else(|| {
                HubError::not_found(format!("Collab thread not found: {}", collab_thread_id))
            })?;
        let src_cid = inner.event_log.collab_threads[idx]
            .source_conversation_id
            .clone();
        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            &src_cid,
            &ctx.actor_id,
            &ctx.account_id,
        )?;

        if inner.event_log.collab_threads[idx].legacy_delegation == Some(true) {
            return Err(HubError::conflict(
                "LEGACY_THREAD_READ_ONLY",
                "Legacy delegation threads are read-only",
            ));
        }
        if inner.event_log.collab_threads[idx].status == FriendCollabThreadStatus::Archived {
            return Ok((inner.event_log.collab_threads[idx].clone(), false));
        }
        if inner.event_log.collab_threads[idx].status == FriendCollabThreadStatus::ClosedRevoked {
            return Err(HubError::new(
                "COLLAB_PERMISSION_REVOKED",
                "Revoked collaboration thread is permanently closed",
                StatusCode::FORBIDDEN,
            ));
        }

        let has_active_runs = inner.event_log.collab_runs.iter().any(|r| {
            r.tenant_id == ctx.tenant_id
                && r.collab_thread_id == collab_thread_id
                && r.state.is_active()
        });
        if has_active_runs {
            return Err(HubError::conflict(
                "THREAD_HAS_ACTIVE_RUNS",
                "Cannot archive a collaboration thread while it has active runs",
            ));
        }

        {
            let thread = &mut inner.event_log.collab_threads[idx];
            thread.status = FriendCollabThreadStatus::Archived;
            thread.archived_at_ms = Some(now);
            thread.updated_at_ms = now;
        }
        let updated = inner.event_log.collab_threads[idx].clone();
        let ev = Self::append_collab_thread_event_locked(
            &mut inner,
            &updated,
            &ctx.actor_id,
            &ctx.device_id,
            now,
        );
        Self::push_audit(
            &mut inner,
            "collab.thread_archived",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(&updated.source_conversation_id),
            Some("collab_thread"),
            Some(&updated.collab_thread_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        self.broadcast_event_locked(&inner, &ev);
        Ok((updated, true))
    }

    /// Endpoint #8b: `POST /api/hub/v1/collab/threads/:collabThreadId/reopen`
    pub fn reopen_collab_thread(
        &self,
        ctx: &RequestContext,
        collab_thread_id: &str,
    ) -> HubResult<(FriendCollabThread, bool)> {
        if collab_thread_id.starts_with(LEGACY_THREAD_PREFIX) {
            return Err(HubError::conflict(
                "LEGACY_THREAD_READ_ONLY",
                "Legacy delegation archive is read-only and cannot be reopened; start a new topic instead",
            ));
        }
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let idx = inner
            .event_log
            .collab_threads
            .iter()
            .position(|t| t.tenant_id == ctx.tenant_id && t.collab_thread_id == collab_thread_id)
            .ok_or_else(|| {
                HubError::not_found(format!("Collab thread not found: {}", collab_thread_id))
            })?;
        let thread_snap = inner.event_log.collab_threads[idx].clone();
        Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            &thread_snap.source_conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;

        if thread_snap.legacy_delegation == Some(true) {
            return Err(HubError::conflict(
                "LEGACY_THREAD_READ_ONLY",
                "Legacy delegation archive is read-only and cannot be reopened",
            ));
        }
        if thread_snap.status == FriendCollabThreadStatus::ClosedRevoked {
            return Err(HubError::new(
                "COLLAB_PERMISSION_REVOKED",
                "Revoked collaboration thread cannot be reopened",
                StatusCode::FORBIDDEN,
            ));
        }
        if thread_snap.status == FriendCollabThreadStatus::Active {
            return Ok((thread_snap, false));
        }

        // Re-evaluate live permissionBoundaryHash before reopening!
        let live_perm = self
            .evaluate_collab_permission_locked(
                &inner,
                ctx,
                &thread_snap.caller_route,
                &thread_snap.target_route,
                Some(&thread_snap.caller_display_name),
            )
            .map_err(|e| {
                if matches!(
                    e.code.as_str(),
                    "ISOLATED_ACCOUNT_DENIED"
                        | "FRIEND_RELATIONSHIP_ISOLATED"
                        | "COLLAB_PERMISSION_REVOKED"
                ) {
                    HubError::new(
                        "COLLAB_PERMISSION_REVOKED",
                        e.message,
                        StatusCode::FORBIDDEN,
                    )
                } else {
                    e
                }
            })?;
        if live_perm.permission_boundary_hash != thread_snap.permission_boundary_hash {
            return Err(HubError::new(
                "COLLAB_PERMISSION_REVOKED",
                "Permission boundary changed since thread was archived; cannot reopen old thread",
                StatusCode::FORBIDDEN,
            ));
        }

        {
            let thread = &mut inner.event_log.collab_threads[idx];
            thread.status = FriendCollabThreadStatus::Active;
            thread.archived_at_ms = None;
            thread.updated_at_ms = now;
        }
        let updated = inner.event_log.collab_threads[idx].clone();
        let ev = Self::append_collab_thread_event_locked(
            &mut inner,
            &updated,
            &ctx.actor_id,
            &ctx.device_id,
            now,
        );
        Self::push_audit(
            &mut inner,
            "collab.thread_reopened",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(&updated.source_conversation_id),
            Some("collab_thread"),
            Some(&updated.collab_thread_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        self.broadcast_event_locked(&inner, &ev);
        Ok((updated, true))
    }

    /// Pure read-only preflight before chain-guard mutation or run submission:
    /// validates device, source conversation membership, live collaboration permissions,
    /// and checks persisted `collabDedupLedger` (`Deduplicated` or `409 IDEMPOTENCY_CONFLICT`)
    /// with ZERO side effects on `event_log` or `delegation_guard_state`.
    #[allow(clippy::too_many_arguments)]
    /// Validates and canonicalizes `authorized_attachment_ids` and `authorized_artifact_ids`
    /// under an existing write/read lock (`RHEA-731` §2.2 Layers 1-5: format, count, size,
    /// tenant/conversation/account/visibility/lifecycle ACL). Zero blob copies.
    #[allow(clippy::too_many_arguments)]
    fn validate_collab_media_ids_locked(
        &self,
        inner: &mut HubInner,
        ctx: &RequestContext,
        source_conversation_id: &str,
        authorized_attachment_ids: &[String],
        authorized_artifact_ids: &[String],
    ) -> HubResult<(
        Vec<String>,
        Vec<String>,
        Vec<CollabMediaRefSummary>,
        Vec<CollabAttachmentDigestBinding>,
        usize,
    )> {
        let mut clean_att_ids: Vec<String> = Vec::with_capacity(authorized_attachment_ids.len());
        for raw in authorized_attachment_ids {
            let trimmed = raw.trim();
            if let Err(err) = validate_attachment_id(trimmed) {
                Self::push_audit(
                    inner,
                    "attachment.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(source_conversation_id),
                    Some("attachment"),
                    Some(trimmed),
                    Some("INVALID_ATTACHMENT_ID"),
                );
                let _ = self.persist_security_state(inner);
                return Err(err);
            }
            if !clean_att_ids.iter().any(|x| x == trimmed) {
                clean_att_ids.push(trimmed.to_string());
            }
        }
        if clean_att_ids.len() > MAX_COLLAB_ATTACHMENTS {
            Self::push_audit(
                inner,
                "attachment.denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(source_conversation_id),
                Some("attachment"),
                None,
                Some("TOO_MANY_ATTACHMENTS"),
            );
            let _ = self.persist_security_state(inner);
            return Err(HubError::new(
                "TOO_MANY_ATTACHMENTS",
                format!(
                    "A single collaboration run supports at most {} attachments (got {})",
                    MAX_COLLAB_ATTACHMENTS,
                    clean_att_ids.len()
                ),
                StatusCode::BAD_REQUEST,
            ));
        }

        let mut clean_art_ids: Vec<String> = Vec::with_capacity(authorized_artifact_ids.len());
        for raw in authorized_artifact_ids {
            let trimmed = raw.trim();
            if let Err(err) = crate::storage::validate_artifact_id(trimmed) {
                Self::push_audit(
                    inner,
                    "attachment.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(source_conversation_id),
                    Some("artifact"),
                    Some(trimmed),
                    Some("INVALID_ARTIFACT_ID"),
                );
                let _ = self.persist_security_state(inner);
                return Err(err);
            }
            if !clean_art_ids.iter().any(|x| x == trimmed) {
                clean_art_ids.push(trimmed.to_string());
            }
        }
        if clean_art_ids.len() > MAX_COLLAB_ARTIFACTS {
            Self::push_audit(
                inner,
                "attachment.denied",
                "deny",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(source_conversation_id),
                Some("artifact"),
                None,
                Some("TOO_MANY_ARTIFACTS"),
            );
            let _ = self.persist_security_state(inner);
            return Err(HubError::new(
                "TOO_MANY_ARTIFACTS",
                format!(
                    "A single collaboration run supports at most {} artifacts (got {})",
                    MAX_COLLAB_ARTIFACTS,
                    clean_art_ids.len()
                ),
                StatusCode::BAD_REQUEST,
            ));
        }

        if clean_att_ids.is_empty() && clean_art_ids.is_empty() {
            return Ok((Vec::new(), Vec::new(), Vec::new(), Vec::new(), 0));
        }

        let mut summaries: Vec<CollabMediaRefSummary> =
            Vec::with_capacity(clean_att_ids.len() + clean_art_ids.len());
        let mut digests: Vec<CollabAttachmentDigestBinding> =
            Vec::with_capacity(clean_att_ids.len() + clean_art_ids.len());
        let mut total_bytes: usize = 0;

        let inspect_one = |inner: &mut HubInner,
                           id: &str,
                           is_artifact: bool,
                           total_bytes: &mut usize|
         -> HubResult<(CollabMediaRefSummary, CollabAttachmentDigestBinding)> {
            let kind_label = if is_artifact { "artifact" } else { "attachment" };
            let att = match Self::check_attachment_access_locked(
                inner,
                ctx,
                source_conversation_id,
                id,
                is_artifact,
                None,
                false,
            ) {
                Ok(a) => a.clone(),
                Err(deny) => {
                    let (reason, err) = match deny {
                        message_refs::AttachmentAccessDeny::NotFound
                        | message_refs::AttachmentAccessDeny::ParentMessageMismatch
                        | message_refs::AttachmentAccessDeny::MissingLegacySlot => (
                            "ATTACHMENT_UNAUTHORIZED",
                            HubError::not_found("Attachment not found"),
                        ),
                        message_refs::AttachmentAccessDeny::CrossConversation => (
                            "ATTACHMENT_UNAUTHORIZED",
                            HubError::new(
                                "ATTACHMENT_UNAUTHORIZED",
                                "Cross-conversation attachment reference is forbidden",
                                StatusCode::FORBIDDEN,
                            ),
                        ),
                        message_refs::AttachmentAccessDeny::AccountIsolated => (
                            "ACCOUNT_ISOLATED",
                            HubError::new(
                                "ATTACHMENT_UNAUTHORIZED",
                                "Cross-account isolated attachment access denied",
                                StatusCode::FORBIDDEN,
                            ),
                        ),
                        message_refs::AttachmentAccessDeny::Shredded => (
                            "ATTACHMENT_SHREDDED",
                            HubError::new(
                                "ATTACHMENT_SHREDDED",
                                "Source attachment was deleted or shredded",
                                StatusCode::NOT_FOUND,
                            ),
                        ),
                        message_refs::AttachmentAccessDeny::ParentMessageDeleted => (
                            "ATTACHMENT_SHREDDED",
                            HubError::new(
                                "ATTACHMENT_SHREDDED",
                                "Source message was deleted and attachment shredded",
                                StatusCode::NOT_FOUND,
                            ),
                        ),
                        message_refs::AttachmentAccessDeny::StagedPrivate => (
                            "ATTACHMENT_UNAUTHORIZED",
                            HubError::new(
                                "ATTACHMENT_UNAUTHORIZED",
                                "Staged attachment is private to its uploader",
                                StatusCode::FORBIDDEN,
                            ),
                        ),
                        message_refs::AttachmentAccessDeny::RestrictedVisibility => (
                            "ATTACHMENT_UNAUTHORIZED",
                            HubError::new(
                                "ATTACHMENT_UNAUTHORIZED",
                                "Attachment belongs to a restricted message invisible to this actor",
                                StatusCode::FORBIDDEN,
                            ),
                        ),
                    };
                    Self::push_audit(
                        inner,
                        "attachment.denied",
                        "deny",
                        Some(&ctx.tenant_id),
                        Some(&ctx.actor_id),
                        Some(&ctx.device_id),
                        Some(source_conversation_id),
                        Some(kind_label),
                        Some(id),
                        Some(reason),
                    );
                    let _ = self.persist_security_state(inner);
                    return Err(err);
                }
            };

            if att.size_bytes > MAX_COLLAB_ATTACHMENT_BYTES_PER_FILE {
                Self::push_audit(
                    inner,
                    "attachment.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(source_conversation_id),
                    Some("attachment"),
                    Some(&att.attachment_id),
                    Some("ATTACHMENT_TOO_LARGE"),
                );
                let _ = self.persist_security_state(inner);
                return Err(HubError::new(
                    "ATTACHMENT_TOO_LARGE",
                    format!(
                        "Attachment \"{}\" ({} bytes) exceeds collaboration single-file limit ({} bytes)",
                        att.name, att.size_bytes, MAX_COLLAB_ATTACHMENT_BYTES_PER_FILE
                    ),
                    StatusCode::PAYLOAD_TOO_LARGE,
                ));
            }
            *total_bytes = total_bytes.saturating_add(att.size_bytes);
            if *total_bytes > MAX_COLLAB_AGGREGATE_BYTES {
                Self::push_audit(
                    inner,
                    "attachment.denied",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(source_conversation_id),
                    Some("attachment"),
                    Some(&att.attachment_id),
                    Some("COLLAB_ATTACHMENT_BUDGET_EXCEEDED"),
                );
                let _ = self.persist_security_state(inner);
                return Err(HubError::new(
                    "COLLAB_ATTACHMENT_BUDGET_EXCEEDED",
                    format!(
                        "Total collaboration attachment size exceeds aggregate budget ({} bytes)",
                        MAX_COLLAB_AGGREGATE_BYTES
                    ),
                    StatusCode::PAYLOAD_TOO_LARGE,
                ));
            }

            let eff_mime = att
                .sniffed_mime_type
                .clone()
                .unwrap_or_else(|| att.mime_type.clone());
            let sha = att.sha256.clone().unwrap_or_default();
            let summary = CollabMediaRefSummary {
                attachment_id: Some(att.attachment_id.clone()),
                artifact_id: att.artifact_id.clone().or_else(|| {
                    if is_artifact && id.starts_with("art_") {
                        Some(id.to_string())
                    } else {
                        None
                    }
                }),
                kind: if is_artifact {
                    "artifact".to_string()
                } else {
                    "attachment".to_string()
                },
                name: att.name.clone(),
                mime_type: eff_mime.clone(),
                size_bytes: att.size_bytes,
                sha256: sha.clone(),
                width: att.width,
                height: att.height,
                delivery_mode: None,
                produced_by_route_key: att.produced_by_route_key.clone(),
            };
            let binding = CollabAttachmentDigestBinding {
                attachment_id: att.attachment_id.clone(),
                sha256: sha,
                mime_type: eff_mime,
                size_bytes: att.size_bytes,
            };
            Ok((summary, binding))
        };

        for id in &clean_att_ids {
            let (s, d) = inspect_one(inner, id, false, &mut total_bytes)?;
            summaries.push(s);
            digests.push(d);
        }
        for id in &clean_art_ids {
            let (s, d) = inspect_one(inner, id, true, &mut total_bytes)?;
            if !digests.iter().any(|x| x.attachment_id == d.attachment_id) {
                summaries.push(s);
                digests.push(d);
            }
        }

        Ok((clean_att_ids, clean_art_ids, summaries, digests, total_bytes))
    }

    /// Reads and decrypts authorized collaboration attachments/artifacts in-place from encrypted
    /// blob storage with full 8-layer fail-closed verification (zero blob copies, concurrency bounded).
    pub async fn resolve_collab_attachments_for_run(
        &self,
        ctx: &RequestContext,
        source_conversation_id: &str,
        authorized_attachment_ids: &[String],
        authorized_artifact_ids: &[String],
        isolated_run: bool,
    ) -> HubResult<ResolvedCollabMedia> {
        if isolated_run
            && (!authorized_attachment_ids.is_empty() || !authorized_artifact_ids.is_empty())
        {
            return Err(HubError::new(
                "ISOLATED_RUN_ATTACHMENT_FORBIDDEN",
                "Isolated collaboration runs are forbidden from reading conversation attachments",
                StatusCode::FORBIDDEN,
            ));
        }
        if authorized_attachment_ids.is_empty() && authorized_artifact_ids.is_empty() {
            return Ok(ResolvedCollabMedia {
                connector_inputs: Vec::new(),
                summaries: Vec::new(),
                digest_bindings: Vec::new(),
                total_bytes: 0,
            });
        }

        let _permit = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            self.collab_media_semaphore.acquire(),
        )
        .await
        .map_err(|_| {
            HubError::new(
                "MEDIA_CONCURRENCY_LIMIT",
                "Too many concurrent collaboration media reads; try again shortly",
                StatusCode::TOO_MANY_REQUESTS,
            )
        })?
        .map_err(|_| HubError::internal("Collab media semaphore closed"))?;

        let (summaries, digests, records_to_read): (
            Vec<CollabMediaRefSummary>,
            Vec<CollabAttachmentDigestBinding>,
            Vec<(HubAttachmentRecord, Option<String>)>,
        ) = {
            let mut inner = self.inner.write().unwrap();
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
            Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                source_conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            let (_, _, summaries, digests, _) = self.validate_collab_media_ids_locked(
                &mut inner,
                ctx,
                source_conversation_id,
                authorized_attachment_ids,
                authorized_artifact_ids,
            )?;
            let mut recs = Vec::with_capacity(digests.len());
            for d in &digests {
                let rec = inner
                    .event_log
                    .attachments
                    .iter()
                    .find(|a| {
                        a.tenant_id == ctx.tenant_id
                            && a.conversation_id == source_conversation_id
                            && a.attachment_id == d.attachment_id
                    })
                    .cloned()
                    .ok_or_else(|| {
                        HubError::new(
                            "ATTACHMENT_SHREDDED",
                            "Source attachment was deleted or shredded",
                            StatusCode::NOT_FOUND,
                        )
                    })?;
                let legacy_slot = if rec.content_slot_id.starts_with("blob:") {
                    None
                } else {
                    inner.content_slots.slots.get(&rec.content_slot_id).cloned()
                };
                recs.push((rec, legacy_slot));
            }
            (summaries, digests, recs)
        };

        let mut connector_inputs = Vec::with_capacity(records_to_read.len());
        let mut total_decoded_bytes: usize = 0;

        for (rec, legacy_slot) in records_to_read {
            let (bytes, b64) = if rec.content_slot_id.starts_with("blob:") {
                let aad =
                    build_attachment_aad(&rec.tenant_id, &rec.conversation_id, &rec.attachment_id);
                let raw = self
                    .storage
                    .get_attachment_blob(&rec.attachment_id, &aad)?
                    .ok_or_else(|| {
                        HubError::new(
                            "ATTACHMENT_SHREDDED",
                            "Source attachment blob was shredded",
                            StatusCode::NOT_FOUND,
                        )
                    })?;
                let encoded = BASE64_STD.encode(&raw);
                (raw, encoded)
            } else if let Some(s) = legacy_slot {
                let raw = BASE64_STD
                    .decode(s.trim())
                    .unwrap_or_else(|_| s.as_bytes().to_vec());
                (raw, s)
            } else {
                return Err(HubError::new(
                    "ATTACHMENT_SHREDDED",
                    "Source attachment content was shredded",
                    StatusCode::NOT_FOUND,
                ));
            };

            if bytes.len() > MAX_COLLAB_ATTACHMENT_BYTES_PER_FILE {
                return Err(HubError::new(
                    "ATTACHMENT_TOO_LARGE",
                    format!(
                        "Attachment \"{}\" exceeds single-file limit ({} bytes)",
                        rec.name, MAX_COLLAB_ATTACHMENT_BYTES_PER_FILE
                    ),
                    StatusCode::PAYLOAD_TOO_LARGE,
                ));
            }
            total_decoded_bytes = total_decoded_bytes.saturating_add(bytes.len());
            if total_decoded_bytes > MAX_COLLAB_AGGREGATE_BYTES {
                return Err(HubError::new(
                    "COLLAB_ATTACHMENT_BUDGET_EXCEEDED",
                    format!(
                        "Decoded attachments exceed aggregate collaboration budget ({} bytes)",
                        MAX_COLLAB_AGGREGATE_BYTES
                    ),
                    StatusCode::PAYLOAD_TOO_LARGE,
                ));
            }

            if let Some(ref expected_sha) = rec.sha256 {
                let actual_sha = sha256_bytes_hex(&bytes);
                if !safe_equal_str(&actual_sha, expected_sha) {
                    let mut inner = self.inner.write().unwrap();
                    Self::push_audit(
                        &mut inner,
                        "attachment.integrity_error",
                        "deny",
                        Some(&ctx.tenant_id),
                        Some(&ctx.actor_id),
                        Some(&ctx.device_id),
                        Some(source_conversation_id),
                        Some("attachment"),
                        Some(&rec.attachment_id),
                        Some("ATTACHMENT_INTEGRITY_MISMATCH"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(HubError::new(
                        "ATTACHMENT_INTEGRITY_MISMATCH",
                        "Encrypted attachment blob SHA-256 integrity verification failed",
                        StatusCode::INTERNAL_SERVER_ERROR,
                    ));
                }
            }

            let effective_mime = rec
                .sniffed_mime_type
                .clone()
                .unwrap_or_else(|| rec.mime_type.clone());
            let verified_mime = verify_attachment_magic_and_mime(&effective_mime, &bytes)?;

            if assert_no_secrets(&rec.name, None).is_err() {
                let mut inner = self.inner.write().unwrap();
                Self::push_audit(
                    &mut inner,
                    "secret.blocked",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(source_conversation_id),
                    Some("attachment"),
                    Some(&rec.attachment_id),
                    Some("SECRET_REJECTED"),
                );
                let _ = self.persist_security_state(&mut inner);
                return Err(HubError::new(
                    "SECRET_REJECTED",
                    "Blocked attachment filename containing secret/credential pattern",
                    StatusCode::UNPROCESSABLE_ENTITY,
                ));
            }
            if verified_mime.starts_with("text/") || verified_mime == "application/json" {
                let text_body = std::str::from_utf8(&bytes).map_err(|_| {
                    HubError::new(
                        "MIME_MISMATCH",
                        "Text attachment must be valid UTF-8",
                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    )
                })?;
                if assert_no_secrets(text_body, None).is_err() {
                    let mut inner = self.inner.write().unwrap();
                    Self::push_audit(
                        &mut inner,
                        "secret.blocked",
                        "deny",
                        Some(&ctx.tenant_id),
                        Some(&ctx.actor_id),
                        Some(&ctx.device_id),
                        Some(source_conversation_id),
                        Some("attachment"),
                        Some(&rec.attachment_id),
                        Some("SECRET_REJECTED"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(HubError::new(
                        "SECRET_REJECTED",
                        "Blocked text attachment containing secret/credential pattern",
                        StatusCode::UNPROCESSABLE_ENTITY,
                    ));
                }
            }

            connector_inputs.push(ConnectorAttachmentInput {
                attachment_id: rec.attachment_id,
                name: rec.name,
                mime_type: verified_mime,
                data_base64: b64,
                size_bytes: bytes.len(),
            });
        }

        Ok(ResolvedCollabMedia {
            connector_inputs,
            summaries,
            digest_bindings: digests,
            total_bytes: total_decoded_bytes,
        })
    }

    /// Validates and encrypts generated collaboration output artifacts into encrypted blob storage
    /// (not yet committed to `event_log.attachments` until `commit_collab_run_completion_with_artifacts`
    /// passes live revocation/cancel checks). On any failure, all already-written blobs are shredded.
    #[allow(clippy::too_many_arguments)]
    pub fn stage_collab_output_artifacts(
        &self,
        ctx: &RequestContext,
        run: &FriendCollabRun,
        raw_artifacts: &[crate::connectors::ConnectorGeneratedArtifact],
        expected_sha256s: Option<&[Option<String>]>,
        source_kind: &str,
        trust_boundary: &str,
        node_id: Option<&str>,
    ) -> HubResult<Vec<StagedOutputArtifact>> {
        if raw_artifacts.is_empty() {
            return Ok(Vec::new());
        }
        if raw_artifacts.len() > MAX_OUTPUT_ARTIFACTS_PER_RUN {
            return Err(HubError::new(
                "TOO_MANY_OUTPUT_ARTIFACTS",
                format!(
                    "Collaboration run produced too many output artifacts (max {}, got {})",
                    MAX_OUTPUT_ARTIFACTS_PER_RUN,
                    raw_artifacts.len()
                ),
                StatusCode::BAD_REQUEST,
            ));
        }

        let now = now_ms();
        let mut staged: Vec<StagedOutputArtifact> = Vec::with_capacity(raw_artifacts.len());
        let mut total_bytes: usize = 0;

        let cleanup = |staged: &[StagedOutputArtifact]| {
            for s in staged {
                let _ = self.storage.delete_attachment_blob(&s.record.attachment_id);
            }
        };

        for (idx, item) in raw_artifacts.iter().enumerate() {
            let norm_declared = item
                .mime_type
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if !ALLOWED_OUTPUT_ARTIFACT_MIMES.contains(&norm_declared.as_str()) {
                cleanup(&staged);
                return Err(HubError::new(
                    "UNSUPPORTED_MEDIA_TYPE",
                    format!(
                        "Generated output artifact MIME type \"{}\" is not in the allowed whitelist",
                        norm_declared
                    ),
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                ));
            }
            let clean_b64 = item.data_base64.trim();
            let max_b64_len = (MAX_OUTPUT_ARTIFACT_BYTES_PER_FILE / 3 + 2) * 4;
            if clean_b64.len() > max_b64_len {
                cleanup(&staged);
                return Err(HubError::new(
                    "OUTPUT_ARTIFACT_TOO_LARGE",
                    format!(
                        "Generated output artifact exceeds per-file limit ({} bytes)",
                        MAX_OUTPUT_ARTIFACT_BYTES_PER_FILE
                    ),
                    StatusCode::PAYLOAD_TOO_LARGE,
                ));
            }
            let decoded = match BASE64_STD.decode(clean_b64.as_bytes()) {
                Ok(b) if !b.is_empty() => b,
                _ => {
                    cleanup(&staged);
                    return Err(HubError::invalid_input(
                        "Generated output artifact has invalid or empty base64 payload",
                    ));
                }
            };
            if decoded.len() > MAX_OUTPUT_ARTIFACT_BYTES_PER_FILE {
                cleanup(&staged);
                return Err(HubError::new(
                    "OUTPUT_ARTIFACT_TOO_LARGE",
                    format!(
                        "Generated output artifact exceeds per-file limit ({} bytes)",
                        MAX_OUTPUT_ARTIFACT_BYTES_PER_FILE
                    ),
                    StatusCode::PAYLOAD_TOO_LARGE,
                ));
            }
            total_bytes = total_bytes.saturating_add(decoded.len());
            if total_bytes > MAX_OUTPUT_ARTIFACTS_TOTAL_BYTES {
                cleanup(&staged);
                return Err(HubError::new(
                    "OUTPUT_ARTIFACT_TOO_LARGE",
                    format!(
                        "Total generated output artifacts exceed run limit ({} bytes)",
                        MAX_OUTPUT_ARTIFACTS_TOTAL_BYTES
                    ),
                    StatusCode::PAYLOAD_TOO_LARGE,
                ));
            }

            let sniffed_mime = match verify_attachment_magic_and_mime(&norm_declared, &decoded) {
                Ok(m) => m,
                Err(e) => {
                    cleanup(&staged);
                    return Err(e);
                }
            };
            let raw_name = item
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("generated-artifact");
            let safe_name = sanitize_attachment_filename(raw_name, &sniffed_mime);
            if assert_no_secrets(&safe_name, None).is_err() {
                cleanup(&staged);
                return Err(HubError::new(
                    "SECRET_REJECTED",
                    "Generated output artifact filename contains secret pattern",
                    StatusCode::UNPROCESSABLE_ENTITY,
                ));
            }
            if sniffed_mime.starts_with("text/") || sniffed_mime == "application/json" {
                let text = match std::str::from_utf8(&decoded) {
                    Ok(t) => t,
                    Err(_) => {
                        cleanup(&staged);
                        return Err(HubError::new(
                            "MIME_MISMATCH",
                            "Generated text artifact must be valid UTF-8",
                            StatusCode::UNSUPPORTED_MEDIA_TYPE,
                        ));
                    }
                };
                if assert_no_secrets(text, None).is_err() {
                    cleanup(&staged);
                    return Err(HubError::new(
                        "SECRET_REJECTED",
                        "Generated text output artifact blocked due to secret pattern",
                        StatusCode::UNPROCESSABLE_ENTITY,
                    ));
                }
            }

            let sha256 = sha256_bytes_hex(&decoded);
            if let Some(exp_list) = expected_sha256s {
                if let Some(Some(expected)) = exp_list.get(idx) {
                    if !expected.trim().is_empty() && !safe_equal_str(&sha256, expected.trim()) {
                        cleanup(&staged);
                        return Err(HubError::new(
                            "ATTACHMENT_INTEGRITY_MISMATCH",
                            "Generated output artifact SHA-256 does not match declared digest",
                            StatusCode::BAD_REQUEST,
                        ));
                    }
                }
            }

            let attachment_id = format!("att_{}", random_hex(12));
            let artifact_id = format!("art_{}", random_hex(12));
            let aad = build_attachment_aad(
                &run.tenant_id,
                &run.source_conversation_id,
                &attachment_id,
            );
            if let Err(e) = self.storage.put_attachment_blob(&attachment_id, &aad, &decoded) {
                cleanup(&staged);
                return Err(e);
            }

            let origin = WorkspaceOriginMetadata {
                source_kind: source_kind.to_string(),
                hub_id: Some(self.config.hub_id.clone()),
                node_id: node_id.map(String::from),
                node_display_name: None,
                workspace_id: None,
                workspace_label: None,
                conversation_id: Some(run.source_conversation_id.clone()),
                access_mode: "read_only".to_string(),
                relative_path: None,
                trust_boundary: trust_boundary.to_string(),
            };
            let record = HubAttachmentRecord {
                attachment_id: attachment_id.clone(),
                tenant_id: run.tenant_id.clone(),
                account_id: ctx.account_id.clone(),
                conversation_id: run.source_conversation_id.clone(),
                parent_message_id: String::new(),
                name: safe_name.clone(),
                mime_type: sniffed_mime.clone(),
                sniffed_mime_type: Some(sniffed_mime.clone()),
                size_bytes: decoded.len(),
                content_slot_id: format!("blob:{}", attachment_id),
                sha256: Some(sha256.clone()),
                width: None,
                height: None,
                status: Some("bound".to_string()),
                origin: Some(origin),
                artifact_id: Some(artifact_id.clone()),
                produced_by_route_key: Some(run.target_route_key.clone()),
                collab_run_id: Some(run.run_id.clone()),
                collab_thread_id: Some(run.collab_thread_id.clone()),
                created_at_ms: now,
                created_by: run.initiated_by_actor_id.clone(),
            };
            let summary = CollabMediaRefSummary {
                attachment_id: Some(attachment_id),
                artifact_id: Some(artifact_id),
                kind: "artifact".to_string(),
                name: safe_name,
                mime_type: sniffed_mime,
                size_bytes: decoded.len(),
                sha256,
                width: None,
                height: None,
                delivery_mode: None,
                produced_by_route_key: Some(run.target_route_key.clone()),
            };
            staged.push(StagedOutputArtifact { record, summary });
        }

        Ok(staged)
    }

    pub fn shred_staged_output_artifacts(&self, staged: &[StagedOutputArtifact]) {
        for s in staged {
            let _ = self.storage.delete_attachment_blob(&s.record.attachment_id);
        }
    }

    /// Reads an authorized committed output artifact from encrypted storage into an ephemeral
    /// `ConnectorAttachmentInput` for Bot A's synthesis pass (zero blob copy).
    pub fn read_collab_artifact_for_synthesis(
        &self,
        ctx: &RequestContext,
        source_conversation_id: &str,
        attachment_id: &str,
    ) -> HubResult<ConnectorAttachmentInput> {
        let (rec, data) =
            self.authorize_and_read_attachment(ctx, source_conversation_id, attachment_id)?;
        let (bytes, b64) = match data {
            AttachmentReadData::Bytes(b) => {
                let encoded = BASE64_STD.encode(&b);
                (b, encoded)
            }
            AttachmentReadData::LegacySlotString(s) => {
                let b = BASE64_STD
                    .decode(s.trim())
                    .unwrap_or_else(|_| s.as_bytes().to_vec());
                (b, s)
            }
        };
        let mime = rec
            .sniffed_mime_type
            .clone()
            .unwrap_or_else(|| rec.mime_type.clone());
        Ok(ConnectorAttachmentInput {
            attachment_id: rec.attachment_id,
            name: rec.name,
            mime_type: mime,
            data_base64: b64,
            size_bytes: bytes.len(),
        })
    }

    /// Transitions an active `FriendCollabRun` to terminal `Failed` with honest media delivery status,
    /// redacted `unsupportedMediaReason`, `retryable: false`, audit event, and WS broadcast.
    #[allow(clippy::too_many_arguments)]
    pub fn fail_collab_run_media(
        &self,
        ctx: &RequestContext,
        run_id: &str,
        error_code: &str,
        reason: &str,
        media_status: CollabMediaDeliveryStatus,
        audit_action: &str,
    ) -> HubResult<Option<FriendCollabRun>> {
        let now = now_ms();
        let clean_reason = redact_secrets_in_text(reason).0;
        let short_reason: String = clean_reason.chars().take(200).collect();
        let mut inner = self.inner.write().unwrap();
        let idx = inner
            .event_log
            .collab_runs
            .iter()
            .position(|r| r.tenant_id == ctx.tenant_id && r.run_id == run_id)
            .ok_or_else(|| HubError::not_found(format!("Collab run not found: {}", run_id)))?;
        if inner.event_log.collab_runs[idx].state.is_terminal() {
            return Ok(None);
        }
        {
            let run = &mut inner.event_log.collab_runs[idx];
            run.state = FriendCollabRunState::Failed;
            run.stage_label = match media_status {
                CollabMediaDeliveryStatus::UnsupportedTarget => "目标不支持该附件格式".to_string(),
                CollabMediaDeliveryStatus::RelayUnsupported => "本地节点未授权媒体传输".to_string(),
                CollabMediaDeliveryStatus::SourceDeleted => "源附件已删除".to_string(),
                _ => "附件安全拦截".to_string(),
            };
            run.retryable = false;
            run.error_code = Some(error_code.to_string());
            run.error_message = Some(clean_reason.clone());
            run.media_delivery_status = Some(media_status);
            run.unsupported_media_reason = Some(short_reason);
            run.recovery_action = Some("manual_review".to_string());
            if run.started_at_ms.is_none() {
                run.started_at_ms = Some(now);
            }
            run.completed_at_ms = Some(now);
            run.updated_at_ms = now;
        }
        let updated = inner.event_log.collab_runs[idx].clone();
        let ev = Self::append_collab_run_event_locked(&mut inner, &updated, &ctx.device_id, now);
        Self::push_audit(
            &mut inner,
            audit_action,
            "deny",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(&updated.source_conversation_id),
            Some("collab_run"),
            Some(&updated.run_id),
            Some(error_code),
        );
        self.persist_event_log(&inner)?;
        self.persist_security_state(&mut inner)?;
        self.broadcast_event_locked(&inner, &ev);
        drop(inner);
        self.invalidate_relay_grants_for_run(&ctx.tenant_id, run_id);
        Ok(Some(updated))
    }

    pub fn preflight_collab_run_submission(
        &self,
        ctx: &RequestContext,
        source_conversation_id: &str,
        source_message_id: &str,
        caller_route: &BotRouteTuple,
        caller_display_override: Option<&str>,
        target_route: &BotRouteTuple,
        topic_key_opt: Option<&str>,
        idempotency_key: &str,
        core_question: &str,
        prompt_for_friend: &str,
        authorized_excerpt_ids: &[String],
        authorized_artifact_ids: &[String],
        authorized_attachment_ids: &[String],
    ) -> HubResult<PreflightCollabSubmission> {
        let clean_q = core_question.trim();
        if clean_q.is_empty() {
            return Err(HubError::invalid_input("coreQuestion must not be empty"));
        }
        assert_no_secrets(clean_q, None)?;
        assert_no_secrets(prompt_for_friend, None)?;

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (src_conv, caller_human) = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            source_conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        if caller_human.role == "observer" || caller_human.muted == Some(true) {
            return Err(HubError::forbidden(
                "Observer or muted participants cannot trigger background friend collaboration",
            ));
        }

        let perm = self.evaluate_collab_permission_locked(
            &inner,
            ctx,
            caller_route,
            target_route,
            caller_display_override,
        )?;
        if src_conv.kind == "group" && src_conv.participants.iter().any(|p| p.kind == "bot") {
            let caller_active_in_group = src_conv.participants.iter().any(|p| {
                p.kind == "bot"
                    && p.left_at_ms.is_none()
                    && p.muted != Some(true)
                    && (p.participant_id == perm.caller_route_key
                        || p.route
                            .as_ref()
                            .is_some_and(|r| r.route_key() == perm.caller_route_key))
            });
            if !caller_active_in_group {
                return Err(HubError::forbidden(
                    "Caller bot is not an active unmuted participant in this group conversation",
                ));
            }
        }

        let (clean_att_ids, clean_art_ids, _, _, _) = self.validate_collab_media_ids_locked(
            &mut inner,
            ctx,
            source_conversation_id,
            authorized_attachment_ids,
            authorized_artifact_ids,
        )?;

        let requested_topic = normalize_collab_topic_key(topic_key_opt)?;
        let (_, dedup_key) = compute_collab_dedup_key(
            &ctx.tenant_id,
            source_conversation_id,
            source_message_id,
            &perm.caller_route_key,
            &perm.target_route_key,
            Some(&requested_topic),
            idempotency_key,
        )?;
        let (_, payload_hash) = compute_collab_payload_hash_with_attachments(
            clean_q,
            authorized_excerpt_ids,
            &clean_art_ids,
            &clean_att_ids,
        )?;

        if let Some(entry) = inner.event_log.collab_dedup_ledger.get(&dedup_key) {
            let existing_run = inner
                .event_log
                .collab_runs
                .iter()
                .find(|r| r.tenant_id == ctx.tenant_id && r.run_id == entry.run_id)
                .cloned();
            let still_valid = entry.expires_at_ms > now
                || existing_run.as_ref().is_some_and(|r| r.state.is_active());
            if still_valid {
                if !safe_equal_str(&entry.payload_hash, &payload_hash) {
                    return Err(HubError::conflict(
                        "IDEMPOTENCY_CONFLICT",
                        "Idempotency key already used with a different collaboration payload",
                    ));
                }
                if let Some(run) = existing_run {
                    if let Some(thread) = inner
                        .event_log
                        .collab_threads
                        .iter()
                        .find(|t| {
                            t.tenant_id == ctx.tenant_id
                                && t.collab_thread_id == run.collab_thread_id
                        })
                        .cloned()
                    {
                        return Ok(PreflightCollabSubmission::Deduplicated {
                            run,
                            thread,
                            permission: perm,
                        });
                    }
                }
            }
        }

        let (_, scope_key, _, _, _) = compute_collab_scope_key(
            &ctx.tenant_id,
            &self.config.hub_id,
            &perm.caller_route,
            &perm.target_route,
            source_conversation_id,
            Some(&requested_topic),
            &perm.permission_boundary_hash,
        )?;
        let existing_active_thread_id = inner
            .event_log
            .collab_threads
            .iter()
            .find(|t| {
                t.tenant_id == ctx.tenant_id
                    && t.collab_scope_key == scope_key
                    && t.status == FriendCollabThreadStatus::Active
            })
            .map(|t| t.collab_thread_id.clone());

        Ok(PreflightCollabSubmission::New {
            permission: perm,
            existing_active_thread_id,
        })
    }

    /// Single-write-lock submission of a `FriendCollabRun`:
    /// verifies live auth/permissions, checks persisted `collabDedupLedger` (`200 deduplicated` or
    /// `409 IDEMPOTENCY_CONFLICT`), resolves/creates the `FriendCollabThread` (never reviving
    /// `archived` or `closed_revoked` threads), assigns monotonic `turnIndex`, persists `Queued`,
    /// and emits WS events BEFORE returning.
    #[allow(clippy::too_many_arguments)]
    pub fn prepare_collab_run_submission(
        &self,
        ctx: &RequestContext,
        source_conversation_id: &str,
        source_message_id: &str,
        caller_route: &BotRouteTuple,
        caller_display_override: Option<&str>,
        target_route: &BotRouteTuple,
        topic_key_opt: Option<&str>,
        topic_label_opt: Option<&str>,
        batch_id: Option<String>,
        correlation_id: &str,
        idempotency_key: &str,
        core_question: &str,
        prompt_for_friend: &str,
        excerpts: Vec<Value>,
        authorized_excerpt_ids: Vec<String>,
        authorized_artifact_ids: Vec<String>,
        authorized_attachment_ids: Vec<String>,
        timeout_ms: Option<u64>,
        retry_of_run_id: Option<String>,
    ) -> HubResult<PreparedCollabRun> {
        self.prepare_collab_run_submission_with_channel(
            ctx,
            source_conversation_id,
            source_message_id,
            caller_route,
            caller_display_override,
            target_route,
            topic_key_opt,
            topic_label_opt,
            batch_id,
            correlation_id,
            idempotency_key,
            core_question,
            prompt_for_friend,
            excerpts,
            authorized_excerpt_ids,
            authorized_artifact_ids,
            authorized_attachment_ids,
            timeout_ms,
            retry_of_run_id,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn prepare_collab_run_submission_with_channel(
        &self,
        ctx: &RequestContext,
        source_conversation_id: &str,
        source_message_id: &str,
        caller_route: &BotRouteTuple,
        caller_display_override: Option<&str>,
        target_route: &BotRouteTuple,
        topic_key_opt: Option<&str>,
        topic_label_opt: Option<&str>,
        batch_id: Option<String>,
        correlation_id: &str,
        idempotency_key: &str,
        core_question: &str,
        prompt_for_friend: &str,
        excerpts: Vec<Value>,
        authorized_excerpt_ids: Vec<String>,
        authorized_artifact_ids: Vec<String>,
        authorized_attachment_ids: Vec<String>,
        timeout_ms: Option<u64>,
        retry_of_run_id: Option<String>,
        via_grok_routine_webhook: bool,
    ) -> HubResult<PreparedCollabRun> {
        let clean_q = core_question.trim();
        if clean_q.is_empty() {
            return Err(HubError::invalid_input("coreQuestion must not be empty"));
        }
        assert_no_secrets(clean_q, None)?;
        assert_no_secrets(prompt_for_friend, None)?;

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        if !self.consult_may_send_locked(
            &inner,
            ctx,
            source_conversation_id,
            idempotency_key,
            consult::Outgoing {
                target_route_key: &target_route.route_key(),
                question: clean_q,
                attachment_ids: authorized_attachment_ids.iter().map(String::as_str).collect(),
                extras: excerpts.len() + authorized_excerpt_ids.len() + authorized_artifact_ids.len(),
            },
        ) {
            return Err(HubError::conflict(
                "CONSULT_NOT_ACTIVE",
                "This consultation was not approved for this target and question, or has ended",
            ));
        }
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (src_conv, caller_human) = Self::require_active_participant(
            &inner,
            &ctx.tenant_id,
            source_conversation_id,
            &ctx.actor_id,
            &ctx.account_id,
        )?;
        if caller_human.role == "observer" || caller_human.muted == Some(true) {
            return Err(HubError::forbidden(
                "Observer or muted participants cannot trigger background friend collaboration",
            ));
        }

        let perm = self.evaluate_collab_permission_with_channel_locked(
            &inner,
            ctx,
            caller_route,
            target_route,
            caller_display_override,
            via_grok_routine_webhook,
        )?;
        if src_conv.kind == "group" && src_conv.participants.iter().any(|p| p.kind == "bot") {
            let caller_active_in_group = src_conv.participants.iter().any(|p| {
                p.kind == "bot"
                    && p.left_at_ms.is_none()
                    && p.muted != Some(true)
                    && (p.participant_id == perm.caller_route_key
                        || p.route
                            .as_ref()
                            .is_some_and(|r| r.route_key() == perm.caller_route_key))
            });
            if !caller_active_in_group {
                return Err(HubError::forbidden(
                    "Caller bot is not an active unmuted participant in this group conversation",
                ));
            }
        }

        let (clean_att_ids, clean_art_ids, media_summaries, digest_bindings, _total_media_bytes) =
            self.validate_collab_media_ids_locked(
                &mut inner,
                ctx,
                source_conversation_id,
                &authorized_attachment_ids,
                &authorized_artifact_ids,
            )?;

        let requested_topic = normalize_collab_topic_key(topic_key_opt)?;
        if consult::topic_is_reserved(&requested_topic, idempotency_key) {
            return Err(HubError::invalid_input("This topicKey is reserved for consultations run by the Hub"));
        }
        let (_, dedup_key) = compute_collab_dedup_key(
            &ctx.tenant_id,
            source_conversation_id,
            source_message_id,
            &perm.caller_route_key,
            &perm.target_route_key,
            Some(&requested_topic),
            idempotency_key,
        )?;
        let (_, payload_hash) = compute_collab_payload_hash_with_attachments(
            clean_q,
            &authorized_excerpt_ids,
            &clean_art_ids,
            &clean_att_ids,
        )?;

        // Check persisted dedup ledger AFTER live permission verification
        if let Some(entry) = inner.event_log.collab_dedup_ledger.get(&dedup_key).cloned() {
            let existing_run = inner
                .event_log
                .collab_runs
                .iter()
                .find(|r| r.tenant_id == ctx.tenant_id && r.run_id == entry.run_id)
                .cloned();
            let still_valid = entry.expires_at_ms > now
                || existing_run.as_ref().is_some_and(|r| r.state.is_active());
            if still_valid {
                if !safe_equal_str(&entry.payload_hash, &payload_hash) {
                    Self::push_audit(
                        &mut inner,
                        "collab.idempotency_conflict",
                        "deny",
                        Some(&ctx.tenant_id),
                        Some(&ctx.actor_id),
                        Some(&ctx.device_id),
                        Some(source_conversation_id),
                        Some("collab_run"),
                        Some(&entry.run_id),
                        Some("IDEMPOTENCY_CONFLICT"),
                    );
                    let _ = self.persist_security_state(&mut inner);
                    return Err(HubError::conflict(
                        "IDEMPOTENCY_CONFLICT",
                        "Idempotency key already used with a different collaboration payload",
                    ));
                }
                if let Some(run) = existing_run {
                    if let Some(thread) = inner
                        .event_log
                        .collab_threads
                        .iter()
                        .find(|t| {
                            t.tenant_id == ctx.tenant_id && t.collab_thread_id == run.collab_thread_id
                        })
                        .cloned()
                    {
                        let fwd = run.forwarded_attachments.clone();
                        return Ok(PreparedCollabRun {
                            run,
                            thread,
                            deduplicated: true,
                            permission: perm,
                            prompt_for_friend: prompt_for_friend.to_string(),
                            excerpts,
                            authorized_excerpt_ids,
                            authorized_artifact_ids: clean_art_ids,
                            authorized_attachment_ids: clean_att_ids,
                            forwarded_attachments: fwd,
                        });
                    }
                }
            }
        }

        let mut undo = relay::RelayUndo::begin(&inner);
        undo.dedup(&inner, &dedup_key);

        // Resolve or create FriendCollabThread (`§2.1`: never silently revive `archived` or `closed_revoked`)
        let mut effective_topic = requested_topic.clone();
        let (_, mut scope_key, _, _, _) = compute_collab_scope_key(
            &ctx.tenant_id,
            &self.config.hub_id,
            &perm.caller_route,
            &perm.target_route,
            source_conversation_id,
            Some(&effective_topic),
            &perm.permission_boundary_hash,
        )?;

        let active_idx = inner.event_log.collab_threads.iter().position(|t| {
            t.tenant_id == ctx.tenant_id
                && t.collab_scope_key == scope_key
                && t.status == FriendCollabThreadStatus::Active
        });

        let thread_idx = if let Some(idx) = active_idx {
            undo.thread(&inner, idx);
            idx
        } else {
            // If an archived thread already owns this scopeKey, allocate a fresh topic_<uuidv7>
            let has_archived_same_scope = inner.event_log.collab_threads.iter().any(|t| {
                t.tenant_id == ctx.tenant_id
                    && t.collab_scope_key == scope_key
                    && t.status == FriendCollabThreadStatus::Archived
            });
            if has_archived_same_scope {
                effective_topic = format!("topic_{}", generate_uuid_v7(now));
                let (_, fresh_scope, _, _, _) = compute_collab_scope_key(
                    &ctx.tenant_id,
                    &self.config.hub_id,
                    &perm.caller_route,
                    &perm.target_route,
                    source_conversation_id,
                    Some(&effective_topic),
                    &perm.permission_boundary_hash,
                )?;
                scope_key = fresh_scope;
            }
            let backing_id = self.create_backing_conversation_locked(
                &mut inner,
                ctx,
                source_conversation_id,
                &perm,
                &effective_topic,
                now,
            );
            let new_thread = FriendCollabThread {
                collab_thread_id: format!("cth_{}", generate_uuid_v7(now)),
                tenant_id: ctx.tenant_id.clone(),
                hub_id: self.config.hub_id.clone(),
                collab_scope_key: scope_key.clone(),
                source_conversation_id: source_conversation_id.to_string(),
                backing_conversation_id: backing_id,
                caller_route: perm.caller_route.clone(),
                caller_route_key: perm.caller_route_key.clone(),
                caller_display_name: perm.caller_display_name.clone(),
                target_route: perm.target_route.clone(),
                target_route_key: perm.target_route_key.clone(),
                target_display_name: perm.target_display_name.clone(),
                target_account_alias: perm.target_account_alias.clone(),
                topic_key: effective_topic.clone(),
                topic_label: topic_label_opt
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.chars().take(80).collect()),
                permission_boundary_hash: perm.permission_boundary_hash.clone(),
                status: FriendCollabThreadStatus::Active,
                turn_count: 0,
                memory_version: 0,
                last_run_id: None,
                collab_provider_session_id: None,
                legacy_delegation: None,
                created_by_actor_id: ctx.actor_id.clone(),
                created_at_ms: now,
                updated_at_ms: now,
                archived_at_ms: None,
                revoked_at_ms: None,
                revoked_reason: None,
            };
            inner.event_log.collab_threads.push(new_thread);
            inner.event_log.collab_threads.len() - 1
        };

        let run_id = format!("fcr_{}", generate_uuid_v7(now));
        let (collab_thread_id, collab_scope_key, thread_topic, turn_index) = {
            let t = &mut inner.event_log.collab_threads[thread_idx];
            t.turn_count += 1;
            t.last_run_id = Some(run_id.clone());
            t.updated_at_ms = now;
            (
                t.collab_thread_id.clone(),
                t.collab_scope_key.clone(),
                t.topic_key.clone(),
                t.turn_count,
            )
        };
        let thread_snap = inner.event_log.collab_threads[thread_idx].clone();

        let fwd_count = media_summaries.len();
        let run = FriendCollabRun {
            cancellation_outcome: None,
            run_id: run_id.clone(),
            tenant_id: ctx.tenant_id.clone(),
            hub_id: self.config.hub_id.clone(),
            collab_thread_id: collab_thread_id.clone(),
            collab_scope_key,
            batch_id,
            correlation_id: correlation_id.to_string(),
            source_conversation_id: source_conversation_id.to_string(),
            source_message_id: source_message_id.to_string(),
            caller_route: perm.caller_route.clone(),
            caller_route_key: perm.caller_route_key.clone(),
            caller_display_name: perm.caller_display_name.clone(),
            target_route: perm.target_route.clone(),
            target_route_key: perm.target_route_key.clone(),
            target_display_name: perm.target_display_name.clone(),
            target_account_alias: perm.target_account_alias.clone(),
            initiated_by_actor_id: ctx.actor_id.clone(),
            topic_key: thread_topic,
            turn_index,
            state: FriendCollabRunState::Queued,
            stage_label: format!("排队等待咨询 {}", perm.target_display_name),
            idempotency_key: idempotency_key.to_string(),
            dedup_key: dedup_key.clone(),
            retry_of_run_id,
            retryable: false,
            error_code: None,
            error_message: None,
            recovery_action: None,
            native_web_url: None,
            core_question: clean_q.to_string(),
            reply_summary: None,
            outbound_message_id: None,
            inbound_message_id: None,
            context_audit: None,
            forwarded_attachment_count: if fwd_count > 0 { Some(fwd_count) } else { Some(0) },
            forwarded_attachments: media_summaries.clone(),
            output_artifact_count: None,
            output_artifacts: Vec::new(),
            media_delivery_status: if fwd_count == 0 {
                Some(CollabMediaDeliveryStatus::None)
            } else {
                None
            },
            unsupported_media_reason: None,
            created_at_ms: now,
            started_at_ms: None,
            updated_at_ms: now,
            completed_at_ms: None,
        };

        inner.event_log.collab_runs.push(run.clone());
        inner.event_log.collab_dedup_ledger.insert(
            dedup_key.clone(),
            PersistedCollabDedupEntry {
                dedup_key,
                payload_hash,
                run_id: run.run_id.clone(),
                collab_thread_id: collab_thread_id.clone(),
                expires_at_ms: now + COLLAB_DEDUP_TTL_MS,
            },
        );
        inner.event_log.collab_run_internals.insert(
            run.run_id.clone(),
            PersistedCollabRunInternal {
                accepted_at_ms: None,
                platform_approval_ref: None,
                lease_binding: None,
                relay_device_id: None,
                relay_node_id: None,
                grok_routine_request_id: None,
                cancel_requested: false,
                initiated_device_id: ctx.device_id.clone(),
                caller_connector_id: perm.caller_connector_id.clone(),
                target_connector_id: perm.target_connector_id.clone(),
                permission_boundary_hash: Some(perm.permission_boundary_hash.clone()),
                authorized_excerpt_ids: authorized_excerpt_ids.clone(),
                authorized_artifact_ids: clean_art_ids.clone(),
                authorized_attachment_ids: clean_att_ids.clone(),
                source_attachment_digests: digest_bindings,
                excerpts: excerpts.clone(),
                timeout_ms,
                prompt_for_friend: Some(prompt_for_friend.to_string()),
            },
        );

        let thread_ev = Self::append_collab_thread_event_locked(
            &mut inner,
            &thread_snap,
            &ctx.actor_id,
            &ctx.device_id,
            now,
        );
        let run_ev = Self::append_collab_run_event_locked(&mut inner, &run, &ctx.device_id, now);
        let audits = &inner.security_state.audit_log;
        let evicted = audits.first().filter(|_| audits.len() >= MAX_AUDIT_ENTRIES).cloned();
        let undo_audit = |inner: &mut HubInner| {
            inner.security_state.audit_log.pop();
            if let Some(oldest) = evicted {
                inner.security_state.audit_log.insert(0, oldest);
            }
        };
        Self::push_audit(
            &mut inner,
            "collab.run_created",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(source_conversation_id),
            Some("collab_run"),
            Some(&run.run_id),
            Some("OK"),
        );
        // The run is saved last: a refused save must leave no run behind, or a retry would find
        // one that nobody executes.
        if let Err(e) = self.persist_security_state(&mut inner) {
            undo_audit(&mut inner);
            undo.restore(&mut inner);
            return Err(e);
        }
        if let Err(e) = self.commit_relay_locked(&mut inner, undo, &[thread_ev, run_ev]) {
            undo_audit(&mut inner);
            // The file already says the run was created. If this fails too, the next save of the
            // security state corrects it.
            if let Err(e) = self.persist_security_state(&mut inner) {
                tracing::error!(code = %e.code, "audit of an unsaved run is still on disk");
            }
            return Err(e);
        }

        Ok(PreparedCollabRun {
            run,
            thread: thread_snap,
            deduplicated: false,
            permission: perm,
            prompt_for_friend: prompt_for_friend.to_string(),
            excerpts,
            authorized_excerpt_ids,
            authorized_artifact_ids: clean_art_ids,
            authorized_attachment_ids: clean_att_ids,
            forwarded_attachments: media_summaries,
        })
    }

    /// Prepares an explicit retry run from a terminal retryable `FriendCollabRun` (`POST /collab/runs/:runId/retry`).
    /// Never mutates the original terminal run; spawns a new `fcr_<uuidv7>` with `retryOfRunId`.
    pub fn prepare_collab_run_retry(
        &self,
        ctx: &RequestContext,
        orig_run_id: &str,
        retry_idempotency_key: &str,
        topic_key_override: Option<&str>,
    ) -> HubResult<PreparedCollabRun> {
        let clean_idem = retry_idempotency_key.trim();
        if clean_idem.is_empty() || !is_valid_idempotency_key(clean_idem) {
            return Err(HubError::invalid_input(
                "Valid retryIdempotencyKey is required",
            ));
        }
        let (orig_run, internal_meta) = {
            let inner = self.inner.read().unwrap();
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
            let run = inner
                .event_log
                .collab_runs
                .iter()
                .find(|r| r.tenant_id == ctx.tenant_id && r.run_id == orig_run_id)
                .ok_or_else(|| {
                    HubError::not_found(format!("Collab run not found: {}", orig_run_id))
                })?
                .clone();
            Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                &run.source_conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            let internal = inner
                .event_log
                .collab_run_internals
                .get(orig_run_id)
                .cloned()
                .unwrap_or_default();
            (run, internal)
        };

        // A new key would step around the card and its confirmation.
        if consult::is_consult_run(&orig_run) {
            return Err(HubError::conflict(
                "CONSULT_NOT_RETRYABLE",
                "A consultation run by the Hub is asked again with a new message, not with a retry",
            ));
        }
        if orig_run.state == FriendCollabRunState::RevokedCancelled {
            return Err(HubError::new(
                "COLLAB_PERMISSION_REVOKED",
                "Revoked collaboration runs cannot be retried",
                StatusCode::FORBIDDEN,
            ));
        }
        if orig_run.state.is_active() || !orig_run.retryable {
            return Err(HubError::conflict(
                "RUN_NOT_RETRYABLE",
                format!(
                    "Collab run in state \"{}\" is not retryable",
                    orig_run.state.as_str()
                ),
            ));
        }

        let effective_topic = topic_key_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&orig_run.topic_key);

        let prompt = internal_meta
            .prompt_for_friend
            .clone()
            .unwrap_or_else(|| orig_run.core_question.clone());

        self.prepare_collab_run_submission(
            ctx,
            &orig_run.source_conversation_id,
            &orig_run.source_message_id,
            &orig_run.caller_route,
            Some(&orig_run.caller_display_name),
            &orig_run.target_route,
            Some(effective_topic),
            None,
            orig_run.batch_id.clone(),
            &orig_run.correlation_id,
            clean_idem,
            &orig_run.core_question,
            &prompt,
            internal_meta.excerpts,
            internal_meta.authorized_excerpt_ids,
            internal_meta.authorized_artifact_ids,
            internal_meta.authorized_attachment_ids,
            internal_meta.timeout_ms,
            Some(orig_run.run_id.clone()),
        )
    }

    pub fn get_collab_thread_context_inputs(
        &self,
        tenant_id: &str,
        collab_thread_id: &str,
    ) -> HubResult<CollabThreadContextInputs> {
        let inner = self.inner.read().unwrap();
        let thread = inner
            .event_log
            .collab_threads
            .iter()
            .find(|t| t.tenant_id == tenant_id && t.collab_thread_id == collab_thread_id)
            .ok_or_else(|| {
                HubError::not_found(format!("Collab thread not found: {}", collab_thread_id))
            })?
            .clone();
        let mem_key = format!("{}::{}", tenant_id, collab_thread_id);
        let memory = inner.event_log.collab_thread_memories.get(&mem_key).cloned();
        let backing_key = conv_composite_key(tenant_id, &thread.backing_conversation_id);
        let backing_messages = inner
            .event_log
            .messages_by_conversation
            .get(&backing_key)
            .map(|list| list.iter().map(|m| Self::hydrate_message(&inner, m)).collect())
            .unwrap_or_default();
        let completed_run_ids: HashSet<String> = inner
            .event_log
            .collab_runs
            .iter()
            .filter(|r| {
                r.tenant_id == tenant_id
                    && r.collab_thread_id == collab_thread_id
                    && r.state == FriendCollabRunState::Completed
            })
            .map(|r| r.run_id.clone())
            .collect();
        Ok(CollabThreadContextInputs {
            thread,
            memory,
            backing_messages,
            completed_run_ids,
        })
    }

    /// Transitions a `FriendCollabRun` strictly along §3.2 valid transitions, persists, and emits WS.
    /// Returns `Ok(None)` if the run was already cancelled/revoked concurrently (never overwrites terminal!).
    #[allow(clippy::too_many_arguments)]
    pub fn transition_collab_run_state(
        &self,
        tenant_id: &str,
        run_id: &str,
        device_id: &str,
        next_state: FriendCollabRunState,
        stage_label: &str,
        error_code: Option<String>,
        error_message: Option<String>,
        retryable: Option<bool>,
        recovery_action: Option<String>,
        native_web_url: Option<String>,
        context_audit: Option<CollabContextAudit>,
    ) -> HubResult<Option<FriendCollabRun>> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        let idx = inner
            .event_log
            .collab_runs
            .iter()
            .position(|r| r.tenant_id == tenant_id && r.run_id == run_id)
            .ok_or_else(|| HubError::not_found(format!("Collab run not found: {}", run_id)))?;
        let cur = inner.event_log.collab_runs[idx].state;
        if cur.is_terminal() {
            return Ok(None);
        }
        if !cur.can_transition_to(next_state) {
            return Err(HubError::conflict(
                "INVALID_STATE_TRANSITION",
                format!(
                    "Illegal collab run transition: {} -> {}",
                    cur.as_str(),
                    next_state.as_str()
                ),
            ));
        }
        let mut undo = relay::RelayUndo::begin(&inner);
        undo.run(&inner, idx);
        {
            let run = &mut inner.event_log.collab_runs[idx];
            run.state = next_state;
            run.stage_label = stage_label.to_string();
            if run.started_at_ms.is_none() && next_state != FriendCollabRunState::Queued {
                run.started_at_ms = Some(now);
            }
            if let Some(ec) = error_code {
                run.error_code = Some(ec);
            }
            if let Some(em) = error_message {
                run.error_message = Some(redact_secrets_in_text(&em).0);
            }
            if let Some(rt) = retryable {
                run.retryable = rt;
            }
            if let Some(ra) = recovery_action {
                run.recovery_action = Some(ra);
            }
            if let Some(url) = native_web_url {
                run.native_web_url = Some(url);
            }
            if let Some(ca) = context_audit {
                run.context_audit = Some(ca);
            }
            if next_state.is_terminal() {
                run.completed_at_ms = Some(now);
            }
            run.updated_at_ms = now;
        }
        let updated = inner.event_log.collab_runs[idx].clone();
        let ev = Self::append_collab_run_event_locked(&mut inner, &updated, device_id, now);
        if let Err(e) = self.persist_event_log(&inner) {
            // An ended run stays ended: its executor is gone, and the next save records it.
            if !next_state.is_terminal() {
                undo.restore(&mut inner);
            }
            return Err(e);
        }
        self.broadcast_event_locked(&inner, &ev);
        Ok(Some(updated))
    }

    fn append_internal_backing_bot_message_locked(
        inner: &mut HubInner,
        tenant_id: &str,
        backing_conversation_id: &str,
        bot_author: &InternalBotAuthor,
        text: &str,
        reply_to_message_id: Option<String>,
        metadata: Value,
        now: i64,
    ) -> (String, u64) {
        let conv_seq = {
            let conv = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == tenant_id && c.conversation_id == backing_conversation_id)
                .unwrap();
            conv.latest_seq += 1;
            conv.updated_at_ms = now;
            conv.latest_seq
        };
        let msg_id = format!("msg_{}", generate_uuid_v7(now));
        let slot_id = format!("slot_{}", generate_uuid_v7(now));
        let event_id = format!("evt_{}", generate_uuid_v7(now));
        inner.content_slots.slots.insert(slot_id.clone(), text.to_string());
        let bot_device_id = format!(
            "hub-bot:{}:{}",
            bot_author.author_route.provider_id, bot_author.author_route.bot_id
        );
        let rec = HubMessageRecord {
            tenant_id: tenant_id.to_string(),
            message_id: msg_id.clone(),
            conversation_id: backing_conversation_id.to_string(),
            seq: conv_seq,
            thread_id: None,
            parent_message_id: None,
            reply_to_message_id,
            author_id: bot_author.author_id.clone(),
            author_kind: "bot".to_string(),
            author_display_name: Some(bot_author.author_display_name.clone()),
            author_route: Some(bot_author.author_route.clone()),
            author_device_id: bot_device_id.clone(),
            current_content_slot_id: slot_id.clone(),
            version: 1,
            status: "active".to_string(),
            visibility: MessageVisibility::All,
            metadata: Some(metadata),
            created_at_ms: now,
            updated_at_ms: now,
            deleted_at_ms: None,
            deleted_by: None,
            revisions: vec![MessageRevisionMeta {
                version: 1,
                content_slot_id: slot_id,
                edited_by: bot_author.author_id.clone(),
                edited_at_ms: now,
                device_id: bot_device_id,
            }],
            audit: MessageAuditMeta {
                created_event_id: event_id.clone(),
                created_by: bot_author.author_id.clone(),
                created_device_id: "hub-collab-engine".to_string(),
                idempotency_key: None,
                last_event_id: event_id,
                content_sha256: sha256_hex(text),
                deleted_audit_reason: None,
            },
            external_ref: None,
            attachments: Vec::new(),
            references: Vec::new(),
            consult_intent: None,
        };
        let key = conv_composite_key(tenant_id, backing_conversation_id);
        inner
            .event_log
            .messages_by_conversation
            .entry(key)
            .or_default()
            .push(rec);
        (msg_id, conv_seq)
    }

    /// Re-verifies live authorization, writes the `friend_collab_request` message using real Bot A
    /// four-tuple (`authorKind: "bot"`), and persists `Dispatching` BEFORE any upstream HTTP call.
    /// If persistence fails, returns `Err` and zero upstream request is made.
    pub fn commit_collab_run_dispatch(
        &self,
        ctx: &RequestContext,
        run_id: &str,
        outbound_text: &str,
    ) -> HubResult<Option<(FriendCollabRun, String, u64)>> {
        self.commit_collab_run_dispatch_with_channel(ctx, run_id, outbound_text, false)
    }

    pub fn commit_collab_run_dispatch_with_channel(
        &self,
        ctx: &RequestContext,
        run_id: &str,
        outbound_text: &str,
        via_grok_routine_webhook: bool,
    ) -> HubResult<Option<(FriendCollabRun, String, u64)>> {
        self.commit_run_dispatch(ctx, run_id, outbound_text, via_grok_routine_webhook, None)
    }

    /// `lease` is set when a desktop node takes the run; dispatch and lease are one save.
    fn commit_run_dispatch(
        &self,
        ctx: &RequestContext,
        run_id: &str,
        outbound_text: &str,
        via_grok_routine_webhook: bool,
        lease: Option<relay::RunLease>,
    ) -> HubResult<Option<(FriendCollabRun, String, u64)>> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        if let Some(l) = &lease {
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, l.device_id, true)?;
        }

        let idx = inner
            .event_log
            .collab_runs
            .iter()
            .position(|r| r.tenant_id == ctx.tenant_id && r.run_id == run_id)
            .ok_or_else(|| HubError::not_found(format!("Collab run not found: {}", run_id)))?;
        let run_snap = inner.event_log.collab_runs[idx].clone();
        if run_snap.state.is_terminal() {
            return Ok(None);
        }
        let thread_snap = inner
            .event_log
            .collab_threads
            .iter()
            .find(|t| {
                t.tenant_id == ctx.tenant_id && t.collab_thread_id == run_snap.collab_thread_id
            })
            .ok_or_else(|| HubError::not_found("Collab thread not found"))?
            .clone();

        // Live pre-dispatch re-verification
        let perm_ok = Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)
            .and_then(|_| {
                Self::require_active_participant(
                    &inner,
                    &ctx.tenant_id,
                    &run_snap.source_conversation_id,
                    &ctx.actor_id,
                    &ctx.account_id,
                )
            })
            .and_then(|_| {
                self.evaluate_collab_permission_with_channel_locked(
                    &inner,
                    ctx,
                    &run_snap.caller_route,
                    &run_snap.target_route,
                    Some(&run_snap.caller_display_name),
                    via_grok_routine_webhook,
                )
            });

        let valid_boundary = perm_ok
            .as_ref()
            .is_ok_and(|p| p.permission_boundary_hash == thread_snap.permission_boundary_hash)
            && thread_snap.status == FriendCollabThreadStatus::Active
            && self.consult_may_send_locked(
                &inner,
                ctx,
                &run_snap.source_conversation_id,
                &run_snap.idempotency_key,
                consult::Outgoing {
                    target_route_key: &run_snap.target_route_key,
                    question: &run_snap.core_question,
                    // The files that were really read for this send, not the ones that were asked for.
                    attachment_ids: run_snap
                        .forwarded_attachments
                        .iter()
                        .map(|a| a.attachment_id.as_deref().unwrap_or(""))
                        .collect(),
                    extras: inner.event_log.collab_run_internals.get(run_id).map_or(1, |m| {
                        m.excerpts.len() + m.authorized_excerpt_ids.len() + m.authorized_artifact_ids.len()
                    }),
                },
            );

        if !valid_boundary {
            let run = &mut inner.event_log.collab_runs[idx];
            run.state = FriendCollabRunState::RevokedCancelled;
            run.stage_label = "权限变更已中止".to_string();
            run.retryable = false;
            run.error_code = Some("COLLAB_PERMISSION_REVOKED".to_string());
            run.error_message = Some(
                "Collaboration aborted before dispatch: permission boundary revoked or changed"
                    .to_string(),
            );
            run.recovery_action = Some("reauthorize_connector".to_string());
            run.completed_at_ms = Some(now);
            run.updated_at_ms = now;
            let updated = run.clone();
            let ev = Self::append_collab_run_event_locked(&mut inner, &updated, &ctx.device_id, now);
            if self.persist_event_log(&inner).is_ok() {
                self.broadcast_event_locked(&inner, &ev);
            }
            return Ok(None);
        }

        if !run_snap.state.can_transition_to(FriendCollabRunState::Dispatching) {
            return Err(HubError::conflict(
                "INVALID_STATE_TRANSITION",
                format!(
                    "Cannot transition {} -> dispatching",
                    run_snap.state.as_str()
                ),
            ));
        }

        let bot_a = InternalBotAuthor {
            author_id: run_snap.caller_route_key.clone(),
            author_display_name: run_snap.caller_display_name.clone(),
            author_route: run_snap.caller_route.clone(),
        };
        let req_meta = json!({
            "kind": "friend_collab_request",
            "runId": run_snap.run_id,
            "collabThreadId": run_snap.collab_thread_id,
            "collabScopeKey": run_snap.collab_scope_key,
            "topicKey": run_snap.topic_key,
            "turnIndex": run_snap.turn_index,
            "sourceConversationId": run_snap.source_conversation_id,
            "sourceMessageId": run_snap.source_message_id,
            "initiatedByActorId": run_snap.initiated_by_actor_id
        });
        let mut undo = relay::RelayUndo::begin(&inner);
        undo.run(&inner, idx);
        undo.conversation(&inner, &ctx.tenant_id, &thread_snap.backing_conversation_id);
        let (out_msg_id, out_seq) = Self::append_internal_backing_bot_message_locked(
            &mut inner,
            &ctx.tenant_id,
            &thread_snap.backing_conversation_id,
            &bot_a,
            outbound_text,
            None,
            req_meta,
            now,
        );

        {
            let run = &mut inner.event_log.collab_runs[idx];
            run.state = FriendCollabRunState::Dispatching;
            run.stage_label = format!("正在发送至 {}", run.target_display_name);
            if run.started_at_ms.is_none() {
                run.started_at_ms = Some(now);
            }
            run.outbound_message_id = Some(out_msg_id.clone());
            run.updated_at_ms = now;
        }
        if let Some(l) = lease {
            if let Some(meta) = inner.event_log.collab_run_internals.get_mut(run_id) {
                meta.relay_node_id = Some(l.node_id.to_owned());
                meta.relay_device_id = Some(l.device_id.to_owned());
                meta.lease_binding = Some(l.binding);
            }
        }
        let updated = inner.event_log.collab_runs[idx].clone();
        let run_ev = Self::append_collab_run_event_locked(&mut inner, &updated, &ctx.device_id, now);

        self.commit_relay_locked(&mut inner, undo, &[run_ev])?;
        Ok(Some((updated, out_msg_id, out_seq)))
    }

    /// Atomically commits a completed `FriendCollabRun`:
    /// 1. Re-verifies run is still non-terminal AND live permission boundary / device / membership
    ///    are still valid (late replies after cancel/revocation are discarded with ZERO side effects!).
    /// 2. Appends `friend_collab_reply` (Bot B four-tuple, `replyToMessageId = outboundMessageId`).
    /// 3. Updates `CollabThreadMemory` (traceable entry with `runId`, `constraints`, `decisions`).
    /// 4. Updates `thread.collab_provider_session_id` (for stateful providers).
    /// 5. Advances `botCursors["${tenantId}::${collabThreadId}::${targetRouteKey}"]` ONLY here.
    /// 6. Transitions `Synthesizing -> Completed`, refreshes dedup TTL, persists slots then event log,
    ///    and broadcasts `collab_run.updated` + `collab_thread.updated`.
    #[allow(clippy::too_many_arguments)]
    pub fn commit_collab_run_completion(
        &self,
        ctx: &RequestContext,
        run_id: &str,
        raw_reply: &str,
        outbound_msg_id: &str,
        outbound_seq: u64,
        provider_session_id: Option<String>,
        mode_used: &str,
    ) -> HubResult<Option<(FriendCollabRun, FriendCollabThread, String)>> {
        self.commit_collab_run_completion_with_artifacts(
            ctx,
            run_id,
            raw_reply,
            outbound_msg_id,
            outbound_seq,
            provider_session_id,
            mode_used,
            Vec::new(),
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn commit_collab_run_completion_with_artifacts(
        &self,
        ctx: &RequestContext,
        run_id: &str,
        raw_reply: &str,
        outbound_msg_id: &str,
        outbound_seq: u64,
        provider_session_id: Option<String>,
        mode_used: &str,
        staged_artifacts: Vec<StagedOutputArtifact>,
        media_delivery_status: Option<CollabMediaDeliveryStatus>,
        delivery_mode: Option<CollabMediaDeliveryMode>,
    ) -> HubResult<Option<(FriendCollabRun, FriendCollabThread, String)>> {
        let now = now_ms();
        let (safe_reply, extra_redacted) = redact_secrets_in_text(raw_reply.trim());
        let mut inner = self.inner.write().unwrap();

        let idx = inner
            .event_log
            .collab_runs
            .iter()
            .position(|r| r.tenant_id == ctx.tenant_id && r.run_id == run_id)
            .ok_or_else(|| {
                self.shred_staged_output_artifacts(&staged_artifacts);
                HubError::not_found(format!("Collab run not found: {}", run_id))
            })?;
        let run_snap = inner.event_log.collab_runs[idx].clone();
        if run_snap.state.is_terminal() {
            // Late reply arrived after cancel or revocation -> shred any uncommitted artifacts & drop!
            self.shred_staged_output_artifacts(&staged_artifacts);
            return Ok(None);
        }

        if let Some(meta) = inner
            .event_log
            .collab_run_internals
            .get(run_id)
            .filter(|m| m.lease_binding.is_some())
        {
            if meta.cancel_requested
                || inner.event_log.bot_cursors.values().any(|cursor| {
                    cursor.conversation_id != run_snap.collab_thread_id
                        && cursor.bot_id == run_snap.target_route_key
                        && cursor.provider_session_id == provider_session_id
                })
                || inner.event_log.collab_threads.iter().any(|t| {
                    t.tenant_id == ctx.tenant_id
                        && t.collab_thread_id != run_snap.collab_thread_id
                        && t.collab_provider_session_id.is_some()
                        && t.collab_provider_session_id == provider_session_id
                })
            {
                self.shred_staged_output_artifacts(&staged_artifacts);
                return Err(HubError::conflict(
                    "NODE_LEASE_MISMATCH",
                    "Cancelled or session already bound",
                ));
            }
        }
        let thread_idx = inner
            .event_log
            .collab_threads
            .iter()
            .position(|t| {
                t.tenant_id == ctx.tenant_id && t.collab_thread_id == run_snap.collab_thread_id
            })
            .ok_or_else(|| {
                self.shred_staged_output_artifacts(&staged_artifacts);
                HubError::not_found("Collab thread not found")
            })?;
        let thread_snap = inner.event_log.collab_threads[thread_idx].clone();

        // Pre-commit live permission re-check
        let is_grok_routine_run = inner
            .event_log
            .collab_run_internals
            .get(run_id)
            .is_some_and(|m| m.grok_routine_request_id.is_some());
        let perm_ok = Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)
            .and_then(|_| {
                Self::require_active_participant(
                    &inner,
                    &ctx.tenant_id,
                    &run_snap.source_conversation_id,
                    &ctx.actor_id,
                    &ctx.account_id,
                )
            })
            .and_then(|_| {
                self.evaluate_collab_permission_with_channel_locked(
                    &inner,
                    ctx,
                    &run_snap.caller_route,
                    &run_snap.target_route,
                    Some(&run_snap.caller_display_name),
                    is_grok_routine_run,
                )
            });

        let relay_valid = inner.event_log.collab_run_internals.get(run_id).is_none_or(|m| {
            let Some(device) = m.relay_device_id.as_deref() else { return true };
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, device, true).is_ok()
                && inner.event_log.execution_nodes.iter().any(|n| {
                    n.tenant_id == ctx.tenant_id
                        && n.device_id == device
                        && Some(&n.node_id) == m.relay_node_id.as_ref()
                        && n.account_id == run_snap.target_route.account_id
                        && n.status == "online"
                        && n.exposed_bot_keys.contains(&run_snap.target_route_key)
                })
        });
        // Verify source attachments were not shredded/deleted in-flight before commit
        let source_atts_still_valid = inner
            .event_log
            .collab_run_internals
            .get(run_id)
            .is_none_or(|m| {
                m.authorized_attachment_ids.iter().all(|att_id| {
                    inner.event_log.attachments.iter().any(|a| {
                        a.tenant_id == ctx.tenant_id
                            && a.conversation_id == run_snap.source_conversation_id
                            && a.attachment_id == *att_id
                            && a.status.as_deref() != Some("shredded")
                    })
                })
            });
        let valid_boundary = relay_valid
            && source_atts_still_valid
            && perm_ok
                .as_ref()
                .is_ok_and(|p| p.permission_boundary_hash == thread_snap.permission_boundary_hash)
            && thread_snap.status == FriendCollabThreadStatus::Active;

        if !valid_boundary {
            self.shred_staged_output_artifacts(&staged_artifacts);
            let run = &mut inner.event_log.collab_runs[idx];
            if !source_atts_still_valid {
                run.state = FriendCollabRunState::Failed;
                run.stage_label = "源附件已删除".to_string();
                run.retryable = false;
                run.error_code = Some("ATTACHMENT_SHREDDED".to_string());
                run.error_message = Some(
                    "Collaboration aborted before commit: source attachment was deleted/shredded"
                        .to_string(),
                );
                run.media_delivery_status = Some(CollabMediaDeliveryStatus::SourceDeleted);
            } else {
                run.state = FriendCollabRunState::RevokedCancelled;
                run.stage_label = "权限变更已中止".to_string();
                run.retryable = false;
                run.error_code = Some("COLLAB_PERMISSION_REVOKED".to_string());
                run.error_message = Some(
                    "Late collaboration reply discarded: permission boundary revoked before commit"
                        .to_string(),
                );
                run.media_delivery_status = Some(CollabMediaDeliveryStatus::Denied);
                run.recovery_action = Some("reauthorize_connector".to_string());
            }
            run.completed_at_ms = Some(now);
            run.updated_at_ms = now;
            let updated = run.clone();
            let ev = Self::append_collab_run_event_locked(&mut inner, &updated, &ctx.device_id, now);
            if self.persist_event_log(&inner).is_ok() {
                self.broadcast_event_locked(&inner, &ev);
            }
            drop(inner);
            self.invalidate_relay_grants_for_run(&ctx.tenant_id, run_id);
            return Ok(None);
        }

        // Write `friend_collab_reply` as real Bot B four-tuple
        let bot_b = InternalBotAuthor {
            author_id: run_snap.target_route_key.clone(),
            author_display_name: run_snap.target_display_name.clone(),
            author_route: run_snap.target_route.clone(),
        };
        let reply_meta = json!({
            "kind": "friend_collab_reply",
            "runId": run_snap.run_id,
            "collabThreadId": run_snap.collab_thread_id,
            "topicKey": run_snap.topic_key,
            "turnIndex": run_snap.turn_index,
            "sourceConversationId": run_snap.source_conversation_id,
            "sourceMessageId": run_snap.source_message_id,
            "replyToRunRequestMessageId": outbound_msg_id
        });
        let (in_msg_id, in_seq) = Self::append_internal_backing_bot_message_locked(
            &mut inner,
            &ctx.tenant_id,
            &thread_snap.backing_conversation_id,
            &bot_b,
            &safe_reply,
            Some(outbound_msg_id.to_string()),
            reply_meta,
            now,
        );

        // Update CollabThreadMemory (`tenantId::collabThreadId`)
        let mem_key = format!("{}::{}", ctx.tenant_id, run_snap.collab_thread_id);
        let next_mem_ver = inner
            .event_log
            .collab_thread_memories
            .get(&mem_key)
            .map(|m| m.version + 1)
            .unwrap_or(1);
        let entry = build_collab_memory_entry(
            &run_snap.collab_thread_id,
            &run_snap.run_id,
            run_snap.turn_index,
            &run_snap.core_question,
            &safe_reply,
            Some(outbound_msg_id),
            Some(&in_msg_id),
            [outbound_seq, in_seq],
            next_mem_ver,
            now,
        );
        // Commit validated output artifacts atomically to `event_log.attachments` & `CollabThreadMemory`
        let mut committed_artifact_summaries: Vec<CollabMediaRefSummary> =
            Vec::with_capacity(staged_artifacts.len());
        let mut committed_artifact_ids: Vec<String> = Vec::with_capacity(staged_artifacts.len());
        let mut new_mem_art_refs: Vec<CollabThreadMemoryArtifactRef> =
            Vec::with_capacity(staged_artifacts.len());
        for staged in staged_artifacts {
            let art_ref_id = staged
                .summary
                .artifact_id
                .clone()
                .unwrap_or_else(|| staged.record.attachment_id.clone());
            committed_artifact_ids.push(art_ref_id.clone());
            inner.event_log.attachments.push(staged.record);
            new_mem_art_refs.push(CollabThreadMemoryArtifactRef {
                ref_value: art_ref_id,
                kind: staged.summary.mime_type.clone(),
                run_id: run_snap.run_id.clone(),
                message_id: in_msg_id.clone(),
                seq: in_seq,
            });
            committed_artifact_summaries.push(staged.summary);
        }
        let mem = inner
            .event_log
            .collab_thread_memories
            .entry(mem_key)
            .or_insert_with(|| CollabThreadMemory {
                version: 0,
                collab_thread_id: run_snap.collab_thread_id.clone(),
                collab_scope_key: run_snap.collab_scope_key.clone(),
                covered_turn_count: 0,
                covered_seq: 0,
                entries: Vec::new(),
                artifact_refs: Vec::new(),
                updated_at_ms: now,
            });
        mem.artifact_refs.extend(new_mem_art_refs);
        mem.version = next_mem_ver;
        mem.covered_turn_count += 1;
        mem.covered_seq = in_seq;
        mem.entries.push(entry);
        mem.updated_at_ms = now;

        // Update FriendCollabThread metadata + stateful session binding
        let next_session_id = provider_session_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        {
            let thread = &mut inner.event_log.collab_threads[thread_idx];
            thread.memory_version = next_mem_ver;
            thread.last_run_id = Some(run_snap.run_id.clone());
            if let Some(ref sid) = next_session_id {
                thread.collab_provider_session_id = Some(sid.clone());
            }
            thread.updated_at_ms = now;
        }
        let updated_thread = inner.event_log.collab_threads[thread_idx].clone();

        // Advance per-thread bot cursor ONLY on verified completion (`tenantId::collabThreadId::targetRouteKey`)
        let cursor_key = format!(
            "{}::{}::{}",
            ctx.tenant_id, run_snap.collab_thread_id, run_snap.target_route_key
        );
        let existing_gen = inner
            .event_log
            .bot_cursors
            .get(&cursor_key)
            .map(|c| c.provider_session_generation)
            .unwrap_or(1);
        let session_mode = if mode_used == "stateful_collab_delta" || next_session_id.is_some() {
            "stateful"
        } else {
            "stateless"
        };
        inner.event_log.bot_cursors.insert(
            cursor_key,
            BotConversationCursor {
                conversation_id: run_snap.collab_thread_id.clone(),
                bot_id: run_snap.target_route_key.clone(),
                last_processed_seq: in_seq,
                last_processed_message_id: Some(in_msg_id.clone()),
                thread_cursors: None,
                provider_session_id: updated_thread.collab_provider_session_id.clone(),
                session_kind: None,
                provider_session_scope: None,
                provider_session_generation: existing_gen,
                session_mode: session_mode.to_string(),
                brief_version_seen: None,
                last_compiled_at_ms: Some(now),
                delivered_versions: None,
                delivered_memory_ids: None,
            },
        );

        // Transition run to Completed
        let summary: String = safe_reply.chars().take(400).collect();
        let output_art_count = committed_artifact_summaries.len();
        {
            let run = &mut inner.event_log.collab_runs[idx];
            run.state = FriendCollabRunState::Completed;
            run.stage_label = "已完成".to_string();
            run.retryable = false;
            run.reply_summary = Some(summary);
            run.inbound_message_id = Some(in_msg_id.clone());
            if let Some(dm) = delivery_mode {
                for fwd in &mut run.forwarded_attachments {
                    fwd.delivery_mode = Some(dm);
                }
            }
            if let Some(mds) = media_delivery_status {
                run.media_delivery_status = Some(mds);
            } else if run.forwarded_attachments.is_empty() {
                run.media_delivery_status = Some(CollabMediaDeliveryStatus::None);
            } else {
                run.media_delivery_status = Some(CollabMediaDeliveryStatus::Forwarded);
            }
            if output_art_count > 0 {
                run.output_artifact_count = Some(output_art_count);
                run.output_artifacts = committed_artifact_summaries.clone();
            }
            if let Some(ref mut audit) = run.context_audit {
                audit.redacted_secret_count += extra_redacted;
                if !run.forwarded_attachments.is_empty() {
                    audit.forwarded_attachment_ids = run
                        .forwarded_attachments
                        .iter()
                        .filter_map(|a| a.attachment_id.clone())
                        .collect();
                    audit.forwarded_attachment_count = Some(run.forwarded_attachments.len());
                    audit.forwarded_attachment_bytes =
                        Some(run.forwarded_attachments.iter().map(|a| a.size_bytes).sum());
                    audit.zero_copy_blob_reused = Some(true);
                }
                if output_art_count > 0 {
                    audit.output_artifact_ids = committed_artifact_ids.clone();
                    audit.output_artifact_count = Some(output_art_count);
                }
            }
            run.completed_at_ms = Some(now);
            run.updated_at_ms = now;
        }
        for art_id in &committed_artifact_ids {
            Self::push_audit(
                &mut inner,
                "artifact.created",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(&run_snap.source_conversation_id),
                Some("artifact"),
                Some(art_id),
                Some("OK"),
            );
        }
        if let Some(dedup_entry) = inner
            .event_log
            .collab_dedup_ledger
            .get_mut(&run_snap.dedup_key)
        {
            dedup_entry.expires_at_ms = now + COLLAB_DEDUP_TTL_MS;
        }
        let updated_run = inner.event_log.collab_runs[idx].clone();
        let thread_ev = Self::append_collab_thread_event_locked(
            &mut inner,
            &updated_thread,
            &ctx.actor_id,
            &ctx.device_id,
            now,
        );
        let run_ev =
            Self::append_collab_run_event_locked(&mut inner, &updated_run, &ctx.device_id, now);

        // Persist content slots FIRST, then event log (including completed collab_run.updated &
        // collab_thread.updated), and broadcast WS ONLY AFTER durable persistence succeeds!
        self.persist_content_slots(&inner)?;
        self.persist_event_log(&inner)?;
        self.broadcast_event_locked(&inner, &thread_ev);
        self.broadcast_event_locked(&inner, &run_ev);
        drop(inner);
        self.invalidate_relay_grants_for_run(&ctx.tenant_id, run_id);
        Ok(Some((updated_run, updated_thread, in_msg_id)))
    }

    // -----------------------------------------------------------------------
    // RHEA-698: Capabilities, Group Relay Caps, Hermes Scoped Session,
    // Prompt Templates Sync, and Whitelisted Conversation Export
    // -----------------------------------------------------------------------

    pub fn set_ws_session_capabilities(&self, ws_id: &str, caps: &[String]) {
        let mut inner = self.inner.write().unwrap();
        if let Some(sess) = inner.ws_sessions.get_mut(ws_id) {
            sess.client_capabilities = caps.iter().cloned().collect();
        }
    }

    /// Configures room-level relay loop-prevention policy on an existing group conversation.
    /// Enforces active device, active participant, and owner/admin role checks.
    #[allow(clippy::too_many_arguments)]
    pub fn configure_group_relay_policy(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        coordinator_id_opt: Option<Option<&str>>,
        max_relay_hops_opt: Option<i64>,
        max_revisits_opt: Option<i64>,
        allow_relay_return_opt: Option<bool>,
    ) -> HubResult<(HubConversation, u64)> {
        let valid_hops = crate::relay_caps::validate_max_relay_hops(max_relay_hops_opt)?;
        let valid_revisits =
            crate::relay_caps::validate_max_revisits_per_member(max_revisits_opt)?;

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let (conv_owner_account, validated_coord) = {
            let (conv, caller) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            if conv.kind != "group" {
                return Err(HubError::invalid_input(
                    "Relay loop-prevention caps apply only to group conversations",
                ));
            }
            if caller.role != "owner" && caller.role != "admin" {
                return Err(HubError::forbidden(
                    "Only group owner or admin may configure relay loop-prevention caps or coordinator",
                ));
            }
            if caller.muted == Some(true) {
                return Err(HubError::forbidden(
                    "Muted participants cannot modify group relay caps",
                ));
            }
            let coord = match coordinator_id_opt {
                None => None,
                Some(None) => Some(None),
                Some(Some(raw)) => Some(crate::relay_caps::validate_coordinator_member(
                    &conv.participants,
                    Some(raw),
                )?),
            };
            (conv.account_id.clone(), coord)
        };

        let mut ev_payload = serde_json::Map::new();
        ev_payload.insert("conversationId".into(), json!(conversation_id));

        let updated_conv = {
            let conv = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .ok_or_else(|| HubError::not_found("Conversation not found"))?;
            if let Some(coord_val) = validated_coord {
                conv.coordinator_id = coord_val;
            }
            if let Some(h) = valid_hops {
                conv.max_relay_hops = Some(h);
            }
            if let Some(r) = valid_revisits {
                conv.max_revisits_per_member = Some(r);
            }
            if let Some(allow_ret) = allow_relay_return_opt {
                conv.allow_relay_return = Some(allow_ret);
            }
            conv.updated_at_ms = now;
            if let Some(ref c) = conv.coordinator_id {
                ev_payload.insert("coordinatorId".into(), json!(c));
            }
            if let Some(h) = conv.max_relay_hops {
                ev_payload.insert("maxRelayHops".into(), json!(h));
            }
            if let Some(r) = conv.max_revisits_per_member {
                ev_payload.insert("maxRevisitsPerMember".into(), json!(r));
            }
            if let Some(a) = conv.allow_relay_return {
                ev_payload.insert("allowRelayReturn".into(), json!(a));
            }
            conv.clone()
        };

        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &conv_owner_account,
            "conversation_participants",
            Some(conversation_id),
            "conversation",
            "conversation.updated",
            &format!("conv:{}", conversation_id),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            ev_payload,
            None,
        );
        if let Some(conv) = inner
            .event_log
            .conversations
            .iter_mut()
            .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
        {
            conv.config_version = cfg_seq;
        }
        let mut out_conv = updated_conv;
        out_conv.config_version = cfg_seq;
        self.persist_event_log(&inner)?;
        Ok((out_conv, cfg_seq))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn reserve_group_relay_turn(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        request_id: &str,
        target_bot_route_key: &str,
        trigger_message_id: Option<&str>,
        reply_to_message_id: Option<&str>,
        relay_meta: Option<&crate::relay_caps::RelayRunMetaInput>,
    ) -> HubResult<crate::relay_caps::RelayReservationOutcome> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let conv = {
            let (c, _) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            c.clone()
        };
        if conv.kind != "group" || conv.group_mode.as_deref().unwrap_or("auto") != "auto" {
            return Ok(crate::relay_caps::RelayReservationOutcome::NotApplicable);
        }

        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let trigger_author_kind: Option<String> = trigger_message_id.and_then(|mid| {
            inner
                .event_log
                .messages_by_conversation
                .get(&key)
                .and_then(|list| {
                    list.iter()
                        .find(|m| m.message_id == mid && m.status == "active")
                        .map(|m| m.author_kind.clone())
                })
        });

        let state = inner
            .event_log
            .room_relay_states
            .entry(key.clone())
            .or_default();
        if state.chain_id.is_empty() {
            state.chain_id = format!("rchain_{}", generate_uuid_v7(now));
        }

        let outcome = crate::relay_caps::reserve_relay_turn_locked(
            &conv,
            state,
            request_id,
            target_bot_route_key,
            trigger_message_id,
            trigger_author_kind.as_deref(),
            reply_to_message_id,
            relay_meta,
            now,
        )?;

        if let crate::relay_caps::RelayReservationOutcome::Paused {
            ref pause,
            newly_paused,
        } = outcome
        {
            if newly_paused {
                let seq = {
                    let c = inner
                        .event_log
                        .conversations
                        .iter_mut()
                        .find(|c| {
                            c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id
                        })
                        .ok_or_else(|| HubError::not_found("Conversation not found"))?;
                    c.latest_seq += 1;
                    c.updated_at_ms = now;
                    c.latest_seq
                };
                let mut payload = serde_json::Map::new();
                payload.insert("conversationId".into(), json!(conversation_id));
                payload.insert("reason".into(), json!(pause.reason));
                if let Some(lim) = pause.limit {
                    payload.insert("limit".into(), json!(lim));
                }
                payload.insert("hops".into(), json!(pause.hops));
                payload.insert("memberTurns".into(), json!(pause.member_turns));
                payload.insert("blockedBotIds".into(), json!(pause.blocked_bot_ids));
                if let Some(ref spk) = pause.speaker_bot_id {
                    payload.insert("speakerBotId".into(), json!(spk));
                }
                if let Some(ref inv) = pause.invoked_by_bot_id {
                    payload.insert("invokedByBotId".into(), json!(inv));
                }
                payload.insert("pausedAtMs".into(), json!(pause.paused_at_ms));

                let ev = Self::append_event_locked(
                    &mut inner,
                    &ctx.tenant_id,
                    conversation_id,
                    seq,
                    "conversation.relay_paused",
                    &ctx.actor_id,
                    &ctx.device_id,
                    now,
                    None,
                    MessageVisibility::All,
                    None,
                    payload,
                );
                Self::push_audit(
                    &mut inner,
                    "conversation.relay_paused",
                    "deny",
                    Some(&ctx.tenant_id),
                    Some(&ctx.actor_id),
                    Some(&ctx.device_id),
                    Some(conversation_id),
                    Some("conversation"),
                    Some(conversation_id),
                    Some("RELAY_PAUSED"),
                );
                self.persist_event_log(&inner)?;
                let _ = self.persist_security_state(&mut inner);
                self.broadcast_event_locked(&inner, &ev);
            }
        }

        Ok(outcome)
    }

    pub fn complete_group_relay_turn(
        &self,
        tenant_id: &str,
        conversation_id: &str,
        request_id: &str,
        message_id: &str,
        reply_text: &str,
    ) -> HubResult<()> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        let key = conv_composite_key(tenant_id, conversation_id);
        if let Some(state) = inner.event_log.room_relay_states.get_mut(&key) {
            crate::relay_caps::complete_relay_turn_locked(
                state,
                request_id,
                message_id,
                reply_text,
                now,
            );
            self.persist_event_log(&inner)?;
        }
        Ok(())
    }

    pub fn release_group_relay_reservation(
        &self,
        tenant_id: &str,
        conversation_id: &str,
        request_id: &str,
    ) {
        if let Ok(mut inner) = self.inner.write() {
            let key = conv_composite_key(tenant_id, conversation_id);
            let mut changed = false;
            if let Some(state) = inner.event_log.room_relay_states.get_mut(&key) {
                if state.in_flight.contains_key(request_id) {
                    crate::relay_caps::release_relay_reservation_locked(state, request_id);
                    changed = true;
                }
            }
            if changed {
                let _ = self.persist_event_log(&inner);
            }
        }
    }

    /// Resets a group conversation's autonomous relay counters & paused flag after explicit
    /// authorized human action (`POST /api/hub/v1/conversations/{id}/relay/continue`).
    pub fn continue_conversation_relay(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
    ) -> HubResult<crate::relay_caps::RoomRelayPublicView> {
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let (conv_clone, caller_role, caller_muted) = {
            let (c, caller) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            (c.clone(), caller.role.clone(), caller.muted)
        };
        if conv_clone.kind != "group" {
            return Err(HubError::invalid_input(
                "Relay continuation applies only to group conversations",
            ));
        }
        if caller_role == "observer" || caller_muted == Some(true) {
            return Err(HubError::forbidden(
                "Observer or muted participants cannot resume autonomous group relay",
            ));
        }

        let key = conv_composite_key(&ctx.tenant_id, conversation_id);
        let new_chain_id = format!("rchain_{}", generate_uuid_v7(now));
        let public_view = {
            let state = inner
                .event_log
                .room_relay_states
                .entry(key)
                .or_default();
            state.reset_for_new_chain(new_chain_id.clone(), None);
            state.public_view(&conv_clone)
        };

        let seq = {
            let c = inner
                .event_log
                .conversations
                .iter_mut()
                .find(|c| c.tenant_id == ctx.tenant_id && c.conversation_id == conversation_id)
                .ok_or_else(|| HubError::not_found("Conversation not found"))?;
            c.latest_seq += 1;
            c.updated_at_ms = now;
            c.latest_seq
        };
        let mut payload = serde_json::Map::new();
        payload.insert("conversationId".into(), json!(conversation_id));
        payload.insert("chainId".into(), json!(new_chain_id));
        payload.insert("hops".into(), json!(0));
        payload.insert("resumedAtMs".into(), json!(now));

        let ev = Self::append_event_locked(
            &mut inner,
            &ctx.tenant_id,
            conversation_id,
            seq,
            "conversation.relay_resumed",
            &ctx.actor_id,
            &ctx.device_id,
            now,
            None,
            MessageVisibility::All,
            None,
            payload,
        );
        Self::push_audit(
            &mut inner,
            "conversation.relay_resumed",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            Some(conversation_id),
            Some("conversation"),
            Some(conversation_id),
            Some("OK"),
        );
        self.persist_event_log(&inner)?;
        let _ = self.persist_security_state(&mut inner);
        self.broadcast_event_locked(&inner, &ev);

        Ok(public_view)
    }

    pub fn compute_hermes_session_scope(
        tenant_id: &str,
        account_id: &str,
        conversation_id: &str,
        connector_id: &str,
        bot_route_key: &str,
    ) -> String {
        sha256_hex(&format!(
            "hermes-session-v1|{}|{}|{}|{}|{}",
            tenant_id, account_id, conversation_id, connector_id, bot_route_key
        ))
    }

    /// Reads a persisted `provider_session_id` ONLY if it is bound to the exact current
    /// authorization scope `(tenant_id, account_id, conversation_id, connector_id, bot_route_key)`.
    pub fn get_scoped_provider_session_id(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        connector_id: &str,
        bot_route_key: &str,
    ) -> HubResult<Option<String>> {
        let expected_scope = Self::compute_hermes_session_scope(
            &ctx.tenant_id,
            &ctx.account_id,
            conversation_id,
            connector_id,
            bot_route_key,
        );
        let Some(cursor) = self.get_bot_cursor(ctx, conversation_id, bot_route_key)? else {
            return Ok(None);
        };
        if cursor.provider_session_scope.as_deref() != Some(expected_scope.as_str()) {
            return Ok(None);
        }
        Ok(cursor
            .provider_session_id
            .as_deref()
            .and_then(crate::connectors::validate_provider_session_id))
    }

    /// Immediately persists a validated `provider_session_id` bound to its real authorization
    /// scope (e.g., on Hermes `accepted` frame or header), WITHOUT advancing `last_processed_seq`.
    /// Never logs the raw session ID.
    pub fn persist_provider_session_id_early(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        connector_id: &str,
        bot_route_key: &str,
        session_id: &str,
    ) -> HubResult<bool> {
        let Some(clean_sid) = crate::connectors::validate_provider_session_id(session_id) else {
            return Ok(false);
        };
        // Re-verify active device, active conversation membership, and active connector authorization.
        self.verify_run_writeback_authorized(ctx, conversation_id, connector_id)?;
        let expected_scope = Self::compute_hermes_session_scope(
            &ctx.tenant_id,
            &ctx.account_id,
            conversation_id,
            connector_id,
            bot_route_key,
        );

        let mut inner = self.inner.write().unwrap();
        let composite = format!("{}::{}::{}", ctx.tenant_id, conversation_id, bot_route_key);
        let entry = inner
            .event_log
            .bot_cursors
            .entry(composite)
            .or_insert_with(|| BotConversationCursor {
                conversation_id: conversation_id.to_string(),
                bot_id: bot_route_key.to_string(),
                last_processed_seq: 0,
                last_processed_message_id: None,
                thread_cursors: None,
                provider_session_id: None,
                session_kind: None,
                provider_session_scope: None,
                provider_session_generation: 1,
                session_mode: "stateful".to_string(),
                brief_version_seen: None,
                last_compiled_at_ms: None,
                delivered_versions: Some(HashMap::new()),
                delivered_memory_ids: None,
            });
        if entry.provider_session_id.as_deref() == Some(clean_sid.as_str())
            && entry.provider_session_scope.as_deref() == Some(expected_scope.as_str())
        {
            return Ok(false);
        }
        entry.provider_session_id = Some(clean_sid);
        entry.provider_session_scope = Some(expected_scope);
        entry.session_mode = "stateful".to_string();
        self.persist_event_log(&inner)?;
        Ok(true)
    }

    // -----------------------------------------------------------------------
    // Prompt Template Library CRUD + AES-256-GCM + `configSeq` Sync
    // -----------------------------------------------------------------------

    fn prompt_seed_key(tenant_id: &str, account_id: &str) -> String {
        format!("{}::{}", tenant_id, account_id)
    }

    pub fn list_prompt_templates(
        &self,
        ctx: &RequestContext,
    ) -> HubResult<(Vec<crate::prompt_templates::HubPromptTemplateView>, bool, u64)> {
        let inner = self.inner.read().unwrap();
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
        let list: Vec<crate::prompt_templates::HubPromptTemplateView> = inner
            .event_log
            .prompt_templates
            .iter()
            .filter(|t| t.tenant_id == ctx.tenant_id && t.account_id == ctx.account_id)
            .map(crate::prompt_templates::HubPromptTemplateView::from)
            .collect();
        let seed_key = Self::prompt_seed_key(&ctx.tenant_id, &ctx.account_id);
        let seeded = inner
            .event_log
            .prompt_templates_seeded
            .get(&seed_key)
            .copied()
            .unwrap_or(!list.is_empty());
        Ok((list, seeded, inner.event_log.config_seq))
    }

    pub fn upsert_prompt_template(
        &self,
        ctx: &RequestContext,
        body: &Value,
    ) -> HubResult<(
        crate::prompt_templates::HubPromptTemplateView,
        Vec<crate::prompt_templates::HubPromptTemplateView>,
        bool,
        u64,
    )> {
        let draft = crate::prompt_templates::validate_prompt_template_draft(body)?;
        let requested_id = match body.get("id") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else if !crate::prompt_templates::is_valid_prompt_template_id(t) {
                    return Err(HubError::invalid_input("Invalid prompt template id"));
                } else {
                    Some(t.to_string())
                }
            }
            Some(_) => return Err(HubError::invalid_input("Template id must be a string")),
        };
        let pinned_opt = body.get("pinned").and_then(|v| v.as_bool());
        let built_in_opt = body.get("builtIn").and_then(|v| v.as_bool());
        let usage_count_opt = body.get("usageCount").and_then(|v| v.as_u64());

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let existing_idx = requested_id.as_deref().and_then(|rid| {
            inner
                .event_log
                .prompt_templates
                .iter()
                .position(|t| {
                    t.tenant_id == ctx.tenant_id
                        && t.account_id == ctx.account_id
                        && t.id == rid
                })
        });

        let account_count = inner
            .event_log
            .prompt_templates
            .iter()
            .filter(|t| t.tenant_id == ctx.tenant_id && t.account_id == ctx.account_id)
            .count();

        if existing_idx.is_none() {
            crate::prompt_templates::enforce_template_count_limit(account_count)?;
        }

        let target_id = requested_id.unwrap_or_else(|| format!("prompt_{}", generate_uuid_v7(now)));

        // Enforce trigger uniqueness within the caller's own `(tenant_id, account_id)` scope.
        if let Some(ref trig) = draft.trigger {
            let duplicate = inner.event_log.prompt_templates.iter().any(|t| {
                t.tenant_id == ctx.tenant_id
                    && t.account_id == ctx.account_id
                    && t.id != target_id
                    && t.trigger.as_deref() == Some(trig.as_str())
            });
            if duplicate {
                return Err(HubError::conflict(
                    "CONFLICT",
                    "This trigger is already in use.",
                ));
            }
        }

        let created;
        let saved_view = if let Some(idx) = existing_idx {
            created = false;
            let t = &mut inner.event_log.prompt_templates[idx];
            t.title = draft.title;
            t.description = draft.description;
            t.body = draft.body;
            t.trigger = draft.trigger;
            t.category = draft.category;
            if let Some(p) = pinned_opt {
                t.pinned = p;
            }
            if let Some(b) = built_in_opt {
                t.built_in = b;
            }
            if let Some(u) = usage_count_opt {
                t.usage_count = u;
            }
            t.updated_at = now;
            crate::prompt_templates::HubPromptTemplateView::from(&*t)
        } else {
            created = true;
            let rec = crate::prompt_templates::HubPromptTemplate {
                tenant_id: ctx.tenant_id.clone(),
                account_id: ctx.account_id.clone(),
                id: target_id.clone(),
                title: draft.title,
                description: draft.description,
                body: draft.body,
                trigger: draft.trigger,
                category: draft.category,
                pinned: pinned_opt.unwrap_or(false),
                usage_count: usage_count_opt.unwrap_or(0),
                built_in: built_in_opt.unwrap_or(false),
                created_at: now,
                updated_at: now,
            };
            let view = crate::prompt_templates::HubPromptTemplateView::from(&rec);
            inner.event_log.prompt_templates.push(rec);
            view
        };

        let seed_key = Self::prompt_seed_key(&ctx.tenant_id, &ctx.account_id);
        inner
            .event_log
            .prompt_templates_seeded
            .insert(seed_key, true);

        let mut payload = serde_json::Map::new();
        payload.insert("action".into(), json!(if created { "created" } else { "updated" }));
        payload.insert("templateId".into(), json!(saved_view.id));

        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &ctx.account_id,
            "account_only",
            None,
            "prompt_templates",
            "config.changed",
            &format!("prompt_templates:{}", ctx.account_id),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            payload,
            None,
        );

        Self::push_audit(
            &mut inner,
            "prompt_template.updated",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("prompt_template"),
            Some(&saved_view.id),
            Some("OK"),
        );

        let all: Vec<crate::prompt_templates::HubPromptTemplateView> = inner
            .event_log
            .prompt_templates
            .iter()
            .filter(|t| t.tenant_id == ctx.tenant_id && t.account_id == ctx.account_id)
            .map(crate::prompt_templates::HubPromptTemplateView::from)
            .collect();

        self.persist_event_log(&inner)?;
        let _ = self.persist_security_state(&mut inner);
        Ok((saved_view, all, created, cfg_seq))
    }

    pub fn update_prompt_template(
        &self,
        ctx: &RequestContext,
        template_id: &str,
        body: &Value,
    ) -> HubResult<(
        crate::prompt_templates::HubPromptTemplateView,
        Vec<crate::prompt_templates::HubPromptTemplateView>,
        u64,
    )> {
        if !crate::prompt_templates::is_valid_prompt_template_id(template_id) {
            return Err(HubError::invalid_input("Invalid prompt template id"));
        }
        let Some(map) = body.as_object() else {
            return Err(HubError::invalid_input("Payload must be a JSON object"));
        };
        let has_content_fields = map.contains_key("title")
            || map.contains_key("body")
            || map.contains_key("content")
            || map.contains_key("description")
            || map.contains_key("trigger")
            || map.contains_key("category");
        let pinned_opt = map.get("pinned").and_then(|v| v.as_bool());
        let record_use = map.get("recordUse").and_then(|v| v.as_bool()) == Some(true);

        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let idx = inner
            .event_log
            .prompt_templates
            .iter()
            .position(|t| {
                t.tenant_id == ctx.tenant_id
                    && t.account_id == ctx.account_id
                    && t.id == template_id
            })
            .ok_or_else(|| HubError::not_found("Prompt template not found"))?;

        let validated_draft = if has_content_fields {
            let cur = &inner.event_log.prompt_templates[idx];
            let merged = json!({
                "title": map.get("title").cloned().unwrap_or_else(|| json!(cur.title)),
                "body": map.get("body").or_else(|| map.get("content")).cloned().unwrap_or_else(|| json!(cur.body)),
                "description": if map.contains_key("description") { map.get("description").cloned().unwrap_or(Value::Null) } else { json!(cur.description) },
                "trigger": if map.contains_key("trigger") { map.get("trigger").cloned().unwrap_or(Value::Null) } else { json!(cur.trigger) },
                "category": if map.contains_key("category") { map.get("category").cloned().unwrap_or(Value::Null) } else { json!(cur.category) },
            });
            let d = crate::prompt_templates::validate_prompt_template_draft(&merged)?;
            if let Some(ref trig) = d.trigger {
                let dup = inner.event_log.prompt_templates.iter().any(|t| {
                    t.tenant_id == ctx.tenant_id
                        && t.account_id == ctx.account_id
                        && t.id != template_id
                        && t.trigger.as_deref() == Some(trig.as_str())
                });
                if dup {
                    return Err(HubError::conflict(
                        "CONFLICT",
                        "This trigger is already in use.",
                    ));
                }
            }
            Some(d)
        } else {
            None
        };

        let updated_view = {
            let t = &mut inner.event_log.prompt_templates[idx];
            if let Some(d) = validated_draft {
                t.title = d.title;
                t.description = d.description;
                t.body = d.body;
                t.trigger = d.trigger;
                t.category = d.category;
            }
            if let Some(p) = pinned_opt {
                t.pinned = p;
            }
            if record_use {
                t.usage_count = t.usage_count.saturating_add(1);
            }
            t.updated_at = now;
            crate::prompt_templates::HubPromptTemplateView::from(&*t)
        };

        let mut payload = serde_json::Map::new();
        payload.insert("action".into(), json!("updated"));
        payload.insert("templateId".into(), json!(template_id));

        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &ctx.account_id,
            "account_only",
            None,
            "prompt_templates",
            "config.changed",
            &format!("prompt_templates:{}", ctx.account_id),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            payload,
            None,
        );

        Self::push_audit(
            &mut inner,
            "prompt_template.updated",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("prompt_template"),
            Some(template_id),
            Some("OK"),
        );

        let all: Vec<crate::prompt_templates::HubPromptTemplateView> = inner
            .event_log
            .prompt_templates
            .iter()
            .filter(|t| t.tenant_id == ctx.tenant_id && t.account_id == ctx.account_id)
            .map(crate::prompt_templates::HubPromptTemplateView::from)
            .collect();

        self.persist_event_log(&inner)?;
        let _ = self.persist_security_state(&mut inner);
        Ok((updated_view, all, cfg_seq))
    }

    pub fn delete_prompt_template(
        &self,
        ctx: &RequestContext,
        template_id: &str,
    ) -> HubResult<(Vec<crate::prompt_templates::HubPromptTemplateView>, u64)> {
        if !crate::prompt_templates::is_valid_prompt_template_id(template_id) {
            return Err(HubError::invalid_input("Invalid prompt template id"));
        }
        let now = now_ms();
        let mut inner = self.inner.write().unwrap();
        self.reconcile_pending_compensation_locked(&mut inner)?;
        Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;

        let idx = inner
            .event_log
            .prompt_templates
            .iter()
            .position(|t| {
                t.tenant_id == ctx.tenant_id
                    && t.account_id == ctx.account_id
                    && t.id == template_id
            })
            .ok_or_else(|| HubError::not_found("Prompt template not found"))?;
        inner.event_log.prompt_templates.remove(idx);

        let seed_key = Self::prompt_seed_key(&ctx.tenant_id, &ctx.account_id);
        inner
            .event_log
            .prompt_templates_seeded
            .insert(seed_key, true);

        let mut payload = serde_json::Map::new();
        payload.insert("action".into(), json!("deleted"));
        payload.insert("templateId".into(), json!(template_id));

        let cfg_seq = self.record_and_broadcast_config_event_locked(
            &mut inner,
            &ctx.tenant_id,
            &ctx.account_id,
            "account_only",
            None,
            "prompt_templates",
            "config.changed",
            &format!("prompt_templates:{}", ctx.account_id),
            &ctx.actor_id,
            &ctx.device_id,
            now,
            payload,
            None,
        );

        Self::push_audit(
            &mut inner,
            "prompt_template.deleted",
            "allow",
            Some(&ctx.tenant_id),
            Some(&ctx.actor_id),
            Some(&ctx.device_id),
            None,
            Some("prompt_template"),
            Some(template_id),
            Some("OK"),
        );

        let all: Vec<crate::prompt_templates::HubPromptTemplateView> = inner
            .event_log
            .prompt_templates
            .iter()
            .filter(|t| t.tenant_id == ctx.tenant_id && t.account_id == ctx.account_id)
            .map(crate::prompt_templates::HubPromptTemplateView::from)
            .collect();

        self.persist_event_log(&inner)?;
        let _ = self.persist_security_state(&mut inner);
        Ok((all, cfg_seq))
    }

    // -----------------------------------------------------------------------
    // Server-Side Whitelisted Conversation Export (4-Layer ACL + 2 MiB Budget)
    // -----------------------------------------------------------------------

    pub fn export_conversation(
        &self,
        ctx: &RequestContext,
        conversation_id: &str,
        format: crate::export::ExportFormat,
    ) -> HubResult<crate::export::ExportRenderResult> {
        let now = now_ms();
        let (conv_clone, visible_messages) = {
            let inner = self.inner.read().unwrap();
            Self::ensure_device_active_locked(&inner, &ctx.tenant_id, &ctx.device_id, false)?;
            let (conv, _) = Self::require_active_participant(
                &inner,
                &ctx.tenant_id,
                conversation_id,
                &ctx.actor_id,
                &ctx.account_id,
            )?;
            let key = conv_composite_key(&ctx.tenant_id, conversation_id);
            let msgs: Vec<HubMessage> = inner
                .event_log
                .messages_by_conversation
                .get(&key)
                .map(|list| {
                    list.iter()
                        .filter(|m| {
                            m.status == "active"
                                && m.deleted_at_ms.is_none()
                                && m.visibility.can_see(&ctx.actor_id)
                        })
                        .map(|m| self.hydrate_message_for_window(ctx, &inner, m))
                        .collect()
                })
                .unwrap_or_default();
            (conv.clone(), msgs)
        };

        let rendered = crate::export::render_whitelisted_export(
            &conv_clone,
            &visible_messages,
            format,
            now,
            crate::export::MAX_EXPORT_UTF8_BYTES,
        );

        {
            let mut inner = self.inner.write().unwrap();
            Self::push_audit(
                &mut inner,
                "conversation.exported",
                "allow",
                Some(&ctx.tenant_id),
                Some(&ctx.actor_id),
                Some(&ctx.device_id),
                Some(conversation_id),
                Some("conversation"),
                Some(conversation_id),
                Some(if rendered.truncated {
                    "EXPORT_TRUNCATED"
                } else {
                    "OK"
                }),
            );
            let _ = self.persist_security_state(&mut inner);
        }

        Ok(rendered)
    }
}
