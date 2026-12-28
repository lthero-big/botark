use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::InMemoryStorageBackend;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("wsn_{}", random_hex(8))),
    ]
}

async fn next_json_frame(
    stream: &mut (impl StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin),
) -> Value {
    let msg = tokio::time::timeout(std::time::Duration::from_secs(3), stream.next())
        .await
        .expect("timed out waiting for WS frame")
        .expect("WS stream ended")
        .expect("WS error");
    match msg {
        Message::Text(t) => serde_json::from_str(&t).unwrap(),
        other => panic!("expected text frame, got {:?}", other),
    }
}

#[tokio::test]
async fn ws_ticket_single_use_live_push_cursor_reconnect_revocation_kick_and_web_dist() {
    let web_dist = std::env::temp_dir().join(format!("botark-webdist-{}", random_hex(6)));
    fs::create_dir_all(&web_dist).unwrap();
    fs::write(
        web_dist.join("index.html"),
        "<!doctype html><html><body>BotArk Web SPA</body></html>",
    )
    .unwrap();
    fs::write(web_dist.join("app.js"), "console.log('ok');").unwrap();

    let storage = Arc::new(InMemoryStorageBackend::new());
    let cfg = HubConfig {
        hub_id: "hub-ws-test".into(),
        bootstrap_token: "bootstrap-ws-secret-123456".into(),
        master_key_base64url: generate_master_key_base64url(),
        build_commit: "wsbuild99".into(),
        web_dist_dir: Some(web_dist.clone()),
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, storage).unwrap();
    hub.seed_synthetic_lab_fixtures(
        "lab_tester",
        "SynthPass!Ws1234",
        "default",
        "usr_lab_tester",
        "acct_lab_main",
        "Lab Tester",
    )
    .unwrap();

    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{}", addr);
    let ws_base = format!("ws://{}", addr);
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    let client = reqwest::Client::new();

    // 1. Verify /health & same-origin --web-dist static SPA + security headers
    let health: Value = client
        .get(format!("{}/health", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["ok"], true);
    assert_eq!(health["runtime"], "rust");
    assert_eq!(health["protocolVersion"], "hub-protocol/1.0");
    assert_eq!(health["buildCommit"], "wsbuild99");
    assert_eq!(health["webDistMounted"], true);
    assert_eq!(health["auth"]["enabled"], true);

    let spa_resp = client.get(format!("{}/rooms/123", base)).send().await.unwrap();
    assert_eq!(spa_resp.status(), 200);
    assert_eq!(spa_resp.headers().get("x-frame-options").unwrap(), "DENY");
    assert_eq!(
        spa_resp.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );
    assert_eq!(spa_resp.headers()["referrer-policy"], "no-referrer");
    assert_eq!(spa_resp.headers()["content-security-policy"],
        "frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
    assert!(spa_resp.text().await.unwrap().contains("BotArk Web SPA"));

    // 2. Login Device A & Device B
    let login = |name: &str| {
        let c = client.clone();
        let b = base.clone();
        let n = name.to_string();
        async move {
            let mut req = c.post(format!("{}/api/hub/v1/auth/login", b));
            for (k, v) in replay_headers() {
                req = req.header(k, v);
            }
            req.json(&json!({
                "username": "lab_tester",
                "password": "SynthPass!Ws1234",
                "deviceName": n,
                "platform": "web"
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
        }
    };
    let sess_a = login("Device A").await;
    let sess_b = login("Device B").await;
    let tok_a = sess_a["accessToken"].as_str().unwrap();
    let tok_b = sess_b["accessToken"].as_str().unwrap();
    let dev_b_id = sess_b["device"]["deviceId"].as_str().unwrap();

    // 3. Issue single-use WS ticket for Device B & connect via Sec-WebSocket-Protocol
    let issue_ticket = |tok: &str| {
        let c = client.clone();
        let b = base.clone();
        let t = tok.to_string();
        async move {
            let mut req = c
                .post(format!("{}/api/hub/v1/ws/tickets", b))
                .bearer_auth(&t);
            for (k, v) in replay_headers() {
                req = req.header(k, v);
            }
            req.json(&json!({}))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()["ticket"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };

    let ticket1 = issue_ticket(tok_b).await;
    let mut ws_req = format!("{}/api/hub/v1/ws", ws_base)
        .into_client_request()
        .unwrap();
    ws_req.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        format!("botark-hub-v1, botark-ticket.{}", ticket1)
            .parse()
            .unwrap(),
    );
    let (mut ws_b, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    let ready = next_json_frame(&mut ws_b).await;
    assert_eq!(ready["type"], "ws.ready");
    assert_eq!(ready["deviceId"], dev_b_id);

    // Reusing consumed ticket1 MUST fail upgrade with 401!
    let mut reuse_req = format!("{}/api/hub/v1/ws", ws_base)
        .into_client_request()
        .unwrap();
    reuse_req
        .headers_mut()
        .insert("X-Hub-Ws-Ticket", ticket1.parse().unwrap());
    assert!(tokio_tungstenite::connect_async(reuse_req).await.is_err());

    // 4. Subscribe Device B to starter boardroom & verify real-time push from Device A
    ws_b.send(Message::Text(
        json!({ "type": "subscribe", "conversationId": "conv_lab_boardroom" })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let mut cursor_b;
    loop {
        let frame = next_json_frame(&mut ws_b).await;
        if frame["type"] == "subscribed" {
            cursor_b = frame["opaqueCursor"].as_str().unwrap().to_string();
            break;
        }
    }
    assert!(!cursor_b.is_empty());

    // Post message via HTTP from Device A
    let mut post_req = client
        .post(format!(
            "{}/api/hub/v1/conversations/conv_lab_boardroom/messages",
            base
        ))
        .bearer_auth(tok_a);
    for (k, v) in replay_headers() {
        post_req = post_req.header(k, v);
    }
    let posted: Value = post_req
        .json(&json!({ "text": "Live realtime hello over Rust WS!" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let msg_id = posted["data"]["messageId"].as_str().unwrap().to_string();

    // Device B receives live push frame immediately
    let live_ev = next_json_frame(&mut ws_b).await;
    assert_eq!(live_ev["type"], "event");
    assert_eq!(live_ev["event"]["type"], "message.created");
    assert_eq!(
        live_ev["event"]["payload"]["text"],
        "Live realtime hello over Rust WS!"
    );
    cursor_b = live_ev["opaqueCursor"].as_str().unwrap().to_string();

    // 5. Disconnect Device B, edit + post a second message, then reconnect with cursor_b -> catches up cleanly!
    let _ = ws_b.close(None).await;

    // Edit message (CAS version=1 -> 2), also test version conflict 409
    let mut edit_bad = client
        .patch(format!(
            "{}/api/hub/v1/conversations/conv_lab_boardroom/messages/{}",
            base, msg_id
        ))
        .bearer_auth(tok_a);
    for (k, v) in replay_headers() {
        edit_bad = edit_bad.header(k, v);
    }
    assert_eq!(
        edit_bad
            .json(&json!({ "text": "wrong ver", "expectedVersion": 99 }))
            .send()
            .await
            .unwrap()
            .status(),
        409
    );

    let mut edit_ok = client
        .patch(format!(
            "{}/api/hub/v1/conversations/conv_lab_boardroom/messages/{}",
            base, msg_id
        ))
        .bearer_auth(tok_a);
    for (k, v) in replay_headers() {
        edit_ok = edit_ok.header(k, v);
    }
    assert_eq!(
        edit_ok
            .json(&json!({ "text": "Edited while B offline", "expectedVersion": 1 }))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    let mut post2 = client
        .post(format!(
            "{}/api/hub/v1/conversations/conv_lab_boardroom/messages",
            base
        ))
        .bearer_auth(tok_a);
    for (k, v) in replay_headers() {
        post2 = post2.header(k, v);
    }
    assert_eq!(
        post2
            .json(&json!({ "text": "Missed message while B offline" }))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );

    // Reconnect Device B with new ticket + afterCursor -> replays exactly 2 missed events (edit + created)
    let ticket2 = issue_ticket(tok_b).await;
    let mut ws_req2 = format!(
        "{}/api/hub/v1/ws?conversationId=conv_lab_boardroom&afterCursor={}",
        ws_base,
        percent_encoding::utf8_percent_encode(&cursor_b, percent_encoding::NON_ALPHANUMERIC)
    )
    .into_client_request()
    .unwrap();
    ws_req2
        .headers_mut()
        .insert("X-Hub-Ws-Ticket", ticket2.parse().unwrap());
    let (mut ws_b2, _) = tokio_tungstenite::connect_async(ws_req2).await.unwrap();
    assert_eq!(next_json_frame(&mut ws_b2).await["type"], "ws.ready");

    let mut replayed = Vec::new();
    loop {
        let f = next_json_frame(&mut ws_b2).await;
        if f["type"] == "subscribed" {
            assert_eq!(f["replayedCount"], 2);
            break;
        }
        replayed.push(f);
    }
    assert_eq!(replayed.len(), 2);
    assert_eq!(replayed[0]["event"]["type"], "message.edited");
    assert_eq!(replayed[1]["event"]["type"], "message.created");
    assert_eq!(
        replayed[1]["event"]["payload"]["text"],
        "Missed message while B offline"
    );

    // 6. Remote device revocation from Device A MUST immediately kick Device B's live WS with `session.revoked`!
    let mut rev_req = client
        .post(format!(
            "{}/api/hub/v1/auth/devices/{}/revoke",
            base, dev_b_id
        ))
        .bearer_auth(tok_a);
    for (k, v) in replay_headers() {
        rev_req = rev_req.header(k, v);
    }
    assert_eq!(rev_req.json(&json!({})).send().await.unwrap().status(), 200);

    let kick_frame = next_json_frame(&mut ws_b2).await;
    assert_eq!(kick_frame["type"], "session.revoked");
    assert_eq!(kick_frame["reason"], "device_revoked");
    assert_eq!(kick_frame["deviceId"], dev_b_id);

    // Next WS message must be Close(4401)
    let close_msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws_b2.next())
        .await
        .unwrap();
    match close_msg {
        Some(Ok(Message::Close(Some(cf)))) => {
            assert_eq!(u16::from(cf.code), 4401);
        }
        Some(Ok(Message::Close(None))) | None => {}
        other => panic!("expected close frame after revocation, got {:?}", other),
    }

    // 7. Delete message physically shreds content & prevents future edit (409 DELETED_CONFLICT)
    let mut del_req = client
        .delete(format!(
            "{}/api/hub/v1/conversations/conv_lab_boardroom/messages/{}",
            base, msg_id
        ))
        .bearer_auth(tok_a);
    for (k, v) in replay_headers() {
        del_req = del_req.header(k, v);
    }
    let del_res: Value = del_req
        .json(&json!({ "reason": "user_retracted" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_res["data"]["status"], "deleted");
    assert_eq!(del_res["data"]["text"], "");

    let mut edit_after_del = client
        .patch(format!(
            "{}/api/hub/v1/conversations/conv_lab_boardroom/messages/{}",
            base, msg_id
        ))
        .bearer_auth(tok_a);
    for (k, v) in replay_headers() {
        edit_after_del = edit_after_del.header(k, v);
    }
    let edit_del_resp = edit_after_del
        .json(&json!({ "text": "resurrect?", "expectedVersion": 2 }))
        .send()
        .await
        .unwrap();
    assert_eq!(edit_del_resp.status(), 409);
    assert_eq!(
        edit_del_resp.json::<Value>().await.unwrap()["code"],
        "DELETED_CONFLICT"
    );

    server_handle.abort();
    let _ = fs::remove_dir_all(&web_dist);
}
