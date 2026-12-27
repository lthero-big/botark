//! Idempotent synthetic TS 5-file dataset migration & rollback export with full
//! record-count, SHA-256 digest, and decryption integrity verification.

use crate::crypto::{
    build_connector_aad, decode_master_key, derive_tz2b_vault_key_base64url, sha256_hex,
    unseal_record_secret,
};
use crate::error::{HubError, HubResult};
use crate::models::{
    ContentSlotsSnapshot, EventLogSnapshot, SecurityStateSnapshot, UserAuthStateSnapshot,
    VaultSnapshotFile,
};
use crate::storage::{EncryptedFileStorageBackend, StorageBackend};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MigrationVerification {
    pub user_count: usize,
    pub device_count: usize,
    pub audit_entry_count: usize,
    pub conversation_count: usize,
    pub message_count: usize,
    pub event_count: usize,
    pub content_slot_count: usize,
    pub connector_count: usize,
    pub verified_sealed_connectors: usize,
    pub event_log_sha256: String,
    pub content_slots_sha256: String,
    pub security_state_sha256: String,
    pub users_state_sha256: String,
    pub connectors_vault_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationReport {
    pub ok: bool,
    pub direction: String,
    pub source_backend: String,
    pub target_backend: String,
    pub hub_id: String,
    pub source_summary: MigrationVerification,
    pub target_summary: MigrationVerification,
    pub digests_match: bool,
}

fn compute_verification(
    event_log: &EventLogSnapshot,
    content_slots: &ContentSlotsSnapshot,
    security_state: &SecurityStateSnapshot,
    users_state: &UserAuthStateSnapshot,
    vault: &VaultSnapshotFile,
    vault_master_key_bytes: &[u8; 32],
) -> HubResult<MigrationVerification> {
    let mut verified_sealed = 0usize;
    for rec in &vault.records {
        if let Some(ref sealed) = rec.sealed_secret {
            let aad = build_connector_aad(
                &rec.tenant_id,
                &rec.hub_id,
                &rec.provider_id,
                &rec.account_id,
                &rec.bot_id,
                &rec.connector_id,
                rec.key_version,
            );
            let _ = unseal_record_secret(sealed, vault_master_key_bytes, &aad)?;
            verified_sealed += 1;
        }
    }

    let message_count: usize = event_log
        .messages_by_conversation
        .values()
        .map(|v| v.len())
        .sum();

    fn sort_json_value(v: serde_json::Value) -> serde_json::Value {
        match v {
            serde_json::Value::Object(map) => {
                let mut sorted: std::collections::BTreeMap<String, serde_json::Value> =
                    std::collections::BTreeMap::new();
                for (k, val) in map {
                    sorted.insert(k, sort_json_value(val));
                }
                let mut out = serde_json::Map::new();
                for (k, val) in sorted {
                    out.insert(k, val);
                }
                serde_json::Value::Object(out)
            }
            serde_json::Value::Array(arr) => {
                serde_json::Value::Array(arr.into_iter().map(sort_json_value).collect())
            }
            other => other,
        }
    }

    fn canonical_sha<T: Serialize>(v: &T) -> HubResult<String> {
        let val = serde_json::to_value(v)
            .map_err(|e| HubError::internal(format!("Canonical serialize error: {}", e)))?;
        let sorted = sort_json_value(val);
        let s = serde_json::to_string(&sorted)
            .map_err(|e| HubError::internal(format!("Canonical serialize error: {}", e)))?;
        Ok(sha256_hex(&s))
    }

    Ok(MigrationVerification {
        user_count: users_state.users.len(),
        device_count: security_state.devices.len(),
        audit_entry_count: security_state.audit_log.len(),
        conversation_count: event_log.conversations.len(),
        message_count,
        event_count: event_log.events.len(),
        content_slot_count: content_slots.slots.len(),
        connector_count: vault.records.len(),
        verified_sealed_connectors: verified_sealed,
        event_log_sha256: canonical_sha(event_log)?,
        content_slots_sha256: canonical_sha(content_slots)?,
        security_state_sha256: canonical_sha(security_state)?,
        users_state_sha256: canonical_sha(users_state)?,
        connectors_vault_sha256: canonical_sha(vault)?,
    })
}

fn load_all_domains(
    backend: &dyn StorageBackend,
    hub_id: &str,
) -> HubResult<(
    EventLogSnapshot,
    ContentSlotsSnapshot,
    SecurityStateSnapshot,
    UserAuthStateSnapshot,
    VaultSnapshotFile,
)> {
    let event_log = backend.load_event_log()?.unwrap_or_default();
    let content_slots = backend.load_content_slots()?.unwrap_or_default();
    let security_state = backend
        .load_security_state()?
        .unwrap_or_else(|| SecurityStateSnapshot::new_with_secret(crate::crypto::random_base64url(32)));
    let users_state = backend.load_users_state()?.unwrap_or_default();
    let vault = backend
        .load_connectors_vault()?
        .unwrap_or_else(|| VaultSnapshotFile::empty(hub_id));
    Ok((event_log, content_slots, security_state, users_state, vault))
}

/// Idempotently migrates a TS 5-file encrypted directory into any `StorageBackend`
/// (such as `SqliteStorageBackend` or a target `EncryptedFileStorageBackend`), verifying
/// record counts, per-connector sealed secret decryption, and SHA-256 digests.
pub fn migrate_ts_dir_to_backend(
    from_ts_dir: impl AsRef<Path>,
    target: &dyn StorageBackend,
    master_key_base64url: &str,
    hub_id: &str,
) -> HubResult<MigrationReport> {
    let source = EncryptedFileStorageBackend::new(from_ts_dir, master_key_base64url, hub_id)?;
    let vault_key_b64 = derive_tz2b_vault_key_base64url(master_key_base64url, hub_id)?;
    let vault_key_bytes = decode_master_key(&vault_key_b64)?;

    let (ev, slots, sec, users, vault) = load_all_domains(&source, hub_id)?;
    let source_summary = compute_verification(&ev, &slots, &sec, &users, &vault, &vault_key_bytes)?;

    target.save_event_log(&ev)?;
    target.save_content_slots(&slots)?;
    target.save_security_state(&sec)?;
    target.save_users_state(&users)?;
    target.save_connectors_vault(&vault)?;
    for att_id in source.list_attachment_blob_ids()? {
        if let Some(env_json) = source.export_attachment_envelope(&att_id)? {
            target.import_attachment_envelope(&att_id, &env_json)?;
        }
    }

    // Reload from target and verify byte/schema/decryption integrity
    let (ev2, slots2, sec2, users2, vault2) = load_all_domains(target, hub_id)?;
    let target_summary =
        compute_verification(&ev2, &slots2, &sec2, &users2, &vault2, &vault_key_bytes)?;
    let digests_match = source_summary == target_summary;
    if !digests_match {
        return Err(HubError::internal(
            "Migration verification failed: target snapshot digests do not match source",
        ));
    }

    Ok(MigrationReport {
        ok: true,
        direction: "ts_to_rust".to_string(),
        source_backend: source.backend_name().to_string(),
        target_backend: target.backend_name().to_string(),
        hub_id: hub_id.to_string(),
        source_summary,
        target_summary,
        digests_match,
    })
}

/// Exports any Rust Hub `StorageBackend` back into a TS-compatible 5-file encrypted directory
/// (`0700` dir, `0600` files, `botark-hub-enc-v1` + HKDF TZ2B) for lossless rollback.
pub fn export_backend_to_ts_dir(
    source: &dyn StorageBackend,
    to_ts_dir: impl AsRef<Path>,
    master_key_base64url: &str,
    hub_id: &str,
) -> HubResult<MigrationReport> {
    let target = EncryptedFileStorageBackend::new(to_ts_dir, master_key_base64url, hub_id)?;
    let vault_key_b64 = derive_tz2b_vault_key_base64url(master_key_base64url, hub_id)?;
    let vault_key_bytes = decode_master_key(&vault_key_b64)?;

    let (ev, slots, sec, users, vault) = load_all_domains(source, hub_id)?;
    let source_summary = compute_verification(&ev, &slots, &sec, &users, &vault, &vault_key_bytes)?;

    target.save_event_log(&ev)?;
    target.save_content_slots(&slots)?;
    target.save_security_state(&sec)?;
    target.save_users_state(&users)?;
    target.save_connectors_vault(&vault)?;
    for att_id in source.list_attachment_blob_ids()? {
        if let Some(env_json) = source.export_attachment_envelope(&att_id)? {
            target.import_attachment_envelope(&att_id, &env_json)?;
        }
    }

    let (ev2, slots2, sec2, users2, vault2) = load_all_domains(&target, hub_id)?;
    let target_summary =
        compute_verification(&ev2, &slots2, &sec2, &users2, &vault2, &vault_key_bytes)?;
    let digests_match = source_summary == target_summary;
    if !digests_match {
        return Err(HubError::internal(
            "Rollback export verification failed: exported 5-file digests do not match source",
        ));
    }

    Ok(MigrationReport {
        ok: true,
        direction: "rust_to_ts_rollback".to_string(),
        source_backend: source.backend_name().to_string(),
        target_backend: target.backend_name().to_string(),
        hub_id: hub_id.to_string(),
        source_summary,
        target_summary,
        digests_match,
    })
}
