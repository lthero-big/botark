use botark_hub::{
    crypto::{decrypt_at_rest, generate_master_key_base64url, now_ms, random_hex},
    hub_state::{HubConfig, HubEngine},
    models::{IssuedDeviceCredentials, PersistedNonceEntry, RequestContext},
    storage::{EncryptedFileStorageBackend, StorageBackend},
};
use std::{
    fs,
    sync::{Arc, Barrier},
};

use axum::{body::Body, extract::ConnectInfo, http::Request};
use botark_hub::{
    delegation::DelegationEngine,
    hub_state::WsOutgoingSignal,
    server::{build_router, AppState},
};
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};
use tower::ServiceExt;

fn setup() -> (
    PathBuf,
    HubConfig,
    Arc<EncryptedFileStorageBackend>,
    Arc<HubEngine>,
    IssuedDeviceCredentials,
    RequestContext,
) {
    let dir = std::env::temp_dir().join(format!("r857-{}", random_hex(16)));
    let key = generate_master_key_base64url();
    let backend = Arc::new(EncryptedFileStorageBackend::new(&dir, &key, "hub857").unwrap());
    let cfg = HubConfig {
        hub_id: "hub857".into(),
        master_key_base64url: key.clone(),
        ..Default::default()
    };
    let hub = HubEngine::new(cfg.clone(), backend.clone()).unwrap();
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
    (dir, cfg, backend, hub, issued, ctx)
}

