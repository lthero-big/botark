//! Chunked, encrypted snapshot copies.
//!
//! A copy becomes visible through one index write after all chunks arrived and the authorization
//! was checked again under the same lock revocation uses. A file the index does not name cannot be
//! read and is deleted at the next start, so a late upload never revives a revoked copy.

use super::io;
use super::state::{ManageCore, Vault};
use super::types::*;
use crate::crypto::{random_hex, sha256_bytes_hex};
use crate::security::scan_value_for_secrets;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub const CHUNK_BYTES: usize = 128 * 1024;
pub const BUCKET_CAPACITY: i64 = 1024 * 1024;
pub const BUCKET_PER_MINUTE: i64 = 512 * 1024;
pub const NODE_STAGING_LIMIT: u64 = 4 * 1024 * 1024;
pub const ACCOUNT_COPY_LIMIT: u64 = 32 * 1024 * 1024;
pub const STAGING_IDLE_MS: i64 = 15 * 60_000;
pub const COPY_TTL_MS: i64 = 30 * 24 * 60 * 60_000;
pub const INDEX_FLUSH_MS: i64 = 10 * 60_000;
/// A waiting upload keeps its place in the queue this long after its last attempt.
const QUEUE_ACTIVE_MS: i64 = 30_000;
const STAGING_RETRY_MS: i64 = 5_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChunkSpec {
    pub bytes: usize,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BeginUpload {
    pub scope: ScopeRef,
    pub epoch: String,
    pub snapshot_seq: u64,
    pub total_bytes: usize,
    pub sha256: String,
    pub chunks: Vec<ChunkSpec>,
    /// The device whose page asked for this refresh. Its read grant is checked again on commit.
    #[serde(default)]
    pub requested_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadStatus {
    pub upload_id: String,
    /// Chunks still to be sent. After a lost connection the upload continues here.
    pub missing: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DigestItem {
    pub scope: ScopeRef,
    pub epoch: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyInfo {
    pub scope: ScopeRef,
    pub snapshot_seq: u64,
    pub total_bytes: usize,
    pub sha256: String,
    pub published_at_ms: i64,
    pub checked_at_ms: i64,
}

/// What became of a complete upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Committed {
    Published(CopyInfo),
    /// Nothing was published. The positions in `items` that look like they hold a secret; empty
    /// if it is somewhere else. The Mac hides these entries and uploads again.
    Secrets(Vec<usize>),
}

/// The Mac has looked already; this is the second look with the rules of the Hub.
fn find_secrets(content: &[u8]) -> Option<Vec<usize>> {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(content) else {
        let text = String::from_utf8_lossy(content);
        let hit = !crate::security::scan_text_for_secrets(&text, "copy").is_empty();
        return hit.then(Vec::new);
    };
    if scan_value_for_secrets(&value, "copy", 0).is_empty() {
        return None;
    }
    let items = value["items"].as_array().map_or(&[][..], Vec::as_slice);
    Some(
        items
            .iter()
            .enumerate()
            .filter(|(_, item)| !scan_value_for_secrets(item, "item", 0).is_empty())
            .map(|(n, _)| n)
            .collect(),
    )
}

/// Short names: the whole index is rewritten for every publication.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct CopyEntry {
    #[serde(rename = "s")]
    pub seq: u64,
    #[serde(rename = "b")]
    pub bytes: usize,
    #[serde(rename = "h")]
    pub sha256: String,
    #[serde(rename = "n")]
    pub chunks: usize,
    #[serde(rename = "p")]
    pub published_at_ms: i64,
    #[serde(rename = "c")]
    pub checked_at_ms: i64,
}

/// By epoch. The grant table says which scope an epoch belongs to.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(super) struct CopyIndex {
    pub entries: HashMap<String, CopyEntry>,
}

struct Staging {
    id: String,
    key: ScopeKey,
    request: BeginUpload,
    have: Vec<bool>,
    disk_bytes: u64,
    begun: i64,
    progress: i64,
}

/// Oldest first among those still trying, so a large upload cannot be starved by small ones.
#[derive(Default)]
struct Queue(HashMap<String, (i64, i64)>);

impl Queue {
    fn blocked(&self, id: &str, since: i64, now: i64) -> bool {
        self.0.iter().any(|(other, (other_since, last))| {
            other != id
                && now - last < QUEUE_ACTIVE_MS
                && (*other_since, other.as_str()) < (since, id)
        })
    }
    fn since(&self, id: &str, now: i64) -> i64 {
        match self.0.get(id) {
            Some((since, last)) if now - last < QUEUE_ACTIVE_MS => *since,
            _ => now,
        }
    }
    fn wait(&mut self, id: &str, since: i64, now: i64) {
        self.0.retain(|_, (_, last)| now - *last < QUEUE_ACTIVE_MS);
        self.0.insert(id.to_string(), (since, now));
    }
    fn leave(&mut self, id: &str) {
        self.0.remove(id);
    }
}

/// Limits bytes that really reach the disk, over the whole Hub.
struct Bucket {
    tokens: i64,
    at: i64,
}

impl Bucket {
    fn refill(&mut self, now: i64) {
        let elapsed = (now - self.at).max(0);
        let gained = elapsed.saturating_mul(BUCKET_PER_MINUTE) / 60_000;
        if gained > 0 {
            self.tokens = (self.tokens + gained).min(BUCKET_CAPACITY);
            self.at = now;
        }
    }
}

pub(super) struct Copies {
    pub index: CopyIndex,
    staging: Vec<Staging>,
    begin_queue: HashMap<String, Queue>,
    chunk_queue: Queue,
    bucket: Bucket,
    envelope_overhead: usize,
    dirty: bool,
    flushed: i64,
}

fn file_name(epoch: &str, seq: u64, n: usize) -> String {
    format!("{epoch}-{seq}-{n}.bin")
}

fn is_sha256(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn wait(code: ManageCode, ms: i64) -> ManageError {
    ManageError {
        code,
        retry_after_ms: Some(ms.max(1)),
    }
}

impl Copies {
    pub fn new(vault: &Vault, now: i64) -> Self {
        // Nonce and tag are 28 bytes, 40 characters in base64.
        let empty = vault.seal(&["size"], &[]).map_or(128, |s| s.len());
        Self {
            index: CopyIndex::default(),
            staging: Vec::new(),
            begin_queue: HashMap::new(),
            chunk_queue: Queue::default(),
            bucket: Bucket {
                tokens: BUCKET_CAPACITY,
                at: now,
            },
            envelope_overhead: empty - 40,
            dirty: false,
            flushed: now,
        }
    }

    pub fn clear_staging(&mut self) {
        self.staging.clear();
    }

    fn sealed_len(&self, plain: usize) -> u64 {
        (self.envelope_overhead + (plain + 28).div_ceil(3) * 4) as u64
    }

    fn sealed_total(&self, plain: usize) -> u64 {
        let last = plain % CHUNK_BYTES;
        let full = (plain / CHUNK_BYTES) as u64 * self.sealed_len(CHUNK_BYTES);
        full + if last > 0 { self.sealed_len(last) } else { 0 }
    }
}

fn valid_manifest(r: &BeginUpload) -> bool {
    let sizes_ok = r.chunks.iter().enumerate().all(|(i, c)| {
        is_sha256(&c.sha256)
            && if i + 1 < r.chunks.len() {
                c.bytes == CHUNK_BYTES
            } else {
                (1..=CHUNK_BYTES).contains(&c.bytes)
            }
    });
    r.snapshot_seq > 0
        && is_sha256(&r.sha256)
        && sizes_ok
        && !r.chunks.is_empty()
        && r.chunks.len() <= 8
        && r.chunks.iter().map(|c| c.bytes).sum::<usize>() == r.total_bytes
}

impl ManageCore {
    fn chunk_role<'a>(key: &'a ScopeKey, epoch: &'a str, parts: &'a [String; 4]) -> [&'a str; 12] {
        [
            "copy",
            &key.tenant,
            &key.owner,
            &key.source_node,
            &key.platform_account,
            &key.bot,
            &parts[3],
            epoch,
            &parts[0],
            &parts[1],
            &parts[2],
            "v1",
        ]
    }

    fn role_parts(key: &ScopeKey, seq: u64, n: usize, of: usize) -> [String; 4] {
        [
            seq.to_string(),
            n.to_string(),
            of.to_string(),
            format!("{:?}", key.data_type),
        ]
    }

    /// The scope, if `device` is the Mac behind it and `epoch` is still the current one.
    pub(super) fn source_scope(
        &self,
        key: &ScopeKey,
        epoch: &str,
        device: &str,
    ) -> ManageResult<()> {
        let scope = self.scope(key).ok_or(ManageCode::NotAuthorized)?;
        if scope.source_device != device {
            return Err(ManageCode::SourceOnly.into());
        }
        if scope.epoch != epoch {
            return Err(ManageCode::EpochMismatch.into());
        }
        Ok(())
    }

    fn drop_staging(&mut self, dead: impl Fn(&Staging) -> bool) -> ManageResult<()> {
        let mut files = Vec::new();
        self.copies.staging.retain(|s| {
            if !dead(s) {
                return true;
            }
            files.extend(
                (0..s.have.len())
                    .filter(|n| s.have[*n])
                    .map(|n| file_name(&s.request.epoch, s.request.snapshot_seq, n)),
            );
            false
        });
        if files.is_empty() {
            return Ok(());
        }
        let dir = self.paths.copies();
        self.io
            .remove_all("staging-remove", &dir, files.iter().map(String::as_str))
    }

    pub(super) fn copies_drop_dead_staging(&mut self) {
        let live: HashSet<String> = self.scopes().iter().map(|s| s.epoch.clone()).collect();
        // A file that cannot be removed now is unreferenced and goes at the next start.
        let _ = self.drop_staging(|s| !live.contains(&s.request.epoch));
    }

    pub fn begin_upload(
        &mut self,
        key: ScopeKey,
        request: BeginUpload,
        device: &str,
    ) -> ManageResult<UploadStatus> {
        self.source_scope(&key, &request.epoch, device)?;
        if !valid_manifest(&request) {
            return Err(ManageCode::InvalidRequest.into());
        }
        if request.total_bytes > key.data_type.max_bytes() {
            return Err(ManageCode::TooLarge.into());
        }
        let now = self.clock.mono();
        let _ = self.drop_staging(|s| now - s.progress > STAGING_IDLE_MS);
        if let Some(same) = self.copies.staging.iter().find(|s| s.request == request) {
            return Ok(same.status());
        }
        let published = self.copies.index.entries.get(&request.epoch);
        let staged = self
            .copies
            .staging
            .iter()
            .find(|s| s.key == key)
            .map(|s| s.request.snapshot_seq);
        if published.is_some_and(|e| e.seq >= request.snapshot_seq)
            || staged.is_some_and(|seq| seq >= request.snapshot_seq)
        {
            return Err(ManageCode::StaleSnapshot.into());
        }
        self.drop_staging(|s| s.key == key)?;

        let disk_bytes = self.copies.sealed_total(request.total_bytes);
        let stored: u64 = self
            .scopes()
            .iter()
            .filter(|s| s.key.tenant == key.tenant && s.key.owner == key.owner && s.key != key)
            .filter_map(|s| self.copies.index.entries.get(&s.epoch))
            .map(|e| self.copies.sealed_total(e.bytes))
            .sum();
        if stored + disk_bytes > ACCOUNT_COPY_LIMIT {
            return Err(ManageCode::QuotaFull.into());
        }

        // Room is reserved for the whole upload, so every admitted one can finish.
        let node = format!("{}\n{}", key.tenant, key.source_node);
        let reserved: u64 = self
            .copies
            .staging
            .iter()
            .filter(|s| s.key.tenant == key.tenant && s.key.source_node == key.source_node)
            .map(|s| s.disk_bytes)
            .sum();
        let queue = self.copies.begin_queue.entry(node).or_default();
        let since = queue.since(&request.epoch, now);
        if queue.blocked(&request.epoch, since, now) || reserved + disk_bytes > NODE_STAGING_LIMIT {
            queue.wait(&request.epoch, since, now);
            return Err(wait(ManageCode::StagingFull, STAGING_RETRY_MS));
        }
        queue.leave(&request.epoch);

        let staging = Staging {
            id: random_hex(16),
            key,
            have: vec![false; request.chunks.len()],
            request,
            disk_bytes,
            begun: now,
            progress: now,
        };
        let status = staging.status();
        self.copies.staging.push(staging);
        Ok(status)
    }

    fn staged(&self, id: &str, device: &str) -> ManageResult<usize> {
        let at = self
            .copies
            .staging
            .iter()
            .position(|s| s.id == id)
            .ok_or(ManageCode::UploadNotFound)?;
        let s = &self.copies.staging[at];
        self.source_scope(&s.key, &s.request.epoch, device)?;
        Ok(at)
    }

    /// Used when the live checks before a commit fail.
    pub fn discard_upload(&mut self, id: &str) {
        let _ = self.drop_staging(|s| s.id == id);
    }

    /// The scope an upload belongs to, for the live checks of the caller.
    pub fn upload_scope(&self, id: &str) -> Option<(ScopeKey, Option<String>)> {
        let s = self.copies.staging.iter().find(|s| s.id == id)?;
        Some((s.key.clone(), s.request.requested_by.clone()))
    }

    pub fn put_chunk(
        &mut self,
        id: &str,
        n: usize,
        bytes: &[u8],
        device: &str,
    ) -> ManageResult<UploadStatus> {
        let at = self.staged(id, device)?;
        let now = self.clock.mono();
        let s = &self.copies.staging[at];
        let spec = s.request.chunks.get(n).ok_or(ManageCode::InvalidRequest)?;
        if spec.bytes != bytes.len() || spec.sha256 != sha256_bytes_hex(bytes) {
            return Err(ManageCode::ChunkMismatch.into());
        }
        if s.have[n] {
            return Ok(s.status());
        }
        let need = self.copies.sealed_len(bytes.len()) as i64;
        let begun = s.begun;
        self.copies.bucket.refill(now);
        let tokens = self.copies.bucket.tokens;
        if tokens < need || self.copies.chunk_queue.blocked(id, begun, now) {
            self.copies.chunk_queue.wait(id, begun, now);
            let ms = (need - tokens).max(0) * 60_000 / BUCKET_PER_MINUTE + 250;
            return Err(wait(ManageCode::RateLimited, ms));
        }

        let s = &self.copies.staging[at];
        let parts = Self::role_parts(&s.key, s.request.snapshot_seq, n, s.have.len());
        let sealed = self
            .vault
            .seal(&Self::chunk_role(&s.key, &s.request.epoch, &parts), bytes)?;
        let path = self
            .paths
            .copies()
            .join(file_name(&s.request.epoch, s.request.snapshot_seq, n));
        self.copies.bucket.tokens -= sealed.len() as i64;
        self.copies.chunk_queue.leave(id);
        self.io.replace("chunk", &path, sealed.as_bytes())?;
        let s = &mut self.copies.staging[at];
        s.have[n] = true;
        s.progress = now;
        Ok(s.status())
    }

    fn read_chunks(
        &self,
        key: &ScopeKey,
        epoch: &str,
        seq: u64,
        count: usize,
    ) -> ManageResult<Vec<u8>> {
        let mut out = Vec::new();
        for n in 0..count {
            let parts = Self::role_parts(key, seq, n, count);
            let raw = io::read_optional(&self.paths.copies().join(file_name(epoch, seq, n)))?
                .ok_or(ManageCode::CopyUnavailable)?;
            let plain = self
                .vault
                .open(&Self::chunk_role(key, epoch, &parts), &raw)
                .ok_or(ManageCode::CopyUnavailable)?;
            out.extend_from_slice(&plain);
        }
        Ok(out)
    }

    /// Publishes with one index write. The caller holds the lock that revocation needs and has
    /// checked the source, and the requesting device if there is one.
    pub fn commit_upload(&mut self, id: &str, device: &str) -> ManageResult<Committed> {
        let at = self.staged(id, device)?;
        let s = &self.copies.staging[at];
        if s.have.iter().any(|h| !h) {
            return Err(ManageCode::Incomplete.into());
        }
        let (key, request) = (s.key.clone(), s.request.clone());
        let content = self.read_chunks(
            &key,
            &request.epoch,
            request.snapshot_seq,
            request.chunks.len(),
        );
        let content = content.ok().filter(|c| {
            c.len() == request.total_bytes && hex::encode(Sha256::digest(c)) == request.sha256
        });
        let Some(content) = content else {
            self.drop_staging(|s| s.id == id)?;
            return Err(ManageCode::HashMismatch.into());
        };
        if let Some(items) = find_secrets(&content) {
            self.drop_staging(|s| s.id == id)?;
            return Ok(Committed::Secrets(items));
        }
        let now = self.clock.wall();
        let entry = CopyEntry {
            seq: request.snapshot_seq,
            bytes: request.total_bytes,
            sha256: request.sha256.clone(),
            chunks: request.chunks.len(),
            published_at_ms: now,
            checked_at_ms: now,
        };
        let previous = self
            .copies
            .index
            .entries
            .insert(request.epoch.clone(), entry.clone());
        if let Err(e) = self.save_index() {
            // Unknown whether the new index is on disk. Both versions are valid and authorized;
            // keep the one readers know until the source tries again.
            match previous {
                Some(p) => self.copies.index.entries.insert(request.epoch.clone(), p),
                None => self.copies.index.entries.remove(&request.epoch),
            };
            return Err(e);
        }
        self.copies.staging.retain(|s| s.id != id);
        if let Some(old) = previous {
            // Published already. What is left behind is unreadable and goes later.
            let _ = self.remove_copy_files(&[(request.epoch.clone(), old)]);
        }
        self.refresh_done(&request.epoch);
        Ok(Committed::Published(info(&key, &entry)))
    }

    fn save_index(&mut self) -> ManageResult<()> {
        let plain =
            serde_json::to_vec(&self.copies.index).map_err(|_| ManageCode::StorageFailed)?;
        let sealed = self.vault.seal(&["index"], &plain)?;
        // May go negative: the following chunks wait for it.
        let now = self.clock.mono();
        self.copies.bucket.refill(now);
        self.copies.bucket.tokens -= sealed.len() as i64;
        self.io
            .replace("copies-index", &self.paths.index(), sealed.as_bytes())?;
        self.copies.dirty = false;
        self.copies.flushed = now;
        Ok(())
    }

    fn remove_copy_files(&self, copies: &[(String, CopyEntry)]) -> ManageResult<()> {
        let names: Vec<String> = copies
            .iter()
            .flat_map(|(epoch, e)| (0..e.chunks).map(move |n| file_name(epoch, e.seq, n)))
            .collect();
        self.io.remove_all(
            "copy-remove",
            &self.paths.copies(),
            names.iter().map(String::as_str),
        )
    }

    fn remove_entries(&mut self, dead: impl Fn(&str, &CopyEntry) -> bool) -> ManageResult<()> {
        let gone: Vec<(String, CopyEntry)> = self
            .copies
            .index
            .entries
            .iter()
            .filter(|(epoch, e)| dead(epoch, e))
            .map(|(epoch, e)| (epoch.clone(), e.clone()))
            .collect();
        if gone.is_empty() {
            return Ok(());
        }
        for (epoch, _) in &gone {
            self.copies.index.entries.remove(epoch);
        }
        if let Err(e) = self.save_index() {
            // Still listed on disk, so keep it here too and let the next attempt remove it.
            self.copies.index.entries.extend(gone);
            return Err(e);
        }
        self.remove_copy_files(&gone)
    }

    /// Drops every copy whose epoch the grant table no longer has.
    pub(super) fn purge_orphans(&mut self) -> ManageResult<()> {
        let live: HashSet<String> = self.scopes().iter().map(|s| s.epoch.clone()).collect();
        self.remove_entries(|epoch, _| !live.contains(epoch))
    }

    pub(super) fn remove_unreferenced(&mut self) -> ManageResult<()> {
        let published = self
            .copies
            .index
            .entries
            .iter()
            .map(|(epoch, e)| (epoch, e.seq, e.chunks));
        let staged = self
            .copies
            .staging
            .iter()
            .map(|s| (&s.request.epoch, s.request.snapshot_seq, s.have.len()));
        let named: HashSet<String> = published
            .chain(staged)
            .flat_map(|(epoch, seq, count)| (0..count).map(move |n| file_name(epoch, seq, n)))
            .collect();
        let dir = self.paths.copies();
        let present = io::list(&dir)?;
        let stale: Vec<&str> = present
            .iter()
            .filter(|n| !named.contains(*n))
            .map(String::as_str)
            .collect();
        if stale.is_empty() {
            return Ok(());
        }
        self.io.remove_all("copy-remove", &dir, stale)
    }

    pub(super) fn maintain_copies(&mut self) -> ManageResult<()> {
        let now = self.clock.mono();
        self.drop_staging(|s| now - s.progress > STAGING_IDLE_MS)?;
        let wall = self.clock.wall();
        self.remove_entries(|_, e| expired(e, wall))?;
        if self.copies.dirty && now - self.copies.flushed >= INDEX_FLUSH_MS {
            self.save_index()?;
        }
        Ok(())
    }

    /// Metadata of one copy, or why there is none.
    pub fn copy_info(&self, key: &ScopeKey) -> ManageResult<CopyInfo> {
        let scope = self.scope(key).ok_or(ManageCode::NotAuthorized)?;
        let entry = self
            .copies
            .index
            .entries
            .get(&scope.epoch)
            .filter(|e| !expired(e, self.clock.wall()))
            .ok_or(ManageCode::CopyNotFound)?;
        Ok(info(key, entry))
    }

    /// Decrypted content plus the epoch it belongs to. The caller must check the grant again
    /// before returning it.
    pub fn read_copy(&self, key: &ScopeKey) -> ManageResult<(CopyInfo, String, Vec<u8>)> {
        let info = self.copy_info(key)?;
        let epoch = self
            .scope(key)
            .map(|s| s.epoch.clone())
            .ok_or(ManageCode::NotAuthorized)?;
        let chunks = info.total_bytes.div_ceil(CHUNK_BYTES);
        let content = self.read_chunks(key, &epoch, info.snapshot_seq, chunks)?;
        Ok((info, epoch, content))
    }

    /// One request per node instead of one per copy. Returns which copies need an upload.
    pub fn compare_digests(
        &mut self,
        items: &[(ScopeKey, &DigestItem)],
        device: &str,
    ) -> Vec<&'static str> {
        let wall = self.clock.wall();
        items
            .iter()
            .map(|(key, item)| {
                if self.source_scope(key, &item.epoch, device).is_err() {
                    return "disabled";
                }
                let dir = self.paths.copies();
                let status = match self.copies.index.entries.get_mut(&item.epoch) {
                    // An index entry without its files would never be repaired otherwise.
                    Some(e)
                        if e.sha256 == item.sha256
                            && !expired(e, wall)
                            && (0..e.chunks)
                                .all(|n| dir.join(file_name(&item.epoch, e.seq, n)).exists()) =>
                    {
                        e.checked_at_ms = wall;
                        self.copies.dirty = true;
                        "current"
                    }
                    _ => "needed",
                };
                if status == "current" {
                    self.refresh_done(&item.epoch);
                }
                status
            })
            .collect()
    }

    /// For tests: bytes that may be written right now.
    pub fn upload_quota(&mut self) -> i64 {
        let now = self.clock.mono();
        self.copies.bucket.refill(now);
        self.copies.bucket.tokens
    }
}

impl Staging {
    fn status(&self) -> UploadStatus {
        UploadStatus {
            upload_id: self.id.clone(),
            missing: (0..self.have.len()).filter(|n| !self.have[*n]).collect(),
        }
    }
}

fn expired(e: &CopyEntry, wall: i64) -> bool {
    wall - e.checked_at_ms > COPY_TTL_MS
}

fn info(key: &ScopeKey, e: &CopyEntry) -> CopyInfo {
    CopyInfo {
        scope: key.reference(),
        snapshot_seq: e.seq,
        total_bytes: e.bytes,
        sha256: e.sha256.clone(),
        published_at_ms: e.published_at_ms,
        checked_at_ms: e.checked_at_ms,
    }
}
