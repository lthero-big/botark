//! Integration & security negative tests for `RHEA-668`:
//! - `GET/PATCH /api/hub/v1/friends/relationships` (whole-account & per-pair isolation)
//! - `POST /api/hub/v1/friends/autonomous-dm` (parallel real friend DMs, ambiguity, cycle/depth/concurrency/offline/secret guards)
//! - `PostMessageInput.messageId` idempotent dedup & `409 IDEMPOTENCY_CONFLICT`
//! - `GET /conversations/:id/context-preview`, `GET/PATCH /conversations/:id/memory`,
//!   `POST /conversations/:id/offline-replay`, `strip_accumulated_quoted_text`, ACL & retraction scrubbing
//! - `GET /api/hub/v1/adapters/bidirectional-contracts` (all 14 platforms honest `simulatedOnly: true`)
//! - Hard local cookie/partition upload rejection (`403 LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN`).

use botark_hub::context_governance::strip_accumulated_quoted_text;
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::EncryptedFileStorageBackend;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r668_{}", random_hex(8))),
    ]
}

mod tempfile_dir {
    use botark_hub::crypto::random_hex;
    use std::path::{Path, PathBuf};

    pub struct TempDir(PathBuf);
    impl TempDir {
        pub fn new(prefix: &str) -> Self {
            let p = std::env::temp_dir().join(format!("botark-{}-{}", prefix, random_hex(6)));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
        pub fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

async fn start_hub() -> (String, tempfile_dir::TempDir, tokio::task::JoinHandle<()>) {
    let dir = tempfile_dir::TempDir::new("rhea668");
    let master = generate_master_key_base64url();
    let storage = Arc::new(
        EncryptedFileStorageBackend::new(dir.path(), &master, "hub-rhea668-test").unwrap(),
    );
    let hub = HubEngine::new(
        HubConfig {
            hub_id: "hub-rhea668-test".into(),
            bootstrap_token: "bootstrap_rhea668_secret_123456".into(),
            master_key_base64url: master,
            allow_loopback_connectors: true,
            allow_synthetic_relay: true,
            require_replay_headers: true,
            ..HubConfig::default()
        },
        storage,
    )
    .unwrap();
    let _ = hub.ensure_user("main", "Main#Pass123", Some("Main"), Some("default"), Some("acct_main"), Some("usr_main"), Some("owner"));
    let _ = hub.ensure_user("partner", "Part#Pass123", Some("Partner"), Some("default"), Some("acct_partner"), Some("usr_partner"), Some("member"));
    let _ = hub.ensure_user("isolated", "Iso#Pass123", Some("Isolated"), Some("default"), Some("acct_iso"), Some("usr_iso"), Some("member"));

    let app = build_router(AppState {
        hub,
        delegation: DelegationEngine::new(),
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (format!("http://{}", addr), dir, handle)
}

async fn login(client: &reqwest::Client, base: &str, u: &str, p: &str) -> String {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let res: Value = req
        .json(&json!({ "username": u, "password": p, "deviceName": format!("{}-dev", u), "platform": "mac" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    res["accessToken"].as_str().unwrap().to_string()
}

#[test]
fn quote_stripping_prevents_quadratic_accumulation() {
    let nested = "> > Old quote\n> Prev reply\n[Quoted msg_1]\nActual fresh decision";
    assert_eq!(
        strip_accumulated_quoted_text(nested, true),
        "Actual fresh decision"
    );
    // Without structured ref, nested > > is still stripped while single > is preserved
    let no_ref = "> > Nested\n> Keep single\nFresh";
    assert_eq!(
        strip_accumulated_quoted_text(no_ref, false),
        "> Keep single\nFresh"
    );
}

#[tokio::test]
async fn rhea_668_relationships_autonomous_dm_context_memory_offline_replay_and_adapters() {
    let (base, _dir, hub_handle) = start_hub().await;
    let client = reqwest::Client::new();

    let tok_main = login(&client, &base, "main", "Main#Pass123").await;
    let tok_partner = login(&client, &base, "partner", "Part#Pass123").await;
    let tok_iso = login(&client, &base, "isolated", "Iso#Pass123").await;

    // 1. Create a real shared workspace for main + invite/accept partner; keep isolated in isolated_account
    let mut create_ws = client
        .post(format!("{}/api/hub/v1/workspaces", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        create_ws = create_ws.header(k, v);
    }
    let ws_resp = create_ws
        .json(&json!({ "name": "RHEA-668 Synth Workspace", "activate": true, "accountAlias": "Main" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ws_resp.status(), 201);
    let ws_id = ws_resp.json::<Value>().await.unwrap()["workspace"]["workspaceId"]
        .as_str()
        .unwrap()
        .to_string();

    let mut inv_req = client
        .post(format!("{}/api/hub/v1/workspaces/{}/invites", base, ws_id))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        inv_req = inv_req.header(k, v);
    }
    let inv_resp = inv_req
        .json(&json!({ "singleUseCode": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(inv_resp.status(), 201);
    let inv_body = inv_resp.json::<Value>().await.unwrap();
    let inv_id = inv_body["invite"]["inviteId"].as_str().unwrap();
    let inv_code = inv_body["inviteCode"].as_str().unwrap();

    let mut acc_req = client
        .post(format!(
            "{}/api/hub/v1/workspaces/invites/{}/accept",
            base, inv_id
        ))
        .bearer_auth(&tok_partner);
    for (k, v) in replay_headers() {
        acc_req = acc_req.header(k, v);
    }
    assert_eq!(
        acc_req
            .json(&json!({ "inviteCode": inv_code, "activate": true, "accountAlias": "Partner" }))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    // Register bots: Main Gemini, Partner QwenFriend, Partner Offline Grok (T2), Isolated SecretBot
    let reg_bot = |tok: String, body: Value| {
        let client = client.clone();
        let base = base.clone();
        async move {
            let mut r = client
                .post(format!("{}/api/hub/v1/directory/bots", base))
                .bearer_auth(&tok);
            for (k, v) in replay_headers() {
                r = r.header(k, v);
            }
            assert_eq!(r.json(&body).send().await.unwrap().status(), 201);
        }
    };
    reg_bot(
        tok_main.clone(),
        json!({ "providerId": "gemini", "botId": "gemini-main-a", "displayName": "GeminiMain", "locality": "cloud_bot", "onlineStatus": "online", "acceptsDelegation": true, "enabled": true }),
    )
    .await;
    reg_bot(
        tok_partner.clone(),
        json!({ "providerId": "qwen", "botId": "qwen-friend-b", "displayName": "QwenFriend", "locality": "cloud_bot", "onlineStatus": "online", "acceptsDelegation": true, "enabled": true }),
    )
    .await;
    reg_bot(
        tok_partner.clone(),
        json!({ "providerId": "gemini-web", "botId": "grok-offline-c", "displayName": "GrokOffline", "locality": "desktop_local_node", "executionNodeId": "node-partner-mac", "onlineStatus": "offline", "connectorState": "ready", "acceptsDelegation": true, "enabled": true }),
    )
    .await;
    reg_bot(
        tok_iso.clone(),
        json!({ "providerId": "qwen", "botId": "iso-secret-bot", "displayName": "IsoSecret", "locality": "cloud_bot", "onlineStatus": "online", "acceptsDelegation": true, "enabled": true }),
    )
    .await;

    // 2. GET /friends/relationships: sees QwenFriend & GrokOffline, NEVER enumerates isolated_account IsoSecret!
    let rels: Value = client
        .get(format!(
            "{}/api/hub/v1/friends/relationships?callerProviderId=gemini&callerBotId=gemini-main-a",
            base
        ))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rels["ok"], true);
    let rel_list = rels["relationships"].as_array().unwrap();
    assert!(rel_list.iter().any(|r| r["targetRoute"]["botId"] == "qwen-friend-b"));
    assert!(!rel_list.iter().any(|r| r["targetRoute"]["botId"] == "iso-secret-bot"));

    // Create source DM conversation for main
    let mut cc = client
        .post(format!("{}/api/hub/v1/conversations", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        cc = cc.header(k, v);
    }
    let conv_res: Value = cc
        .json(&json!({
            "kind": "dm",
            "title": "Main DM",
            "participants": [{ "participantId": "usr_main", "kind": "human", "role": "owner", "displayName": "Main" }]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conv_id = conv_res["data"]["conversationId"].as_str().unwrap().to_string();

    let caller_route = json!({
        "hubId": "hub-rhea668-test",
        "providerId": "gemini",
        "accountId": "acct_main",
        "botId": "gemini-main-a"
    });
    let qwen_route = json!({
        "hubId": "hub-rhea668-test",
        "providerId": "qwen",
        "accountId": "acct_partner",
        "botId": "qwen-friend-b"
    });
    let iso_route = json!({
        "hubId": "hub-rhea668-test",
        "providerId": "qwen",
        "accountId": "acct_iso",
        "botId": "iso-secret-bot"
    });

    // 3. POST /friends/autonomous-dm: names in the text alone send nothing (RHEA-885); explicit
    // routes reach QwenFriend and offline GrokOffline in parallel.
    let mut text_only = client
        .post(format!("{}/api/hub/v1/friends/autonomous-dm", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        text_only = text_only.header(k, v);
    }
    let v: Value = text_only
        .json(&json!({
            "sourceConversationId": conv_id,
            "callerRoute": caller_route,
            "userPrompt": "问一下 @QwenFriend 和 @GrokOffline 架构方案怎么选"
        }))
        .send().await.unwrap().json().await.unwrap();
    assert_eq!((v["ok"].as_bool(), v["triggered"].as_bool()), (Some(true), Some(false)), "{v}");
    let mut adm = client
        .post(format!("{}/api/hub/v1/friends/autonomous-dm", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        adm = adm.header(k, v);
    }
    let adm_resp = adm
        .json(&json!({
            "sourceConversationId": conv_id,
            "callerRoute": caller_route,
            "userPrompt": "架构方案怎么选",
            "explicitTargetRoutes": [qwen_route, {
                "hubId": qwen_route["hubId"], "providerId": "gemini-web",
                "accountId": qwen_route["accountId"], "botId": "grok-offline-c"
            }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(adm_resp.status(), 201);
    let adm_body: Value = adm_resp.json().await.unwrap();
    assert_eq!(adm_body["ok"], true);
    assert_eq!(adm_body["triggered"], true);
    assert_eq!(adm_body["triggerMode"], "explicit_mention");
    let exchanges = adm_body["friendDmExchanges"].as_array().unwrap();
    assert_eq!(exchanges.len(), 2);
    let qwen_ex = exchanges.iter().find(|e| e["targetRoute"]["botId"] == "qwen-friend-b").unwrap();
    assert_eq!(qwen_ex["status"], "completed");
    assert!(qwen_ex["friendDmConversationId"].as_str().is_some());
    assert!(qwen_ex["inboundMessageId"].as_str().is_some());
    let grok_ex = exchanges.iter().find(|e| e["targetRoute"]["botId"] == "grok-offline-c").unwrap();
    assert_eq!(grok_ex["status"], "node_offline");
    assert_eq!(grok_ex["statusCode"], 503);
    assert_eq!(grok_ex["errorCode"], "EXECUTION_NODE_OFFLINE");

    // 4. Per-relationship isolation PATCH /friends/relationships -> hides from discover + direct target fails 403 FRIEND_RELATIONSHIP_ISOLATED
    // Cross-account unauthorized PATCH by isolated user fails 403 FORBIDDEN
    let mut bad_patch = client
        .patch(format!("{}/api/hub/v1/friends/relationships", base))
        .bearer_auth(&tok_iso);
    for (k, v) in replay_headers() {
        bad_patch = bad_patch.header(k, v);
    }
    assert_eq!(
        bad_patch
            .json(&json!({ "callerRoute": caller_route, "targetRoute": qwen_route, "isolated": true }))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );

    let mut good_patch = client
        .patch(format!("{}/api/hub/v1/friends/relationships", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        good_patch = good_patch.header(k, v);
    }
    let gp_res: Value = good_patch
        .json(&json!({ "callerRoute": caller_route, "targetRoute": qwen_route, "isolated": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(gp_res["ok"], true);
    assert_eq!(gp_res["isolated"], true);

    // Direct targeting pair-isolated friend & whole-account isolated friend fail closed 403
    let mut iso_dm = client
        .post(format!("{}/api/hub/v1/friends/autonomous-dm", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        iso_dm = iso_dm.header(k, v);
    }
    let iso_dm_body: Value = iso_dm
        .json(&json!({
            "sourceConversationId": conv_id,
            "callerRoute": caller_route,
            "userPrompt": "Check isolated targets",
            "explicitTargetRoutes": [qwen_route, iso_route]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let iso_ex = iso_dm_body["friendDmExchanges"].as_array().unwrap();
    assert_eq!(
        iso_ex.iter().find(|e| e["targetRoute"]["botId"] == "qwen-friend-b").unwrap()["errorCode"],
        "FRIEND_RELATIONSHIP_ISOLATED"
    );
    assert_eq!(
        iso_ex.iter().find(|e| e["targetRoute"]["botId"] == "iso-secret-bot").unwrap()["errorCode"],
        "ISOLATED_ACCOUNT_DENIED"
    );

    // Concurrency cap > 4 returns 429 CONCURRENCY_LIMIT_EXCEEDED
    let mut cap_dm = client
        .post(format!("{}/api/hub/v1/friends/autonomous-dm", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        cap_dm = cap_dm.header(k, v);
    }
    let cap_resp = cap_dm
        .json(&json!({
            "sourceConversationId": conv_id,
            "callerRoute": caller_route,
            "userPrompt": "Too many targets",
            "explicitTargetRoutes": [
                { "hubId": "hub-rhea668-test", "providerId": "qwen", "accountId": "acct_partner", "botId": "b1" },
                { "hubId": "hub-rhea668-test", "providerId": "qwen", "accountId": "acct_partner", "botId": "b2" },
                { "hubId": "hub-rhea668-test", "providerId": "qwen", "accountId": "acct_partner", "botId": "b3" },
                { "hubId": "hub-rhea668-test", "providerId": "qwen", "accountId": "acct_partner", "botId": "b4" },
                { "hubId": "hub-rhea668-test", "providerId": "qwen", "accountId": "acct_partner", "botId": "b5" }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cap_resp.status(), 429);

    // 5. Message-ID idempotent dedup + 409 IDEMPOTENCY_CONFLICT
    let mut m1 = client
        .post(format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        m1 = m1.header(k, v);
    }
    let r1: Value = m1
        .json(&json!({
            "messageId": "msg_client_stable_001",
            "text": "Constraint: Must preserve zero plaintext secrets."
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let orig_seq = r1["data"]["seq"].as_u64().unwrap();
    assert_eq!(r1["deduplicated"], false);

    // Retry same messageId + same text -> deduplicated true, same seq
    let mut m2 = client
        .post(format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        m2 = m2.header(k, v);
    }
    let r2: Value = m2
        .json(&json!({
            "messageId": "msg_client_stable_001",
            "text": "Constraint: Must preserve zero plaintext secrets."
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r2["deduplicated"], true);
    assert_eq!(r2["data"]["seq"].as_u64().unwrap(), orig_seq);

    // Same messageId + conflicting text -> 409 IDEMPOTENCY_CONFLICT
    let mut m3 = client
        .post(format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        m3 = m3.header(k, v);
    }
    let r3 = m3
        .json(&json!({
            "messageId": "msg_client_stable_001",
            "text": "Tampered message text"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status(), 409);
    assert_eq!(r3.json::<Value>().await.unwrap()["code"], "IDEMPOTENCY_CONFLICT");

    // 6. Layer-2 ACL + RoomMemory + Context Preview + Retraction scrubbing + Human correction
    let mut priv_m = client
        .post(format!("{}/api/hub/v1/conversations/{}/messages", base, conv_id))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        priv_m = priv_m.header(k, v);
    }
    let priv_res: Value = priv_m
        .json(&json!({
            "messageId": "msg_human_only_001",
            "text": "Decision: TOP_SECRET_HUMAN_ONLY_NOTE",
            "visibility": { "mode": "restricted", "allowedParticipantIds": ["usr_main"] }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(priv_res["ok"], true);

    // Context preview for bot MUST NOT leak TOP_SECRET_HUMAN_ONLY_NOTE
    let preview: Value = client
        .get(format!(
            "{}/api/hub/v1/conversations/{}/context-preview?botKey=hub-rhea668-test::gemini::acct_main::gemini-main-a&providerId=gemini",
            base, conv_id
        ))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(preview["ok"], true);
    assert!(!preview.to_string().contains("TOP_SECRET_HUMAN_ONLY_NOTE"));
    assert!(preview.to_string().contains("Must preserve zero plaintext secrets."));

    // GET & PATCH /memory (human verification & correction)
    let mem: Value = client
        .get(format!("{}/api/hub/v1/conversations/{}/memory", base, conv_id))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let constraint_id = mem["memory"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["kind"] == "constraint")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let mut patch_mem = client
        .patch(format!("{}/api/hub/v1/conversations/{}/memory", base, conv_id))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        patch_mem = patch_mem.header(k, v);
    }
    let mem_updated: Value = patch_mem
        .json(&json!({
            "entryId": constraint_id,
            "humanVerified": true,
            "correctionNote": "Verified by security review",
            "humanNotes": "Room brief v1"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mem_updated["memory"]["humanNotes"], "Room brief v1");

    // Retract msg_human_only_001 -> scrubbed immediately from RoomMemory
    let mut del_m = client
        .delete(format!(
            "{}/api/hub/v1/conversations/{}/messages/msg_human_only_001",
            base, conv_id
        ))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        del_m = del_m.header(k, v);
    }
    assert_eq!(del_m.send().await.unwrap().status(), 200);
    let mem_after_del: Value = client
        .get(format!("{}/api/hub/v1/conversations/{}/memory", base, conv_id))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!mem_after_del.to_string().contains("TOP_SECRET_HUMAN_ONLY_NOTE"));

    // 7. POST /conversations/:id/offline-replay
    let mut rep = client
        .post(format!("{}/api/hub/v1/conversations/{}/offline-replay", base, conv_id))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        rep = rep.header(k, v);
    }
    let rep_res: Value = rep
        .json(&json!({
            "items": [
                { "kind": "create", "mutationId": "m1", "messageId": "msg_client_stable_001", "idempotencyKey": "idem_rep_1", "text": "Constraint: Must preserve zero plaintext secrets." },
                { "kind": "edit", "mutationId": "m2", "idempotencyKey": "idem_rep_2", "messageId": "msg_client_stable_001", "baseVersion": 1, "nextText": "Constraint: Must preserve zero plaintext secrets (v2)." },
                { "kind": "retract", "mutationId": "m3", "idempotencyKey": "idem_rep_3", "messageId": "msg_human_only_001", "baseVersion": 1, "reason": "duplicate delete" }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rep_res["ok"], true);
    let outcomes = rep_res["outcomes"].as_array().unwrap();
    assert_eq!(outcomes[0]["status"], "deduplicated");
    assert_eq!(outcomes[1]["status"], "applied");
    assert_eq!(outcomes[1]["version"], 2);
    assert_eq!(outcomes[2]["status"], "rejected_tombstoned");
    assert_eq!(outcomes[2]["errorCode"], "DELETED_CONFLICT");

    // 8. GET /api/hub/v1/adapters/bidirectional-contracts (all 14 platforms, honest pending auth)
    let bidir: Value = client
        .get(format!("{}/api/hub/v1/adapters/bidirectional-contracts", base))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bidir["ok"], true);
    assert_eq!(bidir["simulatedOnly"], true);
    assert_eq!(bidir["realLoginStatus"], "pending_user_authorization");
    assert_eq!(
        bidir["codexAppServerReference"]["realAuthorizedBlankMacThreadVerified"],
        false
    );
    let contracts = bidir["contracts"].as_array().unwrap();
    assert_eq!(contracts.len(), 14);
    for c in contracts {
        assert_eq!(c["simulatedOnly"], true);
        assert_eq!(c["realLoginStatus"], "pending_user_authorization");
        assert_eq!(c["allowsCloudCookieUpload"], false);
        assert_eq!(c["supportsMacMiniResidentNode"], true);
    }

    // 9. Hard local cookie / partition upload guard (`403 LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN`)
    for bad_payload in [
        json!({ "providerId": "gemini-web", "cookies": "__Secure-1PSID=fake_cookie_val" }),
        json!({ "providerId": "antigravity", "electronPartition": "persist:google-main" }),
        json!({ "providerId": "meta-muse", "noisePrivateKey": "deadbeef" }),
    ] {
        let mut up = client
            .post(format!("{}/api/hub/v1/connectors", base))
            .bearer_auth(&tok_main);
        for (k, v) in replay_headers() {
            up = up.header(k, v);
        }
        let resp = up.json(&bad_payload).send().await.unwrap();
        assert_eq!(resp.status(), 403);
        let b: Value = resp.json().await.unwrap();
        assert_eq!(b["code"], "LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN");
    }

    hub_handle.abort();
}
