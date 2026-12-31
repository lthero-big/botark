//! Operation ledger: one small file per operation plus an index in the tmpfs watermark.
//!
//! Every change is written to the operation file first and to the index second; only then does the
//! caller get an answer. An operation that may have been sent is never reported as unsent: when in
//! doubt it is `result_unknown` and keeps its target locked.

use super::io;
use super::state::{IndexEntry, Loaded, LockReason, ManageCore, Phase};
use super::types::*;
use crate::crypto::{random_hex, sha256_hex};
use serde::{Deserialize, Serialize};

pub const PENDING_MS: i64 = 60_000;
pub const LEASE_MS: i64 = 60_000;
/// Counted by the Mac from the moment it asks, so the round trip is included.
pub const PERMIT_MS: i64 = 5_000;
pub const OP_MAX_AGE_MS: i64 = 10 * 60_000;
pub const OP_KEEP_MS: i64 = 24 * 60 * 60_000;
pub const RELEASE_AFTER_MS: i64 = 5 * 60_000;
pub const MAX_OPS_PER_ACCOUNT: usize = 2000;
pub const MAX_OPS_LISTED: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpState {
    Pending,
    Claimed,
    Permitted,
    ResultUnknown,
    Succeeded,
    Failed,
    Canceled,
    Expired,
    Closed,
}

impl OpState {
    pub fn ended(self) -> bool {
        !matches!(
            self,
            Self::Pending | Self::Claimed | Self::Permitted | Self::ResultUnknown
        )
    }
}

/// Fixed results. Anything a platform says in its own words stays on the Mac.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpOutcome {
    Succeeded,
    AlreadyInState,
    TargetMismatch,
    PlatformRejected,
    LoginRequired,
    FormatUnknown,
    AbortedBeforeSend,
    ResultUnknown,
    // Set by the Hub only.
    Revoked,
    NotClaimed,
    NotSent,
    HubRestarted,
    LeaseExpired,
    Quarantined,
    TargetObserved,
    ReleasedByUser,
}

