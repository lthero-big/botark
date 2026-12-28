//! Embedded SQLite local storage backend (`rusqlite` bundled, zero external DB service).
//!
//! Stores all 5 domain snapshots encrypted via AES-256-GCM (`botark-hub-enc-v1`, with HKDF
//! Trust Zone 2B key separation for `connectors-vault`) inside a single `0600` SQLite file,
//! alongside non-secret relational metadata index tables for fast verification & auditing.

use crate::crypto::{
    decode_master_key, decrypt_at_rest, decrypt_attachment_blob, derive_attachment_key_base64url,
    derive_tz2b_vault_key_base64url, encrypt_at_rest, encrypt_attachment_blob, now_ms, sha256_hex,
};
use crate::error::{HubError, HubResult};
use crate::models::{
    ContentSlotsSnapshot, EventLogSnapshot, SecurityStateSnapshot, UserAuthStateSnapshot,
    VaultSnapshotFile,
};
use crate::storage::encrypted_files::{enforce_file_0600, ensure_dir_0700};
use crate::storage::{validate_attachment_id, StorageBackend};
use rusqlite::{params, Connection, OptionalExtension};
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use zeroize::Zeroizing;

pub const SQLITE_FILENAME: &str = "botark-hub.sqlite";

pub struct SqliteStorageBackend {
    db_path: PathBuf,
    conn: Mutex<Connection>,
    master_key: Zeroizing<String>,
    vault_key: Zeroizing<String>,
    attachment_key: Zeroizing<String>,
}

