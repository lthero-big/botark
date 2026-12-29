//! Pluggable minimal `StorageBackend` trait (zero external DB process lock-in).
//!
//! Implementations:
//! - `InMemoryStorageBackend`: pure in-memory backend for unit tests.
//! - `EncryptedFileStorageBackend`: default TS-compatible 5-file atomic `0600` AES-256-GCM
//!   (`botark-hub-enc-v1` + HKDF TZ2B for `connectors-vault.json`) directory backend.
//! - `SqliteStorageBackend`: embedded local SQLite (`rusqlite` bundled) backend with
//!   encrypted state storage + local metadata indexes.

pub mod encrypted_files;
pub mod migration;
pub mod sqlite_backend;

use crate::error::{HubError, HubResult};
use crate::models::{
    ContentSlotsSnapshot, EventLogSnapshot, SecurityStateSnapshot, UserAuthStateSnapshot,
    VaultSnapshotFile,
};
use std::collections::HashMap;
use std::sync::RwLock;

pub use encrypted_files::EncryptedFileStorageBackend;
pub use migration::{
    export_backend_to_ts_dir, migrate_ts_dir_to_backend, MigrationReport, MigrationVerification,
};
pub use sqlite_backend::SqliteStorageBackend;

/// Strict opaque attachment ID validator (`^att_[a-f0-9]{16,32}$`).
/// Rejects path traversal, separators, dots, NUL bytes, and unexpected characters.
pub fn is_valid_attachment_id(attachment_id: &str) -> bool {
    let Some(hex_part) = attachment_id.strip_prefix("att_") else {
        return false;
    };
    let len = hex_part.len();
    (16..=32).contains(&len)
        && hex_part
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub fn validate_attachment_id(attachment_id: &str) -> HubResult<()> {
    if !is_valid_attachment_id(attachment_id) {
        return Err(HubError::new(
            "INVALID_ATTACHMENT_ID",
            "Invalid attachmentId format",
            http::StatusCode::BAD_REQUEST,
        ));
    }
    Ok(())
}

/// Strict opaque artifact ID validator (`^art_[a-f0-9]{16,32}$`, or legacy read-only `^att_[a-f0-9]{16,32}$`).
pub fn is_valid_artifact_id(artifact_id: &str) -> bool {
    if is_valid_attachment_id(artifact_id) {
        return true;
    }
    let Some(hex_part) = artifact_id.strip_prefix("art_") else {
        return false;
    };
    let len = hex_part.len();
    (16..=32).contains(&len)
        && hex_part
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub fn validate_artifact_id(artifact_id: &str) -> HubResult<()> {
    if !is_valid_artifact_id(artifact_id) {
        return Err(HubError::new(
            "INVALID_ARTIFACT_ID",
            "Invalid artifactId format",
            http::StatusCode::BAD_REQUEST,
        ));
    }
    Ok(())
}

pub trait StorageBackend: Send + Sync {
    /// False selects the original integrated security snapshot backend.
    fn save_replay(&self, _: &crate::replay::ReplaySnapshot) -> HubResult<bool> {
        Ok(false)
    }

    fn backend_name(&self) -> &'static str;

    fn load_event_log(&self) -> HubResult<Option<EventLogSnapshot>>;
    fn save_event_log(&self, snapshot: &EventLogSnapshot) -> HubResult<()>;

    fn load_content_slots(&self) -> HubResult<Option<ContentSlotsSnapshot>>;
    fn save_content_slots(&self, snapshot: &ContentSlotsSnapshot) -> HubResult<()>;

    fn load_security_state(&self) -> HubResult<Option<SecurityStateSnapshot>>;
    fn save_security_state(&self, snapshot: &SecurityStateSnapshot) -> HubResult<()>;

    fn load_users_state(&self) -> HubResult<Option<UserAuthStateSnapshot>>;
    fn backup_users_v1(&self) -> HubResult<()> {
        Ok(())
    }
    fn save_users_state(&self, snapshot: &UserAuthStateSnapshot) -> HubResult<()>;

    fn load_connectors_vault(&self) -> HubResult<Option<VaultSnapshotFile>>;
    fn save_connectors_vault(&self, snapshot: &VaultSnapshotFile) -> HubResult<()>;

    fn put_attachment_blob(&self, attachment_id: &str, aad: &str, bytes: &[u8]) -> HubResult<()>;
    fn get_attachment_blob(&self, attachment_id: &str, aad: &str) -> HubResult<Option<Vec<u8>>>;
    fn delete_attachment_blob(&self, attachment_id: &str) -> HubResult<()>;
    fn list_attachment_blob_ids(&self) -> HubResult<Vec<String>>;
    fn export_attachment_envelope(&self, attachment_id: &str) -> HubResult<Option<String>>;
    fn import_attachment_envelope(&self, attachment_id: &str, envelope_json: &str) -> HubResult<()>;
}

#[derive(Default)]
struct InMemoryState {
    event_log: Option<EventLogSnapshot>,
    content_slots: Option<ContentSlotsSnapshot>,
    security_state: Option<SecurityStateSnapshot>,
    users_state: Option<UserAuthStateSnapshot>,
    connectors_vault: Option<VaultSnapshotFile>,
    attachment_blobs: HashMap<String, (String, Vec<u8>)>,
    raw_envelopes: HashMap<String, String>,
}

pub struct InMemoryStorageBackend {
    inner: RwLock<InMemoryState>,
}

impl InMemoryStorageBackend {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(InMemoryState::default()),
        }
    }
}

