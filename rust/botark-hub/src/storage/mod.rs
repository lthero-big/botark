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

use crate::error::HubResult;
use crate::models::{
    ContentSlotsSnapshot, EventLogSnapshot, SecurityStateSnapshot, UserAuthStateSnapshot,
    VaultSnapshotFile,
};
use std::sync::RwLock;

pub use encrypted_files::EncryptedFileStorageBackend;
pub use migration::{
    export_backend_to_ts_dir, migrate_ts_dir_to_backend, MigrationReport, MigrationVerification,
};
pub use sqlite_backend::SqliteStorageBackend;

pub trait StorageBackend: Send + Sync {
    fn backend_name(&self) -> &'static str;

    fn load_event_log(&self) -> HubResult<Option<EventLogSnapshot>>;
    fn save_event_log(&self, snapshot: &EventLogSnapshot) -> HubResult<()>;

    fn load_content_slots(&self) -> HubResult<Option<ContentSlotsSnapshot>>;
    fn save_content_slots(&self, snapshot: &ContentSlotsSnapshot) -> HubResult<()>;

    fn load_security_state(&self) -> HubResult<Option<SecurityStateSnapshot>>;
    fn save_security_state(&self, snapshot: &SecurityStateSnapshot) -> HubResult<()>;

    fn load_users_state(&self) -> HubResult<Option<UserAuthStateSnapshot>>;
    fn save_users_state(&self, snapshot: &UserAuthStateSnapshot) -> HubResult<()>;

    fn load_connectors_vault(&self) -> HubResult<Option<VaultSnapshotFile>>;
    fn save_connectors_vault(&self, snapshot: &VaultSnapshotFile) -> HubResult<()>;
}

#[derive(Default)]
struct InMemoryState {
    event_log: Option<EventLogSnapshot>,
    content_slots: Option<ContentSlotsSnapshot>,
    security_state: Option<SecurityStateSnapshot>,
    users_state: Option<UserAuthStateSnapshot>,
    connectors_vault: Option<VaultSnapshotFile>,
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
}
