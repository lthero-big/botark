//! Management safety base (RHEA-1009): an authorization table, encrypted snapshot copies and an
//! operation ledger that live outside the chat data directory. Off unless configured.
//!
//! Four directories, none of them inside the chat data directory:
//! - manage: grant table, copies, copy index, operation records, audit log (Hub writes)
//! - anchor: newest grant table version and digest (Hub writes)
//! - runtime: tmpfs watermark for this boot (operator creates it, Hub only updates it)
//! - permit: tmpfs permit for this boot (root writes it, Hub can only read it)
//!
//! Lock order: `HubInner`, then `ManageCore`. Never the other way round.

pub mod admin;
mod audit;
mod copies;
mod io;
mod ops;
mod refresh;
mod state;
mod types;

pub use audit::{FILES as AUDIT_FILES, FILE_LIMIT as AUDIT_FILE_LIMIT};
pub use copies::{
    BeginUpload, ChunkSpec, Committed, CopyInfo, DigestItem, UploadStatus, ACCOUNT_COPY_LIMIT,
    BUCKET_CAPACITY, BUCKET_PER_MINUTE, CHUNK_BYTES, COPY_TTL_MS, INDEX_FLUSH_MS,
    NODE_STAGING_LIMIT, STAGING_IDLE_MS,
};
pub use io::{FaultHook, IoStats, Stage};
pub use ops::{
    AutomationKind, ClaimedOp, OpAction, OpOutcome, OpState, OpView, PermitView, SubmitOp,
    LEASE_MS, MAX_OPS_PER_ACCOUNT, OP_KEEP_MS, PENDING_MS, PERMIT_MS, RELEASE_AFTER_MS,
};
pub use refresh::{
    ReadFailure, RefreshJob, RefreshState, RefreshView, REFRESH_COOLDOWN_MS, REFRESH_PER_MINUTE,
};
pub use state::{Intent, LockReason, ManageCore, Phase, RevokeSpec};
pub use types::*;

use std::path::PathBuf;
use std::sync::atomic::AtomicI64;
use std::sync::Arc;

/// Where the management state lives. `None` in `HubConfig` keeps the feature off.
#[derive(Clone, Debug)]
pub struct ManageConfig {
    pub data_dir: PathBuf,
    pub manage_dir: PathBuf,
    pub anchor_dir: PathBuf,
    pub runtime_dir: PathBuf,
    pub permit_dir: PathBuf,
    /// The following are for integration tests. No environment variable or flag reaches them.
    pub test: ManageTestConfig,
}

#[derive(Clone, Debug, Default)]
pub struct ManageTestConfig {
    /// Accept a permit owned by the test process instead of root.
    pub allow_self_owned_permit: bool,
    /// Pretend the machine booted with this id.
    pub boot_id: Option<String>,
    /// Added to both clocks.
    pub clock_offset_ms: Arc<AtomicI64>,
    /// Accept grants and operations that change something. Until the Mac can carry them out,
    /// no deployment can switch this on.
    pub allow_changes: bool,
    /// Called around every durable write. Returning true fails that step.
    pub fault: FaultHook,
}

impl ManageConfig {
    pub fn new(
        data_dir: impl Into<PathBuf>,
        manage_dir: impl Into<PathBuf>,
        anchor_dir: impl Into<PathBuf>,
        runtime_dir: impl Into<PathBuf>,
        permit_dir: impl Into<PathBuf>,
    ) -> Self {
        Self {
            data_dir: data_dir.into(),
            manage_dir: manage_dir.into(),
            anchor_dir: anchor_dir.into(),
            runtime_dir: runtime_dir.into(),
            permit_dir: permit_dir.into(),
            test: ManageTestConfig::default(),
        }
    }

    /// Reads `BOTARK_HUB_MANAGE_*`. Off unless `BOTARK_HUB_MANAGE_ENABLED=true`; a missing
    /// directory is an error so that a typo cannot silently weaken the gate.
    pub fn from_lookup(
        data_dir: PathBuf,
        get: impl Fn(&str) -> Option<String>,
    ) -> Result<Option<Self>, String> {
        match get("BOTARK_HUB_MANAGE_ENABLED").as_deref() {
            None | Some("false") => return Ok(None),
            Some("true") => {}
            Some(_) => return Err("BOTARK_HUB_MANAGE_ENABLED must be true or false".into()),
        }
        let dir = |key: &str| {
            get(key)
                .map(PathBuf::from)
                .ok_or_else(|| format!("{key} is required when management is enabled"))
        };
        Ok(Some(Self::new(
            data_dir,
            dir("BOTARK_HUB_MANAGE_DIR")?,
            dir("BOTARK_HUB_MANAGE_ANCHOR_DIR")?,
            dir("BOTARK_HUB_MANAGE_RUNTIME_DIR")?,
            dir("BOTARK_HUB_MANAGE_PERMIT_DIR")?,
        )))
    }
}