impl SqliteStorageBackend {
    pub fn new(
        dir_path: impl AsRef<Path>,
        master_key_base64url: &str,
        hub_id: &str,
    ) -> HubResult<Self> {
        let _ = decode_master_key(master_key_base64url)?;
        let vault_key = derive_tz2b_vault_key_base64url(master_key_base64url, hub_id)?;
        let attachment_key = derive_attachment_key_base64url(master_key_base64url, hub_id)?;
        let dir = dir_path.as_ref();
        ensure_dir_0700(dir)?;
        let db_path = dir.join(SQLITE_FILENAME);

        let conn = Connection::open(&db_path)
            .map_err(|e| HubError::internal(format!("Failed to open SQLite DB: {}", e)))?;
        enforce_file_0600(&db_path);

        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            PRAGMA foreign_keys = ON;

            CREATE TABLE IF NOT EXISTS encrypted_domains (
                domain TEXT PRIMARY KEY,
                envelope_json TEXT NOT NULL,
                plaintext_sha256 TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS meta_users (
                user_id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                username TEXT NOT NULL,
                account_id TEXT NOT NULL,
                role TEXT NOT NULL,
                disabled INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS meta_devices (
                device_id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                owner_id TEXT NOT NULL,
                platform TEXT NOT NULL,
                revoked_at_ms INTEGER,
                archived_at_ms INTEGER
            );

            CREATE TABLE IF NOT EXISTS meta_conversations (
                conversation_id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                account_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                latest_seq INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS meta_connectors (
                connector_id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                owner_id TEXT NOT NULL,
                provider_id TEXT NOT NULL,
                account_id TEXT NOT NULL,
                bot_id TEXT NOT NULL,
                revoked INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS attachment_blobs (
                attachment_id TEXT PRIMARY KEY,
                envelope_json TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            "#,
        )
        .map_err(|e| HubError::internal(format!("SQLite schema init failed: {}", e)))?;
        let columns = conn
            .prepare("PRAGMA table_info(meta_users)")
            .and_then(|mut q| {
                q.query_map([], |r| r.get::<_, String>(1))?
                    .collect::<rusqlite::Result<Vec<_>>>()
            })
            .map_err(|e| HubError::internal(e.to_string()))?;
        for (name, kind) in [
            ("email_hash", "TEXT"),
            ("email_verified", "INTEGER DEFAULT 0"),
            ("status", "TEXT"),
            ("must_change_password", "INTEGER DEFAULT 0"),
            ("token_version", "INTEGER DEFAULT 1"),
            ("password_updated_at_ms", "INTEGER"),
            ("disabled_at_ms", "INTEGER"),
            ("disabled_by", "TEXT"),
        ] {
            if !columns.iter().any(|c| c == name) {
                conn.execute(
                    &format!("ALTER TABLE meta_users ADD COLUMN {name} {kind}"),
                    [],
                )
                .map_err(|e| HubError::internal(e.to_string()))?;
            }
        }
        enforce_file_0600(&db_path);

        Ok(Self {
            db_path,
            conn: Mutex::new(conn),
            master_key: Zeroizing::new(master_key_base64url.trim().to_string()),
            vault_key: Zeroizing::new(vault_key),
            attachment_key: Zeroizing::new(attachment_key),
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    fn load_domain<T: DeserializeOwned>(&self, domain: &str, key: &str) -> HubResult<Option<T>> {
        let conn = self.conn.lock().unwrap();
        let envelope: Option<String> = conn
            .query_row(
                "SELECT envelope_json FROM encrypted_domains WHERE domain = ?1",
                params![domain],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| HubError::internal(format!("SQLite read failed for {}: {}", domain, e)))?;
        let Some(raw) = envelope else {
            return Ok(None);
        };
        let plaintext = decrypt_at_rest(&raw, key)?;
        let parsed = serde_json::from_str(&plaintext)
            .map_err(|e| HubError::internal(format!("JSON parse failed for {}: {}", domain, e)))?;
        Ok(Some(parsed))
    }

    fn save_domain<T: Serialize>(&self, domain: &str, value: &T, key: &str) -> HubResult<()> {
        let plaintext = serde_json::to_string_pretty(value)
            .map_err(|e| HubError::internal(format!("JSON serialize failed for {}: {}", domain, e)))?;
        let digest = sha256_hex(&plaintext);
        let envelope = encrypt_at_rest(&plaintext, key)?;
        let ts = now_ms();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO encrypted_domains (domain, envelope_json, plaintext_sha256, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(domain) DO UPDATE SET
               envelope_json = excluded.envelope_json,
               plaintext_sha256 = excluded.plaintext_sha256,
               updated_at_ms = excluded.updated_at_ms",
            params![domain, envelope, digest, ts],
        )
        .map_err(|e| HubError::internal(format!("SQLite write failed for {}: {}", domain, e)))?;
        enforce_file_0600(&self.db_path);
        Ok(())
    }

    pub fn domain_counts(&self) -> HubResult<(usize, usize, usize, usize)> {
        let conn = self.conn.lock().unwrap();
        let users: usize = conn
            .query_row("SELECT COUNT(*) FROM meta_users", [], |r| r.get(0))
            .unwrap_or(0);
        let devices: usize = conn
            .query_row("SELECT COUNT(*) FROM meta_devices", [], |r| r.get(0))
            .unwrap_or(0);
        let convs: usize = conn
            .query_row("SELECT COUNT(*) FROM meta_conversations", [], |r| r.get(0))
            .unwrap_or(0);
        let conns: usize = conn
            .query_row("SELECT COUNT(*) FROM meta_connectors", [], |r| r.get(0))
            .unwrap_or(0);
        Ok((users, devices, convs, conns))
    }
}

impl StorageBackend for SqliteStorageBackend {
    fn backend_name(&self) -> &'static str {
        "sqlite"
    }

    fn load_event_log(&self) -> HubResult<Option<EventLogSnapshot>> {
        self.load_domain("event-log", self.master_key.as_str())
    }

    fn save_event_log(&self, snapshot: &EventLogSnapshot) -> HubResult<()> {
        let plaintext = serde_json::to_string_pretty(snapshot)
            .map_err(|e| HubError::internal(format!("JSON serialize failed for event-log: {}", e)))?;
        let digest = sha256_hex(&plaintext);
        let envelope = encrypt_at_rest(&plaintext, self.master_key.as_str())?;
        let ts = now_ms();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn
            .transaction()
            .map_err(|e| HubError::internal(format!("SQLite tx error: {}", e)))?;
        tx.execute(
            "INSERT INTO encrypted_domains (domain, envelope_json, plaintext_sha256, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(domain) DO UPDATE SET
               envelope_json = excluded.envelope_json,
               plaintext_sha256 = excluded.plaintext_sha256,
               updated_at_ms = excluded.updated_at_ms",
            params!["event-log", envelope, digest, ts],
        )
        .map_err(|e| HubError::internal(format!("SQLite write failed for event-log: {}", e)))?;
        tx.execute("DELETE FROM meta_conversations", [])
            .map_err(|e| HubError::internal(e.to_string()))?;
        for c in &snapshot.conversations {
            tx.execute(
                "INSERT INTO meta_conversations (conversation_id, tenant_id, account_id, kind, latest_seq)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![c.conversation_id, c.tenant_id, c.account_id, c.kind, c.latest_seq as i64],
            )
            .map_err(|e| HubError::internal(e.to_string()))?;
        }
        tx.commit()
            .map_err(|e| HubError::internal(format!("SQLite commit error: {}", e)))?;
        enforce_file_0600(&self.db_path);
        Ok(())
    }

    fn load_content_slots(&self) -> HubResult<Option<ContentSlotsSnapshot>> {
        self.load_domain("content-slots", self.master_key.as_str())
    }

    fn save_content_slots(&self, snapshot: &ContentSlotsSnapshot) -> HubResult<()> {
        self.save_domain("content-slots", snapshot, self.master_key.as_str())
    }

    fn load_security_state(&self) -> HubResult<Option<SecurityStateSnapshot>> {
        self.load_domain("security-state", self.master_key.as_str())
    }

    fn save_security_state(&self, snapshot: &SecurityStateSnapshot) -> HubResult<()> {
        self.save_domain("security-state", snapshot, self.master_key.as_str())?;
        let mut conn = self.conn.lock().unwrap();
        let tx = conn
            .transaction()
            .map_err(|e| HubError::internal(format!("SQLite tx error: {}", e)))?;
        tx.execute("DELETE FROM meta_devices", [])
            .map_err(|e| HubError::internal(e.to_string()))?;
        for d in &snapshot.devices {
            tx.execute(
                "INSERT INTO meta_devices (device_id, tenant_id, owner_id, platform, revoked_at_ms, archived_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    d.device_id,
                    d.tenant_id,
                    d.owner_id,
                    d.platform,
                    d.revoked_at_ms,
                    d.archived_at_ms
                ],
            )
            .map_err(|e| HubError::internal(e.to_string()))?;
        }
        tx.commit()
            .map_err(|e| HubError::internal(format!("SQLite commit error: {}", e)))?;
        Ok(())
    }

    fn load_users_state(&self) -> HubResult<Option<UserAuthStateSnapshot>> {
        self.load_domain("users-state", self.master_key.as_str())
    }

    fn backup_users_v1(&self) -> HubResult<()> {
        let envelope: String = self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT envelope_json FROM encrypted_domains WHERE domain='users-state'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| HubError::internal(e.to_string()))?;
        let path = self
            .db_path
            .with_file_name(format!("users-state.v1.{}.bak", now_ms()));
        crate::storage::encrypted_files::write_atomic_0600(&path, envelope.as_bytes())
    }

    fn save_users_state(&self, snapshot: &UserAuthStateSnapshot) -> HubResult<()> {
        snapshot.validate_ownership()?;
        let plaintext = serde_json::to_string_pretty(snapshot)
            .map_err(|e| HubError::internal(e.to_string()))?;
        let envelope = encrypt_at_rest(&plaintext, self.master_key.as_str())?;
        let mut conn = self.conn.lock().unwrap();
        let tx = conn
            .transaction()
            .map_err(|e| HubError::internal(format!("SQLite tx error: {}", e)))?;
        tx.execute("INSERT OR REPLACE INTO encrypted_domains (domain,envelope_json,plaintext_sha256,updated_at_ms) VALUES ('users-state',?1,?2,?3)",params![envelope,sha256_hex(&plaintext),now_ms()]).map_err(|e|HubError::internal(e.to_string()))?;
        tx.execute("DELETE FROM meta_users", [])
            .map_err(|e| HubError::internal(e.to_string()))?;
        for u in &snapshot.users {
            tx.execute(
                "INSERT INTO meta_users (user_id, tenant_id, username, account_id, role, disabled,email_hash,email_verified,status,must_change_password,token_version,password_updated_at_ms,disabled_at_ms,disabled_by)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6,?7,?8,?9,?10,?11,?12,?13,?14)",
                params![
                    u.user_id,
                    u.tenant_id,
                    u.username,
                    u.account_id,
                    u.role,
                    u.disabled,
                    u.email.as_deref().map(sha256_hex),
                    u.email_verified,
                    u.status,
                    u.must_change_password,
                    u.token_version,
                    u.password_updated_at_ms,
                    u.disabled_at_ms,
                    u.disabled_by
                ],
            )
            .map_err(|e| HubError::internal(e.to_string()))?;
        }
        tx.commit()
            .map_err(|e| HubError::internal(format!("SQLite commit error: {}", e)))?;
        Ok(())
    }

    fn load_connectors_vault(&self) -> HubResult<Option<VaultSnapshotFile>> {
        self.load_domain("connectors-vault", self.vault_key.as_str())
    }

    fn save_connectors_vault(&self, snapshot: &VaultSnapshotFile) -> HubResult<()> {
        self.save_domain("connectors-vault", snapshot, self.vault_key.as_str())?;
        let mut conn = self.conn.lock().unwrap();
        let tx = conn
            .transaction()
            .map_err(|e| HubError::internal(format!("SQLite tx error: {}", e)))?;
        tx.execute("DELETE FROM meta_connectors", [])
            .map_err(|e| HubError::internal(e.to_string()))?;
        for c in &snapshot.records {
            tx.execute(
                "INSERT INTO meta_connectors (connector_id, tenant_id, owner_id, provider_id, account_id, bot_id, revoked)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    c.connector_id,
                    c.tenant_id,
                    c.owner_id,
                    c.provider_id,
                    c.account_id,
                    c.bot_id,
                    if c.revoked { 1 } else { 0 }
                ],
            )
            .map_err(|e| HubError::internal(e.to_string()))?;
        }
        tx.commit()
            .map_err(|e| HubError::internal(format!("SQLite commit error: {}", e)))?;
        Ok(())
    }

    fn put_attachment_blob(&self, attachment_id: &str, aad: &str, bytes: &[u8]) -> HubResult<()> {
        validate_attachment_id(attachment_id)?;
        let envelope = encrypt_attachment_blob(bytes, self.attachment_key.as_str(), aad)?;
        let ts = now_ms();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO attachment_blobs (attachment_id, envelope_json, updated_at_ms)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(attachment_id) DO UPDATE SET
               envelope_json = excluded.envelope_json,
               updated_at_ms = excluded.updated_at_ms",
            params![attachment_id, envelope, ts],
        )
        .map_err(|e| HubError::internal(format!("SQLite attachment write failed: {}", e)))?;
        enforce_file_0600(&self.db_path);
        Ok(())
    }

    fn get_attachment_blob(&self, attachment_id: &str, aad: &str) -> HubResult<Option<Vec<u8>>> {
        validate_attachment_id(attachment_id)?;
        let conn = self.conn.lock().unwrap();
        let envelope: Option<String> = conn
            .query_row(
                "SELECT envelope_json FROM attachment_blobs WHERE attachment_id = ?1",
                params![attachment_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| HubError::internal(format!("SQLite attachment read failed: {}", e)))?;
        let Some(raw) = envelope else {
            return Ok(None);
        };
        let bytes = decrypt_attachment_blob(&raw, self.attachment_key.as_str(), aad)?;
        Ok(Some(bytes))
    }

    fn delete_attachment_blob(&self, attachment_id: &str) -> HubResult<()> {
        validate_attachment_id(attachment_id)?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM attachment_blobs WHERE attachment_id = ?1",
            params![attachment_id],
        )
        .map_err(|e| HubError::internal(format!("SQLite attachment delete failed: {}", e)))?;
        Ok(())
    }

    fn list_attachment_blob_ids(&self) -> HubResult<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT attachment_id FROM attachment_blobs ORDER BY attachment_id ASC")
            .map_err(|e| HubError::internal(format!("SQLite list attachments failed: {}", e)))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| HubError::internal(format!("SQLite list attachments query failed: {}", e)))?;
        let mut ids = Vec::new();
        for r in rows.flatten() {
            ids.push(r);
        }
        Ok(ids)
    }

    fn export_attachment_envelope(&self, attachment_id: &str) -> HubResult<Option<String>> {
        validate_attachment_id(attachment_id)?;
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT envelope_json FROM attachment_blobs WHERE attachment_id = ?1",
            params![attachment_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| HubError::internal(format!("SQLite export attachment failed: {}", e)))
    }

    fn import_attachment_envelope(&self, attachment_id: &str, envelope_json: &str) -> HubResult<()> {
        validate_attachment_id(attachment_id)?;
        let ts = now_ms();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO attachment_blobs (attachment_id, envelope_json, updated_at_ms)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(attachment_id) DO UPDATE SET
               envelope_json = excluded.envelope_json,
               updated_at_ms = excluded.updated_at_ms",
            params![attachment_id, envelope_json, ts],
        )
        .map_err(|e| HubError::internal(format!("SQLite import attachment failed: {}", e)))?;
        enforce_file_0600(&self.db_path);
        Ok(())
    }
}
