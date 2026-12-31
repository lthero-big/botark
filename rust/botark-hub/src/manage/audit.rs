//! Append-only management audit. Ids and fixed codes only, so no line can carry content.

use super::io::{self, Io};
use super::types::ManageCode;
use crate::models::RequestContext;
use serde::Serialize;
use std::path::PathBuf;

pub const FILE_LIMIT: u64 = 256 * 1024;
pub const FILES: usize = 4;
/// A run of equal refusals is written at the latest after this many.
const MERGE_LIMIT: u64 = 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Entry {
    pub tenant: String,
    pub owner: String,
    pub device: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
    pub event: &'static str,
    pub code: &'static str,
}

#[derive(Serialize)]
struct Line<'a> {
    at: i64,
    count: u64,
    #[serde(flatten)]
    entry: &'a Entry,
}

pub(super) struct AuditLog {
    dir: PathBuf,
    /// The last refusal and how many equal ones followed without being written yet.
    repeated: Option<(Entry, u64, i64)>,
}

impl AuditLog {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            repeated: None,
        }
    }

    fn file(&self, n: usize) -> PathBuf {
        self.dir.join(format!("manage-audit.{n}.log"))
    }

    fn append(&self, io: &Io, at: i64, count: u64, entry: &Entry) {
        let written = (|| {
            let current = self.file(0);
            let size = std::fs::metadata(&current).map_or(0, |m| m.len());
            let mut line = serde_json::to_vec(&Line { at, count, entry })
                .map_err(|_| ManageCode::StorageFailed)?;
            line.push(b'\n');
            if size + line.len() as u64 > FILE_LIMIT {
                for n in (1..FILES).rev() {
                    if self.file(n - 1).exists() {
                        std::fs::rename(self.file(n - 1), self.file(n))
                            .map_err(|_| ManageCode::StorageFailed)?;
                    }
                }
                io.sync_dir(&self.dir)?;
            }
            io.append("audit", &current, &line)
        })();
        if written.is_err() {
            tracing::warn!(event = entry.event, "Management audit line lost");
        }
    }

    pub fn record(&mut self, io: &Io, at: i64, entry: Entry, refused: bool) {
        if refused {
            if let Some((last, count, latest)) = &mut self.repeated {
                if *last == entry && *count < MERGE_LIMIT {
                    *count += 1;
                    *latest = at;
                    return;
                }
            }
        }
        self.flush(io);
        self.append(io, at, 1, &entry);
        self.repeated = refused.then_some((entry, 0, at));
    }

    /// Writes out the merged refusals.
    pub fn flush(&mut self, io: &Io) {
        if let Some((entry, count, at)) = self.repeated.take() {
            if count > 0 {
                self.append(io, at, count, &entry);
            }
        }
    }
}

impl super::ManageCore {
    pub fn note(
        &mut self,
        ctx: &RequestContext,
        bot: Option<&str>,
        event: &'static str,
        outcome: Result<(), ManageCode>,
    ) {
        let entry = Entry {
            tenant: ctx.tenant_id.clone(),
            owner: ctx.actor_id.clone(),
            device: ctx.device_id.clone(),
            bot: bot.map(String::from),
            event,
            code: outcome.err().map_or("ok", ManageCode::as_str),
        };
        self.audit
            .record(&self.io, self.clock.wall(), entry, outcome.is_err());
    }

    /// Every audit line still kept, oldest first.
    pub fn audit_text(&mut self) -> String {
        self.audit.flush(&self.io);
        let dir = self.paths.audit();
        let mut names = io::list(&dir).unwrap_or_default();
        names.reverse();
        names
            .iter()
            .filter_map(|n| std::fs::read_to_string(dir.join(n)).ok())
            .collect()
    }
}
