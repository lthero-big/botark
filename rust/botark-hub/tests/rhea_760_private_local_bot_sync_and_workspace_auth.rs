//! RHEA-760 Stage 1 / RHEA-763 Synthetic Security, Isolation & Workspace Authorization Suite:
//! - Same-account multi-device private local Bot directory sync (`owner_only` under `isolated_account`)
//!   with 0 remote-relay bots (`exposedBotKeys = []`) and N catalog-mounted bots (`catalogBotKeys`)
//! - 4-layer orthogonal status model (`nodeStatus`, `connectorState`, `visibilityScope`, `executionCapability`)
//!   with server-authoritative anti-spoofing downgrade for unverified local providers
//! - Batch opt-in (`POST /api/hub/v1/directory/bots/batch`) and atomic batch revoke
//!   (`POST /api/hub/v1/directory/bots/batch-revoke`) with minimal-metadata / secret rejection
//! - P0 security fix: real server-authoritative workspaces (`POST/GET /workspaces`, invites,
//!   accept/decline/revoke, member revoke, leave) + fail-closed `403 WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED`
//!   on arbitrary `workspaceId` join attempts across all 3 policy endpoints
//! - P0 WS leak fix: `owner_only` revocation broadcasts strictly to `account_only` (zero leakage
//!   of private `routeKey` / `displayName` to workspace collaborators)
//! - Owner private DM / personal group access to ready `owner_only` `gemini-web` vs strict
//!   `403 ISOLATED_ACCOUNT_DENIED` inside any shared multi-account conversation
//!
//! 100% synthetic actors, nodes, workspaces, and vectors from
//! `docs/architecture/rhea-760-test-vectors.json` (zero real user data, zero real secrets).

use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{BotRouteTuple, HubAccountCollaborationPolicy, HubBotDirectoryItem};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::InMemoryStorageBackend;
use futures_util::{SinkExt, StreamExt};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

fn vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../docs/architecture/rhea-760-test-vectors.json"
    ))
    .expect("rhea-760-test-vectors.json must be valid JSON")
}

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r760_{}", random_hex(8))),
    ]
}

fn encode_route_key(rk: &str) -> String {
    utf8_percent_encode(rk, NON_ALPHANUMERIC).to_string()
}

