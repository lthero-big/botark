use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::Request,
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use botark_hub::{
    crypto::sha256_hex,
    delegation::DelegationEngine,
    hub_state::{HubConfig, HubEngine},
    security::BindPolicy::*,
    server::{build_router, AppState},
    storage::InMemoryStorageBackend,
};
use std::{net::SocketAddr, sync::Arc};
use tower::ServiceExt;

fn fixture(trust_proxy: bool, limit: usize) -> (Router, Arc<HubEngine>) {
    let hub = HubEngine::new(
        HubConfig {
            bind_policy: TailscaleLocalhost,
            trust_proxy,
            pre_auth_max_requests: limit,
            ..Default::default()
        },
        Arc::new(InMemoryStorageBackend::new()),
    )
    .unwrap();
    (
        build_router(AppState {
            hub: hub.clone(),
            delegation: DelegationEngine::new(),
        }),
        hub,
    )
}

async fn send(app: &Router, peer: &str, path: &str, xff: &[&str]) -> u16 {
    let mut req = Request::builder().uri(path).header(
        "forwarded",
        format!("for={}", xff.first().unwrap_or(&"127.0.0.1")),
    );
    if !peer.is_empty() {
        req = req.extension(ConnectInfo(SocketAddr::new(peer.parse().unwrap(), 4000)));
    }
    for field in xff {
        req = req.header("x-forwarded-for", *field);
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = res.status().as_u16();
    if status == 403 {
        let body = to_bytes(res.into_body(), 4096).await.unwrap();
        assert!(std::str::from_utf8(&body)
            .unwrap()
            .contains("CLIENT_NETWORK_DENIED"));
    }
    status
}

#[tokio::test]
async fn bind_and_peer_boundaries() {
    let (app, _) = fixture(true, 50);
    for ip in [
        "127.255.255.255",
        "::1",
        "100.64.0.0",
        "100.127.255.255",
        "fd7a:115c:a1e0::",
        "fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff",
    ] {
        assert!(TailscaleLocalhost.bind_host(ip).is_ok());
        assert_eq!(send(&app, ip, "/health", &["192.168.1.1"]).await, 200);
    }
    for ip in [
        "",
        "0.0.0.0",
        "::",
        "192.168.1.1",
        "8.8.8.8",
        "100.63.255.255",
        "100.128.0.0",
        "fd7a:115c:a1df::1",
        "fd7a:115c:a1e1::1",
        "::ffff:192.168.1.1",
        "::ffff:127.0.0.1",
        "::ffff:100.64.0.1",
    ] {
        assert!(TailscaleLocalhost.bind_host(ip).is_err());
        for path in ["/health", "/api/hub/v1/ws", "/ws/hub/v1", "/"] {
            assert_eq!(send(&app, ip, path, &["127.0.0.1"]).await, 403);
        }
    }
    assert!(TailscaleLocalhost
        .bind_host("fd7a:115c:a1e0::1%eth0")
        .is_err());
    assert_eq!(Loopback.bind_host("::1").unwrap(), "[::1]");
    assert!(Loopback.bind_host("100.64.0.1").is_err());
    assert!(All.bind_host("0.0.0.0").is_ok());
}

#[tokio::test]
async fn only_explicit_loopback_proxy_changes_rate_bucket() {
    for (trust, peer) in [
        (false, "127.0.0.1"),
        (true, "100.64.0.1"),
        (true, "::1"),
        (true, "127.0.0.2"),
    ] {
        let (app, hub) = fixture(trust, 1);
        let proxy = trust && peer != "100.64.0.1";
        assert_eq!(send(&app, peer, "/health", &["192.0.2.1"]).await, 200);
        assert_eq!(
            send(&app, peer, "/health", &["192.0.2.2"]).await,
            if proxy { 200 } else { 429 }
        );
        assert_eq!(
            send(&app, peer, "/health", &["::ffff:192.0.2.1"]).await,
            429
        );
        let log = hub.list_audit_entries(None);
        let tag = log.last().unwrap().resource_id.as_ref().unwrap();
        assert_eq!(tag.len(), 64);
        if !proxy {
            assert_eq!(log[0].resource_id.as_ref().unwrap(), tag);
        }
    }
    let (app, _) = fixture(true, 1);
    assert_eq!(send(&app, "::1", "/health", &[]).await, 200);
    for fields in [
        vec![""],
        vec!["junk"],
        vec!["::1%lo"],
        vec!["192.0.2.1, 192.0.2.2"],
        vec!["192.0.2.1", "192.0.2.2"],
    ] {
        assert_eq!(send(&app, "::1", "/health", &fields).await, 429);
    }
}

#[test]
fn pairing_length_expiry_replay_and_legacy() {
    let (_, hub) = fixture(false, 1);
    hub.create_user(
        "owner",
        "SyntheticOwner123",
        None,
        None,
        Some("owner"),
        Some("owner"),
        None,
    )
    .unwrap();
    let issue = || {
        hub.issue_pairing_challenge(None, None, "owner", None, None, None)
            .unwrap()
            .pairing_token
    };
    let complete = |t: &str| hub.complete_pairing(t, "test", Some("android"), None, None);
    let token = issue();
    assert_eq!(
        URL_SAFE_NO_PAD
            .decode(token.strip_prefix("hubpair_").unwrap())
            .unwrap()
            .len(),
        32
    );
    assert!(complete(&token).is_ok());
    let err = complete(&token).err().unwrap();
    assert!(!format!("{err:?}").contains(&token));
    let expired = issue();
    hub.inner
        .write()
        .unwrap()
        .security_state
        .pairing_challenges
        .iter_mut()
        .find(|c| c.token_hash == sha256_hex(&expired))
        .unwrap()
        .expires_at_ms = 0;
    assert!(complete(&expired).is_err());
    let fresh = issue();
    let old = format!("hubpair_{}", URL_SAFE_NO_PAD.encode([42; 24]));
    hub.inner
        .write()
        .unwrap()
        .security_state
        .pairing_challenges
        .iter_mut()
        .find(|c| c.token_hash == sha256_hex(&fresh))
        .unwrap()
        .token_hash = sha256_hex(&old);
    assert!(complete(&old).is_ok());
    assert!(complete(&old).is_err());
}

#[test]
fn cli_rejects_unsafe_hosts_before_loading_keys() {
    // No credentials, so even permitted configurations stop before binding.
    let startup = |args: &[&str]| {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_botark-hub"))
            .env_clear()
            .args(args)
            .output()
            .unwrap();
        assert!(!output.status.success());
        String::from_utf8(output.stderr).unwrap()
    };
    assert!(startup(&["--host", "0.0.0.0"]).contains("Refusing host"));
    assert!(startup(&[
        "serve",
        "--bind-policy=tailscale-localhost",
        "--host",
        "192.168.1.1"
    ])
    .contains("Refusing host"));
    assert!(startup(&[
        "serve",
        "--trust-proxy",
        "--bind-policy=tailscale-localhost",
        "--host",
        "100.64.1.2"
    ])
    .contains("BOTARK_HUB_MASTER_KEY"));
    assert!(
        startup(&["serve", "--allow-non-loopback", "--host", "0.0.0.0"])
            .contains("BOTARK_HUB_MASTER_KEY")
    );
    assert!(startup(&["--bind-policy=loopback", "--allow-non-loopback"]).contains("cannot be used"));
}

#[tokio::test]
async fn health_only_trusts_one_protocol_from_explicit_loopback_proxy() {
    for (trust, peer, protocols, status, tls) in [
        (true, "127.0.0.1", vec!["https"], 200, true),
        (true, "::1", vec!["http"], 200, false),
        (false, "127.0.0.1", vec!["https"], 200, false),
        (true, "100.64.0.1", vec!["https"], 403, false),
        (true, "127.0.0.1", vec!["https", "https"], 400, false),
        (true, "127.0.0.1", vec!["http, https"], 400, false),
    ] {
        let (app, _) = fixture(trust, 10);
        let mut req = Request::builder()
            .uri("/api/hub/v1/health")
            .extension(ConnectInfo(SocketAddr::new(peer.parse().unwrap(), 4000)));
        for protocol in protocols {
            req = req.header("x-forwarded-proto", protocol);
        }
        let resp = app.oneshot(req.body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(resp.status(), status);
        if status == 200 {
            let bytes = to_bytes(resp.into_body(), 65536).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["tlsEnabled"], tls);
        }
    }
}
