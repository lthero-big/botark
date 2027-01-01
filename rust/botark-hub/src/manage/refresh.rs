//! `snapshot.refresh`: a page asks the Mac to read something again.
//!
//! Kept in memory only. A refresh changes nothing on the platform, so it needs neither a permit
//! nor a record that survives a restart; after one the page simply asks again.

use super::state::ManageCore;
use super::types::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Requests of several pages within this time are one request. A copy that is younger is not
/// read again.
pub const REFRESH_COOLDOWN_MS: i64 = 60_000;
pub const REFRESH_PER_MINUTE: usize = 6;

/// Why the Mac kept the old copy. Fixed codes, never the text of the platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadFailure {
    ReadFailed,
    FormatUnknown,
    LoginRequired,
    /// Something in it looks like a secret and could not be told apart from the rest.
    Withheld,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RefreshState {
    Requested,
    Pending,
    Recent,
    Offline,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshJob {
    pub scope: ScopeRef,
    pub epoch: String,
    pub requested_by: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshView {
    pub pending: bool,
    pub failure: Option<ReadFailure>,
    pub failed_at_ms: Option<i64>,
}

struct Asked {
    by: String,
    at: i64,
    announced: bool,
    taken: bool,
}

struct NodeSeen {
    device: String,
    capable: bool,
}

/// By epoch, so nothing outlives a revocation.
pub(super) struct Refreshes {
    asked: HashMap<String, Asked>,
    failed: HashMap<String, (ReadFailure, i64)>,
    nodes: HashMap<(String, String), NodeSeen>,
    limiter: crate::security::RateLimiter,
}

impl Refreshes {
    pub fn new() -> Self {
        Self {
            asked: HashMap::new(),
            failed: HashMap::new(),
            nodes: HashMap::new(),
            limiter: crate::security::RateLimiter::new(REFRESH_PER_MINUTE, 60_000),
        }
    }

    fn live(&self, epoch: &str, now: i64) -> Option<&Asked> {
        self.asked
            .get(epoch)
            .filter(|a| now - a.at < REFRESH_COOLDOWN_MS)
    }
}

impl ManageCore {
    /// The caller has checked that `device` may read the scope and that the Mac is online.
    pub fn ask_refresh(&mut self, key: &ScopeKey, device: &str) -> ManageResult<RefreshState> {
        let epoch = self
            .scope(key)
            .map(|s| s.epoch.clone())
            .ok_or(ManageCode::NotAuthorized)?;
        let now = self.clock.mono();
        if self.refreshes.live(&epoch, now).is_some() {
            return Ok(RefreshState::Pending);
        }
        let failed = self.refreshes.failed.contains_key(&epoch);
        let checked = self.copy_info(key).map(|c| c.checked_at_ms);
        if !failed && checked.is_ok_and(|at| self.clock.wall() - at < REFRESH_COOLDOWN_MS) {
            return Ok(RefreshState::Recent);
        }
        let bot = format!(
            "{}\n{}\n{}\n{:?}",
            key.tenant, key.owner, key.bot, key.data_type
        );
        if self.refreshes.limiter.consume(&bot, now).is_err() {
            return Err(ManageCode::RateLimited.into());
        }
        let asked = Asked {
            by: device.to_string(),
            at: now,
            announced: false,
            taken: false,
        };
        self.refreshes.asked.insert(epoch, asked);
        Ok(RefreshState::Requested)
    }

    fn waiting_for(&self, tenant: &str, node: &str, device: &str) -> Vec<ScopeRow> {
        let now = self.clock.mono();
        self.scopes()
            .iter()
            .filter(|s| {
                s.key.tenant == tenant && s.key.source_node == node && s.source_device == device
            })
            .filter(|s| self.refreshes.live(&s.epoch, now).is_some_and(|a| !a.taken))
            .cloned()
            .collect()
    }

    /// Whether the node should fetch requests. `once` answers only for requests that were not
    /// announced this way before, so that a waiting call is ended once and not again and again.
    pub fn refresh_waiting(&mut self, tenant: &str, node: &str, device: &str, once: bool) -> bool {
        let waiting = self.waiting_for(tenant, node, device);
        let mut any = false;
        for scope in waiting {
            if let Some(asked) = self.refreshes.asked.get_mut(&scope.epoch) {
                any |= !once || !asked.announced;
                asked.announced |= once;
            }
        }
        any
    }

    /// Hands every waiting request to the Mac behind the node. `live` checks the asking device.
    pub fn take_refreshes(
        &mut self,
        tenant: &str,
        node: &str,
        device: &str,
        live: impl Fn(&ManageCore, &ScopeKey, &str) -> bool,
    ) -> Vec<RefreshJob> {
        let mut jobs = Vec::new();
        for scope in self.waiting_for(tenant, node, device) {
            let Some(by) = self.refreshes.asked.get(&scope.epoch).map(|a| a.by.clone()) else {
                continue;
            };
            if !live(self, &scope.key, &by) {
                self.refreshes.asked.remove(&scope.epoch);
                continue;
            }
            if let Some(asked) = self.refreshes.asked.get_mut(&scope.epoch) {
                asked.taken = true;
            }
            jobs.push(RefreshJob {
                scope: scope.key.reference(),
                epoch: scope.epoch,
                requested_by: by,
            });
        }
        jobs
    }

    /// The Mac could not read. The old copy stays.
    pub fn refresh_failed(
        &mut self,
        key: &ScopeKey,
        epoch: &str,
        device: &str,
        failure: ReadFailure,
    ) -> ManageResult<()> {
        self.source_scope(key, epoch, device)?;
        self.refreshes.asked.remove(epoch);
        let at = self.clock.wall();
        self.refreshes
            .failed
            .insert(epoch.to_string(), (failure, at));
        Ok(())
    }

    /// There is a new copy, or the present one was confirmed.
    pub(super) fn refresh_done(&mut self, epoch: &str) {
        self.refreshes.asked.remove(epoch);
        self.refreshes.failed.remove(epoch);
    }

    pub fn refresh_view(&self, key: &ScopeKey) -> RefreshView {
        let Some(scope) = self.scope(key) else {
            return RefreshView::default();
        };
        let failed = self.refreshes.failed.get(&scope.epoch);
        RefreshView {
            pending: self
                .refreshes
                .live(&scope.epoch, self.clock.mono())
                .is_some(),
            failure: failed.map(|f| f.0),
            failed_at_ms: failed.map(|f| f.1),
        }
    }

    /// Every node tells with each call whether it knows management.
    pub fn node_seen(&mut self, tenant: &str, node: &str, device: &str, capable: bool) {
        let seen = NodeSeen {
            device: device.to_string(),
            capable,
        };
        self.refreshes
            .nodes
            .insert((tenant.to_string(), node.to_string()), seen);
    }

    /// Unknown until the node has called since the Hub started.
    pub fn node_capable(&self, tenant: &str, node: &str, device: &str) -> Option<bool> {
        self.refreshes
            .nodes
            .get(&(tenant.to_string(), node.to_string()))
            .filter(|n| n.device == device)
            .map(|n| n.capable)
    }

    pub(super) fn clean_refreshes(&mut self) {
        let live: HashSet<String> = self.scopes().iter().map(|s| s.epoch.clone()).collect();
        let now = self.clock.mono();
        self.refreshes
            .asked
            .retain(|epoch, a| live.contains(epoch) && now - a.at < REFRESH_COOLDOWN_MS);
        self.refreshes
            .failed
            .retain(|epoch, _| live.contains(epoch));
    }
}
