use botark_hub::crypto::{
    build_connector_aad, decode_master_key, decrypt_at_rest, derive_tz2b_vault_key_base64url,
    encrypt_at_rest, generate_master_key_base64url, hash_password_scrypt, seal_record_secret,
    unseal_record_secret, verify_password_scrypt,
};
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::RequestContext;
use botark_hub::storage::{
    export_backend_to_ts_dir, migrate_ts_dir_to_backend, EncryptedFileStorageBackend,
    SqliteStorageBackend,
};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

fn temp_test_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "botark-rust-hub-test-{}-{}",
        tag,
        botark_hub::crypto::random_hex(6)
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn aes_gcm_envelope_and_hkdf_tz2b_roundtrip_and_tamper_detection() {
    let master = generate_master_key_base64url();
    let plaintext = r#"{"secret":"synthetic-key-1234567890","hello":"world"}"#;
    let encrypted = encrypt_at_rest(plaintext, &master).unwrap();
    assert!(encrypted.contains("botark-hub-enc-v1"));
    assert!(encrypted.contains("AES-256-GCM"));
    assert!(!encrypted.contains("synthetic-key-1234567890"));

    let decrypted = decrypt_at_rest(&encrypted, &master).unwrap();
    assert_eq!(decrypted, plaintext);

    // Wrong key must fail
    let other_key = generate_master_key_base64url();
    assert!(decrypt_at_rest(&encrypted, &other_key).is_err());

    // Tampered envelope must fail
    let mut parsed: serde_json::Value = serde_json::from_str(&encrypted).unwrap();
    let orig_payload = parsed["payload"].as_str().unwrap().to_string();
    let flipped = if orig_payload.starts_with('A') { 'B' } else { 'A' };
    let tampered_payload = format!("{flipped}{}", &orig_payload[1..]);
    assert_ne!(tampered_payload, orig_payload);
    parsed["payload"] = serde_json::Value::String(tampered_payload);
    assert!(decrypt_at_rest(&parsed.to_string(), &master).is_err());

    // HKDF Trust Zone 2B domain separation
    let vault_key_a = derive_tz2b_vault_key_base64url(&master, "hub-152-lab").unwrap();
    let vault_key_b = derive_tz2b_vault_key_base64url(&master, "hub-other").unwrap();
    assert_ne!(vault_key_a, master);
    assert_ne!(vault_key_a, vault_key_b);
    assert_eq!(decode_master_key(&vault_key_a).unwrap().len(), 32);

    // Per-connector AAD binding prevents cross-tenant / cross-connector transplant
    let key_bytes = decode_master_key(&vault_key_a).unwrap();
    let aad1 = build_connector_aad("default", "hub-1", "gemini", "acct_1", "bot_1", "conn_1", 1);
    let aad2 = build_connector_aad("default", "hub-1", "gemini", "acct_2", "bot_1", "conn_1", 1);
    let sealed = seal_record_secret(r#"{"apiKey":"AIzaSynthTestKey99999"}"#, &key_bytes, &aad1, 1).unwrap();
    assert_eq!(
        unseal_record_secret(&sealed, &key_bytes, &aad1).unwrap(),
        r#"{"apiKey":"AIzaSynthTestKey99999"}"#
    );
    assert!(unseal_record_secret(&sealed, &key_bytes, &aad2).is_err());
}

#[test]
fn byte_level_interoperability_with_nodejs_ts_crypto_primitives() {
    let master = generate_master_key_base64url();
    let hub_id = "hub-interop-test";
    let rust_vault_key = derive_tz2b_vault_key_base64url(&master, hub_id).unwrap();
    let rust_encrypted = encrypt_at_rest(r#"{"msg":"from-rust-hub","n":42}"#, &master).unwrap();
    let rust_scrypt = hash_password_scrypt("SynthInteropPass!2026").unwrap();

    // Verify with Node.js stdlib crypto using identical TS parameters
    let script = r#"
const crypto = require('node:crypto');
const {
  INTEROP_MASTER: master,
  INTEROP_HUB_ID: hubId,
  INTEROP_RUST_VAULT_KEY: rustVaultKey,
  INTEROP_RUST_ENCRYPTED: rustEncrypted,
  INTEROP_RUST_SCRYPT: rustScrypt,
} = process.env;

// 1. Verify HKDF-SHA256 TZ2B key exact match
const nodeVaultKey = Buffer.from(
  crypto.hkdfSync('sha256', Buffer.from(master, 'base64url'), Buffer.from(hubId, 'utf8'), Buffer.from('botark-tz2b-vault-v1', 'utf8'), 32)
).toString('base64url');
if (nodeVaultKey !== rustVaultKey) {
  throw new Error(`HKDF mismatch: node=${nodeVaultKey} rust=${rustVaultKey}`);
}

// 2. Decrypt Rust botark-hub-enc-v1 payload in Node
const env = JSON.parse(rustEncrypted);
if (env.format !== 'botark-hub-enc-v1' || env.cipher !== 'AES-256-GCM') {
  throw new Error('Bad envelope format');
}
const combined = Buffer.from(env.payload, 'base64');
const iv = combined.subarray(0, 12);
const tag = combined.subarray(combined.length - 16);
const ct = combined.subarray(12, combined.length - 16);
const dec = crypto.createDecipheriv('aes-256-gcm', Buffer.from(master, 'base64url'), iv);
dec.setAuthTag(tag);
const plain = Buffer.concat([dec.update(ct), dec.final()]).toString('utf8');
if (JSON.parse(plain).msg !== 'from-rust-hub') {
  throw new Error('Decrypted payload mismatch');
}

// 3. Verify Rust scrypt hash in Node
const parts = rustScrypt.split('$');
const derived = crypto.scryptSync('SynthInteropPass!2026', Buffer.from(parts[4], 'base64url'), 64, {
  N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]), maxmem: 32 * 1024 * 1024
});
if (!crypto.timingSafeEqual(derived, Buffer.from(parts[5], 'base64url'))) {
  throw new Error('Node failed to verify Rust scrypt hash');
}

// 4. Encrypt in Node and hash password in Node -> output JSON for Rust to verify
const nIv = crypto.randomBytes(12);
const nCipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(master, 'base64url'), nIv);
const nCt = Buffer.concat([nCipher.update(JSON.stringify({ msg: 'from-node-ts', ok: true }), 'utf8'), nCipher.final()]);
const nTag = nCipher.getAuthTag();
const nodeEncrypted = JSON.stringify({
  format: 'botark-hub-enc-v1',
  cipher: 'AES-256-GCM',
  payload: Buffer.concat([nIv, nCt, nTag]).toString('base64')
});
const nSalt = crypto.randomBytes(16);
const nHash = crypto.scryptSync('NodeTsPassword!2026', nSalt, 64, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
const nodeScrypt = `scrypt$16384$8$1$${nSalt.toString('base64url')}$${nHash.toString('base64url')}`;

console.log(JSON.stringify({ nodeEncrypted, nodeScrypt }));
"#;

    let output = Command::new("node")
        .arg("-e")
        .arg(script)
        .env("INTEROP_MASTER", &master)
        .env("INTEROP_HUB_ID", hub_id)
        .env("INTEROP_RUST_VAULT_KEY", &rust_vault_key)
        .env("INTEROP_RUST_ENCRYPTED", &rust_encrypted)
        .env("INTEROP_RUST_SCRYPT", &rust_scrypt)
        .output()
        .expect("node executable must be available for TS interop test");

    assert!(
        output.status.success(),
        "Node interop failed: stdout={}, stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );

    let out_json: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("valid JSON from node");
    let node_encrypted = out_json["nodeEncrypted"].as_str().unwrap();
    let node_scrypt = out_json["nodeScrypt"].as_str().unwrap();

    let dec_in_rust = decrypt_at_rest(node_encrypted, &master).unwrap();
    let dec_val: serde_json::Value = serde_json::from_str(&dec_in_rust).unwrap();
    assert_eq!(dec_val["msg"], "from-node-ts");
    assert_eq!(dec_val["ok"], true);

    assert!(verify_password_scrypt("NodeTsPassword!2026", node_scrypt));
    assert!(!verify_password_scrypt("WrongPassword!2026", node_scrypt));
}

#[test]
fn encrypted_5_file_storage_permissions_and_idempotent_ts_sqlite_migration_rollback() {
    let ts_dir = temp_test_dir("ts-source");
    let sqlite_dir = temp_test_dir("rust-sqlite");
    let rollback_dir = temp_test_dir("ts-rollback");

    let master_key = generate_master_key_base64url();
    let hub_id = "hub-mig-test";
    let synth_secret = "AIzaSySyntheticMigrationKey999999";

    // 1. Populate synthetic 5-file TS-compatible dataset using EncryptedFileStorageBackend
    {
        let backend = Arc::new(
            EncryptedFileStorageBackend::new(&ts_dir, &master_key, hub_id).unwrap(),
        );
        let cfg = HubConfig {
            hub_id: hub_id.to_string(),
            master_key_base64url: master_key.clone(),
            allow_loopback_connectors: true,
            ..HubConfig::default()
        };
        let hub = HubEngine::new(cfg, backend).unwrap();
        hub.seed_synthetic_lab_fixtures(
            "lab_tester",
            "SynthMigPass!1234",
            "default",
            "usr_lab_tester",
            "acct_lab_main",
            "Lab Tester",
        )
        .unwrap();

        let ctx = RequestContext {
            tenant_id: "default".into(),
            account_id: "acct_lab_main".into(),
            actor_id: "usr_lab_tester".into(),
            device_id: "dev_seed".into(),
            peer_id: None,
        };
        hub.enroll_connector(
            &ctx,
            &botark_hub::connectors::EnrollConnectorInput {
                provider_id: "gemini".into(),
                display_name: Some("Migration Gemini".into()),
                secret: Some(serde_json::json!({ "apiKey": synth_secret })),
                config: Some(serde_json::json!({ "model": "gemini-2.5-flash" })),
                ..Default::default()
            },
        )
        .unwrap();
    }

    // Verify 0700 dir, 0600 files, botark-hub-enc-v1 envelope, zero plaintext secret/password on disk
    #[cfg(unix)]
    {
        assert_eq!(fs::metadata(&ts_dir).unwrap().permissions().mode() & 0o777, 0o700);
    }
    for fname in [
        "event-log.json",
        "content-slots.json",
        "security-state.json",
        "users-state.json",
        "connectors-vault.json",
    ] {
        let p = ts_dir.join(fname);
        assert!(p.is_file(), "expected file {} to exist", fname);
        #[cfg(unix)]
        {
            assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let raw = fs::read_to_string(&p).unwrap();
        assert!(raw.contains("botark-hub-enc-v1"));
        assert!(!raw.contains(synth_secret));
        assert!(!raw.contains("SynthMigPass!1234"));
    }

    // 2. Migrate TS 5-file dataset -> Rust SQLite backend (and test idempotency by running twice!)
    let sqlite_backend = SqliteStorageBackend::new(&sqlite_dir, &master_key, hub_id).unwrap();
    let report1 = migrate_ts_dir_to_backend(&ts_dir, &sqlite_backend, &master_key, hub_id).unwrap();
    let report2 = migrate_ts_dir_to_backend(&ts_dir, &sqlite_backend, &master_key, hub_id).unwrap();
    assert!(report1.ok && report1.digests_match);
    assert!(report2.ok && report2.digests_match);
    assert_eq!(report1.target_summary, report2.target_summary);
    assert_eq!(report1.target_summary.user_count, 1);
    assert!(report1.target_summary.conversation_count >= 2);
    assert_eq!(report1.target_summary.connector_count, 1);
    assert_eq!(report1.target_summary.verified_sealed_connectors, 1);

    // Ensure SQLite file is 0600 and contains zero plaintext secret bytes
    #[cfg(unix)]
    {
        assert_eq!(
            fs::metadata(sqlite_backend.db_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    let sqlite_bytes = fs::read(sqlite_backend.db_path()).unwrap();
    assert!(
        !String::from_utf8_lossy(&sqlite_bytes).contains(synth_secret),
        "SQLite DB must never contain plaintext connector API key"
    );

    // 3. Lossless rollback export Rust SQLite -> TS 5-file directory
    let export_report =
        export_backend_to_ts_dir(&sqlite_backend, &rollback_dir, &master_key, hub_id).unwrap();
    assert!(export_report.ok && export_report.digests_match);
    assert_eq!(export_report.target_summary, report1.source_summary);

    // Boot a fresh HubEngine on the rolled-back 5-file directory and verify auth + connector decrypt!
    let rolled_backend =
        Arc::new(EncryptedFileStorageBackend::new(&rollback_dir, &master_key, hub_id).unwrap());
    let hub_rolled = HubEngine::new(
        HubConfig {
            hub_id: hub_id.to_string(),
            master_key_base64url: master_key,
            ..HubConfig::default()
        },
        rolled_backend,
    )
    .unwrap();
    let (user, _issued) = hub_rolled
        .authenticate_password_and_login(
            "127.0.0.1",
            "lab_tester",
            "SynthMigPass!1234",
            Some("default"),
            Some("Rollback Verify Device"),
            Some("web"),
            None,
            None,
        )
        .unwrap();
    assert_eq!(user.username, "lab_tester");

    let _ = fs::remove_dir_all(&ts_dir);
    let _ = fs::remove_dir_all(&sqlite_dir);
    let _ = fs::remove_dir_all(&rollback_dir);
}
