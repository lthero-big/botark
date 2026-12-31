//! Persisted and wire types. Every error is a fixed code: no field ever carries free text.

use crate::error::HubError;
use http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ManageCode {
    /// The deployment cannot offer the gate (storage backend, directories, second process).
    Unsupported,
    NotInitialized,
    AwaitingConfirmation,
    Locked,
    PendingInvalidation,
    StorageFailed,
    NotAuthorized,
    SourceOnly,
    /// The Hub knows no such login (any more), so there is nothing left to withdraw.
    WithdrawInvalid,
    ReloginRequired,
    InvalidRequest,
    EpochMismatch,
    StaleSnapshot,
    TooLarge,
    QuotaFull,
    StagingFull,
    RateLimited,
    ChunkMismatch,
    HashMismatch,
    Incomplete,
    UploadNotFound,
    CopyNotFound,
    CopyUnavailable,
    OpNotFound,
    OpConflict,
    OpStaleStart,
    OpTooOld,
    OpQuotaFull,
    TargetLocked,
    LeaseInvalid,
    PermitDenied,
    CannotProveUnsent,
    NotReleasable,
    InvalidState,
    /// Changing things is not offered yet.
    ActionUnavailable,
}

impl ManageCode {
    pub fn as_str(self) -> &'static str {
        use ManageCode::*;
        match self {
            Unsupported => "manage_unsupported",
            NotInitialized => "manage_not_initialized",
            AwaitingConfirmation => "manage_awaiting_confirmation",
            Locked => "manage_locked",
            PendingInvalidation => "manage_pending_invalidation",
            StorageFailed => "manage_storage_failed",
            NotAuthorized => "manage_not_authorized",
            SourceOnly => "manage_source_only",
            WithdrawInvalid => "manage_withdraw_invalid",
            ReloginRequired => "manage_relogin_required",
            InvalidRequest => "manage_invalid_request",
            EpochMismatch => "manage_epoch_mismatch",
            StaleSnapshot => "manage_stale_snapshot",
            TooLarge => "manage_too_large",
            QuotaFull => "manage_quota_full",
            StagingFull => "manage_staging_full",
            RateLimited => "manage_rate_limited",
            ChunkMismatch => "manage_chunk_mismatch",
            HashMismatch => "manage_hash_mismatch",
            Incomplete => "manage_incomplete",
            UploadNotFound => "manage_upload_not_found",
            CopyNotFound => "manage_copy_not_found",
            CopyUnavailable => "manage_copy_unavailable",
            OpNotFound => "manage_op_not_found",
            OpConflict => "manage_op_conflict",
            OpStaleStart => "manage_op_stale_start",
            OpTooOld => "manage_op_too_old",
            OpQuotaFull => "manage_op_quota_full",
            TargetLocked => "manage_target_locked",
            LeaseInvalid => "manage_lease_invalid",
            PermitDenied => "manage_permit_denied",
            CannotProveUnsent => "manage_cannot_prove_unsent",
            NotReleasable => "manage_not_releasable",
            InvalidState => "manage_invalid_state",
            ActionUnavailable => "manage_action_unavailable",
        }
    }

    fn status(self) -> StatusCode {
        use ManageCode::*;
        match self {
            Unsupported | NotInitialized | AwaitingConfirmation | Locked | PendingInvalidation => {
                StatusCode::SERVICE_UNAVAILABLE
            }
            StorageFailed => StatusCode::INTERNAL_SERVER_ERROR,
            NotAuthorized | SourceOnly | WithdrawInvalid | ReloginRequired | PermitDenied => {
                StatusCode::FORBIDDEN
            }
            InvalidRequest | OpTooOld => StatusCode::BAD_REQUEST,
            TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            StagingFull | RateLimited => StatusCode::TOO_MANY_REQUESTS,
            UploadNotFound | CopyNotFound | OpNotFound => StatusCode::NOT_FOUND,
            _ => StatusCode::CONFLICT,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ManageError {
    pub code: ManageCode,
    pub retry_after_ms: Option<i64>,
}

impl From<ManageCode> for ManageError {
    fn from(code: ManageCode) -> Self {
        Self {
            code,
            retry_after_ms: None,
        }
    }
}

impl From<ManageError> for HubError {
    fn from(e: ManageError) -> Self {
        let code = e.code.as_str();
        match e.retry_after_ms {
            Some(ms) => {
                HubError::with_details(code, code, e.code.status(), json!({ "retryAfterMs": ms }))
            }
            None => HubError::new(code, code, e.code.status()),
        }
    }
}

impl From<ManageCode> for HubError {
    fn from(code: ManageCode) -> Self {
        ManageError::from(code).into()
    }
}

pub type ManageResult<T> = Result<T, ManageError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DataType {
    Sessions,
    Tasks,
    Automations,
    AutomationPrompts,
    Memories,
    Account,
}

impl DataType {
    /// Upper bound for the plain content of one copy.
    pub fn max_bytes(self) -> usize {
        match self {
            Self::Sessions | Self::Tasks | Self::Automations => 64 * 1024,
            Self::AutomationPrompts => 192 * 1024,
            Self::Memories => 512 * 1024,
            Self::Account => 8 * 1024,
        }
    }
}

/// Concrete actions only. There is no wildcard, and none may be added.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Action {
    #[serde(rename = "read")]
    Read,
    #[serde(rename = "task.complete")]
    TaskComplete,
    #[serde(rename = "automation.set_enabled")]
    AutomationSetEnabled,
}

impl Action {
    pub fn fits(self, data_type: DataType) -> bool {
        match self {
            Self::Read => true,
            Self::TaskComplete => data_type == DataType::Tasks,
            Self::AutomationSetEnabled => data_type == DataType::Automations,
        }
    }
}

/// What the caller names. Tenant and owner always come from the authenticated session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopeRef {
    pub node_id: String,
    /// Opaque reference chosen by the source Mac, never an email or a credential.
    pub platform_account: String,
    pub bot: String,
    pub data_type: DataType,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeKey {
    pub tenant: String,
    pub owner: String,
    pub source_node: String,
    pub platform_account: String,
    pub bot: String,
    pub data_type: DataType,
}

impl ScopeKey {
    pub fn reference(&self) -> ScopeRef {
        ScopeRef {
            node_id: self.source_node.clone(),
            platform_account: self.platform_account.clone(),
            bot: self.bot.clone(),
            data_type: self.data_type,
        }
    }
}

/// One data type of one bot whose copy the source Mac allows on the Hub.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeRow {
    pub key: ScopeKey,
    pub source_device: String,
    /// Random, never reused.
    pub epoch: String,
    pub user_token_version: u64,
    pub recovery_generation: String,
    pub enabled_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantRow {
    pub key: ScopeKey,
    pub action: Action,
    pub grantee_device: String,
    pub epoch: String,
    pub user_token_version: u64,
    pub recovery_generation: String,
    pub granted_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GranteeSpec {
    pub device_id: String,
    pub actions: Vec<Action>,
}
