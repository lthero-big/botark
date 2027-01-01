//! Grant table, anchor, watermark and the gate that decides whether management is open.
//!
//! Every change to the grant table is written in a fixed order: table, anchor, watermark. A crash
//! in between leaves the table exactly one version ahead with a matching previous digest, which
//! loading repairs. Anything else is a rollback and locks management until an operator resets it.

use super::audit::AuditLog;
use super::copies::{Copies, CopyIndex};
use super::io::{self, sys, Io};
use super::ops::{OpRecord, OpState, Target};
use super::refresh::Refreshes;
use super::types::*;
use super::ManageConfig;
use crate::crypto::{
    decode_master_key, decrypt_attachment_blob, encrypt_attachment_blob, now_ms, random_hex,
    sha256_bytes_hex,
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hkdf::Hkdf;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::Instant;
use zeroize::Zeroizing;

const SCHEMA: u32 = 1;
const MAX_PERMIT_BYTES: u64 = 4096;
/// Newest revoked device ids kept in the table. `security-state.json` keeps all of them.
const MAX_TOMBSTONES: usize = 4096;
pub(super) const RESTORE_MARKER: &str = "restore-pending";
pub(super) const PERMIT_FILE: &str = "permit.json";
pub(super) const WATERMARK_FILE: &str = "watermark.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LockReason {
    RestorePending,
    PartialState,
    Unreadable,
    GenerationMismatch,
    GrantsRolledBack,
    FenceMismatch,
    WatermarkMissing,
    WatermarkMismatch,
    OperationMismatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Unsupported,
    NotInitialized,
    /// Consistent on disk, no permit for this boot.
    Awaiting,
    /// A write failed half way. Disk decides on the next access.
    Reload,
    Locked(LockReason),
    Ready,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Intent {
    Reset,
    User { tenant: String, owner: String },
    Device { tenant: String, device: String },
    Management,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Table {
    pub schema_version: u32,
    pub version: u64,
    pub prev_digest: String,
    pub recovery_generation: String,
    pub reset_at_ms: i64,
    /// Expected `manageFence` in `security-state.json` once all intents are finished.
    pub fence: u64,
    /// The last fence known to be on disk there.
    pub fence_done: u64,
    pub intents: Vec<Intent>,
    pub scopes: Vec<ScopeRow>,
    pub grants: Vec<GrantRow>,
    pub tombstones: Vec<String>,
}

impl Table {
    /// While a revocation is open the chat state may or may not have been saved yet.
    pub fn fence_matches(&self, fence: u64) -> bool {
        if self.intents.is_empty() {
            fence == self.fence
        } else {
            (self.fence_done..=self.fence).contains(&fence)
        }
    }

    pub fn empty(version: u64, generation: String, reset_at_ms: i64, fence_done: u64) -> Self {
        Self {
            schema_version: SCHEMA,
            version,
            prev_digest: String::new(),
            recovery_generation: generation,
            reset_at_ms,
            fence: fence_done + 1,
            fence_done,
            intents: vec![Intent::Reset],
            scopes: Vec::new(),
            grants: Vec::new(),
            tombstones: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Anchor {
    pub schema_version: u32,
    pub version: u64,
    pub digest: String,
    pub recovery_generation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct IndexEntry {
    pub seq: u64,
    pub digest: String,
    pub state: OpState,
    pub ever_permitted: bool,
    pub target: Option<Target>,
    /// The record is being deleted on purpose, so its file may be missing.
    #[serde(default)]
    pub cleaning: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Watermark {
    pub schema_version: u32,
    pub id: String,
    pub boot_id: String,
    pub grants_version: u64,
    pub grants_digest: String,
    pub recovery_generation: String,
    pub op_seq: u64,
    pub ops: BTreeMap<String, IndexEntry>,
    pub locked: Option<LockReason>,
}

/// Written by root for one boot. Plain JSON: its protection is that the Hub cannot write it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Permit {
    pub schema_version: u32,
    pub hub_id: String,
    pub boot_id: String,
    pub watermark_id: String,
    pub recovery_generation: String,
}

/// What to take away. Each one only ever reduces access.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevokeSpec {
    /// Password change, forced logout, disabled or pending user.
    User {
        tenant: String,
        owner: String,
    },
    /// As a source Mac: everything it uploaded. As a viewer: its own grants.
    Device {
        tenant: String,
        device: String,
    },
    Bot {
        tenant: String,
        bot: String,
    },
    PlatformAccount {
        tenant: String,
        owner: String,
        source_node: String,
        platform_account: String,
    },
    Scope(ScopeKey),
    Grantee {
        key: ScopeKey,
        device: String,
        /// `None` takes away every action.
        action: Option<Action>,
    },
}

impl RevokeSpec {
    fn hits_scope(&self, row: &ScopeRow) -> bool {
        let k = &row.key;
        match self {
            Self::User { tenant, owner } => k.tenant == *tenant && k.owner == *owner,
            Self::Device { tenant, device } => k.tenant == *tenant && row.source_device == *device,
            Self::Bot { tenant, bot } => k.tenant == *tenant && k.bot == *bot,
            Self::PlatformAccount {
                tenant,
                owner,
                source_node,
                platform_account,
            } => {
                k.tenant == *tenant
                    && k.owner == *owner
                    && k.source_node == *source_node
                    && k.platform_account == *platform_account
            }
            Self::Scope(key) => k == key,
            Self::Grantee { .. } => false,
        }
    }

    fn hits_grant(&self, row: &GrantRow) -> bool {
        match self {
            Self::Device { tenant, device } => {
                row.key.tenant == *tenant && row.grantee_device == *device
            }
            Self::Grantee {
                key,
                device,
                action,
            } => {
                row.key == *key
                    && row.grantee_device == *device
                    && action.is_none_or(|a| a == row.action)
            }
            _ => false,
        }
    }

    fn intent(&self) -> Intent {
        match self {
            Self::User { tenant, owner } => Intent::User {
                tenant: tenant.clone(),
                owner: owner.clone(),
            },
            Self::Device { tenant, device } => Intent::Device {
                tenant: tenant.clone(),
                device: device.clone(),
            },
            _ => Intent::Management,
        }
    }
}

pub(super) struct Paths {
    pub manage: PathBuf,
    pub anchor: PathBuf,
    pub runtime: PathBuf,
    pub permit: PathBuf,
}

impl Paths {
    pub fn grants(&self) -> PathBuf {
        self.manage.join("grants.json")
    }
    pub fn index(&self) -> PathBuf {
        self.manage.join("copies-index.json")
    }
    pub fn copies(&self) -> PathBuf {
        self.manage.join("copies")
    }
    pub fn ops(&self) -> PathBuf {
        self.manage.join("ops")
    }
    pub fn op(&self, id: &str) -> PathBuf {
        self.ops().join(format!("{id}.json"))
    }
    pub fn audit(&self) -> PathBuf {
        self.manage.join("audit")
    }
    pub fn anchor_file(&self) -> PathBuf {
        self.anchor.join("anchor.json")
    }
    pub fn watermark(&self) -> PathBuf {
        self.runtime.join(WATERMARK_FILE)
    }
    pub fn permit_file(&self) -> PathBuf {
        self.permit.join(PERMIT_FILE)
    }
}

/// Seals every management file with a key used for nothing else. The associated data names the
/// file's role and identity, so two files cannot be swapped.
pub(super) struct Vault {
    key: Zeroizing<String>,
    hub_id: String,
}

impl Vault {
    pub fn new(master_key: &str, hub_id: &str) -> Option<Self> {
        let ikm = decode_master_key(master_key).ok()?;
        let mut okm = Zeroizing::new([0u8; 32]);
        Hkdf::<Sha256>::new(Some(hub_id.as_bytes()), ikm.as_slice())
            .expand(b"botark-hub-manage-v1", okm.as_mut_slice())
            .ok()?;
        Some(Self {
            key: Zeroizing::new(URL_SAFE_NO_PAD.encode(okm.as_slice())),
            hub_id: hub_id.to_string(),
        })
    }

    fn aad(&self, role: &[&str]) -> String {
        // JSON keeps the boundaries between the parts unambiguous.
        serde_json::to_string(&(&self.hub_id, role)).unwrap_or_default()
    }

    pub fn seal(&self, role: &[&str], bytes: &[u8]) -> ManageResult<String> {
        encrypt_attachment_blob(bytes, &self.key, &self.aad(role))
            .map_err(|_| ManageCode::StorageFailed.into())
    }

    pub fn open(&self, role: &[&str], raw: &[u8]) -> Option<Vec<u8>> {
        let raw = std::str::from_utf8(raw).ok()?;
        decrypt_attachment_blob(raw, &self.key, &self.aad(role)).ok()
    }
}

pub(super) enum Loaded<T> {
    Missing,
    Unreadable,
    Value(T, String),
}

pub(super) struct Clock {
    base: Instant,
    cfg: super::ManageTestConfig,
}

impl Clock {
    fn offset(&self) -> i64 {
        self.cfg.clock_offset_ms.load(Ordering::Relaxed)
    }
    pub fn wall(&self) -> i64 {
        now_ms() + self.offset()
    }
    /// Unaffected by changes to the system time.
    pub fn mono(&self) -> i64 {
        self.base.elapsed().as_millis() as i64 + self.offset()
    }
}

pub struct ManageCore {
    pub(super) cfg: ManageConfig,
    pub(super) paths: Paths,
    pub(super) vault: Vault,
    pub(super) io: Io,
    pub(super) clock: Clock,
    boot_id: String,
    _serve_lock: Option<File>,
    pub(super) phase: Phase,
    pub(super) table: Option<Table>,
    pub(super) table_digest: String,
    pub(super) wm: Option<Watermark>,
    /// Revocations not yet on disk. While any is left, everything is refused.
    pending: Vec<RevokeSpec>,
    /// Changes with every Hub start. Operations from another start are never continued.
    pub(super) start_generation: String,
    pub(super) ops: HashMap<String, OpRecord>,
    pub(super) ops_since: HashMap<String, i64>,
    pub(super) op_limiter: crate::security::RateLimiter,
    pub(super) copies: Copies,
    pub(super) refreshes: Refreshes,
    pub(super) audit: AuditLog,
}

/// The gate only makes sense when the four places really are separate.
fn check_layout(cfg: &ManageConfig) -> Option<Paths> {
    if !sys::SUPPORTED {
        return None;
    }
    for dir in [
        &cfg.manage_dir,
        &cfg.anchor_dir,
        &cfg.runtime_dir,
        &cfg.permit_dir,
    ] {
        if !dir.is_absolute() {
            return None;
        }
    }
    io::private_dir(&cfg.manage_dir).ok()?;
    io::private_dir(&cfg.anchor_dir).ok()?;
    let real = |p: &Path| p.canonicalize().ok();
    let data = real(&cfg.data_dir)?;
    let paths = Paths {
        manage: real(&cfg.manage_dir)?,
        anchor: real(&cfg.anchor_dir)?,
        runtime: real(&cfg.runtime_dir)?,
        // Created by the operator, so it may not exist yet. A link in its place stays visible as
        // one and is refused later.
        permit: real(cfg.permit_dir.parent()?)?.join(cfg.permit_dir.file_name()?),
    };
    let all = [
        &data,
        &paths.manage,
        &paths.anchor,
        &paths.runtime,
        &paths.permit,
    ];
    for (i, a) in all.iter().enumerate() {
        for (j, b) in all.iter().enumerate() {
            if i != j && a.starts_with(b) {
                return None;
            }
        }
    }
    if !sys::is_tmpfs(&sys::open(&paths.runtime)?)
        || !sys::is_tmpfs(&sys::open(paths.permit.parent()?)?)
    {
        return None;
    }
    Some(paths)
}

pub(super) fn current_boot_id(cfg: &ManageConfig) -> Option<String> {
    if let Some(id) = &cfg.test.boot_id {
        return Some(id.clone());
    }
    let raw = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    let id = raw.trim();
    (id.len() >= 32).then(|| id.to_string())
}

impl ManageCore {
    /// `None` means this deployment cannot offer the gate; the caller keeps management off.
    pub fn open(cfg: ManageConfig, master_key: &str, hub_id: &str, serve: bool) -> Option<Self> {
        let paths = check_layout(&cfg)?;
        let boot_id = current_boot_id(&cfg)?;
        let vault = Vault::new(master_key, hub_id)?;
        let serve_lock = if serve {
            Some(io::open_lock(&paths.manage.join("serve.lock"), false)?)
        } else {
            None
        };
        for dir in [paths.copies(), paths.ops(), paths.audit()] {
            io::private_dir(&dir).ok()?;
        }
        let clock = Clock {
            base: Instant::now(),
            cfg: cfg.test.clone(),
        };
        let copies = Copies::new(&vault, clock.mono());
        Some(Self {
            io: Io::new(cfg.test.fault.clone()),
            audit: AuditLog::new(paths.audit()),
            vault,
            clock,
            boot_id,
            _serve_lock: serve_lock,
            phase: Phase::Reload,
            table: None,
            table_digest: String::new(),
            wm: None,
            pending: Vec::new(),
            start_generation: random_hex(16),
            ops: HashMap::new(),
            ops_since: HashMap::new(),
            op_limiter: crate::security::RateLimiter::new(10, 60_000),
            copies,
            refreshes: Refreshes::new(),
            paths,
            cfg,
        })
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    pub fn may_offer(&self, action: Action) -> ManageResult<()> {
        if action == Action::Read || self.cfg.test.allow_changes {
            return Ok(());
        }
        Err(ManageCode::ActionUnavailable.into())
    }

    pub fn start_generation(&self) -> &str {
        &self.start_generation
    }

    pub fn recovery_generation(&self) -> Option<&str> {
        self.table.as_ref().map(|t| t.recovery_generation.as_str())
    }

    pub fn reset_at_ms(&self) -> i64 {
        self.table.as_ref().map_or(i64::MAX, |t| t.reset_at_ms)
    }

    pub fn io_stats(&self) -> super::IoStats {
        self.io.stats()
    }

    // --- files -----------------------------------------------------------

    pub(super) fn read<T: DeserializeOwned>(
        &self,
        path: &Path,
        role: &[&str],
    ) -> ManageResult<Loaded<T>> {
        let Some(raw) = io::read_optional(path)? else {
            return Ok(Loaded::Missing);
        };
        let Some(plain) = self.vault.open(role, &raw) else {
            return Ok(Loaded::Unreadable);
        };
        Ok(match serde_json::from_slice(&plain) {
            Ok(value) => Loaded::Value(value, sha256_bytes_hex(&plain)),
            Err(_) => Loaded::Unreadable,
        })
    }

    /// Returns the digest of the plain content.
    pub(super) fn write<T: Serialize>(
        &self,
        kind: &'static str,
        path: &Path,
        role: &[&str],
        value: &T,
    ) -> ManageResult<String> {
        let plain = serde_json::to_vec(value).map_err(|_| ManageCode::StorageFailed)?;
        let sealed = self.vault.seal(role, &plain)?;
        self.io.replace(kind, path, sealed.as_bytes())?;
        Ok(sha256_bytes_hex(&plain))
    }

    pub(super) fn state_lock(&self) -> ManageResult<File> {
        io::open_lock(&self.paths.manage.join("state.lock"), true)
            .ok_or_else(|| ManageCode::StorageFailed.into())
    }

    pub(super) fn save_watermark(&mut self) -> ManageResult<()> {
        let Some(wm) = &self.wm else {
            return Ok(());
        };
        let saved = self.write("watermark", &self.paths.watermark(), &["watermark"], wm);
        if saved.is_err() {
            self.phase = Phase::Reload;
        }
        saved.map(|_| ())
    }

    // --- gate ------------------------------------------------------------

    pub(super) fn restore_marked(&self) -> bool {
        self.paths.anchor.join(RESTORE_MARKER).exists()
            || self.paths.manage.join(RESTORE_MARKER).exists()
    }

    /// The permit for this boot, if root wrote one and the Hub really cannot change it.
    pub(super) fn permit(&self) -> Option<Permit> {
        let dir = &self.paths.permit;
        let path = self.paths.permit_file();
        let opened = [(sys::open(dir)?, dir), (sys::open(&path)?, &path)];
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            for (file, path) in &opened {
                let meta = file.metadata().ok()?;
                if !sys::is_tmpfs(file) || meta.mode() & 0o022 != 0 {
                    return None;
                }
                if !self.cfg.test.allow_self_owned_permit
                    && (meta.uid() != 0 || sys::writable(path))
                {
                    return None;
                }
            }
            if !self.cfg.test.allow_self_owned_permit && sys::writable(dir.parent()?) {
                return None;
            }
        }
        // The very file that was just checked.
        let [_, (file, _)] = opened;
        self.parse_permit(file)
    }

    /// A permit for this boot, whoever wrote it.
    pub(super) fn stored_permit(&self) -> Option<Permit> {
        self.parse_permit(sys::open(&self.paths.permit_file())?)
    }

    fn parse_permit(&self, file: File) -> Option<Permit> {
        let mut raw = Vec::new();
        file.take(MAX_PERMIT_BYTES).read_to_end(&mut raw).ok()?;
        let permit: Permit = serde_json::from_slice(&raw).ok()?;
        (permit.boot_id == self.boot_id && permit.hub_id == self.vault.hub_id).then_some(permit)
    }

    pub(super) fn lock_down(&mut self, reason: LockReason) -> ManageError {
        if self.phase != Phase::Locked(reason) {
            self.phase = Phase::Locked(reason);
            tracing::error!(reason = ?reason, "Management locked, operator reset required");
            if let Some(wm) = &mut self.wm {
                wm.locked.get_or_insert(reason);
                let wm = wm.clone();
                let _ = self.write("watermark", &self.paths.watermark(), &["watermark"], &wm);
            }
        }
        ManageCode::Locked.into()
    }

    /// Whether `resume` in the bridge has something to finish first.
    pub fn needs_resume(&self) -> bool {
        self.phase == Phase::Reload || !self.pending.is_empty() || self.open_fence().is_some()
    }

    /// The gate. Called at the start of every management request.
    pub fn ensure_open(&mut self, fence: u64) -> ManageResult<()> {
        if self.restore_marked() {
            return Err(self.lock_down(LockReason::RestorePending));
        }
        match self.phase {
            Phase::Unsupported => return Err(ManageCode::Unsupported.into()),
            Phase::NotInitialized => return Err(ManageCode::NotInitialized.into()),
            Phase::Locked(_) => return Err(ManageCode::Locked.into()),
            Phase::Awaiting => {
                if self.permit().is_none() {
                    return Err(ManageCode::AwaitingConfirmation.into());
                }
                self.load(fence)?;
            }
            Phase::Reload => self.load(fence)?,
            Phase::Ready => {
                let id = self.wm.as_ref().map(|w| w.id.clone());
                match self.permit() {
                    None => self.phase = Phase::Awaiting,
                    // Never recreated here: only the operator may vouch for this boot.
                    Some(p) if Some(&p.watermark_id) != id.as_ref() => {
                        return Err(self.lock_down(LockReason::WatermarkMismatch));
                    }
                    Some(_) if !self.paths.watermark().exists() => {
                        self.wm = None;
                        return Err(self.lock_down(LockReason::WatermarkMissing));
                    }
                    Some(_) => {}
                }
            }
        }
        match self.phase {
            Phase::Ready => {}
            Phase::Locked(_) => return Err(ManageCode::Locked.into()),
            Phase::NotInitialized => return Err(ManageCode::NotInitialized.into()),
            _ => return Err(ManageCode::AwaitingConfirmation.into()),
        }
        if !self.pending.is_empty() || self.open_fence().is_some() {
            return Err(ManageCode::PendingInvalidation.into());
        }
        Ok(())
    }

    /// Reads everything from disk and compares it with the anchor, the fence and the watermark.
    pub fn load(&mut self, fence: u64) -> ManageResult<()> {
        let _guard = self.state_lock()?;
        self.phase = Phase::Reload;
        self.ops.clear();
        if self.restore_marked() {
            return Err(self.lock_down(LockReason::RestorePending));
        }
        for dir in [&self.paths.manage, &self.paths.anchor, &self.paths.runtime] {
            clear_tmp(&self.io, dir)?;
        }
        clear_tmp(&self.io, &self.paths.ops())?;

        self.wm = match self.read(&self.paths.watermark(), &["watermark"])? {
            Loaded::Missing => None,
            Loaded::Unreadable => {
                self.wm = None;
                return Err(self.lock_down(LockReason::WatermarkMismatch));
            }
            Loaded::Value(wm, _) => Some(wm).filter(|w: &Watermark| w.boot_id == self.boot_id),
        };
        if let Some(reason) = self.wm.as_ref().and_then(|w| w.locked) {
            self.phase = Phase::Locked(reason);
            return Err(ManageCode::Locked.into());
        }

        let table = self.read::<Table>(&self.paths.grants(), &["grants"])?;
        let anchor = self.read::<Anchor>(&self.paths.anchor_file(), &["anchor"])?;
        let (table, digest, anchor) = match (table, anchor) {
            (Loaded::Missing, Loaded::Missing) => {
                self.table = None;
                if self.wm.is_some()
                    || self.permit().is_some()
                    || !io::list(&self.paths.ops())?.is_empty()
                {
                    return Err(self.lock_down(LockReason::PartialState));
                }
                self.phase = Phase::NotInitialized;
                return Ok(());
            }
            (Loaded::Value(t, d), Loaded::Value(a, _)) => (t, d, a),
            (Loaded::Unreadable, _) | (_, Loaded::Unreadable) => {
                return Err(self.lock_down(LockReason::Unreadable));
            }
            _ => return Err(self.lock_down(LockReason::PartialState)),
        };
        if table.recovery_generation != anchor.recovery_generation {
            return Err(self.lock_down(LockReason::GenerationMismatch));
        }
        // One version ahead with the right predecessor: the last change stopped half way.
        let one_ahead = |version: u64, prev: &str| {
            table.version == version + 1 && table.prev_digest == prev && !prev.is_empty()
        };
        let same = |version: u64, d: &str| table.version == version && digest == d;
        let anchor_behind = !same(anchor.version, &anchor.digest);
        if anchor_behind && !one_ahead(anchor.version, &anchor.digest) {
            return Err(self.lock_down(LockReason::GrantsRolledBack));
        }
        if !table.fence_matches(fence) {
            return Err(self.lock_down(LockReason::FenceMismatch));
        }
        let mut wm_behind = false;
        if let Some(wm) = &self.wm {
            if wm.recovery_generation != table.recovery_generation {
                return Err(self.lock_down(LockReason::GenerationMismatch));
            }
            wm_behind = !same(wm.grants_version, &wm.grants_digest);
            if wm_behind && !one_ahead(wm.grants_version, &wm.grants_digest) {
                return Err(self.lock_down(LockReason::GrantsRolledBack));
            }
        }
        self.table = Some(table);
        self.table_digest = digest;
        if anchor_behind {
            self.write_anchor()?;
        }
        if wm_behind {
            self.sync_watermark_grants()?;
        }

        match self.permit() {
            None => self.phase = Phase::Awaiting,
            Some(permit) => {
                let Some(wm) = &self.wm else {
                    return Err(self.lock_down(LockReason::WatermarkMissing));
                };
                let generation = self.recovery_generation().unwrap_or_default();
                if permit.watermark_id != wm.id || permit.recovery_generation != generation {
                    return Err(self.lock_down(LockReason::WatermarkMismatch));
                }
                self.load_ops()?;
                self.phase = Phase::Ready;
            }
        }
        self.load_index()?;
        if self.phase == Phase::Ready {
            self.retire_old_ops()?;
        }
        Ok(())
    }

    fn load_index(&mut self) -> ManageResult<()> {
        // Losing the index only costs a new upload, so an unreadable one counts as empty.
        self.copies.index = match self.read(&self.paths.index(), &["index"])? {
            Loaded::Value(index, _) => index,
            _ => CopyIndex::default(),
        };
        self.copies.clear_staging();
        self.purge_orphans()?;
        self.remove_unreferenced()
    }

    // --- grant table -----------------------------------------------------

    fn write_anchor(&self) -> ManageResult<()> {
        let table = self.table.as_ref().ok_or(ManageCode::StorageFailed)?;
        let anchor = Anchor {
            schema_version: SCHEMA,
            version: table.version,
            digest: self.table_digest.clone(),
            recovery_generation: table.recovery_generation.clone(),
        };
        self.write("anchor", &self.paths.anchor_file(), &["anchor"], &anchor)
            .map(|_| ())
    }

    fn sync_watermark_grants(&mut self) -> ManageResult<()> {
        if let (Some(wm), Some(table)) = (&mut self.wm, &self.table) {
            wm.grants_version = table.version;
            wm.grants_digest = self.table_digest.clone();
        }
        self.save_watermark()
    }

    /// Table, anchor, watermark, in this order. On failure disk decides at the next access.
    fn commit_table(&mut self, mut next: Table) -> ManageResult<()> {
        let _guard = self.state_lock()?;
        if self.wm.is_none() && self.paths.watermark().exists() {
            // The operator confirmed this boot a moment ago: pick its watermark up first.
            self.phase = Phase::Reload;
            return Err(ManageCode::StorageFailed.into());
        }
        let current = self.table.as_ref().ok_or(ManageCode::NotInitialized)?;
        next.version = current.version + 1;
        next.prev_digest = self.table_digest.clone();
        let done = (|| {
            self.table_digest = self.write("grants", &self.paths.grants(), &["grants"], &next)?;
            self.table = Some(next);
            self.write_anchor()?;
            self.sync_watermark_grants()
        })();
        if done.is_err() {
            self.phase = Phase::Reload;
        }
        done
    }

    /// Records a revocation and refuses the affected access from this moment on, also when saving
    /// fails. Returns the devices that lost something.
    pub fn revoke(
        &mut self,
        specs: Vec<RevokeSpec>,
        fence: u64,
    ) -> ManageResult<Vec<(String, String)>> {
        self.pending.extend(specs);
        self.flush_pending(fence)
    }

    pub fn flush_pending(&mut self, fence: u64) -> ManageResult<Vec<(String, String)>> {
        if self.phase == Phase::Reload || (self.phase == Phase::Awaiting && self.permit().is_some())
        {
            // A lock found here is handled below like any other lock.
            if let Err(e) = self.load(fence) {
                if !matches!(self.phase, Phase::Locked(_)) {
                    return Err(e);
                }
            }
        }
        if matches!(
            self.phase,
            Phase::Locked(_) | Phase::NotInitialized | Phase::Unsupported
        ) {
            // Nothing can be read until a reset, and the reset drops every grant.
            self.pending.clear();
            return Ok(Vec::new());
        }
        if self.pending.is_empty() {
            return Ok(Vec::new());
        }
        let mut next = self.table.clone().ok_or(ManageCode::StorageFailed)?;
        // Most people never turn management on: their logouts must not cost a single write.
        self.pending.retain(|spec| {
            next.scopes.iter().any(|row| spec.hits_scope(row))
                || next.grants.iter().any(|row| spec.hits_grant(row))
        });
        if self.pending.is_empty() {
            return Ok(Vec::new());
        }
        let mut lost = Vec::new();
        for spec in &self.pending {
            let mut dead = HashSet::new();
            next.scopes.retain(|row| {
                let hit = spec.hits_scope(row);
                if hit {
                    dead.insert(row.epoch.clone());
                }
                !hit
            });
            next.grants.retain(|row| {
                let hit = dead.contains(&row.epoch) || spec.hits_grant(row);
                if hit {
                    lost.push((row.key.tenant.clone(), row.grantee_device.clone()));
                }
                !hit
            });
            if let RevokeSpec::Device { device, .. } = spec {
                if !next.tombstones.contains(device) {
                    next.tombstones.push(device.clone());
                }
            }
            next.intents.push(spec.intent());
        }
        let excess = next.tombstones.len().saturating_sub(MAX_TOMBSTONES);
        next.tombstones.drain(..excess);
        next.fence += 1;
        self.commit_table(next)?;
        self.pending.clear();
        lost.sort();
        lost.dedup();
        self.copies_drop_dead_staging();
        self.cancel_orphaned_ops()?;
        Ok(lost)
    }

    /// The fence `security-state.json` has to carry before the open intents may be finished.
    pub fn open_fence(&self) -> Option<u64> {
        self.table
            .as_ref()
            .filter(|t| !t.intents.is_empty())
            .filter(|_| matches!(self.phase, Phase::Ready | Phase::Awaiting | Phase::Reload))
            .map(|t| t.fence)
    }

    pub fn open_intents(&self) -> Vec<Intent> {
        self.table
            .as_ref()
            .map(|t| t.intents.clone())
            .unwrap_or_default()
    }

    /// Call once the fence is saved: deletes the copies nobody may read any more, then closes the
    /// intents.
    pub fn finish_intents(&mut self) -> ManageResult<()> {
        if self.open_fence().is_none() {
            return Ok(());
        }
        // The chat storage does not sync the directory of the files saved just before.
        self.io.sync_dir(&self.cfg.data_dir)?;
        self.purge_orphans()?;
        self.remove_unreferenced()?;
        let mut next = self.table.clone().ok_or(ManageCode::StorageFailed)?;
        next.intents.clear();
        next.fence_done = next.fence;
        self.commit_table(next)
    }

    pub fn scope(&self, key: &ScopeKey) -> Option<&ScopeRow> {
        self.table.as_ref()?.scopes.iter().find(|s| s.key == *key)
    }

    pub fn scopes(&self) -> &[ScopeRow] {
        self.table.as_ref().map_or(&[], |t| &t.scopes)
    }

    pub fn grants(&self) -> &[GrantRow] {
        self.table.as_ref().map_or(&[], |t| &t.grants)
    }

    /// The scope behind a live grant. Live means same epoch and same recovery generation.
    pub fn granted(&self, key: &ScopeKey, action: Action, device: &str) -> Option<&ScopeRow> {
        let table = self.table.as_ref()?;
        let scope = self.scope(key)?;
        let current = |g: &str| g == table.recovery_generation;
        (current(&scope.recovery_generation)
            && !table.tombstones.iter().any(|t| t == device)
            && table.grants.iter().any(|g| {
                g.key == *key
                    && g.action == action
                    && g.grantee_device == device
                    && g.epoch == scope.epoch
                    && g.user_token_version == scope.user_token_version
                    && current(&g.recovery_generation)
            }))
        .then_some(scope)
    }

    /// Sets who may do what with one scope. The caller has verified that `source_device` is the
    /// Mac behind the scope. Removing something goes through `revoke` first; this only adds.
    pub fn allow(
        &mut self,
        keys: &[ScopeKey],
        source_device: &str,
        user_token_version: u64,
        grantees: &[GranteeSpec],
    ) -> ManageResult<Vec<String>> {
        let now = self.clock.wall();
        let mut next = self.table.clone().ok_or(ManageCode::NotInitialized)?;
        let generation = next.recovery_generation.clone();
        if grantees
            .iter()
            .any(|g| next.tombstones.contains(&g.device_id))
        {
            return Err(ManageCode::InvalidRequest.into());
        }
        let mut epochs = Vec::with_capacity(keys.len());
        for key in keys {
            let epoch = match next.scopes.iter().find(|s| s.key == *key) {
                Some(scope) => scope.epoch.clone(),
                None => {
                    let epoch = random_hex(16);
                    next.scopes.push(ScopeRow {
                        key: key.clone(),
                        source_device: source_device.to_string(),
                        epoch: epoch.clone(),
                        user_token_version,
                        recovery_generation: generation.clone(),
                        enabled_at_ms: now,
                    });
                    epoch
                }
            };
            for grantee in grantees {
                for action in &grantee.actions {
                    let known = next.grants.iter().any(|g| {
                        g.key == *key
                            && g.grantee_device == grantee.device_id
                            && g.action == *action
                    });
                    if !known {
                        next.grants.push(GrantRow {
                            key: key.clone(),
                            action: *action,
                            grantee_device: grantee.device_id.clone(),
                            epoch: epoch.clone(),
                            user_token_version,
                            recovery_generation: generation.clone(),
                            granted_at_ms: now,
                        });
                    }
                }
            }
            epochs.push(epoch);
        }
        let current = self.table.as_ref().ok_or(ManageCode::NotInitialized)?;
        if next.scopes.len() != current.scopes.len() || next.grants.len() != current.grants.len() {
            self.commit_table(next)?;
        }
        Ok(epochs)
    }

    /// Names one login. Whoever holds it can end that login and do nothing else, so a Mac may keep
    /// it for a logout the Hub has not heard of. Nothing is stored here.
    pub fn withdraw_ticket(&self, tenant: &str, device: &str) -> ManageResult<String> {
        let who = serde_json::to_vec(&(tenant, device)).map_err(|_| ManageCode::InvalidRequest)?;
        self.vault.seal(&["withdraw"], &who)
    }

    pub fn open_withdraw_ticket(&self, ticket: &str) -> ManageResult<(String, String)> {
        self.vault
            .open(&["withdraw"], ticket.as_bytes())
            .and_then(|who| serde_json::from_slice(&who).ok())
            .ok_or(ManageCode::WithdrawInvalid.into())
    }

    /// The table and anchor on disk still are the ones in memory.
    pub(super) fn verify_table_on_disk(&mut self) -> ManageResult<()> {
        let table = self.read::<Table>(&self.paths.grants(), &["grants"])?;
        let anchor = self.read::<Anchor>(&self.paths.anchor_file(), &["anchor"])?;
        let ok = matches!(&table, Loaded::Value(_, d) if *d == self.table_digest)
            && matches!(&anchor, Loaded::Value(a, _) if a.digest == self.table_digest);
        if ok {
            Ok(())
        } else {
            Err(self.lock_down(LockReason::GrantsRolledBack))
        }
    }

    /// Periodic work that needs no answer: expiry, cleaning, delayed index and audit writes.
    pub fn tick(&mut self, fence: u64) {
        self.audit.flush(&self.io);
        if self.ensure_open(fence).is_err() {
            return;
        }
        self.clean_refreshes();
        let results = [
            self.cancel_orphaned_ops(),
            self.expire_ops(),
            self.clean_ops(),
            self.maintain_copies(),
        ];
        if results.iter().any(|r| r.is_err()) {
            tracing::warn!("Management maintenance incomplete, will retry");
        }
    }
}

pub(super) fn clear_tmp(io: &Io, dir: &Path) -> ManageResult<()> {
    let names = io::list(dir)?;
    let stale: Vec<&str> = names
        .iter()
        .filter(|n| n.starts_with('.') && n.ends_with(".tmp"))
        .map(String::as_str)
        .collect();
    if stale.is_empty() {
        return Ok(());
    }
    io.remove_all("tmp", dir, stale)
}