#[test]
fn legacy_upgrade_restart_io_failure_and_nonce_race() {
    let (dir, cfg, backend, hub, issued, ctx) = setup();
    let key = cfg.master_key_base64url.clone();
    let open = || HubEngine::new(cfg.clone(), backend.clone());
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
    hub.authenticate_device_token(&issued.access_token, Some("sync:read"))
        .unwrap();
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
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct LegacySecurity {
        schema_version: u32,
        devices: Vec<LegacyDevice>,
        seen_nonces: Vec<serde_json::Value>,
        audit_log: Vec<serde_json::Value>,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct LegacyDevice {
        device_id: String,
        replay_window: serde_json::Value,
    }
    let old: LegacySecurity = serde_json::from_str(
        &decrypt_at_rest(std::str::from_utf8(&before).unwrap(), &key).unwrap(),
    )
    .unwrap();
    assert_eq!(old.schema_version, 1);
    assert_eq!(old.devices[0].device_id, ctx.device_id);
    assert_eq!(old.devices[0].replay_window["highestSeq"], 10);
    assert!(old
        .seen_nonces
        .iter()
        .any(|e| e["key"] == "test::legacy000"));
    assert!(!old.audit_log.is_empty());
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

fn report(h: &HubEngine, ctx: &RequestContext) {
    h.report_execution_node_status(ctx, "node857", "desktop", "mac", "online", vec![], None)
        .unwrap();
}
fn router(h: &Arc<HubEngine>) -> axum::Router {
    build_router(AppState {
        hub: h.clone(),
        delegation: DelegationEngine::new(),
    })
}
fn req(path: &str, token: &str) -> axum::http::request::Builder {
    Request::builder()
        .uri(format!("/api/hub/v1/{path}"))
        .extension(ConnectInfo(
            "127.0.0.1:12345".parse::<std::net::SocketAddr>().unwrap(),
        ))
        .header("authorization", format!("Bearer {token}"))
}

#[test]
fn fresh_heartbeat_is_silent_and_checkpointed_on_next_write() {
    let (dir, _, backend, hub, _, ctx) = setup();
    report(&hub, &ctx);
    let seq = hub.inner.read().unwrap().event_log.config_seq;
    let snapshot = || {
        ["event-log.json", "security-state.json", "replay-state.json"]
            .map(|p| fs::read(dir.join(p)).unwrap())
    };
    let before = snapshot();
    hub.inner.write().unwrap().event_log.execution_nodes[0].last_heartbeat_at_ms -= 60_000;
    report(&hub, &ctx);
    assert_eq!(seq, hub.inner.read().unwrap().event_log.config_seq);
    assert_eq!(before, snapshot());
    let ts = hub.list_execution_nodes(&ctx)[0].last_heartbeat_at_ms;
    assert!(ts > now_ms() - 10_000);
    backend
        .save_event_log(&hub.inner.read().unwrap().event_log)
        .unwrap();
    assert_eq!(
        backend.load_event_log().unwrap().unwrap().execution_nodes[0].last_heartbeat_at_ms,
        ts
    );
    fs::remove_dir_all(dir).unwrap();
}

fn recovery(restart: bool) {
    let (dir, cfg, backend, mut hub, issued, ctx) = setup();
    report(&hub, &ctx);
    {
        let mut inner = hub.inner.write().unwrap();
        inner.event_log.execution_nodes[0].last_heartbeat_at_ms -= 120_000;
        if restart {
            backend.save_event_log(&inner.event_log).unwrap();
        }
    }
    if restart {
        drop(hub);
        hub = HubEngine::new(cfg, backend).unwrap();
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let (revoke, _) = tokio::sync::watch::channel(false);
    hub.register_ws_session(&issued.device, tx, revoke);
    let seq = hub.inner.read().unwrap().event_log.config_seq;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap()
        .block_on(async {
            let request = req("nodes/node857/collab-jobs/claim", &issued.access_token)
                .method("POST")
                .header("content-type", "application/json")
                .header("x-hub-timestamp", now_ms().to_string())
                .header("x-hub-nonce", "recovery857")
                .body(Body::from(r#"{"waitMs":25000,"exposedBotKeys":[]}"#))
                .unwrap();
            let mut claim = Box::pin(router(&hub).oneshot(request));
            assert!(futures_util::poll!(&mut claim).is_pending());
            // Single blocking thread: this barrier runs after the initial claim poll.
            tokio::task::spawn_blocking(|| ()).await.unwrap();
            assert!(futures_util::poll!(&mut claim).is_pending());
            report(&hub, &ctx);
            let response = tokio::time::timeout(Duration::from_secs(2), claim)
                .await
                .expect("recovery must wake claim")
                .unwrap();
            assert_eq!(response.status(), 200);
        });
    let WsOutgoingSignal::Text(raw) = rx.try_recv().expect("recovery broadcast") else {
        panic!("unexpected close")
    };
    let frame: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(frame["event"]["type"], "config.changed");
    assert_eq!(frame["event"]["payload"]["domain"], "node");
    assert_eq!(frame["configSeq"], seq + 1);
    assert_eq!(hub.inner.read().unwrap().event_log.config_seq, seq + 1);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn stale_heartbeat_broadcasts_and_wakes_claim() {
    recovery(false)
}
#[test]
fn stale_disk_heartbeat_broadcasts_and_wakes_claim_after_restart() {
    recovery(true)
}

#[tokio::test(flavor = "current_thread")]
async fn health_survives_writer_and_saturated_readers() {
    let (dir, _, _, hub, issued, _) = setup();
    let app = router(&hub);
    let writer = hub.clone();
    let (ready, locked) = std::sync::mpsc::channel();
    let (release, done) = std::sync::mpsc::channel();
    let guard = std::thread::spawn(move || {
        let _lock = writer.inner.write().unwrap();
        ready.send(()).unwrap();
        // Watchdog ensures a regression fails rather than deadlocking the suite.
        done.recv_timeout(Duration::from_secs(5))
    });
    locked.recv().unwrap();
    let started = Instant::now();
    let mut reads = vec![];
    for i in 0..13 {
        let request = req("nodes/status", &issued.access_token)
            .method(if i % 2 == 0 { "GET" } else { "HEAD" })
            .body(Body::empty())
            .unwrap();
        let mut read = Box::pin(app.clone().oneshot(request));
        assert!(futures_util::poll!(&mut read).is_pending());
        reads.push(read);
    }
    let health = req("health", "unused").body(Body::empty()).unwrap();
    let response = tokio::time::timeout(Duration::from_secs(1), app.oneshot(health))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(started.elapsed() < Duration::from_secs(1));
    release.send(()).unwrap();
    guard.join().unwrap().unwrap();
    for read in reads {
        assert_eq!(read.await.unwrap().status(), 200);
    }
    fs::remove_dir_all(dir).unwrap();
}
