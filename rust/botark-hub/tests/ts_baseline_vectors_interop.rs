//! Gate 1 (RHEA-630 Stage 2): Frozen TypeScript Baseline Vectors Byte-Level Interop Test.
//!
//! Loads `tests/rust-hub-compat/vectors/ts-baseline-vectors.json` and verifies:
//! 1. HKDF-SHA256 Trust Zone 2B vault master key hex, base64url, and fingerprint match.
//! 2. `botark-hub-enc-v1` deterministic AES-256-GCM encryption + decryption of both
//!    deterministic and `liveTsEnvelopeJson` envelopes.
//! 3. `scrypt$16384$8$1` deterministic and live TS password hash positive/negative verification.
//! 4. 64-wide sliding-window anti-replay bitmap step-by-step exact state match.
//! 5. Signed sync envelope canonical string & HMAC-SHA256 signature match.
//! 6. Principal/scope-bound opaque sync cursor exact output & unseal verification.
//! 7. 14-platform connector catalog summary & orthogonal 5-state bot availability vectors.
//! 8. Frozen 5-file synthetic encrypted TS snapshot: direct load/decryption in Rust Hub,
//!    password login for all 3 synthetic users, per-connector DEK secret unsealing,
//!    and bidirectional `migrate` (5-file -> SQLite) + `export` (SQLite -> 5-file) digest equality.

use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use botark_hub::availability::{resolve_bot_availability, BotAvailabilityInput};
use botark_hub::connectors::list_connector_catalog;
use botark_hub::crypto::{
    build_connector_aad, canonical_sync_envelope_string, compute_key_fingerprint,
    decode_base64url_tolerant, decode_master_key, decrypt_at_rest,
    derive_tz2b_vault_key_base64url, encrypt_at_rest_with_iv, seal_bound_cursor,
    sign_sync_envelope, unseal_bound_cursor, unseal_record_secret, verify_password_scrypt,
    verify_sync_envelope_signature,
};
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{BoundCursorPayload, ReplayWindowState, SignedSyncEnvelope};
use botark_hub::security::verify_and_advance_replay_window;
use botark_hub::storage::{
    export_backend_to_ts_dir, migrate_ts_dir_to_backend, EncryptedFileStorageBackend,
    SqliteStorageBackend, StorageBackend,
};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

fn load_frozen_vectors() -> Value {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let vectors_path = manifest_dir
        .join("..")
        .join("..")
        .join("tests")
        .join("rust-hub-compat")
        .join("vectors")
        .join("ts-baseline-vectors.json");
    let raw = fs::read_to_string(&vectors_path).unwrap_or_else(|e| {
        panic!(
            "Failed to read frozen TS baseline vectors at {}: {}",
            vectors_path.display(),
            e
        )
    });
    serde_json::from_str(&raw).expect("valid ts-baseline-vectors.json")
}

fn temp_test_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "botark-rust-vectors-{}-{}",
        tag,
        botark_hub::crypto::random_hex(6)
    ));
    fs::create_dir_all(&dir).unwrap();
    #[cfg(unix)]
    let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    dir
}

