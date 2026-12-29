//! Lock order: HubInner (shared for HTTP), then ReplayState. Publish only after durable save.
use crate::{
    crypto::now_ms,
    error::{HubError, HubResult},
    models::*,
    security::{verify_and_advance_replay_window, ReplayGuard, DEFAULT_HTTP_REPLAY_SKEW_MS},
    storage::StorageBackend,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaySnapshot {
    schema_version: u32,
    seen_nonces: Vec<PersistedNonceEntry>,
    windows: Vec<(String, String, ReplayWindowState)>,
}

impl ReplaySnapshot {
    // Rollback binaries may have advanced either half of the same window.
    pub(crate) fn merge(self, cold: &mut SecurityStateSnapshot) -> HubResult<()> {
        if self.schema_version != 1 {
            return Err(HubError::internal("Unsupported replay snapshot"));
        }
        let mut entries = std::collections::BTreeMap::new();
        for n in cold.seen_nonces.drain(..).chain(self.seen_nonces) {
            let exp = entries.entry(n.key).or_insert(0);
            *exp = (*exp).max(n.expires_at_ms);
        }
        let now = now_ms();
        cold.seen_nonces = entries
            .into_iter()
            .filter(|(_, e)| *e > now)
            .map(|(key, expires_at_ms)| PersistedNonceEntry { key, expires_at_ms })
            .collect();
        for (tenant, id, hot) in self.windows {
            if let Some(d) = cold
                .devices
                .iter_mut()
                .find(|d| d.tenant_id == tenant && d.device_id == id)
            {
                let w = &mut d.replay_window;
                let top = w.highest_seq.max(hot.highest_seq);
                let align = |v: &ReplayWindowState| -> HubResult<u64> {
                    let bits = u64::from_str_radix(&v.window_bitmap_hex, 16)
                        .map_err(|_| HubError::internal("Invalid replay window bitmap (expected hexadecimal u64). Restore matching security-state.json and replay-state.json from a verified backup"))?;
                    let shift = top - v.highest_seq;
                    Ok(if shift >= 64 { 0 } else { bits << shift })
                };
                w.window_bitmap_hex = format!("{:x}", align(w)? | align(&hot)?);
                w.highest_seq = top;
            }
        }
        Ok(())
    }
}

#[derive(Clone)]
pub(crate) struct ReplayState {
    guard: ReplayGuard,
    windows: HashMap<(String, String), ReplayWindowState>,
}

impl ReplayState {
    pub fn new(cold: &SecurityStateSnapshot) -> Self {
        Self {
            guard: ReplayGuard::new(DEFAULT_HTTP_REPLAY_SKEW_MS, 8192, &cold.seen_nonces),
            windows: cold
                .devices
                .iter()
                .filter(|d| d.replay_window.highest_seq > 0)
                .map(|d| {
                    (
                        (d.tenant_id.clone(), d.device_id.clone()),
                        d.replay_window.clone(),
                    )
                })
                .collect(),
        }
    }
    pub fn checkpoint(&mut self, cold: &mut SecurityStateSnapshot) {
        cold.seen_nonces = self.guard.export_entries(now_ms());
        for d in &mut cold.devices {
            if let Some(w) = self
                .windows
                .get(&(d.tenant_id.clone(), d.device_id.clone()))
            {
                d.replay_window = w.clone()
            }
        }
    }
    pub fn save(
        &mut self,
        storage: &dyn StorageBackend,
        cold: &SecurityStateSnapshot,
    ) -> HubResult<()> {
        let snapshot = ReplaySnapshot {
            schema_version: 1,
            seen_nonces: self.guard.export_entries(now_ms()),
            windows: self
                .windows
                .iter()
                .map(|((t, id), w)| (t.clone(), id.clone(), w.clone()))
                .collect(),
        };
        if !storage.save_replay(&snapshot)? {
            let mut copy = cold.clone();
            self.checkpoint(&mut copy);
            storage.save_security_state(&copy)?;
        }
        Ok(())
    }
    #[allow(clippy::too_many_arguments)]
    pub fn commit(
        &mut self,
        storage: &dyn StorageBackend,
        cold: &SecurityStateSnapshot,
        tenant: &str,
        id: &str,
        scope: &str,
        ts: i64,
        nonce: &str,
        seq: Option<u64>,
    ) -> HubResult<()> {
        let mut next = self.clone();
        next.guard.verify_and_consume(scope, ts, nonce, now_ms())?;
        if let Some(seq) = seq {
            let d = cold
                .devices
                .iter()
                .find(|d| d.tenant_id == tenant && d.device_id == id)
                .ok_or_else(|| {
                    HubError::unauthorized("Device not registered for replay window tracking")
                })?;
            let w = next
                .windows
                .entry((tenant.into(), id.into()))
                .or_insert_with(|| d.replay_window.clone());
            *w = verify_and_advance_replay_window(w, seq)?;
        }
        next.save(storage, cold)?;
        *self = next;
        Ok(())
    }
}