impl OpOutcome {
    fn from_source(self) -> bool {
        matches!(
            self,
            Self::Succeeded
                | Self::AlreadyInState
                | Self::TargetMismatch
                | Self::PlatformRejected
                | Self::LoginRequired
                | Self::FormatUnknown
                | Self::AbortedBeforeSend
                | Self::ResultUnknown
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationKind {
    Automation,
    Routine,
}

/// The only modifications that exist. Platform method, account and agent are not parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum OpAction {
    #[serde(rename = "grok.task.complete", rename_all = "camelCase")]
    TaskComplete { task_id: String, seen_state: String },
    #[serde(rename = "grok.automation.set_enabled", rename_all = "camelCase")]
    AutomationSetEnabled {
        automation_id: String,
        category: AutomationKind,
        enabled: bool,
        seen_enabled: bool,
    },
}

fn is_id(s: &str, max: usize) -> bool {
    (1..=max).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

impl OpAction {
    pub fn action(&self) -> Action {
        match self {
            Self::TaskComplete { .. } => Action::TaskComplete,
            Self::AutomationSetEnabled { .. } => Action::AutomationSetEnabled,
        }
    }

    fn valid(&self) -> bool {
        match self {
            Self::TaskComplete {
                task_id,
                seen_state,
            } => is_id(task_id, 128) && is_id(seen_state, 32),
            Self::AutomationSetEnabled { automation_id, .. } => is_id(automation_id, 128),
        }
    }

    fn target(&self) -> (&'static str, &str) {
        match self {
            Self::TaskComplete { task_id, .. } => ("task", task_id),
            Self::AutomationSetEnabled {
                automation_id,
                category: AutomationKind::Automation,
                ..
            } => ("automation", automation_id),
            Self::AutomationSetEnabled { automation_id, .. } => ("routine", automation_id),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitOp {
    pub op_id: String,
    /// `startGeneration` of the Hub that served the page.
    pub start_generation: String,
    pub created_at_ms: i64,
    pub scope: ScopeRef,
    pub action: OpAction,
}

/// What an unfinished operation keeps locked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    pub tenant: String,
    pub owner: String,
    pub platform_account: String,
    pub bot: String,
    pub category: String,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OpRecord {
    pub schema_version: u32,
    pub op_id: String,
    pub seq: u64,
    pub prev_digest: String,
    pub state: OpState,
    pub outcome: Option<OpOutcome>,
    /// Never cleared once set.
    pub ever_permitted: bool,
    /// The Hub promised that no permit will ever be issued.
    pub forbidden: bool,
    /// Kept over a recovery reset. The source Mac has to look at the target first.
    pub quarantined: bool,
    /// `None` when the record was damaged: then nothing at all may be modified.
    pub target: Option<Target>,
    pub key: Option<ScopeKey>,
    pub epoch: String,
    pub recovery_generation: String,
    pub start_generation: String,
    pub requester: String,
    pub action: Option<OpAction>,
    pub request_digest: String,
    pub lease_id: Option<String>,
    pub lease_until_ms: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpView {
    pub op_id: String,
    pub state: OpState,
    pub outcome: Option<OpOutcome>,
    /// The target cannot be released by hand before the source Mac has checked it.
    pub quarantined: bool,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedOp {
    pub op_id: String,
    pub lease_id: String,
    pub scope: ScopeRef,
    pub epoch: String,
    pub action: OpAction,
    pub request_digest: String,
    pub lease_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermitView {
    pub op_id: String,
    pub lease_id: String,
    pub epoch: String,
    pub request_digest: String,
    pub valid_for_ms: i64,
}

impl OpRecord {
    fn view(&self) -> OpView {
        OpView {
            op_id: self.op_id.clone(),
            state: self.state,
            outcome: self.outcome,
            quarantined: self.quarantined,
            updated_at_ms: self.updated_at_ms,
        }
    }

    /// Stands in for an operation that has to survive a recovery reset.
    pub fn quarantine(op_id: &str, target: Option<Target>, from: Option<OpRecord>) -> Self {
        let mut rec = from.unwrap_or(OpRecord {
            schema_version: 1,
            op_id: op_id.to_string(),
            seq: 0,
            prev_digest: String::new(),
            state: OpState::ResultUnknown,
            outcome: None,
            ever_permitted: true,
            forbidden: false,
            quarantined: true,
            target,
            key: None,
            epoch: String::new(),
            recovery_generation: String::new(),
            start_generation: String::new(),
            requester: String::new(),
            action: None,
            request_digest: String::new(),
            lease_id: None,
            lease_until_ms: 0,
            created_at_ms: 0,
            updated_at_ms: 0,
        });
        rec.state = OpState::ResultUnknown;
        rec.outcome = Some(OpOutcome::Quarantined);
        // The record may be an old one, so nothing it says about permits can be trusted.
        rec.ever_permitted = true;
        rec.quarantined = true;
        rec.lease_id = None;
        rec
    }
}

pub(super) fn valid_op_id(id: &str) -> bool {
    (16..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

impl ManageCore {
    // --- storage ---------------------------------------------------------

    fn commit_op(&mut self, mut rec: OpRecord) -> ManageResult<()> {
        let wm = self.wm.as_ref().ok_or(ManageCode::AwaitingConfirmation)?;
        rec.seq = wm.op_seq + 1;
        rec.prev_digest = wm
            .ops
            .get(&rec.op_id)
            .map(|e| e.digest.clone())
            .unwrap_or_default();
        rec.updated_at_ms = self.clock.wall();
        let path = self.paths.op(&rec.op_id);
        let digest = match self.write("op", &path, &["op", &rec.op_id], &rec) {
            Ok(digest) => digest,
            Err(e) => {
                self.phase = Phase::Reload;
                return Err(e);
            }
        };
        self.index_op(&rec, digest);
        self.ops.insert(rec.op_id.clone(), rec);
        self.save_watermark()
    }

    fn index_op(&mut self, rec: &OpRecord, digest: String) {
        if let Some(wm) = &mut self.wm {
            wm.op_seq = wm.op_seq.max(rec.seq);
            wm.ops.insert(
                rec.op_id.clone(),
                IndexEntry {
                    seq: rec.seq,
                    digest,
                    state: rec.state,
                    ever_permitted: rec.ever_permitted,
                    target: rec.target.clone(),
                    cleaning: false,
                },
            );
        }
    }

    /// Compares every operation file with the index, one by one. The highest number alone would
    /// not show that an older operation went back to an earlier state.
    pub(super) fn load_ops(&mut self) -> ManageResult<()> {
        self.ops.clear();
        self.ops_since.clear();
        self.finish_cleaning()?;
        let mismatch = LockReason::OperationMismatch;
        let index = match &self.wm {
            Some(wm) => wm.ops.clone(),
            None => return Err(self.lock_down(LockReason::WatermarkMissing)),
        };
        let op_seq = self.wm.as_ref().map_or(0, |w| w.op_seq);
        let mut ahead: Option<(OpRecord, String)> = None;
        for name in io::list(&self.paths.ops())? {
            let Some(id) = name.strip_suffix(".json").filter(|id| valid_op_id(id)) else {
                return Err(self.lock_down(mismatch));
            };
            let Loaded::Value(rec, digest) =
                self.read::<OpRecord>(&self.paths.op(id), &["op", id])?
            else {
                return Err(self.lock_down(mismatch));
            };
            let known = index.get(id);
            if known.is_some_and(|e| e.seq == rec.seq && e.digest == digest) {
                self.ops.insert(id.to_string(), rec);
                continue;
            }
            // At most one change can have stopped between the file and the index.
            let prev = known.map_or("", |e| e.digest.as_str());
            if rec.seq != op_seq + 1 || rec.prev_digest != prev || ahead.is_some() {
                return Err(self.lock_down(mismatch));
            }
            ahead = Some((rec, digest));
        }
        if let Some((rec, digest)) = ahead {
            self.index_op(&rec, digest);
            self.ops.insert(rec.op_id.clone(), rec);
            self.save_watermark()?;
        }
        if index.keys().any(|id| !self.ops.contains_key(id)) {
            return Err(self.lock_down(mismatch));
        }
        Ok(())
    }

    /// Nothing unfinished is carried over a Hub start, not even `pending`: the records say what
    /// was saved, not what a Mac may already have received.
    pub(super) fn retire_old_ops(&mut self) -> ManageResult<()> {
        let old: Vec<OpRecord> = self
            .ops
            .values()
            .filter(|r| {
                !r.state.ended()
                    && r.state != OpState::ResultUnknown
                    && r.start_generation != self.start_generation
            })
            .cloned()
            .collect();
        for rec in old {
            self.end(rec, OpState::ResultUnknown, OpOutcome::HubRestarted)?;
        }
        Ok(())
    }

    /// Rereads this operation and all unfinished ones before a permit or its opposite is decided.
    fn verify_ops_on_disk(&mut self, op_id: &str) -> ManageResult<()> {
        self.verify_table_on_disk()?;
        let ids: Vec<String> = self
            .ops
            .values()
            .filter(|r| !r.state.ended() || r.op_id == op_id)
            .map(|r| r.op_id.clone())
            .collect();
        for id in ids {
            let expected = self
                .wm
                .as_ref()
                .and_then(|w| w.ops.get(&id))
                .map(|e| (e.seq, e.digest.clone()));
            let read = self.read::<OpRecord>(&self.paths.op(&id), &["op", &id])?;
            let same = match (read, expected) {
                (Loaded::Value(rec, digest), Some((seq, want))) => rec.seq == seq && digest == want,
                _ => false,
            };
            if !same {
                return Err(self.lock_down(LockReason::OperationMismatch));
            }
        }
        Ok(())
    }

    fn end(&mut self, mut rec: OpRecord, state: OpState, outcome: OpOutcome) -> ManageResult<()> {
        rec.state = state;
        rec.outcome = Some(outcome);
        self.ops_since.remove(&rec.op_id);
        self.commit_op(rec)
    }

    fn op(&self, op_id: &str) -> ManageResult<OpRecord> {
        self.ops
            .get(op_id)
            .cloned()
            .ok_or_else(|| ManageCode::OpNotFound.into())
    }

    // --- requests --------------------------------------------------------

    /// The caller has checked that `device` holds a live grant for this action.
    pub fn submit_op(
        &mut self,
        key: ScopeKey,
        request: &SubmitOp,
        device: &str,
    ) -> ManageResult<OpView> {
        if !valid_op_id(&request.op_id) || !request.action.valid() {
            return Err(ManageCode::InvalidRequest.into());
        }
        let digest = sha256_hex(
            &serde_json::to_string(&(&key, &request.action, request.created_at_ms, device))
                .map_err(|_| ManageCode::InvalidRequest)?,
        );
        if let Some(rec) = self.ops.get(&request.op_id) {
            return if rec.request_digest == digest {
                Ok(rec.view())
            } else {
                Err(ManageCode::OpConflict.into())
            };
        }
        // Without a record we cannot tell "never arrived" from "record lost".
        if request.start_generation != self.start_generation {
            return Err(ManageCode::OpStaleStart.into());
        }
        let now = self.clock.wall();
        if (now - request.created_at_ms).abs() > OP_MAX_AGE_MS {
            return Err(ManageCode::OpTooOld.into());
        }
        let epoch = self
            .granted(&key, request.action.action(), device)
            .map(|s| s.epoch.clone())
            .ok_or(ManageCode::NotAuthorized)?;
        let (category, id) = request.action.target();
        let target = Target {
            tenant: key.tenant.clone(),
            owner: key.owner.clone(),
            platform_account: key.platform_account.clone(),
            bot: key.bot.clone(),
            category: category.to_string(),
            id: id.to_string(),
        };
        if self
            .ops
            .values()
            .any(|r| !r.state.ended() && r.target.as_ref().is_none_or(|t| *t == target))
        {
            return Err(ManageCode::TargetLocked.into());
        }
        let owned = |r: &&OpRecord| {
            r.target
                .as_ref()
                .is_some_and(|t| t.tenant == key.tenant && t.owner == key.owner)
        };
        if self.ops.values().filter(owned).count() >= MAX_OPS_PER_ACCOUNT {
            return Err(ManageCode::OpQuotaFull.into());
        }
        let bucket = format!("{}\n{}", key.tenant, key.bot);
        if let Err(e) = self.op_limiter.consume(&bucket, self.clock.mono()) {
            let retry = e.details.and_then(|d| d["retryAfterMs"].as_i64());
            return Err(ManageError {
                code: ManageCode::RateLimited,
                retry_after_ms: Some(retry.unwrap_or(1000)),
            });
        }
        let rec = OpRecord {
            schema_version: 1,
            op_id: request.op_id.clone(),
            seq: 0,
            prev_digest: String::new(),
            state: OpState::Pending,
            outcome: None,
            ever_permitted: false,
            forbidden: false,
            quarantined: false,
            target: Some(target),
            key: Some(key),
            epoch,
            recovery_generation: self.recovery_generation().unwrap_or_default().to_string(),
            start_generation: self.start_generation.clone(),
            requester: device.to_string(),
            action: Some(request.action.clone()),
            request_digest: digest,
            lease_id: None,
            lease_until_ms: 0,
            created_at_ms: request.created_at_ms,
            updated_at_ms: now,
        };
        self.commit_op(rec)?;
        self.ops_since
            .insert(request.op_id.clone(), self.clock.mono());
        Ok(self.op(&request.op_id)?.view())
    }

    fn still_granted(&self, rec: &OpRecord) -> bool {
        let (Some(key), Some(action)) = (&rec.key, &rec.action) else {
            return false;
        };
        self.granted(key, action.action(), &rec.requester)
            .is_some_and(|s| s.epoch == rec.epoch)
    }

    /// Hands out one pending operation of this node, saved as claimed before it is returned.
    /// `live` checks users, devices and the bot in the chat state.
    pub fn claim_op(
        &mut self,
        node: &str,
        device: &str,
        live: impl Fn(&ScopeRow, &str) -> bool,
    ) -> ManageResult<Option<ClaimedOp>> {
        self.expire_ops()?;
        let mut waiting: Vec<OpRecord> = self
            .ops
            .values()
            .filter(|r| r.state == OpState::Pending)
            .filter(|r| {
                r.key.as_ref().is_some_and(|k| {
                    k.source_node == node
                        && self.scope(k).is_some_and(|s| s.source_device == device)
                })
            })
            .cloned()
            .collect();
        waiting.sort_by_key(|r| r.seq);
        for mut rec in waiting {
            let (Some(key), Some(action)) = (rec.key.clone(), rec.action.clone()) else {
                continue;
            };
            let ok = self.still_granted(&rec)
                && self.scope(&key).is_some_and(|s| live(s, &rec.requester));
            if !ok {
                self.end(rec, OpState::Canceled, OpOutcome::Revoked)?;
                continue;
            }
            let lease = random_hex(16);
            rec.state = OpState::Claimed;
            rec.lease_id = Some(lease.clone());
            rec.lease_until_ms = self.clock.wall() + LEASE_MS;
            let claimed = ClaimedOp {
                op_id: rec.op_id.clone(),
                lease_id: lease,
                scope: key.reference(),
                epoch: rec.epoch.clone(),
                action,
                request_digest: rec.request_digest.clone(),
                lease_ms: LEASE_MS,
            };
            self.commit_op(rec)?;
            self.ops_since
                .insert(claimed.op_id.clone(), self.clock.mono());
            return Ok(Some(claimed));
        }
        Ok(None)
    }

    /// Decides under the same lock as `forbid_op`; whichever is saved first wins for good.
    pub fn permit_op(
        &mut self,
        op_id: &str,
        lease_id: &str,
        request_digest: &str,
        device: &str,
        live: impl Fn(&ScopeRow, &str) -> bool,
    ) -> ManageResult<PermitView> {
        self.verify_ops_on_disk(op_id)?;
        self.expire_ops()?;
        let mut rec = self.op(op_id)?;
        let scope = rec.key.as_ref().and_then(|k| self.scope(k));
        if scope.is_none_or(|s| s.source_device != device) {
            return Err(ManageCode::NotAuthorized.into());
        }
        if rec.lease_id.as_deref() != Some(lease_id) || rec.request_digest != request_digest {
            return Err(ManageCode::LeaseInvalid.into());
        }
        if rec.state != OpState::Claimed || rec.forbidden || rec.ever_permitted {
            return Err(ManageCode::PermitDenied.into());
        }
        if !self.still_granted(&rec) || !scope.is_some_and(|s| live(s, &rec.requester)) {
            self.end(rec, OpState::Canceled, OpOutcome::Revoked)?;
            return Err(ManageCode::PermitDenied.into());
        }
        rec.state = OpState::Permitted;
        rec.ever_permitted = true;
        let view = PermitView {
            op_id: rec.op_id.clone(),
            lease_id: lease_id.to_string(),
            epoch: rec.epoch.clone(),
            request_digest: rec.request_digest.clone(),
            valid_for_ms: PERMIT_MS,
        };
        self.commit_op(rec)?;
        self.ops_since.insert(op_id.to_string(), self.clock.mono());
        Ok(view)
    }

    /// Closes an operation as "not sent". Only possible while this Hub can prove it.
    pub fn forbid_op(&mut self, op_id: &str) -> ManageResult<OpView> {
        self.verify_ops_on_disk(op_id)?;
        let mut rec = self.op(op_id)?;
        if rec.forbidden {
            return Ok(rec.view());
        }
        let provable = !rec.state.ended()
            && !rec.ever_permitted
            && !rec.quarantined
            && rec.start_generation == self.start_generation;
        if !provable {
            return Err(ManageCode::CannotProveUnsent.into());
        }
        rec.forbidden = true;
        self.end(rec, OpState::Closed, OpOutcome::NotSent)?;
        Ok(self.op(op_id)?.view())
    }

    /// A result from the source Mac. Late results may only settle an unknown one.
    pub fn complete_op(
        &mut self,
        op_id: &str,
        lease_id: &str,
        epoch: &str,
        outcome: OpOutcome,
        node: &str,
        ctx: (&str, &str),
    ) -> ManageResult<OpView> {
        if !outcome.from_source() {
            return Err(ManageCode::InvalidRequest.into());
        }
        let rec = self.op(op_id)?;
        let mine = rec
            .key
            .as_ref()
            .is_some_and(|k| k.source_node == node && (k.tenant.as_str(), k.owner.as_str()) == ctx);
        if !mine {
            return Err(ManageCode::OpNotFound.into());
        }
        if rec.lease_id.as_deref() != Some(lease_id)
            || rec.epoch != epoch
            || self.recovery_generation() != Some(rec.recovery_generation.as_str())
        {
            return Err(ManageCode::LeaseInvalid.into());
        }
        if rec.state.ended() {
            return if rec.outcome == Some(outcome) {
                Ok(rec.view())
            } else {
                Err(ManageCode::InvalidState.into())
            };
        }
        // Without a permit the Mac cannot have changed anything, whatever it says.
        if outcome == OpOutcome::Succeeded && !rec.ever_permitted {
            return Err(ManageCode::InvalidState.into());
        }
        let state = match outcome {
            OpOutcome::Succeeded => OpState::Succeeded,
            OpOutcome::ResultUnknown => OpState::ResultUnknown,
            // Read back in a format we do not know: the change itself may have worked.
            OpOutcome::FormatUnknown if rec.ever_permitted => OpState::ResultUnknown,
            _ => OpState::Failed,
        };
        self.end(rec, state, outcome)?;
        Ok(self.op(op_id)?.view())
    }

    /// The source Mac read the target again. Only `target_reached` settles the operation.
    pub fn reconcile_op(&mut self, op_id: &str, target_reached: bool) -> ManageResult<OpView> {
        let mut rec = self.op(op_id)?;
        if rec.state != OpState::ResultUnknown || rec.target.is_none() {
            return Err(ManageCode::InvalidState.into());
        }
        if target_reached {
            rec.quarantined = false;
            self.end(rec, OpState::Closed, OpOutcome::TargetObserved)?;
        } else if rec.quarantined {
            rec.quarantined = false;
            self.commit_op(rec)?;
        }
        Ok(self.op(op_id)?.view())
    }

    /// The user takes the risk that the earlier request still arrives.
    pub fn release_op(&mut self, op_id: &str) -> ManageResult<OpView> {
        let rec = self.op(op_id)?;
        if rec.state != OpState::ResultUnknown
            || rec.quarantined
            || self.clock.wall() - rec.updated_at_ms < RELEASE_AFTER_MS
        {
            return Err(ManageCode::NotReleasable.into());
        }
        self.end(rec, OpState::Closed, OpOutcome::ReleasedByUser)?;
        Ok(self.op(op_id)?.view())
    }

    /// The scopes that currently cover the target of an operation, with the action it needs. Found
    /// by target, because an operation kept over a reset has lost its own scope.
    pub fn op_scopes(&self, op_id: &str) -> Vec<(&ScopeRow, Action)> {
        let Some(t) = self.ops.get(op_id).and_then(|r| r.target.as_ref()) else {
            return Vec::new();
        };
        let (data_type, action) = match t.category.as_str() {
            "task" => (DataType::Tasks, Action::TaskComplete),
            _ => (DataType::Automations, Action::AutomationSetEnabled),
        };
        self.scopes()
            .iter()
            .filter(|s| {
                s.key.tenant == t.tenant
                    && s.key.owner == t.owner
                    && s.key.platform_account == t.platform_account
                    && s.key.bot == t.bot
                    && s.key.data_type == data_type
            })
            .map(|s| (s, action))
            .collect()
    }

    pub fn op_view(&self, op_id: &str) -> ManageResult<OpView> {
        self.op(op_id).map(|r| r.view())
    }

    /// Newest first.
    pub fn list_ops(&self, visible: impl Fn(&str) -> bool) -> Vec<OpView> {
        let mut found: Vec<&OpRecord> = self.ops.values().filter(|r| visible(&r.op_id)).collect();
        found.sort_by_key(|r| std::cmp::Reverse(r.seq));
        found
            .into_iter()
            .take(MAX_OPS_LISTED)
            .map(OpRecord::view)
            .collect()
    }

    // --- upkeep ----------------------------------------------------------

    /// Settles operations whose grant is gone. What was permitted may have been sent.
    pub(super) fn cancel_orphaned_ops(&mut self) -> ManageResult<()> {
        if self.wm.is_none() {
            return Ok(());
        }
        let orphans: Vec<OpRecord> = self
            .ops
            .values()
            .filter(|r| !r.state.ended() && r.state != OpState::ResultUnknown)
            .filter(|r| !self.still_granted(r))
            .cloned()
            .collect();
        for rec in orphans {
            let state = if rec.ever_permitted {
                OpState::ResultUnknown
            } else {
                OpState::Canceled
            };
            self.end(rec, state, OpOutcome::Revoked)?;
        }
        Ok(())
    }

    pub(super) fn expire_ops(&mut self) -> ManageResult<()> {
        let now = self.clock.mono();
        let late: Vec<OpRecord> = self
            .ops
            .values()
            .filter(|r| {
                let since = self.ops_since.get(&r.op_id);
                let over = |limit: i64| since.is_none_or(|at| now - at > limit);
                match r.state {
                    OpState::Pending => over(PENDING_MS),
                    OpState::Claimed | OpState::Permitted => over(LEASE_MS),
                    _ => false,
                }
            })
            .cloned()
            .collect();
        for rec in late {
            // "Expired" claims that nobody received it. That needs an unbroken clock since it was
            // accepted; after a reload of the state it is unknown.
            if rec.state == OpState::Pending && self.ops_since.contains_key(&rec.op_id) {
                self.end(rec, OpState::Expired, OpOutcome::NotClaimed)?;
            } else {
                self.end(rec, OpState::ResultUnknown, OpOutcome::LeaseExpired)?;
            }
        }
        Ok(())
    }

    /// Removes old finished records: mark, delete, forget. A crash after any step is continued by
    /// `finish_cleaning` instead of looking like a lost file.
    pub(super) fn clean_ops(&mut self) -> ManageResult<()> {
        let wall = self.clock.wall();
        let old: Vec<String> = self
            .ops
            .values()
            .filter(|r| r.state.ended() && wall - r.updated_at_ms > OP_KEEP_MS)
            .map(|r| r.op_id.clone())
            .collect();
        if old.is_empty() {
            return Ok(());
        }
        if let Some(wm) = &mut self.wm {
            for id in &old {
                if let Some(entry) = wm.ops.get_mut(id) {
                    entry.cleaning = true;
                }
            }
        }
        self.save_watermark()?;
        for id in &old {
            self.ops.remove(id);
        }
        self.finish_cleaning()
    }

    fn finish_cleaning(&mut self) -> ManageResult<()> {
        let names: Vec<String> = match &self.wm {
            Some(wm) => wm
                .ops
                .iter()
                .filter(|(_, e)| e.cleaning)
                .map(|(id, _)| format!("{id}.json"))
                .collect(),
            None => return Ok(()),
        };
        if names.is_empty() {
            return Ok(());
        }
        let removed = self.io.remove_all(
            "op-remove",
            &self.paths.ops(),
            names.iter().map(String::as_str),
        );
        if removed.is_err() {
            self.phase = Phase::Reload;
            return removed;
        }
        if let Some(wm) = &mut self.wm {
            wm.ops.retain(|_, e| !e.cleaning);
        }
        self.save_watermark()
    }
}