#[test]
fn frozen_ts_vectors_hkdf_aes_gcm_scrypt_replay_hmac_cursor_match_byte_for_byte() {
    let v = load_frozen_vectors();
    let crypto = &v["crypto"];

    // 1. Master key + HKDF-SHA256 Trust Zone 2B derivation
    let master_b64 = crypto["masterKeyBase64Url"].as_str().unwrap();
    let master_hex = crypto["masterKeyHex"].as_str().unwrap();
    let master_fp = crypto["masterKeyFingerprint"].as_str().unwrap();
    let decoded_master = decode_master_key(master_b64).unwrap();
    assert_eq!(hex::encode(decoded_master.as_slice()), master_hex);
    assert_eq!(compute_key_fingerprint(master_b64), master_fp);

    let hkdf = &crypto["hkdfTz2b"];
    let salt = hkdf["saltUtf8"].as_str().unwrap();
    let derived_b64 = derive_tz2b_vault_key_base64url(master_b64, salt).unwrap();
    assert_eq!(
        derived_b64,
        hkdf["expectedVaultMasterKeyBase64Url"].as_str().unwrap()
    );
    let derived_bytes = decode_master_key(&derived_b64).unwrap();
    assert_eq!(
        hex::encode(derived_bytes.as_slice()),
        hkdf["expectedVaultMasterKeyHex"].as_str().unwrap()
    );
    assert_eq!(
        compute_key_fingerprint(&derived_b64),
        hkdf["expectedVaultKeyFingerprint"].as_str().unwrap()
    );

    // 2. botark-hub-enc-v1 AES-256-GCM deterministic encrypt & decrypt + liveTsEnvelopeJson decrypt
    let aes = &crypto["aes256GcmEnvelopeV1"];
    let plaintext = aes["plaintext"].as_str().unwrap();
    let det = &aes["deterministic"];
    let iv_bytes = hex::decode(det["ivHex"].as_str().unwrap()).unwrap();
    let mut iv = [0u8; 12];
    iv.copy_from_slice(&iv_bytes);

    let rust_det_env = encrypt_at_rest_with_iv(plaintext, master_b64, &iv).unwrap();
    let rust_det_val: Value = serde_json::from_str(&rust_det_env).unwrap();
    let expected_det_val: Value =
        serde_json::from_str(det["envelopeJson"].as_str().unwrap()).unwrap();
    assert_eq!(rust_det_val["format"], expected_det_val["format"]);
    assert_eq!(rust_det_val["cipher"], expected_det_val["cipher"]);
    assert_eq!(rust_det_val["payload"], expected_det_val["payload"]);

    let combined = BASE64_STD
        .decode(rust_det_val["payload"].as_str().unwrap())
        .unwrap();
    assert_eq!(hex::encode(&combined[..12]), det["ivHex"].as_str().unwrap());
    assert_eq!(
        hex::encode(&combined[12..combined.len() - 16]),
        det["ciphertextHex"].as_str().unwrap()
    );
    assert_eq!(
        hex::encode(&combined[combined.len() - 16..]),
        det["authTagHex"].as_str().unwrap()
    );

    assert_eq!(
        decrypt_at_rest(det["envelopeJson"].as_str().unwrap(), master_b64).unwrap(),
        plaintext
    );
    assert_eq!(
        decrypt_at_rest(aes["liveTsEnvelopeJson"].as_str().unwrap(), master_b64).unwrap(),
        plaintext
    );

    // 3. scrypt$16384$8$1 positive and negative password verification
    let sc = &crypto["scryptPassword"];
    let pw = sc["password"].as_str().unwrap();
    let wrong_pw = sc["wrongPassword"].as_str().unwrap();
    let det_hash = sc["deterministicStoredHash"].as_str().unwrap();
    let live_hash = sc["liveTsStoredHash"].as_str().unwrap();

    assert!(verify_password_scrypt(pw, det_hash));
    assert!(!verify_password_scrypt(wrong_pw, det_hash));
    assert!(verify_password_scrypt(pw, live_hash));
    assert!(!verify_password_scrypt(wrong_pw, live_hash));

    // 4. 64-wide replay window bitmap step-by-step exact verification
    let replay_steps = crypto["replayWindow64"]["steps"].as_array().unwrap();
    for (idx, step) in replay_steps.iter().enumerate() {
        let seq = step["seq"].as_u64().unwrap();
        let before = ReplayWindowState {
            highest_seq: step["before"]["highestSeq"].as_u64().unwrap(),
            window_bitmap_hex: step["before"]["windowBitmapHex"]
                .as_str()
                .unwrap()
                .to_string(),
        };
        let expect_ok = step["expectOk"].as_bool().unwrap();
        let res = verify_and_advance_replay_window(&before, seq);
        if expect_ok {
            let after = res.unwrap_or_else(|e| {
                panic!("replay step {} (seq={}) expected ok, got err: {}", idx, seq, e)
            });
            assert_eq!(
                after.highest_seq,
                step["after"]["highestSeq"].as_u64().unwrap(),
                "step {} highestSeq mismatch",
                idx
            );
            assert_eq!(
                after.window_bitmap_hex,
                step["after"]["windowBitmapHex"].as_str().unwrap(),
                "step {} windowBitmapHex mismatch",
                idx
            );
        } else {
            let err = res.expect_err(&format!("replay step {} (seq={}) expected rejection", idx, seq));
            assert_eq!(err.code, step["errorCode"].as_str().unwrap());
            assert_eq!(err.status.as_u16(), step["status"].as_u64().unwrap() as u16);
        }
    }

    // 5. Signed sync envelope canonical string & HMAC-SHA256
    let sse = &crypto["signedSyncEnvelope"];
    let signing_key = sse["signingKeyBase64Url"].as_str().unwrap();
    let u = &sse["unsignedEnvelope"];
    let mut env = SignedSyncEnvelope {
        envelope_id: u["envelopeId"].as_str().unwrap().into(),
        tenant_id: u["tenantId"].as_str().unwrap().into(),
        account_id: u["accountId"].as_str().unwrap().into(),
        device_id: u["deviceId"].as_str().unwrap().into(),
        device_key_fingerprint: u["deviceKeyFingerprint"].as_str().unwrap().into(),
        session_id: u["sessionId"].as_str().unwrap().into(),
        nonce: u["nonce"].as_str().unwrap().into(),
        client_seq: u["clientSeq"].as_u64().unwrap(),
        sent_at_ms: u["sentAtMs"].as_i64().unwrap(),
        resource_type: u["resourceType"].as_str().unwrap().into(),
        resource_id: u["resourceId"].as_str().unwrap().into(),
        action: u["action"].as_str().unwrap().into(),
        payload_hash: u["payloadHash"].as_str().unwrap().into(),
        hmac_signature: String::new(),
    };
    assert_eq!(
        canonical_sync_envelope_string(&env),
        sse["canonicalString"].as_str().unwrap()
    );
    sign_sync_envelope(&mut env, signing_key).unwrap();
    assert_eq!(
        env.hmac_signature,
        sse["expectedHmacSignatureHex"].as_str().unwrap()
    );
    assert!(verify_sync_envelope_signature(&env, signing_key));

    // 6. Opaque principal/scope-bound cursor exact match
    let cur = &crypto["opaqueBoundCursor"];
    let cur_secret = decode_base64url_tolerant(cur["cursorSecretBase64Url"].as_str().unwrap()).unwrap();
    let cp: BoundCursorPayload = serde_json::from_value(cur["payload"].clone()).unwrap();
    let sealed_cursor = seal_bound_cursor(&cp, &cur_secret).unwrap();
    assert_eq!(
        sealed_cursor,
        cur["expectedOpaqueCursor"].as_str().unwrap()
    );
    let unsealed = unseal_bound_cursor(
        &sealed_cursor,
        &cp.tenant_id,
        &cp.actor_id,
        &cp.device_id,
        &cp.scope,
        &cur_secret,
    )
    .unwrap();
    assert_eq!(unsealed.visible_pos, cp.visible_pos);
    assert_eq!(unsealed.internal_seq, cp.internal_seq);
}

