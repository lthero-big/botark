//! Atomic `0600` AES-256-GCM (`botark-hub-enc-v1`) 5-file storage backend.
//!
//! Byte-compatible with TS Hub Prototype files under `data_dir` (`0700`):
//! - `event-log.json` (master key)
//! - `content-slots.json` (master key)
//! - `security-state.json` (master key)
//! - `users-state.json` (master key)
//! - `connectors-vault.json` (HKDF-SHA256 TZ2B derived key: `salt=hubId, info="botark-tz2b-vault-v1"`)

use crate::crypto::{
    decode_master_key, decrypt_at_rest, derive_tz2b_vault_key_base64url, encrypt_at_rest, random_hex,
};
use crate::error::{HubError, HubResult};
use crate::models::{
    ContentSlotsSnapshot, EventLogSnapshot, SecurityStateSnapshot, UserAuthStateSnapshot,
    VaultSnapshotFile,
};
use crate::storage::StorageBackend;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

pub const FILE_EVENT_LOG: &str = "event-log.json";
pub const FILE_CONTENT_SLOTS: &str = "content-slots.json";
pub const FILE_SECURITY_STATE: &str = "security-state.json";
pub const FILE_USERS_STATE: &str = "users-state.json";
pub const FILE_CONNECTORS_VAULT: &str = "connectors-vault.json";

pub struct EncryptedFileStorageBackend {
    dir_path: PathBuf,
    master_key: Zeroizing<String>,
    vault_key: Zeroizing<String>,
}

impl EncryptedFileStorageBackend {
    pub fn new(
        dir_path: impl AsRef<Path>,
        master_key_base64url: &str,
        hub_id: &str,
    ) -> HubResult<Self> {
        let _ = decode_master_key(master_key_base64url)?;
        let vault_key = derive_tz2b_vault_key_base64url(master_key_base64url, hub_id)?;
        let dir = dir_path.as_ref().to_path_buf();
        ensure_dir_0700(&dir)?;
        Ok(Self {
            dir_path: dir,
            master_key: Zeroizing::new(master_key_base64url.trim().to_string()),
            vault_key: Zeroizing::new(vault_key),
        })
    }

    pub fn dir_path(&self) -> &Path {
        &self.dir_path
    }

    pub fn vault_key_base64url(&self) -> &str {
        self.vault_key.as_str()
    }

    fn load_encrypted<T: DeserializeOwned>(&self, filename: &str, key: &str) -> HubResult<Option<T>> {
        let path = self.dir_path.join(filename);
        let raw = match fs::read_to_string(&path) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => {
                return Err(HubError::internal(format!(
                    "Failed to read {}: {}",
                    filename, e
                )))
            }
        };
        enforce_file_0600(&path);
        let plaintext = decrypt_at_rest(&raw, key)?;
        let parsed = serde_json::from_str(&plaintext).map_err(|e| {
            HubError::internal(format!("Failed to parse {}: {}", filename, e))
        })?;
        Ok(Some(parsed))
    }

    fn save_encrypted<T: Serialize>(&self, filename: &str, value: &T, key: &str) -> HubResult<()> {
        ensure_dir_0700(&self.dir_path)?;
        let plaintext = serde_json::to_string_pretty(value)
            .map_err(|e| HubError::internal(format!("Failed to serialize {}: {}", filename, e)))?;
        let encrypted = encrypt_at_rest(&plaintext, key)?;
        let path = self.dir_path.join(filename);
        write_atomic_0600(&path, encrypted.as_bytes())
    }
}

pub fn ensure_dir_0700(dir: &Path) -> HubResult<()> {
    fs::create_dir_all(dir)
        .map_err(|e| HubError::internal(format!("Failed to create dir {}: {}", dir.display(), e)))?;
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

pub fn enforce_file_0600(path: &Path) {
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
}

pub fn write_atomic_0600(path: &Path, bytes: &[u8]) -> HubResult<()> {
    if let Some(parent) = path.parent() {
        ensure_dir_0700(parent)?;
    }
    let tmp_name = format!(
        "{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("state"),
        random_hex(8)
    );
    let tmp_path = path.with_file_name(tmp_name);

    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let mut file = opts.open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(HubError::internal(format!(
            "Atomic temp write failed for {}: {}",
            path.display(),
            e
        )));
    }

    enforce_file_0600(&tmp_path);
    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(HubError::internal(format!(
            "Atomic rename failed for {}: {}",
            path.display(),
            e
        )));
    }
    enforce_file_0600(path);
    Ok(())
}

impl StorageBackend for EncryptedFileStorageBackend {
    fn backend_name(&self) -> &'static str {
        "encrypted-files"
    }

    fn load_event_log(&self) -> HubResult<Option<EventLogSnapshot>> {
        self.load_encrypted(FILE_EVENT_LOG, self.master_key.as_str())
    }

    fn save_event_log(&self, snapshot: &EventLogSnapshot) -> HubResult<()> {
        self.save_encrypted(FILE_EVENT_LOG, snapshot, self.master_key.as_str())
    }

    fn load_content_slots(&self) -> HubResult<Option<ContentSlotsSnapshot>> {
        self.load_encrypted(FILE_CONTENT_SLOTS, self.master_key.as_str())
    }

    fn save_content_slots(&self, snapshot: &ContentSlotsSnapshot) -> HubResult<()> {
        self.save_encrypted(FILE_CONTENT_SLOTS, snapshot, self.master_key.as_str())
    }

    fn load_security_state(&self) -> HubResult<Option<SecurityStateSnapshot>> {
        self.load_encrypted(FILE_SECURITY_STATE, self.master_key.as_str())
    }

    fn save_security_state(&self, snapshot: &SecurityStateSnapshot) -> HubResult<()> {
        self.save_encrypted(FILE_SECURITY_STATE, snapshot, self.master_key.as_str())
    }

    fn load_users_state(&self) -> HubResult<Option<UserAuthStateSnapshot>> {
        self.load_encrypted(FILE_USERS_STATE, self.master_key.as_str())
    }

    fn save_users_state(&self, snapshot: &UserAuthStateSnapshot) -> HubResult<()> {
        self.save_encrypted(FILE_USERS_STATE, snapshot, self.master_key.as_str())
    }

    fn load_connectors_vault(&self) -> HubResult<Option<VaultSnapshotFile>> {
        self.load_encrypted(FILE_CONNECTORS_VAULT, self.vault_key.as_str())
    }

    fn save_connectors_vault(&self, snapshot: &VaultSnapshotFile) -> HubResult<()> {
        self.save_encrypted(FILE_CONNECTORS_VAULT, snapshot, self.vault_key.as_str())
    }
}
