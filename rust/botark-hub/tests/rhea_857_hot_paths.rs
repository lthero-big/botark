use botark_hub::{
    crypto::{decrypt_at_rest, generate_master_key_base64url, now_ms, random_hex},
    hub_state::{HubConfig, HubEngine},
    models::{PersistedNonceEntry, SecurityStateSnapshot},
    storage::{EncryptedFileStorageBackend, StorageBackend},
};
use std::{
    fs,
    sync::{Arc, Barrier},
};

#[test]
fn legacy_upgrade_restart_io_failure_and_nonce_race() {
    let dir = std::env::temp_dir().join(format!("r857-{}", random_hex(16)));
    let key = generate_master_key_base64url();
    let backend = Arc::new(EncryptedFileStorageBackend::new(&dir, &key, "hub857").unwrap());
    let cfg = HubConfig {
        hub_id: "hub857".into(),
        master_key_base64url: key.clone(),
        ..Default::default()
    };
    let open = || HubEngine::new(cfg.clone(), backend.clone());
    let hub = open().unwrap();
    hub.create_user(
        "test857",
        "OwnerPass!857",
        None,
        Some("default"),
        Some("account857"),
        None,
        Some("owner"),
    )
    .unwrap();
    let (_, issued) = hub
        .authenticate_password_and_login(
            "127.0.0.1",
            "test857",
            "OwnerPass!857",
            Some("default"),
            Some("desktop"),
            Some("mac"),
            None,
            None,
        )
        .unwrap();
    let (_, ctx) = hub
        .authenticate_device_token(&issued.access_token, None)
        .unwrap();
    drop(hub);
    let hot = dir.join("replay-state.json");
    let cold = dir.join("security-state.json");
    let mut legacy = backend.load_security_state().unwrap().unwrap();
    legacy.seen_nonces.push(PersistedNonceEntry {
        key: "test::legacy000".into(),
        expires_at_ms: now_ms() + 60000,
    });
    legacy.devices[0].replay_window.highest_seq = 10;
    legacy.devices[0].replay_window.window_bitmap_hex = "1".into();
    backend.save_security_state(&legacy).unwrap();
    fs::remove_file(&hot).unwrap();
    let hub = open().unwrap();
    let ts = now_ms().to_string();
    let verify = |h: &HubEngine, nonce: &str, seq: Option<&str>| {
        h.verify_http_replay(&ctx, "test", Some(&ts), Some(nonce), seq)
    };
    assert_eq!(
        verify(&hub, "legacy000", None).unwrap_err().code,
        "REPLAY_DETECTED"
    );
    assert_eq!(
        verify(&hub, "legacy001", Some("10")).unwrap_err().code,
        "REPLAY_DETECTED"
    );
    let before = fs::read(&cold).unwrap();
    let report = || {
        hub.report_execution_node_status_v3(
            &ctx,
            "node857",
            "desktop",
            "mac",
            "online",
            vec![],
            vec![],
            vec![],
            None,
            None,
            None,
        )
        .unwrap()
    };
    hub.authenticate_device_token(&issued.access_token, Some("sync:read"))
        .unwrap();
    assert_eq!(before, fs::read(&cold).unwrap());
    report();
    let seq = hub.inner.read().unwrap().event_log.config_seq;
    let events = fs::read(dir.join("event-log.json")).unwrap();
    let before = fs::read(&cold).unwrap();
    hub.inner.write().unwrap().event_log.execution_nodes[0].last_heartbeat_at_ms -= 120_000;
    let renewed = report();
    assert_eq!(
        hub.list_execution_nodes(&ctx)[0].last_heartbeat_at_ms,
        renewed.last_heartbeat_at_ms
    );
    assert!(renewed.last_heartbeat_at_ms > now_ms() - 10_000);
    assert_eq!(seq, hub.inner.read().unwrap().event_log.config_seq);
    assert_eq!(events, fs::read(dir.join("event-log.json")).unwrap());
    assert_eq!(before, fs::read(&cold).unwrap());
    // Directory at the rename destination fails even under root. Same nonce and
    // sequence must still be usable after the failed commit.
    fs::rename(&hot, dir.join("previous")).unwrap();
    fs::create_dir(&hot).unwrap();
    assert_eq!(
        verify(&hub, "failed_io", Some("11")).unwrap_err().status,
        500
    );
    fs::remove_dir(&hot).unwrap();
    fs::rename(dir.join("previous"), &hot).unwrap();
    verify(&hub, "failed_io", Some("11")).unwrap();
    assert_eq!(before, fs::read(&cold).unwrap());
    let raw = fs::read_to_string(&hot).unwrap();
    assert!(!raw.contains("failed_io"));
    assert!(decrypt_at_rest(&raw, &key).unwrap().contains("failed_io"));
    // A legacy reader can still load the original security snapshot.
    let _: SecurityStateSnapshot = serde_json::from_str(
        &decrypt_at_rest(std::str::from_utf8(&before).unwrap(), &key).unwrap(),
    )
    .unwrap();
    drop(hub);
    let export = dir.join("legacy");
    let report =
        botark_hub::storage::export_backend_to_ts_dir(backend.as_ref(), &export, &key, "hub857")
            .unwrap();
    assert!(report.digests_match);
    assert!(!export.join("replay-state.json").exists());
    let old = EncryptedFileStorageBackend::new(&export, &key, "hub857").unwrap();
    let checkpoint = old.load_security_state().unwrap().unwrap();
    assert!(!checkpoint.replay_split);
    assert_eq!(checkpoint.devices[0].replay_window.highest_seq, 11);
    assert!(checkpoint
        .seen_nonces
        .iter()
        .any(|e| e.key.ends_with("failed_io")));
    let hub = open().unwrap();
    assert_eq!(
        verify(&hub, "failed_io", None).unwrap_err().code,
        "REPLAY_DETECTED"
    );
    assert_eq!(
        verify(&hub, "newnonce1", Some("11")).unwrap_err().code,
        "REPLAY_DETECTED"
    );
    let barrier = Barrier::new(16);
    std::thread::scope(|s| {
        let workers: Vec<_> = (0..16)
            .map(|_| {
                s.spawn(|| {
                    barrier.wait();
                    verify(&hub, "race85700", None)
                })
            })
            .collect();
        let results: Vec<_> = workers.into_iter().map(|w| w.join().unwrap()).collect();
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert!(results
            .into_iter()
            .filter_map(Result::err)
            .all(|e| e.code == "REPLAY_DETECTED"));
    });
    drop(hub);
    fs::remove_file(&hot).unwrap();
    assert!(open().is_err());
    fs::remove_dir_all(dir).unwrap();
}