#[test]
fn frozen_ts_vectors_connector_catalog_and_bot_availability_match() {
    let v = load_frozen_vectors();

    // 14-platform connector catalog parity
    let catalog = list_connector_catalog();
    let expected_cat = &v["connectorCatalogSummary"];
    assert_eq!(
        catalog.len(),
        expected_cat["platformCount"].as_u64().unwrap() as usize
    );
    for expected in expected_cat["platforms"].as_array().unwrap() {
        let pid = expected["providerId"].as_str().unwrap();
        let actual = catalog
            .iter()
            .find(|e| e.provider_id == pid)
            .unwrap_or_else(|| panic!("Missing connector catalog entry for providerId={}", pid));
        assert_eq!(actual.tier, expected["tier"].as_str().unwrap(), "tier mismatch for {}", pid);
        assert_eq!(
            actual.default_locality,
            expected["defaultLocality"].as_str().unwrap(),
            "defaultLocality mismatch for {}",
            pid
        );
        assert_eq!(
            actual.can_enroll_in_hub,
            expected["canEnrollInHub"].as_bool().unwrap(),
            "canEnrollInHub mismatch for {}",
            pid
        );
        assert_eq!(
            actual.hub_reject_reason.as_deref(),
            expected.get("hubRejectReason").and_then(|x| x.as_str()),
            "hubRejectReason mismatch for {}",
            pid
        );
    }

    // Orthogonal 5-state bot availability matrix
    for vec_case in v["botAvailabilityVectors"].as_array().unwrap() {
        let name = vec_case["name"].as_str().unwrap();
        let input: BotAvailabilityInput = serde_json::from_value(vec_case["input"].clone())
            .unwrap_or_else(|e| panic!("Bad availability vector {}: {}", name, e));
        let res = resolve_bot_availability(&input);
        let exp = &vec_case["expected"];
        assert_eq!(res.state, exp["state"].as_str().unwrap(), "state mismatch in {}", name);
        assert_eq!(res.tier, exp["tier"].as_str().unwrap(), "tier mismatch in {}", name);
        assert_eq!(
            res.effective_locality,
            exp["effectiveLocality"].as_str().unwrap(),
            "effectiveLocality mismatch in {}",
            name
        );
        assert_eq!(
            res.is_available,
            exp["isAvailable"].as_bool().unwrap(),
            "isAvailable mismatch in {}",
            name
        );
        assert_eq!(
            res.local_node_independent,
            exp["localNodeIndependent"].as_bool().unwrap(),
            "localNodeIndependent mismatch in {}",
            name
        );
        assert_eq!(
            res.heartbeat_fresh,
            exp["heartbeatFresh"].as_bool(),
            "heartbeatFresh mismatch in {}",
            name
        );
        assert_eq!(
            res.recovery_action,
            exp["recoveryAction"].as_str().unwrap(),
            "recoveryAction mismatch in {}",
            name
        );
        if let Some(ec) = exp.get("errorCode").and_then(|x| x.as_str()) {
            assert_eq!(
                res.error_code.as_deref(),
                Some(ec),
                "errorCode mismatch in {}",
                name
            );
        }
    }
}