async fn start_synth_hub(
    hub_id: &str,
) -> (String, String, Arc<HubEngine>, tokio::task::JoinHandle<()>) {
    let storage = Arc::new(InMemoryStorageBackend::new());
    let cfg = HubConfig {
        hub_id: hub_id.to_string(),
        bootstrap_token: format!("synth-bootstrap-{}", random_hex(12)),
        master_key_base64url: generate_master_key_base64url(),
        build_commit: "rhea760-synth".to_string(),
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, storage).unwrap();
    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{}", addr);
    let ws_base = format!("ws://{}", addr);
    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (base, ws_base, hub, handle)
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> (u16, Value) {
    let mut req = client.post(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.json(&body).send().await.unwrap();
    let status = resp.status().as_u16();
    let json_body = resp.json::<Value>().await.unwrap_or(json!({}));
    (status, json_body)
}

async fn patch_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: Value,
) -> (u16, Value) {
    let mut req = client.patch(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.json(&body).send().await.unwrap();
    let status = resp.status().as_u16();
    let json_body = resp.json::<Value>().await.unwrap_or(json!({}));
    (status, json_body)
}

async fn delete_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let mut req = client.delete(url).bearer_auth(token);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status().as_u16();
    let json_body = resp.json::<Value>().await.unwrap_or(json!({}));
    (status, json_body)
}

async fn get_json(client: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let resp = client.get(url).bearer_auth(token).send().await.unwrap();
    let status = resp.status().as_u16();
    let json_body = resp.json::<Value>().await.unwrap_or(json!({}));
    (status, json_body)
}

async fn login_device_with_tenant(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
    device_name: &str,
    platform: &str,
    tenant_id: Option<&str>,
) -> (String, String) {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let mut payload = json!({
        "username": username,
        "password": password,
        "deviceName": device_name,
        "platform": platform
    });
    if let Some(tid) = tenant_id {
        payload["tenantId"] = json!(tid);
    }
    let resp = req.json(&payload).send().await.unwrap();
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap();
    assert_eq!(status, 200, "login failed for {}: {}", username, body);
    (
        body["accessToken"].as_str().unwrap().to_string(),
        body["device"]["deviceId"].as_str().unwrap().to_string(),
    )
}

async fn connect_ws(
    client: &reqwest::Client,
    base: &str,
    ws_base: &str,
    token: &str,
    subscribe_conv_id: Option<&str>,
) -> tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
> {
    let (st, t_body) = post_json(
        client,
        &format!("{}/api/hub/v1/ws/tickets", base),
        token,
        json!({}),
    )
    .await;
    assert_eq!(st, 201, "ws ticket failed: {}", t_body);
    let ticket = t_body["ticket"].as_str().unwrap();
    let mut ws_req = format!("{}/api/hub/v1/ws", ws_base)
        .into_client_request()
        .unwrap();
    ws_req.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        format!("botark-hub-v1, botark-ticket.{}", ticket)
            .parse()
            .unwrap(),
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    let ready_msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let ready: Value = match ready_msg {
        Message::Text(t) => serde_json::from_str(&t).unwrap(),
        other => panic!("expected ws.ready text frame, got {:?}", other),
    };
    assert_eq!(ready["type"], "ws.ready");

    if let Some(cid) = subscribe_conv_id {
        ws.send(Message::Text(
            json!({ "type": "subscribe", "conversationId": cid })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        loop {
            let m = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if let Message::Text(t) = m {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "subscribed" {
                    break;
                }
            }
        }
    }
    ws
}

async fn drain_ws_frames(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    wait_ms: u64,
) -> Vec<Value> {
    let mut frames = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(wait_ms);
    while tokio::time::Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(rem, ws.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(&t) {
                    frames.push(v);
                }
            }
            _ => break,
        }
    }
    frames
}

#[test]
fn test_rhea_760_vectors_schema_and_privacy_attestation() {
    let v = vectors();
    assert_eq!(v["schemaVersion"], "rhea-760-test-vectors/v1");
    assert_eq!(
        v["contractId"],
        "rhea-760-private-local-bot-sync-and-workspace-auth/v1"
    );
    assert_eq!(v["architectureMode"], "rust_first");
    assert_eq!(v["privacyAttestation"]["syntheticOnly"], true);
    assert_eq!(v["privacyAttestation"]["containsRealUserData"], false);
    assert_eq!(v["privacyAttestation"]["containsRealSecrets"], false);
    assert_eq!(v["privacyAttestation"]["containsUserScreenshots"], false);
    assert_eq!(v["privacyAttestation"]["containsRealPrivateHistory"], false);
    assert!(v["positiveVectors"].as_array().unwrap().len() >= 6);
    assert!(v["negativeVectors"].as_array().unwrap().len() >= 9);
}

#[tokio::test]
async fn test_same_account_private_sync_4layer_capabilities_batch_and_fail_closed() {
    let v = vectors();
    let hub_id = v["syntheticActors"]["hubId"].as_str().unwrap();
    let node_id = v["syntheticActors"]["ownerAccount"]["macNodeId"]
        .as_str()
        .unwrap();
    let node_name = v["syntheticActors"]["ownerAccount"]["macNodeDisplayName"]
        .as_str()
        .unwrap();

    let (base, ws_base, hub, handle) = start_synth_hub(hub_id).await;
    hub.create_user(
        "synth_r760_owner",
        "OwnerPass!760",
        Some("OwnerMacWeb"),
        Some("default"),
        Some("acct_r760_owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "synth_r760_attacker",
        "AttackerPass!760",
        Some("UninvitedSameTenant"),
        Some("default"),
        Some("acct_r760_attacker"),
        None,
        Some("member"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_mac, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_r760_owner",
        "OwnerPass!760",
        "SynthMac",
        "mac",
        None,
    )
    .await;
    let (tok_web, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_r760_owner",
        "OwnerPass!760",
        "SynthWeb",
        "web",
        None,
    )
    .await;
    let (tok_attacker, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_r760_attacker",
        "AttackerPass!760",
        "AttackerWeb",
        "web",
        None,
    )
    .await;
    let api = format!("{}/api/hub/v1", base);

    // neg_760_08: Batch minimal-metadata guard rejects cookie, partition, private history & secrets atomically
    let neg_08 = v["negativeVectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "neg_760_08_batch_cookie_token_partition_and_private_history_rejected")
        .unwrap();
    for case in neg_08["syntheticCases"].as_array().unwrap() {
        let (st, body) = post_json(
            &client,
            &format!("{}/directory/bots/batch", api),
            &tok_mac,
            case["payload"].clone(),
        )
        .await;
        assert_eq!(
            st as u64,
            case["expectedStatus"].as_u64().unwrap(),
            "case {} failed: {}",
            case["name"],
            body
        );
        assert_eq!(body["code"], case["expectedCode"], "case {}", case["name"]);
    }
    // Verify atomic rejection mutated ZERO bots
    let (_, empty_dir) = get_json(&client, &format!("{}/directory/bots", api), &tok_web).await;
    assert_eq!(empty_dir["bots"].as_array().unwrap().len(), 0);

    // pos_760_01 + neg_760_04: Owner is in default `isolated_account` (NO shared workspace!)
    // Batch-register 9 mixed local bots with spoofed remote_isolated_relay + acceptsDelegation=true
    // on unverified providers to prove server-authoritative downgrade!
    let mut batch_items = vec![json!({
        "providerId": "gemini-web",
        "botId": "local-gw-1",
        "displayName": "Gemini Web Local",
        "locality": "desktop_local_node",
        "executionNodeId": node_id,
        "visibilityScope": "owner_only",
        "connectorState": "login_required",
        "capabilities": ["reasoning"]
    })];
    let verified_extra_providers = ["meta-muse", "grok"];
    for p in verified_extra_providers {
        batch_items.push(json!({
            "providerId": p,
            "botId": format!("local-{}-1", p),
            "displayName": format!("Local {}", p),
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready",
            "executionCapability": "remote_isolated_relay",
            "acceptsDelegation": true,
            "capabilities": ["chat"]
        }));
    }
    let catalog_providers = [
        "dot",
        "hark",
        "antigravity",
        "cue",
        "today",
        "orca",
    ];
    for p in catalog_providers {
        batch_items.push(json!({
            "providerId": p,
            "botId": format!("local-{}-1", p),
            "displayName": format!("Local {}", p),
            "locality": "desktop_local_node",
            "executionNodeId": node_id,
            "visibilityScope": "owner_only",
            "connectorState": "ready",
            "executionCapability": "remote_isolated_relay",
            "acceptsDelegation": true,
            "capabilities": ["chat"]
        }));
    }

    let (st, batch_resp) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &tok_mac,
        json!({ "bots": batch_items, "atomic": true }),
    )
    .await;
    assert_eq!(st, 201, "batch opt-in under isolated_account must succeed: {batch_resp}");
    assert_eq!(batch_resp["succeededCount"], 9);
    assert_eq!(batch_resp["failedCount"], 0);

    let gw_rk = format!("{}::gemini-web::acct_r760_owner::local-gw-1", hub_id);
    let hark_rk = format!("{}::hark::acct_r760_owner::local-hark-1", hub_id);
    let all_rks: Vec<String> = batch_resp["bots"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["routeKey"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(all_rks.len(), 9);

    // Report Mac node online with 0 remote relay bots (attempting to spoof unverified hark in
    // exposedBotKeys MUST be downgraded by server into catalogBotKeys only!)
    let (st, node_resp) = post_json(
        &client,
        &format!("{}/nodes/status", api),
        &tok_mac,
        json!({
            "nodeId": node_id,
            "displayName": node_name,
            "platform": "mac",
            "status": "online",
            "exposedBotKeys": [hark_rk],
            "catalogBotKeys": all_rks
        }),
    )
    .await;
    assert_eq!(st, 200, "{node_resp}");
    assert_eq!(
        node_resp["node"]["exposedBotKeys"].as_array().unwrap().len(),
        0,
        "server must strip unverified hark from exposedBotKeys"
    );
    assert_eq!(
        node_resp["node"]["catalogBotKeys"].as_array().unwrap().len(),
        9,
        "all 9 bots stay mounted in catalogBotKeys with 0 remote relay bots"
    );

    // Same-account Web device immediately sees online Mac node + all 9 local bots with accurate 4-layer status
    let (_, web_nodes) = get_json(&client, &format!("{}/nodes/status", api), &tok_web).await;
    assert_eq!(web_nodes["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(web_nodes["nodes"][0]["status"], "online");
    assert_eq!(
        web_nodes["nodes"][0]["catalogBotKeys"].as_array().unwrap().len(),
        9
    );

    let (_, web_dir) = get_json(&client, &format!("{}/directory/bots", api), &tok_web).await;
    let web_bots = web_dir["bots"].as_array().unwrap();
    assert_eq!(web_bots.len(), 9);
    let gw_item = web_bots.iter().find(|b| b["routeKey"] == gw_rk).unwrap();
    assert_eq!(gw_item["executionCapability"], "remote_isolated_relay");
    assert_eq!(gw_item["connectorState"], "login_required");
    assert_eq!(gw_item["visibilityScope"], "owner_only");
    for p in catalog_providers {
        let rk = format!("{}::{}::acct_r760_owner::local-{}-1", hub_id, p, p);
        let b = web_bots.iter().find(|x| x["routeKey"] == rk).unwrap();
        assert_eq!(b["executionCapability"], "catalog_only_manual_bridge");
        assert_eq!(b["acceptsDelegation"], false);
        assert_eq!(b["onlineStatus"], "online");
    }

    let (_, web_av) = get_json(
        &client,
        &format!("{}/directory/bots/availability", api),
        &tok_web,
    )
    .await;
    for entry in web_av["bots"].as_array().unwrap() {
        assert_eq!(
            entry["availability"]["isAvailable"], false,
            "neither login_required gemini-web, unexposed verified bots, nor catalog_only providers may be remotely executable: {}",
            entry
        );
        let p = entry["providerId"].as_str().unwrap_or("");
        if catalog_providers.contains(&p) {
            assert_eq!(
                entry["availability"]["state"],
                "catalog_only_manual_bridge"
            );
            assert_eq!(
                entry["availability"]["executionCapability"],
                "catalog_only_manual_bridge"
            );
        }
    }

    // Cross-account attacker sees ZERO bots and ZERO nodes!
    let (_, att_dir) = get_json(&client, &format!("{}/directory/bots", api), &tok_attacker).await;
    assert_eq!(att_dir["bots"].as_array().unwrap().len(), 0);
    let (_, att_nodes) = get_json(&client, &format!("{}/nodes/status", api), &tok_attacker).await;
    assert_eq!(att_nodes["nodes"].as_array().unwrap().len(), 0);

    // Create owner's personal single-account group for testing dispatch/mentions/relay
    let gw_route = json!({
        "hubId": hub_id,
        "providerId": "gemini-web",
        "accountId": "acct_r760_owner",
        "botId": "local-gw-1"
    });
    let hark_route = json!({
        "hubId": hub_id,
        "providerId": "hark",
        "accountId": "acct_r760_owner",
        "botId": "local-hark-1"
    });
    let (st, grp) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_web,
        json!({
            "kind": "group",
            "title": "Owner Personal Group",
            "participants": [
                { "participantId": gw_rk, "kind": "bot", "role": "bot", "displayName": "Gemini Web Local", "route": gw_route },
                { "participantId": hark_rk, "kind": "bot", "role": "bot", "displayName": "Local hark", "route": hark_route }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201, "{grp}");
    let personal_grp_id = grp["data"]["conversationId"].as_str().unwrap().to_string();

    // Owner private DM to verify preservation after batch-revoke
    let (st, dm) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_web,
        json!({ "kind": "dm", "title": "Owner Private DM", "participants": [] }),
    )
    .await;
    assert_eq!(st, 201, "{dm}");
    let dm_id = dm["data"]["conversationId"].as_str().unwrap().to_string();
    assert_eq!(
        post_json(
            &client,
            &format!("{}/conversations/{}/messages", api, dm_id),
            &tok_web,
            json!({ "text": "SYNTH_PRIVATE_DM_KEEP_760" }),
        )
        .await
        .0,
        201
    );

    // neg_760_04: Dispatching to catalog_only hark returns capability_restricted + 0 relay jobs;
    // relay::claim refuses hark!
    let (st, disp_hark) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, personal_grp_id),
        &tok_web,
        json!({ "targetRoutes": [hark_route], "prompt": "Should never relay hark" }),
    )
    .await;
    assert_eq!(st, 200, "{disp_hark}");
    assert_eq!(disp_hark["receipts"][0]["deliveryStatus"], "capability_restricted");
    assert_eq!(
        disp_hark["receipts"][0]["errorCode"],
        "CAPABILITY_RESTRICTED_MANUAL_BRIDGE"
    );
    assert_eq!(disp_hark["relayJobs"].as_array().unwrap().len(), 0);

    let jobs_url = format!("{}/nodes/{}/collab-jobs", api, node_id);
    let (st, claim_hark_err) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_mac,
        json!({ "waitMs": 100, "exposedBotKeys": [hark_rk] }),
    )
    .await;
    assert_eq!(st, 403, "{claim_hark_err}");
    assert_eq!(claim_hark_err["code"], "NODE_LEASE_MISMATCH");

    // neg_760_05: Expose gemini-web on node, then test non-ready connectorStates block dispatch & availability
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_mac,
            json!({
                "nodeId": node_id,
                "displayName": node_name,
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": [gw_rk],
                "catalogBotKeys": all_rks
            }),
        )
        .await
        .0,
        200
    );
    for non_ready in ["login_required", "auth_expired", "error", "unknown"] {
        assert_eq!(
            patch_json(
                &client,
                &format!("{}/directory/bots/{}", api, encode_route_key(&gw_rk)),
                &tok_mac,
                json!({ "connectorState": non_ready }),
            )
            .await
            .0,
            200
        );
        let (_, av_nr) = get_json(
            &client,
            &format!("{}/directory/bots/availability", api),
            &tok_web,
        )
        .await;
        let gw_av = av_nr["bots"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["routeKey"] == gw_rk)
            .unwrap();
        assert_eq!(gw_av["availability"]["isAvailable"], false, "state={non_ready}");

        let (st, disp_nr) = post_json(
            &client,
            &format!("{}/conversations/{}/dispatch", api, personal_grp_id),
            &tok_web,
            json!({ "targetRoutes": [gw_route], "prompt": "Should fail connector_not_ready" }),
        )
        .await;
        assert_eq!(st, 200, "{disp_nr}");
        assert_eq!(disp_nr["receipts"][0]["deliveryStatus"], "connector_not_ready");
        assert_eq!(disp_nr["relayJobs"].as_array().unwrap().len(), 0);
    }

    // pos_760_06 + pos_760_02: Transition gemini-web connectorState -> ready -> Web WS receives bot.updated
    // and owner's personal group can dispatch + claim + write back!
    let mut ws_web = connect_ws(&client, &base, &ws_base, &tok_web, Some(&personal_grp_id)).await;
    assert_eq!(
        patch_json(
            &client,
            &format!("{}/directory/bots/{}", api, encode_route_key(&gw_rk)),
            &tok_mac,
            json!({ "connectorState": "ready" }),
        )
        .await
        .0,
        200
    );
    let frames = drain_ws_frames(&mut ws_web, 300).await;
    assert!(
        frames.iter().any(|f| {
            f["event"]["type"] == "bot.updated"
                && f["event"]["payload"]["routeKey"] == gw_rk
                && f["event"]["payload"]["connectorState"] == "ready"
        }),
        "Web device WS must receive real-time connectorState=ready update: {:?}",
        frames
    );

    let (_, av_ready) = get_json(
        &client,
        &format!("{}/directory/bots/availability", api),
        &tok_web,
    )
    .await;
    let gw_av_ready = av_ready["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == gw_rk)
        .unwrap();
    assert_eq!(gw_av_ready["availability"]["isAvailable"], true);
    assert_eq!(gw_av_ready["availability"]["state"], "local_online");

    let (st, disp_ok) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, personal_grp_id),
        &tok_web,
        json!({ "targetRoutes": [gw_route], "prompt": "Owner private local relay test" }),
    )
    .await;
    assert_eq!(st, 200, "{disp_ok}");
    assert_eq!(disp_ok["receipts"][0]["deliveryStatus"], "routed_local_node");
    assert_eq!(disp_ok["relayJobs"].as_array().unwrap().len(), 1);

    let (st, claimed) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_mac,
        json!({ "waitMs": 500, "exposedBotKeys": [gw_rk] }),
    )
    .await;
    assert_eq!(st, 200, "{claimed}");
    assert_eq!(claimed["leases"].as_array().unwrap().len(), 1);
    let lease_id = claimed["leases"][0]["leaseId"].as_str().unwrap();
    let (st, comp) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease_id),
        &tok_mac,
        json!({
            "outcome": "completed",
            "replyText": "Private owner-only gemini-web reply via Local Relay",
            "providerSessionId": "owner_private_sess_1"
        }),
    )
    .await;
    assert_eq!(st, 200, "{comp}");
    assert_eq!(comp["state"], "completed");

    // neg_760_07: Heartbeat timeout (> 90s) degrades availability & dispatch fails closed
    {
        let mut inner = hub.inner.write().unwrap();
        let node = inner
            .event_log
            .execution_nodes
            .iter_mut()
            .find(|n| n.node_id == node_id)
            .unwrap();
        node.last_heartbeat_at_ms -= 120_000;
    }
    let (st, stale_disp) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, personal_grp_id),
        &tok_web,
        json!({
            "targetRoutes": [gw_route],
            "prompt": "Stale node must fail closed",
            "failOnAllOffline": true
        }),
    )
    .await;
    assert_eq!(st, 503, "{stale_disp}");
    assert_eq!(stale_disp["code"], "NODE_HEARTBEAT_TIMEOUT");

    // pos_760_05: Batch revoke all 9 private bots atomically -> prunes BOTH catalogBotKeys & exposedBotKeys
    let (st, br_resp) = post_json(
        &client,
        &format!("{}/directory/bots/batch-revoke", api),
        &tok_mac,
        json!({ "routeKeys": all_rks, "reason": "user_cleared_sync" }),
    )
    .await;
    assert_eq!(st, 200, "{br_resp}");
    assert_eq!(br_resp["revokedCount"], 9);
    assert_eq!(br_resp["dmHistoryPreserved"], true);
    assert_eq!(br_resp["credentialsIsolated"], true);

    let (_, web_dir_after) = get_json(&client, &format!("{}/directory/bots", api), &tok_web).await;
    assert_eq!(web_dir_after["bots"].as_array().unwrap().len(), 0);
    let (_, web_nodes_after) = get_json(&client, &format!("{}/nodes/status", api), &tok_web).await;
    assert_eq!(
        web_nodes_after["nodes"][0]["exposedBotKeys"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        web_nodes_after["nodes"][0]["catalogBotKeys"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let (_, dm_msgs) = get_json(
        &client,
        &format!("{}/conversations/{}/messages", api, dm_id),
        &tok_web,
    )
    .await;
    assert!(dm_msgs["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["text"] == "SYNTH_PRIVATE_DM_KEEP_760"));

    handle.abort();
}

#[tokio::test]
async fn test_p0_workspace_auth_anti_arbitrary_id_revoke_cascade_and_ws_zero_leak() {
    let v = vectors();
    let hub_id = v["syntheticActors"]["hubId"].as_str().unwrap();

    let (base, ws_base, hub, handle) = start_synth_hub(hub_id).await;
    hub.create_user(
        "synth_r760_owner",
        "OwnerPass!760",
        Some("OwnerMacWeb"),
        Some("default"),
        Some("acct_r760_owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "synth_r760_peer",
        "PeerPass!760",
        Some("PeerStudio"),
        Some("default"),
        Some("acct_r760_peer"),
        None,
        Some("member"),
    )
    .unwrap();
    hub.create_user(
        "synth_r760_attacker",
        "AttackerPass!760",
        Some("UninvitedSameTenant"),
        Some("default"),
        Some("acct_r760_attacker"),
        None,
        Some("member"),
    )
    .unwrap();
    hub.create_user(
        "synth_r760_other_tenant",
        "TenantPass!760",
        Some("OtherTenantAccount"),
        Some("tenant-rhea760-other"),
        Some("acct_r760_other_tenant"),
        None,
        Some("owner"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_owner_mac, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_r760_owner",
        "OwnerPass!760",
        "OwnerMac",
        "mac",
        None,
    )
    .await;
    let (tok_owner_web, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_r760_owner",
        "OwnerPass!760",
        "OwnerWeb",
        "web",
        None,
    )
    .await;
    let (tok_peer, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_r760_peer",
        "PeerPass!760",
        "PeerMac",
        "mac",
        None,
    )
    .await;
    let (tok_attacker, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_r760_attacker",
        "AttackerPass!760",
        "AttackerWeb",
        "web",
        None,
    )
    .await;
    let (tok_other_tenant, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_r760_other_tenant",
        "TenantPass!760",
        "TenantOtherWeb",
        "web",
        Some("tenant-rhea760-other"),
    )
    .await;
    let api = format!("{}/api/hub/v1", base);

    // pos_760_03: Owner creates real server-authoritative workspace
    let (st, ws_resp) = post_json(
        &client,
        &format!("{}/workspaces", api),
        &tok_owner_mac,
        json!({
            "name": "Boardroom Alpha",
            "description": "Synthetic authorized workspace",
            "activate": true,
            "accountAlias": "OwnerMacWeb"
        }),
    )
    .await;
    assert_eq!(st, 201, "{ws_resp}");
    let ws_id = ws_resp["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(ws_id.starts_with("ws_"));
    assert_eq!(ws_resp["workspace"]["myRole"], "owner");
    assert_eq!(ws_resp["workspace"]["isActive"], true);

    // neg_760_01: Uninvited same-tenant attacker & cross-tenant user try arbitrary/real workspaceId
    // across ALL 3 collaboration policy endpoints -> MUST return 403 WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED!
    for bad_ws in [ws_id.as_str(), "ws_forged_arbitrary_999999"] {
        for (tok, acc) in [
            (&tok_attacker, "acct_r760_attacker"),
            (&tok_other_tenant, "acct_r760_other_tenant"),
        ] {
            let (st1, b1) = post_json(
                &client,
                &format!("{}/workspace/membership", api),
                tok,
                json!({ "workspaceMode": "shared_workspace", "workspaceId": bad_ws }),
            )
            .await;
            assert_eq!(st1, 403, "membership must reject {bad_ws}: {b1}");
            assert_eq!(b1["code"], "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED");

            let (st2, b2) = post_json(
                &client,
                &format!("{}/accounts/policy", api),
                tok,
                json!({ "collaborationMode": "shared_workspace", "workspaceId": bad_ws }),
            )
            .await;
            assert_eq!(st2, 403, "accounts/policy must reject {bad_ws}: {b2}");
            assert_eq!(b2["code"], "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED");

            let (st3, b3) = patch_json(
                &client,
                &format!("{}/accounts/{}/collaboration", api, acc),
                tok,
                json!({ "collaborationMode": "shared_workspace", "workspaceId": bad_ws }),
            )
            .await;
            assert_eq!(st3, 403, "PATCH collaboration must reject {bad_ws}: {b3}");
            assert_eq!(b3["code"], "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED");
        }
    }

    // neg_760_02: Strict anti-enumeration on GET /workspaces & invite hijack / replay / revoke checks
    let (st, att_ws_list) = get_json(&client, &format!("{}/workspaces", api), &tok_attacker).await;
    assert_eq!(st, 200);
    assert_eq!(att_ws_list["workspaces"].as_array().unwrap().len(), 0);
    assert_eq!(att_ws_list["pendingInvites"].as_array().unwrap().len(), 0);

    // Directed invite to peer: attacker cannot accept; peer declines -> cannot re-accept
    let (st, dir_inv) = post_json(
        &client,
        &format!("{}/workspaces/{}/invites", api, ws_id),
        &tok_owner_mac,
        json!({ "targetUsername": "synth_r760_peer", "role": "member", "singleUseCode": false }),
    )
    .await;
    assert_eq!(st, 201, "{dir_inv}");
    let dir_inv_id = dir_inv["invite"]["inviteId"].as_str().unwrap();

    let (_, peer_ws_list) = get_json(&client, &format!("{}/workspaces", api), &tok_peer).await;
    assert_eq!(peer_ws_list["pendingInvites"].as_array().unwrap().len(), 1);

    let (st, hijack_err) = post_json(
        &client,
        &format!("{}/workspaces/invites/{}/accept", api, dir_inv_id),
        &tok_attacker,
        json!({}),
    )
    .await;
    assert_eq!(st, 403, "attacker cannot accept peer's directed invite: {hijack_err}");

    assert_eq!(
        post_json(
            &client,
            &format!("{}/workspaces/invites/{}/decline", api, dir_inv_id),
            &tok_peer,
            json!({}),
        )
        .await
        .0,
        200
    );
    assert_eq!(
        post_json(
            &client,
            &format!("{}/workspaces/invites/{}/accept", api, dir_inv_id),
            &tok_peer,
            json!({}),
        )
        .await
        .0,
        409
    );

    // Revoked invite cannot be accepted
    let (st, rev_inv) = post_json(
        &client,
        &format!("{}/workspaces/{}/invites", api, ws_id),
        &tok_owner_mac,
        json!({ "targetAccountId": "acct_r760_peer" }),
    )
    .await;
    assert_eq!(st, 201);
    let rev_inv_id = rev_inv["invite"]["inviteId"].as_str().unwrap();
    assert_eq!(
        post_json(
            &client,
            &format!("{}/workspaces/invites/{}/revoke", api, rev_inv_id),
            &tok_owner_mac,
            json!({}),
        )
        .await
        .0,
        200
    );
    assert_eq!(
        post_json(
            &client,
            &format!("{}/workspaces/invites/{}/accept", api, rev_inv_id),
            &tok_peer,
            json!({}),
        )
        .await
        .0,
        409
    );

    // Single-use invite code flow: peer accepts, attacker replay fails closed (409)
    let (st, code_inv) = post_json(
        &client,
        &format!("{}/workspaces/{}/invites", api, ws_id),
        &tok_owner_mac,
        json!({ "singleUseCode": true }),
    )
    .await;
    assert_eq!(st, 201, "{code_inv}");
    let code_inv_id = code_inv["invite"]["inviteId"].as_str().unwrap();
    let invite_code = code_inv["inviteCode"].as_str().unwrap();
    let (st, acc_ok) = post_json(
        &client,
        &format!("{}/workspaces/invites/{}/accept", api, code_inv_id),
        &tok_peer,
        json!({ "inviteCode": invite_code, "activate": true, "accountAlias": "PeerStudio" }),
    )
    .await;
    assert_eq!(st, 200, "{acc_ok}");
    assert_eq!(acc_ok["workspace"]["workspaceId"], ws_id);

    let (st, replay_err) = post_json(
        &client,
        &format!("{}/workspaces/invites/{}/accept", api, code_inv_id),
        &tok_attacker,
        json!({ "inviteCode": invite_code }),
    )
    .await;
    assert_eq!(st, 409, "consumed single-use invite code must not replay: {replay_err}");

    // Owner registers 1 shared gemini-web + 1 owner_only gemini-web + 1 owner_only meta-muse
    let rk_shared_gw = format!("{}::gemini-web::acct_r760_owner::shared-gw", hub_id);
    let rk_priv_gw = format!("{}::gemini-web::acct_r760_owner::priv-gw", hub_id);
    let rk_priv_muse = format!("{}::meta-muse::acct_r760_owner::priv-muse", hub_id);
    let (st, _) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &tok_owner_mac,
        json!({
            "bots": [
                {
                    "providerId": "gemini-web",
                    "botId": "shared-gw",
                    "displayName": "Shared Gemini Web",
                    "locality": "desktop_local_node",
                    "executionNodeId": "node-r760-owner-mac",
                    "visibilityScope": "shared_workspace",
                    "workspaceId": ws_id,
                    "connectorState": "ready"
                },
                {
                    "providerId": "gemini-web",
                    "botId": "priv-gw",
                    "displayName": "PRIVATE_SECRET_GW_NAME",
                    "locality": "desktop_local_node",
                    "executionNodeId": "node-r760-owner-mac",
                    "visibilityScope": "owner_only",
                    "connectorState": "ready"
                },
                {
                    "providerId": "meta-muse",
                    "botId": "priv-muse",
                    "displayName": "PRIVATE_SECRET_MUSE_NAME",
                    "locality": "desktop_local_node",
                    "executionNodeId": "node-r760-owner-mac",
                    "visibilityScope": "owner_only",
                    "connectorState": "ready"
                }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201);
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_owner_mac,
            json!({
                "nodeId": "node-r760-owner-mac",
                "displayName": "Synth Owner Mac",
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": [rk_shared_gw, rk_priv_gw],
                "catalogBotKeys": [rk_shared_gw, rk_priv_gw, rk_priv_muse]
            }),
        )
        .await
        .0,
        200
    );

    // Peer registers own private owner_only bot + private DM (MUST survive workspace revoke!)
    let rk_peer_priv = format!("{}::meta-muse::acct_r760_peer::peer-priv-muse", hub_id);
    assert_eq!(
        post_json(
            &client,
            &format!("{}/directory/bots", api),
            &tok_peer,
            json!({
                "providerId": "meta-muse",
                "botId": "peer-priv-muse",
                "displayName": "Peer Private Muse",
                "locality": "desktop_local_node",
                "executionNodeId": "node-r760-peer-mac",
                "visibilityScope": "owner_only",
                "connectorState": "ready"
            }),
        )
        .await
        .0,
        201
    );
    let (_, peer_dm) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_peer,
        json!({ "kind": "dm", "title": "Peer Private DM", "participants": [] }),
    )
    .await;
    let peer_dm_id = peer_dm["data"]["conversationId"].as_str().unwrap().to_string();
    assert_eq!(
        post_json(
            &client,
            &format!("{}/conversations/{}/messages", api, peer_dm_id),
            &tok_peer,
            json!({ "text": "SYNTH_PEER_PRIVATE_DM_SURVIVES" }),
        )
        .await
        .0,
        201
    );

    // Peer sees ONLY owner's shared_workspace bot; node strips ALL owner_only keys from BOTH arrays!
    let (_, peer_dir) = get_json(&client, &format!("{}/directory/bots", api), &tok_peer).await;
    let p_bots = peer_dir["bots"].as_array().unwrap();
    assert!(p_bots.iter().any(|b| b["routeKey"] == rk_shared_gw));
    assert!(!p_bots.iter().any(|b| b["routeKey"] == rk_priv_gw));
    assert!(!p_bots.iter().any(|b| b["routeKey"] == rk_priv_muse));

    let (_, peer_nodes) = get_json(&client, &format!("{}/nodes/status", api), &tok_peer).await;
    let owner_node_view = peer_nodes["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["nodeId"] == "node-r760-owner-mac")
        .unwrap();
    let p_exp = owner_node_view["exposedBotKeys"].as_array().unwrap();
    let p_cat = owner_node_view["catalogBotKeys"].as_array().unwrap();
    assert_eq!(p_exp, &vec![json!(rk_shared_gw)]);
    assert_eq!(p_cat, &vec![json!(rk_shared_gw)]);

    // neg_760_06: Shared multi-account group strictly rejects owner_only bot (even triggered by owner!)
    let shared_gw_route = json!({
        "hubId": hub_id,
        "providerId": "gemini-web",
        "accountId": "acct_r760_owner",
        "botId": "shared-gw"
    });
    let priv_gw_route = json!({
        "hubId": hub_id,
        "providerId": "gemini-web",
        "accountId": "acct_r760_owner",
        "botId": "priv-gw"
    });
    let (st, shared_grp) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_peer,
        json!({
            "kind": "group",
            "title": "Shared Multi-Account Group",
            "participants": [
                { "participantId": rk_shared_gw, "kind": "bot", "role": "bot", "displayName": "Shared Gemini Web", "route": shared_gw_route }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201, "{shared_grp}");
    let shared_grp_id = shared_grp["data"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();
    // Add owner as human member to the shared group
    let owner_user_id = hub
        .inner
        .read()
        .unwrap()
        .users_state
        .users
        .iter()
        .find(|u| u.username == "synth_r760_owner")
        .unwrap()
        .user_id
        .clone();
    assert_eq!(
        post_json(
            &client,
            &format!("{}/conversations/{}/participants", api, shared_grp_id),
            &tok_peer,
            json!({
                "participantId": owner_user_id,
                "kind": "human",
                "role": "member",
                "displayName": "OwnerMacWeb",
                "accountId": "acct_r760_owner"
            }),
        )
        .await
        .0,
        201
    );
    // Even owner cannot dispatch or mention their own owner_only bot inside this multi-account group!
    let (st, owner_only_grp_err) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, shared_grp_id),
        &tok_owner_mac,
        json!({ "targetRoutes": [priv_gw_route], "prompt": "Should fail in shared group" }),
    )
    .await;
    assert_eq!(st, 403, "{owner_only_grp_err}");
    assert_eq!(owner_only_grp_err["code"], "ISOLATED_ACCOUNT_DENIED");

    // neg_760_03: Owner revokes owner_only bot -> owner's second device receives bot.revoked,
    // while peer's live WS receives ZERO frames containing private routeKey or displayName!
    let mut ws_owner_web = connect_ws(&client, &base, &ws_base, &tok_owner_web, None).await;
    let mut ws_peer = connect_ws(&client, &base, &ws_base, &tok_peer, Some(&shared_grp_id)).await;

    assert_eq!(
        delete_json(
            &client,
            &format!("{}/directory/bots/{}", api, encode_route_key(&rk_priv_gw)),
            &tok_owner_mac,
        )
        .await
        .0,
        200
    );
    assert_eq!(
        post_json(
            &client,
            &format!("{}/directory/bots/batch-revoke", api),
            &tok_owner_mac,
            json!({ "routeKeys": [rk_priv_muse] }),
        )
        .await
        .0,
        200
    );

    let owner_frames = drain_ws_frames(&mut ws_owner_web, 350).await;
    assert!(
        owner_frames
            .iter()
            .any(|f| f["event"]["type"] == "bot.revoked" && f["event"]["payload"]["routeKey"] == rk_priv_gw),
        "owner second device must receive bot.revoked for private bot: {:?}",
        owner_frames
    );
    let peer_frames = drain_ws_frames(&mut ws_peer, 350).await;
    let peer_dump = serde_json::to_string(&peer_frames).unwrap();
    assert!(
        !peer_dump.contains(&rk_priv_gw)
            && !peer_dump.contains("PRIVATE_SECRET_GW_NAME")
            && !peer_dump.contains(&rk_priv_muse)
            && !peer_dump.contains("PRIVATE_SECRET_MUSE_NAME"),
        "peer WS must receive ZERO leakage of owner_only revoked bots: {}",
        peer_dump
    );

    // pos_760_04: Active cross-account relay lease from peer -> owner revokes peer from workspace!
    let (st, disp_shared) = post_json(
        &client,
        &format!("{}/conversations/{}/dispatch", api, shared_grp_id),
        &tok_peer,
        json!({ "targetRoutes": [shared_gw_route], "prompt": "In-flight before workspace revoke" }),
    )
    .await;
    assert_eq!(st, 200, "{disp_shared}");
    let jobs_url = format!("{}/nodes/node-r760-owner-mac/collab-jobs", api);
    let (st, cl_shared) = post_json(
        &client,
        &format!("{}/claim", jobs_url),
        &tok_owner_mac,
        json!({ "waitMs": 500, "exposedBotKeys": [rk_shared_gw] }),
    )
    .await;
    assert_eq!(st, 200, "{cl_shared}");
    let lease_shared = cl_shared["leases"][0]["leaseId"].as_str().unwrap();

    // Owner revokes peer from workspace
    let (st, rev_member) = post_json(
        &client,
        &format!("{}/workspaces/{}/members/acct_r760_peer/revoke", api, ws_id),
        &tok_owner_mac,
        json!({ "reason": "offboarded" }),
    )
    .await;
    assert_eq!(st, 200, "{rev_member}");
    assert_eq!(rev_member["dmHistoryPreserved"], true);
    assert_eq!(rev_member["credentialsIsolated"], true);

    // In-flight cross-account relay lease immediately fails closed with 403 COLLAB_PERMISSION_REVOKED
    let (st, comp_rev) = post_json(
        &client,
        &format!("{}/{}/complete", jobs_url, lease_shared),
        &tok_owner_mac,
        json!({
            "outcome": "completed",
            "replyText": "Late reply after member revoke",
            "providerSessionId": "late_sess_after_member_revoke"
        }),
    )
    .await;
    assert_eq!(st, 403, "{comp_rev}");
    assert_eq!(comp_rev["code"], "COLLAB_PERMISSION_REVOKED");

    // Revoked peer cannot re-enter workspace via policy/membership, loses owner's shared bot,
    // AND keeps their own owner_only bot + private DM intact!
    let (st, reenter_err) = post_json(
        &client,
        &format!("{}/workspace/membership", api),
        &tok_peer,
        json!({ "workspaceMode": "shared_workspace", "workspaceId": ws_id }),
    )
    .await;
    assert_eq!(st, 403, "{reenter_err}");
    assert_eq!(reenter_err["code"], "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED");

    let (_, peer_dir_after) = get_json(&client, &format!("{}/directory/bots", api), &tok_peer).await;
    let p_bots_after = peer_dir_after["bots"].as_array().unwrap();
    assert!(!p_bots_after.iter().any(|b| b["routeKey"] == rk_shared_gw));
    assert!(
        p_bots_after.iter().any(|b| b["routeKey"] == rk_peer_priv),
        "peer's own owner_only local bot must survive workspace revocation"
    );
    let (_, peer_dm_msgs) = get_json(
        &client,
        &format!("{}/conversations/{}/messages", api, peer_dm_id),
        &tok_peer,
    )
    .await;
    assert!(peer_dm_msgs["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["text"] == "SYNTH_PEER_PRIVATE_DM_SURVIVES"));

    // Leave flow: owner re-invites peer -> peer accepts -> peer voluntarily leaves via /leave
    let (st, reinv) = post_json(
        &client,
        &format!("{}/workspaces/{}/invites", api, ws_id),
        &tok_owner_mac,
        json!({ "targetAccountId": "acct_r760_peer", "singleUseCode": false }),
    )
    .await;
    assert_eq!(st, 201, "{reinv}");
    assert_eq!(
        post_json(
            &client,
            &format!(
                "{}/workspaces/invites/{}/accept",
                api,
                reinv["invite"]["inviteId"].as_str().unwrap()
            ),
            &tok_peer,
            json!({ "activate": true }),
        )
        .await
        .0,
        200
    );
    let (st, leave_resp) = post_json(
        &client,
        &format!("{}/workspaces/{}/leave", api, ws_id),
        &tok_peer,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{leave_resp}");
    assert_eq!(leave_resp["dmHistoryPreserved"], true);
    let (st, reenter_after_leave) = post_json(
        &client,
        &format!("{}/workspace/membership", api),
        &tok_peer,
        json!({ "workspaceMode": "shared_workspace", "workspaceId": ws_id }),
    )
    .await;
    assert_eq!(st, 403, "{reenter_after_leave}");
    assert_eq!(
        reenter_after_leave["code"],
        "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED"
    );

    // neg_760_09: Cross-tenant batch-revoke fails closed with 404
    let (st, ct_br) = post_json(
        &client,
        &format!("{}/directory/bots/batch-revoke", api),
        &tok_other_tenant,
        json!({ "routeKeys": [rk_shared_gw] }),
    )
    .await;
    assert_eq!(st, 404, "{ct_br}");

    handle.abort();
}

#[tokio::test]
async fn test_legacy_stale_account_policy_blocked_in_collab_and_shared_registration() {
    let hub_id = "hub-rhea760-legacy-stale";
    let (base, _ws_base, hub, handle) = start_synth_hub(hub_id).await;
    hub.create_user(
        "synth_legacy_a",
        "LegacyA!760",
        Some("LegacyA"),
        Some("default"),
        Some("acct_legacy_a"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "synth_legacy_b",
        "LegacyB!760",
        Some("LegacyB"),
        Some("default"),
        Some("acct_legacy_b"),
        None,
        Some("member"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_a, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_legacy_a",
        "LegacyA!760",
        "LegacyAMac",
        "mac",
        None,
    )
    .await;
    let (_tok_b, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_legacy_b",
        "LegacyB!760",
        "LegacyBWeb",
        "web",
        None,
    )
    .await;
    let api = format!("{}/api/hub/v1", base);

    // Owner A registers a private owner_only bot first so we can also test PATCH promotion fail-closed
    let rk_priv_a = format!("{}::gemini-web::acct_legacy_a::priv-gw-a", hub_id);
    assert_eq!(
        post_json(
            &client,
            &format!("{}/directory/bots", api),
            &tok_a,
            json!({
                "providerId": "gemini-web",
                "botId": "priv-gw-a",
                "displayName": "Legacy Priv GW",
                "locality": "desktop_local_node",
                "executionNodeId": "node-legacy-a",
                "visibilityScope": "owner_only",
                "connectorState": "ready"
            }),
        )
        .await
        .0,
        201
    );

    // Create a source DM for Account A
    let (st, dm_a) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_a,
        json!({ "kind": "dm", "title": "Legacy A DM", "participants": [] }),
    )
    .await;
    assert_eq!(st, 201, "{dm_a}");
    let dm_a_id = dm_a["data"]["conversationId"].as_str().unwrap().to_string();
    let (st, msg_a) = post_json(
        &client,
        &format!("{}/conversations/{}/messages", api, dm_a_id),
        &tok_a,
        json!({ "text": "Ask legacy B" }),
    )
    .await;
    assert_eq!(st, 201, "{msg_a}");
    let src_msg_id = msg_a["data"]["messageId"].as_str().unwrap().to_string();

    // Inject stale pre-RHEA-763 account_policies pointing both accounts at an unregistered
    // legacy workspaceId ("ws_legacy_unregistered_999") WITHOUT any HubWorkspaceRecord in shared_workspaces!
    let stale_ws = "ws_legacy_unregistered_999";
    let route_a = BotRouteTuple {
        hub_id: hub_id.to_string(),
        provider_id: "qwen".to_string(),
        account_id: "acct_legacy_a".to_string(),
        bot_id: "qwen-a".to_string(),
    };
    let route_b = BotRouteTuple {
        hub_id: hub_id.to_string(),
        provider_id: "qwen".to_string(),
        account_id: "acct_legacy_b".to_string(),
        bot_id: "qwen-b".to_string(),
    };
    {
        let mut inner = hub.inner.write().unwrap();
        let now = now_ms();
        for (acc, alias) in [("acct_legacy_a", "LegacyA"), ("acct_legacy_b", "LegacyB")] {
            inner.event_log.account_policies.push(HubAccountCollaborationPolicy {
                hub_id: hub_id.to_string(),
                tenant_id: "default".to_string(),
                account_id: acc.to_string(),
                account_alias: alias.to_string(),
                provider_id: "qwen".to_string(),
                collaboration_mode: "shared_workspace".to_string(),
                workspace_mode: "shared_workspace".to_string(),
                workspace_id: Some(stale_ws.to_string()),
                revision: "rev_legacy_stale_1".to_string(),
                denied: Vec::new(),
                updated_at_ms: now,
                updated_by: "legacy_snapshot".to_string(),
            });
        }
        for (rt, alias, dn) in [
            (route_a.clone(), "LegacyA", "Legacy Qwen A"),
            (route_b.clone(), "LegacyB", "Legacy Qwen B"),
        ] {
            let rk = rt.route_key();
            inner.event_log.bots.push(HubBotDirectoryItem {
                route: rt,
                route_key: rk,
                tenant_id: "default".to_string(),
                display_name: dn.to_string(),
                avatar: None,
                role: None,
                group_id: None,
                config_version: 1,
                account_alias: alias.to_string(),
                provider_id: "qwen".to_string(),
                collaboration_mode: "shared_workspace".to_string(),
                workspace_id: Some(stale_ws.to_string()),
                locality: "cloud_bot".to_string(),
                effective_locality: Some("cloud_direct".to_string()),
                execution_node_id: None,
                node_display_name: None,
                visibility_scope: Some("shared_workspace".to_string()),
                connector_state: None,
                execution_capability: Some("cloud_direct".to_string()),
                direct_dm_capability: Some("cloud_direct".to_string()),
                main_session_direct_dm_authorized: false,
                main_session_auth_version: 0,
                isolated_fresh_session_supported: None,
                online_status: "online".to_string(),
                capabilities: vec!["reasoning".to_string()],
                accepts_delegation: true,
                enabled: true,
                revoked_at_ms: None,
                tombstoned_at_ms: None,
                disambiguation_label: dn.to_string(),
            });
        }
    }

    // 1. Directory hides Legacy B's bot from Legacy A because shared_workspaces has no active membership
    let (_, dir_a) = get_json(&client, &format!("{}/directory/bots", api), &tok_a).await;
    assert!(
        !dir_a["bots"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["routeKey"] == route_b.route_key()),
        "stale legacy workspace policy must never expose peer bots in directory"
    );

    // 2. POST /friends/autonomous-dm (evaluate_collab_permission_with_channel_locked) MUST fail closed 403
    let (st, ask_err) = post_json(
        &client,
        &format!("{}/friends/autonomous-dm", api),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "sourceMessageId": src_msg_id,
            "callerRoute": route_a,
            "callerDisplayName": "Legacy Qwen A",
            "userPrompt": "Should fail closed on stale legacy policy",
            "explicitTargetRoutes": [route_b],
            "idempotencyKey": "stale_legacy_ask_1"
        }),
    )
    .await;
    assert_eq!(st, 403, "friends/autonomous-dm must reject stale legacy policy: {ask_err}");
    assert!(
        ask_err["code"] == "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED"
            || ask_err["code"] == "ISOLATED_ACCOUNT_DENIED",
        "unexpected error code on stale legacy friends/autonomous-dm: {ask_err}"
    );

    // 3. POST /collab/threads MUST also fail closed 403 WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED
    let (st, thread_err) = post_json(
        &client,
        &format!("{}/collab/threads", api),
        &tok_a,
        json!({
            "sourceConversationId": dm_a_id,
            "callerRoute": route_a,
            "targetRoute": route_b
        }),
    )
    .await;
    assert_eq!(st, 403, "collab/threads must reject stale legacy policy: {thread_err}");
    assert_eq!(thread_err["code"], "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED");

    // 4. POST /directory/bots with visibilityScope="shared_workspace" MUST fail closed 403
    let (st, reg_err) = post_json(
        &client,
        &format!("{}/directory/bots", api),
        &tok_a,
        json!({
            "providerId": "gemini-web",
            "botId": "stale-shared-gw",
            "displayName": "Stale Shared GW",
            "locality": "desktop_local_node",
            "executionNodeId": "node-legacy-a",
            "visibilityScope": "shared_workspace",
            "workspaceId": stale_ws,
            "connectorState": "ready"
        }),
    )
    .await;
    assert_eq!(st, 403, "POST /directory/bots shared_workspace must fail closed: {reg_err}");
    assert_eq!(reg_err["code"], "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED");

    // 5. PATCH /directory/bots/{rk} promoting owner_only -> shared_workspace MUST fail closed 403
    let (st, patch_err) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk_priv_a)),
        &tok_a,
        json!({
            "visibilityScope": "shared_workspace",
            "workspaceId": stale_ws
        }),
    )
    .await;
    assert_eq!(st, 403, "PATCH /directory/bots shared_workspace must fail closed: {patch_err}");
    assert_eq!(patch_err["code"], "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED");

    // 6. POST /directory/bots/batch with visibilityScope="shared_workspace" MUST fail closed 403
    let (st, batch_err) = post_json(
        &client,
        &format!("{}/directory/bots/batch", api),
        &tok_a,
        json!({
            "bots": [
                {
                    "providerId": "gemini-web",
                    "botId": "stale-batch-gw",
                    "displayName": "Stale Batch GW",
                    "locality": "desktop_local_node",
                    "executionNodeId": "node-legacy-a",
                    "visibilityScope": "shared_workspace",
                    "workspaceId": stale_ws,
                    "connectorState": "ready"
                }
            ]
        }),
    )
    .await;
    assert_eq!(st, 403, "POST /directory/bots/batch shared_workspace must fail closed: {batch_err}");
    assert_eq!(batch_err["code"], "WORKSPACE_MEMBERSHIP_NOT_AUTHORIZED");

    handle.abort();
}

#[tokio::test]
async fn test_cross_workspace_zero_silent_reshare_and_direct_switch_cascade() {
    let hub_id = "hub-rhea760-cross-ws";
    let (base, ws_base, hub, handle) = start_synth_hub(hub_id).await;
    hub.create_user(
        "synth_cw_owner",
        "OwnerPass!760",
        Some("CrossWsOwner"),
        Some("default"),
        Some("acct_cw_owner"),
        None,
        Some("owner"),
    )
    .unwrap();
    hub.create_user(
        "synth_cw_peer1",
        "Peer1Pass!760",
        Some("CrossWsPeer1"),
        Some("default"),
        Some("acct_cw_peer1"),
        None,
        Some("member"),
    )
    .unwrap();
    hub.create_user(
        "synth_cw_peer2",
        "Peer2Pass!760",
        Some("CrossWsPeer2"),
        Some("default"),
        Some("acct_cw_peer2"),
        None,
        Some("member"),
    )
    .unwrap();

    let client = reqwest::Client::new();
    let (tok_owner_mac, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_cw_owner",
        "OwnerPass!760",
        "OwnerMac",
        "mac",
        None,
    )
    .await;
    let (tok_owner_web, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_cw_owner",
        "OwnerPass!760",
        "OwnerWeb",
        "web",
        None,
    )
    .await;
    let (tok_peer1, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_cw_peer1",
        "Peer1Pass!760",
        "Peer1Web",
        "web",
        None,
    )
    .await;
    let (tok_peer2, _) = login_device_with_tenant(
        &client,
        &base,
        "synth_cw_peer2",
        "Peer2Pass!760",
        "Peer2Web",
        "web",
        None,
    )
    .await;
    let api = format!("{}/api/hub/v1", base);

    // Owner private DM to confirm history preservation across all workspace transitions
    let (st, dm_resp) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_owner_web,
        json!({ "kind": "dm", "title": "Owner Private DM", "participants": [] }),
    )
    .await;
    assert_eq!(st, 201, "{dm_resp}");
    let dm_id = dm_resp["data"]["conversationId"].as_str().unwrap().to_string();
    assert_eq!(
        post_json(
            &client,
            &format!("{}/conversations/{}/messages", api, dm_id),
            &tok_owner_web,
            json!({ "text": "SYNTH_DM_CROSS_WS_KEEP" }),
        )
        .await
        .0,
        201
    );

    // Step 1: Owner creates ws_1, invites peer1, shares local gemini-web to ws_1
    let (st, ws1_resp) = post_json(
        &client,
        &format!("{}/workspaces", api),
        &tok_owner_mac,
        json!({ "name": "Workspace One", "activate": true }),
    )
    .await;
    assert_eq!(st, 201, "{ws1_resp}");
    let ws1_id = ws1_resp["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    let (st, inv1) = post_json(
        &client,
        &format!("{}/workspaces/{}/invites", api, ws1_id),
        &tok_owner_mac,
        json!({ "targetAccountId": "acct_cw_peer1", "singleUseCode": false }),
    )
    .await;
    assert_eq!(st, 201, "{inv1}");
    assert_eq!(
        post_json(
            &client,
            &format!(
                "{}/workspaces/invites/{}/accept",
                api,
                inv1["invite"]["inviteId"].as_str().unwrap()
            ),
            &tok_peer1,
            json!({ "activate": true }),
        )
        .await
        .0,
        200
    );

    let rk_gw = format!("{}::gemini-web::acct_cw_owner::cw-local-gw", hub_id);
    assert_eq!(
        post_json(
            &client,
            &format!("{}/directory/bots", api),
            &tok_owner_mac,
            json!({
                "providerId": "gemini-web",
                "botId": "cw-local-gw",
                "displayName": "Owner Local GW",
                "locality": "desktop_local_node",
                "executionNodeId": "node-cw-owner-mac",
                "visibilityScope": "shared_workspace",
                "workspaceId": ws1_id,
                "connectorState": "ready"
            }),
        )
        .await
        .0,
        201
    );
    assert_eq!(
        post_json(
            &client,
            &format!("{}/nodes/status", api),
            &tok_owner_mac,
            json!({
                "nodeId": "node-cw-owner-mac",
                "displayName": "Owner Mac",
                "platform": "mac",
                "status": "online",
                "exposedBotKeys": [rk_gw],
                "catalogBotKeys": [rk_gw]
            }),
        )
        .await
        .0,
        200
    );

    // Peer1 in ws_1 sees Owner's shared bot
    let (_, p1_dir) = get_json(&client, &format!("{}/directory/bots", api), &tok_peer1).await;
    assert!(p1_dir["bots"].as_array().unwrap().iter().any(|b| b["routeKey"] == rk_gw));

    // Step 2: Owner leaves ws_1 (transitions to isolated_account), then creates & joins ws_2 with peer2
    let (st, leave_ws1) = post_json(
        &client,
        &format!("{}/workspaces/{}/leave", api, ws1_id),
        &tok_owner_mac,
        json!({}),
    )
    .await;
    assert_eq!(st, 200, "{leave_ws1}");

    let (st, ws2_resp) = post_json(
        &client,
        &format!("{}/workspaces", api),
        &tok_owner_mac,
        json!({ "name": "Workspace Two", "activate": true }),
    )
    .await;
    assert_eq!(st, 201, "{ws2_resp}");
    let ws2_id = ws2_resp["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    let (st, inv2) = post_json(
        &client,
        &format!("{}/workspaces/{}/invites", api, ws2_id),
        &tok_owner_mac,
        json!({ "targetAccountId": "acct_cw_peer2", "singleUseCode": false }),
    )
    .await;
    assert_eq!(st, 201, "{inv2}");
    assert_eq!(
        post_json(
            &client,
            &format!(
                "{}/workspaces/invites/{}/accept",
                api,
                inv2["invite"]["inviteId"].as_str().unwrap()
            ),
            &tok_peer2,
            json!({ "activate": true }),
        )
        .await
        .0,
        200
    );

    // CRITICAL: Owner's ws_1 bot MUST have been narrowed to owner_only; Peer2 in ws_2 sees ZERO!
    let (_, owner_web_dir) =
        get_json(&client, &format!("{}/directory/bots", api), &tok_owner_web).await;
    let owner_gw = owner_web_dir["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == rk_gw)
        .expect("owner Web must still see own local bot across devices");
    assert_eq!(owner_gw["visibilityScope"], "owner_only");
    assert!(owner_gw.get("workspaceId").is_none() || owner_gw["workspaceId"].is_null());

    let (_, p2_dir_before) = get_json(&client, &format!("{}/directory/bots", api), &tok_peer2).await;
    assert!(
        !p2_dir_before["bots"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["routeKey"] == rk_gw),
        "Peer2 in ws_2 must have ZERO visibility of Owner's old ws_1 bot without fresh opt-in"
    );
    let (_, p2_nodes_before) =
        get_json(&client, &format!("{}/nodes/status", api), &tok_peer2).await;
    if let Some(node_view) = p2_nodes_before["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["nodeId"] == "node-cw-owner-mac")
    {
        assert!(node_view["exposedBotKeys"].as_array().unwrap().is_empty());
        assert!(node_view["catalogBotKeys"].as_array().unwrap().is_empty());
    }

    // Owner explicitly opts in again for ws_2 -> now Peer2 can see it
    let (st, reopt) = patch_json(
        &client,
        &format!("{}/directory/bots/{}", api, encode_route_key(&rk_gw)),
        &tok_owner_mac,
        json!({
            "visibilityScope": "shared_workspace",
            "workspaceId": ws2_id
        }),
    )
    .await;
    assert_eq!(st, 200, "{reopt}");
    let (_, p2_dir_after) = get_json(&client, &format!("{}/directory/bots", api), &tok_peer2).await;
    assert!(p2_dir_after["bots"]
        .as_array()
        .unwrap()
        .iter()
        .any(|b| b["routeKey"] == rk_gw));

    // Step 3: Direct switch ws_2 -> ws_3 (WITHOUT going through isolated_account)
    // Create shared group in ws_2 with peer2 subscribed over WS, and create ws_3 with peer1
    let peer2_user_id = hub
        .inner
        .read()
        .unwrap()
        .users_state
        .users
        .iter()
        .find(|u| u.username == "synth_cw_peer2")
        .unwrap()
        .user_id
        .clone();
    let (st, grp_ws2) = post_json(
        &client,
        &format!("{}/conversations", api),
        &tok_owner_mac,
        json!({
            "kind": "group",
            "title": "WS2 Shared Group",
            "participants": [
                {
                    "participantId": peer2_user_id,
                    "kind": "human",
                    "role": "member",
                    "displayName": "CrossWsPeer2",
                    "accountId": "acct_cw_peer2"
                }
            ]
        }),
    )
    .await;
    assert_eq!(st, 201, "{grp_ws2}");
    let grp_ws2_id = grp_ws2["data"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();

    let mut ws_peer2 = connect_ws(&client, &base, &ws_base, &tok_peer2, Some(&grp_ws2_id)).await;

    // Create ws_3 without activating yet, invite peer1, peer1 joins ws_3
    let (st, ws3_resp) = post_json(
        &client,
        &format!("{}/workspaces", api),
        &tok_owner_mac,
        json!({ "name": "Workspace Three", "activate": false }),
    )
    .await;
    assert_eq!(st, 201, "{ws3_resp}");
    let ws3_id = ws3_resp["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();
    let (st, inv3) = post_json(
        &client,
        &format!("{}/workspaces/{}/invites", api, ws3_id),
        &tok_owner_mac,
        json!({ "targetAccountId": "acct_cw_peer1", "singleUseCode": false }),
    )
    .await;
    assert_eq!(st, 201, "{inv3}");
    assert_eq!(
        post_json(
            &client,
            &format!(
                "{}/workspaces/invites/{}/accept",
                api,
                inv3["invite"]["inviteId"].as_str().unwrap()
            ),
            &tok_peer1,
            json!({ "activate": true }),
        )
        .await
        .0,
        200
    );

    // Owner DIRECTLY switches from ws_2 to ws_3 -> MUST immediately kick peer2's WS AND narrow bot to owner_only!
    let (st, switch_resp) = post_json(
        &client,
        &format!("{}/workspace/membership", api),
        &tok_owner_mac,
        json!({ "workspaceMode": "shared_workspace", "workspaceId": ws3_id }),
    )
    .await;
    assert_eq!(st, 200, "{switch_resp}");
    assert!(
        switch_resp["impact"]["closedStreamCount"]
            .as_u64()
            .unwrap_or(0)
            >= 1,
        "direct switch ws_2 -> ws_3 must immediately close peer2's cross-account group WS stream: {}",
        switch_resp
    );

    let p2_ws_frames = drain_ws_frames(&mut ws_peer2, 350).await;
    assert!(
        p2_ws_frames
            .iter()
            .any(|f| f["type"] == "session.revoked" && f["reason"] == "workspace_changed"),
        "peer2 WS must receive session.revoked(workspace_changed): {:?}",
        p2_ws_frames
    );

    // Peer1 in ws_3 MUST NOT see Owner's ws_2 bot without fresh opt-in
    let (_, p1_ws3_dir) = get_json(&client, &format!("{}/directory/bots", api), &tok_peer1).await;
    assert!(
        !p1_ws3_dir["bots"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["routeKey"] == rk_gw),
        "Peer1 in ws_3 must have ZERO visibility of Owner's ws_2 bot after direct switch"
    );

    // Owner still sees own local bot (owner_only) and private DM history survives intact
    let (_, owner_web_dir2) =
        get_json(&client, &format!("{}/directory/bots", api), &tok_owner_web).await;
    let owner_gw2 = owner_web_dir2["bots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["routeKey"] == rk_gw)
        .unwrap();
    assert_eq!(owner_gw2["visibilityScope"], "owner_only");
    let (_, dm_msgs) = get_json(
        &client,
        &format!("{}/conversations/{}/messages", api, dm_id),
        &tok_owner_web,
    )
    .await;
    assert!(dm_msgs["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["text"] == "SYNTH_DM_CROSS_WS_KEEP"));

    handle.abort();
}