impl Default for InMemoryStorageBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl StorageBackend for InMemoryStorageBackend {
    fn backend_name(&self) -> &'static str {
        "in-memory"
    }

    fn load_event_log(&self) -> HubResult<Option<EventLogSnapshot>> {
        Ok(self.inner.read().unwrap().event_log.clone())
    }

    fn save_event_log(&self, snapshot: &EventLogSnapshot) -> HubResult<()> {
        self.inner.write().unwrap().event_log = Some(snapshot.clone());
        Ok(())
    }

    fn load_content_slots(&self) -> HubResult<Option<ContentSlotsSnapshot>> {
        Ok(self.inner.read().unwrap().content_slots.clone())
    }

    fn save_content_slots(&self, snapshot: &ContentSlotsSnapshot) -> HubResult<()> {
        self.inner.write().unwrap().content_slots = Some(snapshot.clone());
        Ok(())
    }

    fn load_security_state(&self) -> HubResult<Option<SecurityStateSnapshot>> {
        Ok(self.inner.read().unwrap().security_state.clone())
    }

    fn save_security_state(&self, snapshot: &SecurityStateSnapshot) -> HubResult<()> {
        self.inner.write().unwrap().security_state = Some(snapshot.clone());
        Ok(())
    }

    fn load_users_state(&self) -> HubResult<Option<UserAuthStateSnapshot>> {
        Ok(self.inner.read().unwrap().users_state.clone())
    }

    fn save_users_state(&self, snapshot: &UserAuthStateSnapshot) -> HubResult<()> {
        snapshot.validate_ownership()?;
        self.inner.write().unwrap().users_state = Some(snapshot.clone());
        Ok(())
    }

    fn load_connectors_vault(&self) -> HubResult<Option<VaultSnapshotFile>> {
        Ok(self.inner.read().unwrap().connectors_vault.clone())
    }

    fn save_connectors_vault(&self, snapshot: &VaultSnapshotFile) -> HubResult<()> {
        self.inner.write().unwrap().connectors_vault = Some(snapshot.clone());
        Ok(())
    }

    fn put_attachment_blob(&self, attachment_id: &str, aad: &str, bytes: &[u8]) -> HubResult<()> {
        validate_attachment_id(attachment_id)?;
        self.inner
            .write()
            .unwrap()
            .attachment_blobs
            .insert(attachment_id.to_string(), (aad.to_string(), bytes.to_vec()));
        Ok(())
    }

    fn get_attachment_blob(&self, attachment_id: &str, aad: &str) -> HubResult<Option<Vec<u8>>> {
        validate_attachment_id(attachment_id)?;
        let guard = self.inner.read().unwrap();
        let Some((stored_aad, data)) = guard.attachment_blobs.get(attachment_id) else {
            return Ok(None);
        };
        if stored_aad != aad {
            return Err(HubError::forbidden("Attachment AAD mismatch"));
        }
        Ok(Some(data.clone()))
    }

    fn delete_attachment_blob(&self, attachment_id: &str) -> HubResult<()> {
        validate_attachment_id(attachment_id)?;
        let mut guard = self.inner.write().unwrap();
        guard.attachment_blobs.remove(attachment_id);
        guard.raw_envelopes.remove(attachment_id);
        Ok(())
    }

    fn list_attachment_blob_ids(&self) -> HubResult<Vec<String>> {
        let guard = self.inner.read().unwrap();
        let mut ids: Vec<String> = guard.attachment_blobs.keys().cloned().collect();
        for k in guard.raw_envelopes.keys() {
            if !ids.contains(k) {
                ids.push(k.clone());
            }
        }
        ids.sort();
        Ok(ids)
    }

    fn export_attachment_envelope(&self, attachment_id: &str) -> HubResult<Option<String>> {
        validate_attachment_id(attachment_id)?;
        Ok(self.inner.read().unwrap().raw_envelopes.get(attachment_id).cloned())
    }

    fn import_attachment_envelope(&self, attachment_id: &str, envelope_json: &str) -> HubResult<()> {
        validate_attachment_id(attachment_id)?;
        self.inner
            .write()
            .unwrap()
            .raw_envelopes
            .insert(attachment_id.to_string(), envelope_json.to_string());
        Ok(())
    }
}