#[test]
fn frozen_ts_5_file_synthetic_snapshot_loads_decrypts_migrates_and_exports_losslessly() {
    let v = load_frozen_vectors();
    let master_key = v["crypto"]["masterKeyBase64Url"].as_str().unwrap();
    let snap = &v["fiveFileSyntheticSnapshot"];
    let hub_id = snap["hubId"].as_str().unwrap();
    let expected = &snap["expectedSummary"];
    let files = snap["files"].as_object().unwrap();

    let ts_dir = temp_test_dir("frozen-ts-5file");
    let sqlite_dir = temp_test_dir("frozen-sqlite");
    let export_dir = temp_test_dir("frozen-export-5file");

    // Materialize the frozen 5 encrypted TS files with 0600 permissions
    for (fname, content_val) in files {
        let content = content_val.as_str().unwrap();
        let path = ts_dir.join(fname);
        fs::write(&path, content).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    }

    // 1. Direct load via Rust EncryptedFileStorageBackend & verify counts + sealed secrets
    let ts_backend = Arc::new(EncryptedFileStorageBackend::new(&ts_dir, master_key, hub_id).unwrap());
    let users = ts_backend.load_users_state().unwrap().unwrap();
    let sec = ts_backend.load_security_state().unwrap().unwrap();
    let ev = ts_backend.load_event_log().unwrap().unwrap();
    let slots = ts_backend.load_content_slots().unwrap().unwrap();
    let vault = ts_backend.load_connectors_vault().unwrap().unwrap();

    assert_eq!(users.users.len(), expected["userCount"].as_u64().unwrap() as usize);
    assert_eq!(sec.devices.len(), expected["totalDeviceCount"].as_u64().unwrap() as usize);
    assert_eq!(sec.audit_log.len(), expected["auditEntryCount"].as_u64().unwrap() as usize);
    assert_eq!(ev.conversations.len(), expected["conversationCount"].as_u64().unwrap() as usize);
    assert_eq!(ev.events.len(), expected["eventCount"].as_u64().unwrap() as usize);
    assert_eq!(ev.bots.len(), expected["botCount"].as_u64().unwrap() as usize);
    assert_eq!(ev.execution_nodes.len(), expected["executionNodeCount"].as_u64().unwrap() as usize);
    assert_eq!(slots.slots.len(), expected["contentSlotCount"].as_u64().unwrap() as usize);
    assert_eq!(vault.records.len(), expected["connectorRecordCount"].as_u64().unwrap() as usize);

    // Decrypt every active sealed connector secret using HKDF TZ2B derived key
    let vault_key_b64 = derive_tz2b_vault_key_base64url(master_key, hub_id).unwrap();
    let vault_key_bytes = decode_master_key(&vault_key_b64).unwrap();
    let expected_secrets = snap["syntheticConnectorSecretsForDecryptTests"]
        .as_object()
        .unwrap();
    for (conn_id, exp_secret_obj) in expected_secrets {
        let rec = vault
            .records
            .iter()
            .find(|r| &r.connector_id == conn_id)
            .unwrap_or_else(|| panic!("Connector {} missing from frozen vault", conn_id));
        let sealed = rec
            .sealed_secret
            .as_ref()
            .unwrap_or_else(|| panic!("Connector {} missing sealed_secret", conn_id));
        let aad = build_connector_aad(
            &rec.tenant_id,
            &rec.hub_id,
            &rec.provider_id,
            &rec.account_id,
            &rec.bot_id,
            &rec.connector_id,
            rec.key_version,
        );
        let plain = unseal_record_secret(sealed, &vault_key_bytes, &aad).unwrap();
        let parsed: Value = serde_json::from_str(&plain).unwrap();
        for (k, exp_val) in exp_secret_obj.as_object().unwrap() {
            assert_eq!(&parsed[k], exp_val, "Secret mismatch for {}.{}", conn_id, k);
        }
    }

    // 2. Migrate 5-file TS snapshot -> SQLite backend (and verify idempotency)
    let sqlite_backend = SqliteStorageBackend::new(&sqlite_dir, master_key, hub_id).unwrap();
    let mig1 = migrate_ts_dir_to_backend(&ts_dir, &sqlite_backend, master_key, hub_id).unwrap();
    let mig2 = migrate_ts_dir_to_backend(&ts_dir, &sqlite_backend, master_key, hub_id).unwrap();
    assert!(mig1.ok && mig1.digests_match);
    assert!(mig2.ok && mig2.digests_match);
    assert_eq!(mig1.source_summary, mig1.target_summary);
    assert_eq!(mig1.target_summary, mig2.target_summary);
    assert_eq!(mig1.target_summary.user_count, 3);
    assert_eq!(mig1.target_summary.device_count, 26);
    assert_eq!(mig1.target_summary.connector_count, 3);
    assert_eq!(mig1.target_summary.verified_sealed_connectors, 2);

    // 3. Export SQLite backend -> 5-file TS rollback directory & verify bidirectional digest equality
    let exp_report =
        export_backend_to_ts_dir(&sqlite_backend, &export_dir, master_key, hub_id).unwrap();
    assert!(exp_report.ok && exp_report.digests_match);
    assert_eq!(exp_report.source_summary, mig1.source_summary);
    assert_eq!(exp_report.target_summary, mig1.source_summary);

    // 4. Boot full Rust HubEngine on the exported 5-file snapshot and log in all 3 synthetic users
    let exported_backend =
        Arc::new(EncryptedFileStorageBackend::new(&export_dir, master_key, hub_id).unwrap());
    let hub = HubEngine::new(
        HubConfig {
            hub_id: hub_id.to_string(),
            master_key_base64url: master_key.to_string(),
            ..HubConfig::default()
        },
        exported_backend,
    )
    .unwrap();

    for (_role, cred) in snap["syntheticCredentialsForLoginTests"]
        .as_object()
        .unwrap()
    {
        let uname = cred["username"].as_str().unwrap();
        let pw = cred["password"].as_str().unwrap();
        let expected_uid = cred["userId"].as_str().unwrap();
        let (user, issued) = hub
            .authenticate_password_and_login(
                "127.0.0.1",
                uname,
                pw,
                Some("default"),
                Some("Frozen-Vector-Rust-Login"),
                Some("web"),
                None,
                None,
            )
            .unwrap_or_else(|e| panic!("Frozen snapshot login failed for {}: {}", uname, e));
        assert_eq!(user.user_id, expected_uid);
        assert!(!issued.access_token.is_empty());
    }

    let _ = fs::remove_dir_all(&ts_dir);
    let _ = fs::remove_dir_all(&sqlite_dir);
    let _ = fs::remove_dir_all(&export_dir);
}
