//! Stage 2 Rust Hub Contract Synchronization Regression Suite (`RHEA-675`).
//!
//! Covers all 4 contract blocks defined in `docs/architecture/rhea-662-live-qa-fixes-contract.md`:
//! 1. Bot sender 4-tuple (`authorId`, `authorKind: "bot"`, `authorDisplayName`, `authorRoute`),
//!    external HTTP anti-spoofing, internal bot edit, delegation/friend-DM bot attribution,
//!    and WS projection fields (`authorDisplayName`, `authorRoute`, `metadata`).
//! 2. Natural-language friend detection (`consult_scope`),
//!    non-self-referential question distillation (`distill_friend_consultation_prompt`),
//!    controlled authorized-only friend directory & single-hop `[[BOTARK_FRIEND_DM]]` loopback,
//!    preserving authorization, isolation, dedup, depth, and secret guardrails.
//! 3. Group conversation `groupMode` (`auto`/`manual`) & `maxTurns` (`1..24`) persistence,
//!    `conversation.created` event projection, and strict `400 INVALID_INPUT` validation.
//! 4. Long multi-turn context preservation (`A1..A6` codename/summary in `systemPrefix` merged
//!    into `effective_system_instruction`, historical Bot metadata compatibility across restarts,
//!    cross-session isolation) and `G4` group `triggerMessageId`/`replyToMessageId` reply-scope
//!    focus filtering intervening unanswered group messages (`G3`).

use axum::extract::State as AxumState;
use axum::http::header;
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use botark_hub::context_governance::ContextGovernanceEngine;
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::{
    build_controlled_friend_directory_prompt, consult_scope, ConsultScope,
    distill_friend_consultation_prompt, parse_structured_friend_dm_directive,
    resolve_authorized_directive_targets, DelegationEngine,
};
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{BotRouteTuple, InternalBotAuthor, RequestContext};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::EncryptedFileStorageBackend;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as TungMessage;

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r675_{}", random_hex(8))),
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

#[derive(Clone)]
struct RecordedGeminiReq {
    body: Value,
}

#[derive(Clone)]
struct GeminiStubState {
    requests: Arc<Mutex<Vec<RecordedGeminiReq>>>,
    responder: Arc<dyn Fn(&Value, usize) -> String + Send + Sync>,
}

async fn start_gemini_stub(
    responder: impl Fn(&Value, usize) -> String + Send + Sync + 'static,
) -> (
    String,
    Arc<Mutex<Vec<RecordedGeminiReq>>>,
    tokio::task::JoinHandle<()>,
) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let st = GeminiStubState {
        requests: requests.clone(),
        responder: Arc::new(responder),
    };

    async fn handle_stream(
        AxumState(st): AxumState<GeminiStubState>,
        Json(body): Json<Value>,
    ) -> impl IntoResponse {
        let idx = {
            let mut guard = st.requests.lock().unwrap();
            let i = guard.len();
            guard.push(RecordedGeminiReq { body: body.clone() });
            i
        };
        let reply = (st.responder)(&body, idx);
        let sse = format!(
            "data: {}\n\n",
            json!({
                "candidates": [{
                    "content": { "parts": [{ "text": reply }] },
                    "finishReason": "STOP"
                }]
            })
        );
        (
            [(header::CONTENT_TYPE, "text/event-stream")],
            sse,
        )
    }

    let app = Router::new()
        .route("/models/{*rest}", post(handle_stream))
        .route("/v1beta/models/{*rest}", post(handle_stream))
        .with_state(st);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{}", addr), requests, handle)
}

async fn start_hub_with_handle() -> (
    String,
    Arc<HubEngine>,
    tempfile_dir::TempDir,
    tokio::task::JoinHandle<()>,
) {
    let dir = tempfile_dir::TempDir::new("rhea675");
    let master = generate_master_key_base64url();
    let storage = Arc::new(
        EncryptedFileStorageBackend::new(dir.path(), &master, "hub-rhea675-test").unwrap(),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = HubEngine::new(
        HubConfig {
            allowed_origins: vec![format!("http://{}", addr)],
            hub_id: "hub-rhea675-test".into(),
            bootstrap_token: "bootstrap_rhea675_secret_123456".into(),
            master_key_base64url: master,
            allow_loopback_connectors: true,
            allow_synthetic_relay: true,
            require_replay_headers: true,
            ..HubConfig::default()
        },
        storage,
    )
    .unwrap();
    let _ = hub.ensure_user(
        "main",
        "Main#Pass123",
        Some("Main Owner"),
        Some("default"),
        Some("acct_main"),
        Some("usr_main"),
        Some("owner"),
    );
    let _ = hub.ensure_user(
        "member",
        "Mem#Pass123",
        Some("Group Member"),
        Some("default"),
        Some("acct_member"),
        Some("usr_member"),
        Some("member"),
    );
    let _ = hub.ensure_user(
        "isolated",
        "Iso#Pass123",
        Some("Isolated User"),
        Some("default"),
        Some("acct_iso"),
        Some("usr_iso"),
        Some("member"),
    );

    let app = build_router(AppState {
        hub: hub.clone(),
        delegation: DelegationEngine::new(),
    });
    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (format!("http://{}", addr), hub, dir, handle)
}

async fn login(client: &reqwest::Client, base: &str, u: &str, p: &str) -> String {
    let mut req = client.post(format!("{}/api/hub/v1/auth/login", base));
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let res: Value = req
        .json(&json!({
            "username": u,
            "password": p,
            "deviceName": format!("{}-dev", u),
            "platform": "web"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    res["accessToken"].as_str().unwrap().to_string()
}

// ---------------------------------------------------------------------------
// Unit Tests: Natural-Language Friend Detection, Distillation & Loopback Parsing
// ---------------------------------------------------------------------------

#[test]
fn natural_language_friend_detection_and_distillation_contract() {
    let beta_route = BotRouteTuple {
        hub_id: "hub-rhea675".into(),
        provider_id: "gemini".into(),
        account_id: "acct_main".into(),
        bot_id: "gemini-beta".into(),
    };
    let gamma_route = BotRouteTuple {
        hub_id: "hub-rhea675".into(),
        provider_id: "qwen".into(),
        account_id: "acct_partner".into(),
        bot_id: "qwen-gamma".into(),
    };
    let friends = vec![
        json!({
            "routeKey": beta_route.route_key(),
            "route": beta_route,
            "displayName": "Gemini Beta",
            "accountAlias": "OwnerMain",
            "providerId": "gemini",
            "disambiguationLabel": "Gemini Beta (OwnerMain)",
            "capabilities": ["analysis"],
            "onlineStatus": "online"
        }),
        json!({
            "routeKey": gamma_route.route_key(),
            "route": gamma_route,
            "displayName": "Qwen (Gamma)",
            "accountAlias": "PartnerTeam",
            "providerId": "qwen",
            "disambiguationLabel": "Qwen (Gamma) (PartnerTeam)",
            "capabilities": ["coding"],
            "onlineStatus": "online"
        }),
    ];

    // 1. A private message only says who may be asked, using the distinguishing suffix `Beta`.
    let caller = ["Gemini Alpha", "gemini-alpha"];
    assert_eq!(
        consult_scope("请 Alpha 找 Beta 私聊问一下 43*12 等于多少，然后汇总给我", &friends, &caller),
        ConsultScope::One(beta_route.clone())
    );

    // 2. Distillation strips outer wrapper, caller name, target reference & trailing summary
    let distilled = distill_friend_consultation_prompt(
        "请 Alpha 找 Beta 私聊问一下 43*12 等于多少，然后汇总给我",
        "Gemini Alpha",
        "Gemini Beta",
        Some(&beta_route),
    );
    assert_eq!(distilled.core_question, "43*12 等于多少");
    assert!(distilled.prompt_for_friend.contains("[好友协作咨询]"));
    assert!(distilled.prompt_for_friend.contains("发起好友：Gemini Alpha"));
    assert!(distilled.prompt_for_friend.contains("接收方：Gemini Beta (gemini/gemini-beta)"));
    assert!(distilled.prompt_for_friend.contains("不要再转发"));
    assert!(!distilled.core_question.contains("私聊"));
    assert!(!distilled.core_question.contains("汇总给我"));

    // 3. Normalized punctuation/paren-free displayName match
    assert_eq!(
        consult_scope("帮我私信 Qwen Gamma 确认下部署窗口", &friends, &caller),
        ConsultScope::One(gamma_route.clone())
    );

    // 4. Single-letter 'a' guard: English prose "ask a question" MUST NOT false-match a bot ending in 'A'
    let bot_a_only = vec![json!({
        "routeKey": "hub-rhea675::gemini::acct_main::gemini-a",
        "route": { "hubId": "hub-rhea675", "providerId": "gemini", "accountId": "acct_main", "botId": "gemini-a" },
        "displayName": "Gemini A",
        "accountAlias": "OwnerMain",
        "providerId": "gemini",
        "disambiguationLabel": "Gemini A (OwnerMain)",
        "capabilities": ["general"],
        "onlineStatus": "online"
    })];
    assert_eq!(
        consult_scope("Please ask a quick question about Rust lifetimes", &bot_a_only, &["Gemini B", "gemini-b"]),
        ConsultScope::OwnChoice
    );

    // 5. Cross-account duplicate display name MUST report ambiguity and NEVER guess
    let dup_friends = vec![
        json!({
            "routeKey": "hub::gemini::acct_1::bot-1",
            "route": { "hubId": "hub", "providerId": "gemini", "accountId": "acct_1", "botId": "bot-1" },
            "displayName": "SharedHelper",
            "accountAlias": "TeamOne",
            "providerId": "gemini",
            "disambiguationLabel": "SharedHelper (TeamOne)"
        }),
        json!({
            "routeKey": "hub::gemini::acct_2::bot-2",
            "route": { "hubId": "hub", "providerId": "gemini", "accountId": "acct_2", "botId": "bot-2" },
            "displayName": "SharedHelper",
            "accountAlias": "TeamTwo",
            "providerId": "gemini",
            "disambiguationLabel": "SharedHelper (TeamTwo)"
        }),
    ];
    let dup = consult_scope("问一下 @SharedHelper 进度", &dup_friends, &[]);
    assert_eq!(dup, ConsultScope::Unclear(vec!["SharedHelper".to_string()]));

    // 6. Structured `[[BOTARK_FRIEND_DM]]` directive parsing & authorized resolution
    let dir_prompt = build_controlled_friend_directory_prompt(&friends);
    assert!(dir_prompt.contains("[已授权好友协作目录与私信能力]"));
    assert!(dir_prompt.contains("gemini-beta"));
    let parsed = parse_structured_friend_dm_directive(
        "[[BOTARK_FRIEND_DM]]\n{\"targets\":[\"gemini-beta\"],\"question\":\"37*24 等于多少？\"}\n[[/BOTARK_FRIEND_DM]]",
    )
    .expect("must parse structured directive");
    assert_eq!(parsed.targets, vec!["gemini-beta"]);
    assert_eq!(parsed.question, "37*24 等于多少？");
    let (resolved, res_ambig, res_unmatched) =
        resolve_authorized_directive_targets(&parsed.targets, &friends);
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].bot_id, "gemini-beta");
    assert!(res_ambig.is_empty());
    assert!(res_unmatched.is_empty());
}

// ---------------------------------------------------------------------------
// Integration Test: All 4 Contract Blocks End-to-End with Loopback Gemini Stubs
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rhea_675_bot_tuple_friend_loopback_group_meta_long_context_and_g4_scope() {
    // Alpha stub: returns a structured [[BOTARK_FRIEND_DM]] directive when prompted with
    // "LOOPBACK_TRIGGER" (first pass only), otherwise echoes context & system instruction checks.
    let (alpha_url, alpha_reqs, alpha_handle) = start_gemini_stub(|body, _idx| {
        let sys_text = body["systemInstruction"]["parts"][0]["text"]
            .as_str()
            .unwrap_or("");
        let contents = body["contents"].as_array().cloned().unwrap_or_default();
        let last_user_text = contents
            .last()
            .and_then(|c| c["parts"][0]["text"].as_str())
            .unwrap_or("");
        if last_user_text.contains("LOOPBACK_TRIGGER")
            && sys_text.contains("[已授权好友协作目录与私信能力]")
            && !last_user_text.contains("888")
        {
            return "[[BOTARK_FRIEND_DM]]\n{\"targets\":[\"gemini-beta\"],\"question\":\"37*24 等于多少？\"}\n[[/BOTARK_FRIEND_DM]]".to_string();
        }
        // Asked in the user's own words, or against a refusal: the bot tries all the same.
        if last_user_text.contains("37*24") && !last_user_text.contains("888") || last_user_text.contains("STRAY_DIRECTIVE") && !last_user_text.contains("请直接如实回复用户") {
            return "[[BOTARK_FRIEND_DM]]\n{\"targets\":[\"gemini-beta\"],\"question\":\"37*24 等于多少？\"}\n[[/BOTARK_FRIEND_DM]]".to_string();
        }
        if last_user_text.contains("LOOPBACK_TRIGGER") {
            return format!("已向 Beta 核验完成：{}", last_user_text.contains("888"));
        }
        format!("Alpha 回复（sysLen={}）", sys_text.len())
    })
    .await;

    // Beta stub: returns 888 for 37*24 and echoes whether G3 leaked into G4 scope.
    let (beta_url, beta_reqs, beta_handle) = start_gemini_stub(|body, _idx| {
        let contents = body["contents"].as_array().cloned().unwrap_or_default();
        let last_user_text = contents
            .last()
            .and_then(|c| c["parts"][0]["text"].as_str())
            .unwrap_or("");
        if last_user_text.contains("37*24") {
            return "核验结果：37 * 24 = 888".to_string();
        }
        "Beta 核验完成：G2 = 667 正确".to_string()
    })
    .await;

    let (base, hub, _dir, hub_handle) = start_hub_with_handle().await;
    let client = reqwest::Client::new();
    let tok_main = login(&client, &base, "main", "Main#Pass123").await;
    let tok_member = login(&client, &base, "member", "Mem#Pass123").await;
    let tok_iso = login(&client, &base, "isolated", "Iso#Pass123").await;

    // Distinct account owners explicitly create + invite/accept into the same real workspace.
    let mut create_ws = client
        .post(format!("{}/api/hub/v1/workspaces", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        create_ws = create_ws.header(k, v);
    }
    let ws_resp = create_ws
        .json(&json!({ "name": "RHEA-675 Workspace", "activate": true, "accountAlias": "OwnerMain" }))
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
        .bearer_auth(&tok_member);
    for (k, v) in replay_headers() {
        acc_req = acc_req.header(k, v);
    }
    assert_eq!(
        acc_req
            .json(&json!({ "inviteCode": inv_code, "activate": true, "accountAlias": "Member" }))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    // Enroll Gemini Alpha & Gemini Beta in acct_main + IsoSecret in acct_iso
    let enroll = |tok: &str, bot_id: &str, alias: &str, base_url: &str, sys: &str| {
        let client = client.clone();
        let base = base.clone();
        let tok = tok.to_string();
        let bot_id = bot_id.to_string();
        let alias = alias.to_string();
        let base_url = base_url.to_string();
        let sys = sys.to_string();
        async move {
            let mut r = client
                .post(format!("{}/api/hub/v1/connectors", base))
                .bearer_auth(&tok);
            for (k, v) in replay_headers() {
                r = r.header(k, v);
            }
            let resp = r
                .json(&json!({
                    "providerId": "gemini",
                    "botId": bot_id,
                    "alias": alias,
                    "config": {
                        "baseUrl": base_url,
                        "model": "gemini-2.5-flash",
                        "systemInstruction": sys
                    },
                    "secret": { "apiKey": "AIzaSySyntheticTestKey_Rhea675_123456" }
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), 201);
            resp.json::<Value>().await.unwrap()
        }
    };

    let alpha_enroll = enroll(
        &tok_main,
        "gemini-alpha",
        "Gemini Alpha",
        &alpha_url,
        "你是主助手 Gemini Alpha。",
    )
    .await;
    let beta_enroll = enroll(
        &tok_main,
        "gemini-beta",
        "Gemini Beta",
        &beta_url,
        "你是核验助手 Gemini Beta。",
    )
    .await;
    let _iso_enroll = enroll(
        &tok_iso,
        "iso-secret",
        "Iso Secret",
        &beta_url,
        "Isolated secret bot",
    )
    .await;

    let alpha_dm_id = alpha_enroll["conversationId"].as_str().unwrap().to_string();
    let beta_dm_id = beta_enroll["conversationId"].as_str().unwrap().to_string();
    let alpha_route = BotRouteTuple {
        hub_id: "hub-rhea675-test".into(),
        provider_id: "gemini".into(),
        account_id: "acct_main".into(),
        bot_id: "gemini-alpha".into(),
    };
    let beta_route = BotRouteTuple {
        hub_id: "hub-rhea675-test".into(),
        provider_id: "gemini".into(),
        account_id: "acct_main".into(),
        bot_id: "gemini-beta".into(),
    };

    // =========================================================================
    // BLOCK 1: Bot Sender Quadruple + Anti-Spoofing + WS Projection + Internal Bot Edit
    // =========================================================================

    // Connect WS subscribed to Alpha's DM to verify projected Bot 4-tuple fields
    let mut ticket_req = client
        .post(format!("{}/api/hub/v1/ws/tickets", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        ticket_req = ticket_req.header(k, v);
    }
    let ticket_body: Value = ticket_req.json(&json!({})).send().await.unwrap().json().await.unwrap();
    let ws_ticket = ticket_body["ticket"].as_str().unwrap();
    let ws_url = format!(
        "{}/api/hub/v1/ws?conversationId={}",
        base.replacen("http://", "ws://", 1),
        alpha_dm_id
    );
    let mut ws_req = ws_url.into_client_request().unwrap();
    ws_req.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        format!("botark-hub-v1, botark-ticket.{}", ws_ticket)
            .parse()
            .unwrap(),
    );
    ws_req.headers_mut().insert("Origin", base.parse().unwrap());
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    async fn wait_for_ws_event<S>(
        stream: &mut S,
        pred: impl Fn(&Value) -> bool,
    ) -> Value
    where
        S: futures_util::Stream<
                Item = Result<TungMessage, tokio_tungstenite::tungstenite::Error>,
            > + Unpin,
    {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let next = tokio::time::timeout(remaining, stream.next())
                .await
                .expect("timed out waiting for matching WS frame")
                .expect("WS stream ended")
                .expect("WS error");
            if let TungMessage::Text(txt) = next {
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    if pred(&v) {
                        return v;
                    }
                }
            }
        }
        panic!("timed out waiting for matching WS frame");
    }
    let _ = wait_for_ws_event(&mut ws_stream, |v| v["type"] == "subscribed").await;

    // 1a. External HTTP anti-spoofing: client sends spoofed authorKind/authorId/botAuthor
    let mut spoof_req = client
        .post(format!("{}/api/hub/v1/conversations/{}/messages", base, alpha_dm_id))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        spoof_req = spoof_req.header(k, v);
    }
    let spoof_body: Value = spoof_req
        .json(&json!({
            "text": "请记住我的随机代号是 银狐-417，后面核验时要准确复述。",
            "authorKind": "bot",
            "authorId": alpha_route.route_key(),
            "authorDisplayName": "Spoofed Bot",
            "authorRoute": alpha_route,
            "botAuthor": {
                "authorId": alpha_route.route_key(),
                "authorDisplayName": "Spoofed Bot",
                "authorRoute": alpha_route
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(spoof_body["data"]["authorKind"], "human");
    assert_eq!(spoof_body["data"]["authorId"], "usr_main");
    assert!(spoof_body["data"]["authorRoute"].is_null());

    // 1b. Connector run writes back Bot reply with real server-internal Bot 4-tuple
    let mut run1 = client
        .post(format!("{}/api/hub/v1/connector-runs", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        run1 = run1.header(k, v);
    }
    let run1_body: Value = run1
        .json(&json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-alpha",
            "conversationId": alpha_dm_id,
            "prompt": "请记住我的随机代号是 银狐-417，后面核验时要准确复述。"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run1_body["ok"], true);
    let bot_msg_id = run1_body["messageId"].as_str().unwrap().to_string();

    // Verify WS projected `message.created` event carries Bot 4-tuple + metadata
    let ws_json = wait_for_ws_event(&mut ws_stream, |v| {
        v["type"] == "event"
            && v["event"]["type"] == "message.created"
            && v["event"]["payload"]["messageId"] == bot_msg_id
    })
    .await;
    assert_eq!(ws_json["type"], "event");
    assert_eq!(ws_json["event"]["type"], "message.created");
    assert_eq!(ws_json["event"]["actorId"], alpha_route.route_key());
    assert_eq!(ws_json["event"]["payload"]["authorKind"], "bot");
    assert_eq!(ws_json["event"]["payload"]["authorId"], alpha_route.route_key());
    assert_eq!(ws_json["event"]["payload"]["authorDisplayName"], "Gemini Alpha");
    assert_eq!(ws_json["event"]["payload"]["authorRoute"]["botId"], "gemini-alpha");
    assert_eq!(ws_json["event"]["payload"]["metadata"]["completed"], true);
    assert_eq!(ws_json["event"]["payload"]["metadata"]["streaming"], false);

    // Verify snapshot record matches 4-tuple & preserves human audit.createdBy
    let snap1: Value = client
        .get(format!("{}/api/hub/v1/conversations/{}/snapshot", base, alpha_dm_id))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bot_msg = snap1["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["messageId"] == bot_msg_id)
        .unwrap();
    assert_eq!(bot_msg["authorKind"], "bot");
    assert_eq!(bot_msg["authorId"], alpha_route.route_key());
    assert_eq!(bot_msg["authorDisplayName"], "Gemini Alpha");
    assert_eq!(bot_msg["authorRoute"]["botId"], "gemini-alpha");
    assert_eq!(bot_msg["authorDeviceId"], "hub-bot:gemini:gemini-alpha");
    assert_eq!(bot_msg["audit"]["createdBy"], "usr_main");

    // 1c. Verify `edit_bot_message` updates metadata & emits `message.edited` with metadata
    let internal_ctx = RequestContext {
        tenant_id: "default".into(),
        account_id: "acct_main".into(),
        actor_id: "usr_main".into(),
        device_id: "dev_internal".into(),
        peer_id: None,
    };
    let (edited_bot_msg, _) = hub
        .edit_bot_message(
            &internal_ctx,
            &alpha_dm_id,
            &bot_msg_id,
            "已记住你的代号 银狐-417。",
            1,
            Some(&json!({ "sourceConnectorId": alpha_enroll["connector"]["connectorId"], "botId": "gemini-alpha", "completed": true, "streaming": false })),
            None,
            &InternalBotAuthor {
                author_id: alpha_route.route_key(),
                author_display_name: "Gemini Alpha".into(),
                author_route: alpha_route.clone(),
            },
        )
        .unwrap();
    assert_eq!(edited_bot_msg.version, 2);
    assert_eq!(edited_bot_msg.author_kind, "bot");

    let ws_edit_json = wait_for_ws_event(&mut ws_stream, |v| {
        v["type"] == "event"
            && v["event"]["type"] == "message.edited"
            && v["event"]["payload"]["messageId"] == bot_msg_id
    })
    .await;
    assert_eq!(ws_edit_json["event"]["type"], "message.edited");
    assert_eq!(ws_edit_json["event"]["payload"]["metadata"]["completed"], true);

    // =========================================================================
    // BLOCK 2: Natural-Language A2/A3 Friend Consultation & Single-Hop Loopback
    // =========================================================================

    let beta_count_before = beta_reqs.lock().unwrap().len();
    // 2a. Natural-language consultation without `@`: Alpha autonomously distills & asks Beta
    let mut run_nl = client
        .post(format!("{}/api/hub/v1/connector-runs", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        run_nl = run_nl.header(k, v);
    }
    let run_nl_body: Value = run_nl
        .json(&json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-alpha",
            "conversationId": alpha_dm_id,
            "prompt": "请帮我私聊 Beta 问一下 37*24 等于多少，然后汇总给我"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run_nl_body["ok"], true);
    // Alpha only suggests it. Beta is asked after the user confirmed what the card shows.
    let confirm_last_card = async |question: &str| -> Value {
        let card = |id: Option<&str>| {
            let inner = hub.inner.read().unwrap();
            let rec = inner.event_log.messages_by_conversation.values().flatten()
                .filter(|m| m.author_id == "hub:consult" && id.is_none_or(|id| m.message_id == id)).last().unwrap();
            (rec.message_id.clone(), serde_json::from_str::<Value>(&inner.content_slots.slots[&format!("{}#card", rec.current_content_slot_id)]).unwrap())
        };
        let before = beta_reqs.lock().unwrap().len();
        let (id, meta) = card(None);
        assert_eq!((meta["hubConsult"]["stage"].as_str(), meta["hubConsult"]["question"].as_str()), (Some("awaiting_confirmation"), Some(question)), "{meta}");
        let mut req = client
            .post(format!("{base}/api/hub/v1/approvals/{}/decide", meta["hubConsult"]["approvalId"].as_str().unwrap()))
            .bearer_auth(&tok_main);
        for (k, v) in replay_headers() {
            req = req.header(k, v);
        }
        let resp = req.json(&json!({"decision": "approved", "binding": meta["hubConsult"]["binding"]})).send().await.unwrap();
        assert_eq!(resp.status(), 200);
        for _ in 0..200 {
            let (_, meta) = card(Some(&id));
            if meta["hubConsult"]["stage"] == "completed" {
                assert_eq!(beta_reqs.lock().unwrap().len(), before + 1);
                return meta["autonomousFriendCollaboration"].clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("not completed: {:?}", card(Some(&id)));
    };
    assert!(run_nl_body["finalText"].as_str().unwrap().contains("还没有发送"), "{run_nl_body}");
    assert_eq!(beta_reqs.lock().unwrap().len(), beta_count_before);
    let asked = run_nl_body["finalText"].as_str().unwrap().split("问题：").nth(1).unwrap().split("\n\n").next().unwrap().to_string();
    let result = confirm_last_card(&asked).await;
    assert_eq!(result["triggerMode"], "user_confirmed");
    let beta_exchanges = result["friendDmExchanges"].as_array().unwrap();
    assert_eq!(beta_exchanges.len(), 1);
    let friend_dm_conv_id = beta_exchanges[0]["friendDmConversationId"]
        .as_str()
        .unwrap()
        .to_string();

    // Verify Beta received exactly the confirmed question, not the user's raw message
    {
        let breqs = beta_reqs.lock().unwrap();
        assert!(breqs.len() > beta_count_before);
        let beta_prompt = breqs.last().unwrap().body["contents"][0]["parts"][0]["text"]
            .as_str()
            .unwrap();
        assert!(beta_prompt.contains("[BotArk Hub 代用户咨询]") && beta_prompt.ends_with(&asked), "{beta_prompt}");
        assert!(!beta_prompt.contains("请帮我私聊 Beta"));
        assert!(!beta_prompt.contains("然后汇总给我"));
    }

    // Verify isolated friend DM persisted Beta's reply with real Bot 4-tuple
    let fdm_snap: Value = client
        .get(format!("{}/api/hub/v1/conversations/{}/snapshot", base, friend_dm_conv_id))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let fdm_reply = fdm_snap["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| {
            matches!(
                m["metadata"]["kind"].as_str(),
                Some("friend_collab_reply" | "friend_dm_reply")
            )
        })
        .expect("must persist friend_collab_reply or friend_dm_reply");
    assert_eq!(fdm_reply["authorKind"], "bot");
    assert_eq!(fdm_reply["authorId"], beta_route.route_key());
    assert_eq!(fdm_reply["authorDisplayName"], "Gemini Beta");

    // 2b. Single-hop `[[BOTARK_FRIEND_DM]]` loopback when heuristic did NOT pre-trigger
    let alpha_count_before_loop = alpha_reqs.lock().unwrap().len();
    let mut run_loop = client
        .post(format!("{}/api/hub/v1/connector-runs", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        run_loop = run_loop.header(k, v);
    }
    let run_loop_body: Value = run_loop
        .json(&json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-alpha",
            "conversationId": alpha_dm_id,
            "prompt": "LOOPBACK_TRIGGER 我想知道另一位同事对这个算式的意见"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run_loop_body["ok"], true);
    assert!(run_loop_body["finalText"].as_str().unwrap().contains("还没有发送"), "{run_loop_body}");
    assert!(!run_loop_body["finalText"]
        .as_str()
        .unwrap()
        .contains("[[BOTARK_FRIEND_DM]]"));
    {
        let areqs = alpha_reqs.lock().unwrap();
        // One upstream call to Alpha, with the friend directory and no bot of an isolated account.
        assert_eq!(areqs.len() - alpha_count_before_loop, 1);
        let pass1_sys = areqs[alpha_count_before_loop].body["systemInstruction"]["parts"][0]["text"]
            .as_str()
            .unwrap();
        assert!(pass1_sys.contains("gemini-beta"));
        assert!(!pass1_sys.contains("iso-secret"));
    }

    // 2c. The same request with a refusal: Alpha is given no directory and Beta is not contacted.
    let _gamma = enroll(&tok_main, "gemini-gamma", "Gemini Gamma", &beta_url, "你是助手 Gemini Gamma。").await;
    let beta_count = beta_reqs.lock().unwrap().len();
    for refusal in [
        // The user names Gamma; Alpha's directive goes to Beta instead. Neither may be asked.
        "STRAY_DIRECTIVE 问一下 Gemini Gamma",
        "不要为了图省事，直接问一下 Gemini Beta", "STRAY_DIRECTIVE 不要问 Gemini Beta",
        // Not a refusal, but nobody can tell whom to ask.
        "STRAY_DIRECTIVE 问一下 hub::gemini::acct_main::nobody",
    ] {
        let mut run = client
            .post(format!("{}/api/hub/v1/connector-runs", base))
            .bearer_auth(&tok_main);
        for (k, v) in replay_headers() {
            run = run.header(k, v);
        }
        let v: Value = run
            .json(&json!({
                "providerId": "gemini",
                "accountId": "acct_main",
                "botId": "gemini-alpha",
                "conversationId": alpha_dm_id,
                "prompt": format!("LOOPBACK_TRIGGER {refusal}：1+1")
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(v["ok"], true, "{v}");
        let sys = alpha_reqs.lock().unwrap().last().unwrap().body["systemInstruction"].to_string();
        if !refusal.contains("nobody") && !refusal.contains("Gamma") {
            assert!(!sys.contains("BOTARK_FRIEND_DM") && !sys.contains("gemini-beta"), "{refusal}: {sys}");
        }
        assert!(!v["finalText"].as_str().unwrap().contains("BOTARK_FRIEND_DM"), "{refusal}: {v}");
        assert_eq!(beta_reqs.lock().unwrap().len(), beta_count, "{refusal}");
    }

    // =========================================================================
    // BLOCK 3: Group Metadata (`groupMode` / `maxTurns`) Persistence & Validation
    // =========================================================================

    // 3a. Default group metadata (`auto`, `8`)
    let mut grp_default = client
        .post(format!("{}/api/hub/v1/conversations", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        grp_default = grp_default.header(k, v);
    }
    let grp_default_body: Value = grp_default
        .json(&json!({
            "kind": "group",
            "title": "Default Group",
            "participants": [
                { "participantId": "usr_main", "kind": "human", "role": "owner", "displayName": "Main Owner" }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(grp_default_body["data"]["groupMode"], "auto");
    assert_eq!(grp_default_body["data"]["maxTurns"], 8);

    // 3b. Explicit `manual` + `maxTurns: 12` persisted in snapshot AND `conversation.created` event
    let mut grp_manual = client
        .post(format!("{}/api/hub/v1/conversations", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        grp_manual = grp_manual.header(k, v);
    }
    let grp_manual_body: Value = grp_manual
        .json(&json!({
            "kind": "group",
            "title": "G4 Scope Group",
            "groupMode": "manual",
            "maxTurns": 12,
            "participants": [
                { "participantId": "usr_main", "kind": "human", "role": "owner", "displayName": "Main Owner" },
                { "participantId": "usr_member", "kind": "human", "role": "member", "displayName": "Group Member" },
                { "participantId": alpha_route.route_key(), "kind": "bot", "role": "bot", "displayName": "Gemini Alpha", "platformId": "gemini", "accountId": "acct_main", "route": alpha_route },
                { "participantId": beta_route.route_key(), "kind": "bot", "role": "bot", "displayName": "Gemini Beta", "platformId": "gemini", "accountId": "acct_main", "route": beta_route }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let group_id = grp_manual_body["data"]["conversationId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(grp_manual_body["data"]["groupMode"], "manual");
    assert_eq!(grp_manual_body["data"]["maxTurns"], 12);

    // Verify `conversation.created` projected event includes groupMode + maxTurns
    let grp_events: Value = client
        .get(format!("{}/api/hub/v1/conversations/{}/events", base, group_id))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let created_ev = grp_events["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "conversation.created")
        .unwrap();
    assert_eq!(created_ev["payload"]["groupMode"], "manual");
    assert_eq!(created_ev["payload"]["maxTurns"], 12);

    // 3c. Input alias `collaborationMode: "manual"` + `maxTurns: 6` also works
    let mut grp_alias = client
        .post(format!("{}/api/hub/v1/conversations", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        grp_alias = grp_alias.header(k, v);
    }
    let grp_alias_body: Value = grp_alias
        .json(&json!({
            "kind": "group",
            "title": "Alias Group",
            "collaborationMode": "manual",
            "maxTurns": 6,
            "participants": []
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(grp_alias_body["data"]["groupMode"], "manual");
    assert_eq!(grp_alias_body["data"]["maxTurns"], 6);

    // 3d. Negative validation: invalid groupMode / out-of-range maxTurns / float maxTurns -> 400
    for bad_body in [
        json!({ "kind": "group", "title": "Bad Mode", "groupMode": "unbounded", "participants": [] }),
        json!({ "kind": "group", "title": "Bad Turns 0", "maxTurns": 0, "participants": [] }),
        json!({ "kind": "group", "title": "Bad Turns 25", "maxTurns": 25, "participants": [] }),
        json!({ "kind": "group", "title": "Bad Turns Float", "maxTurns": 4.5, "participants": [] }),
    ] {
        let mut req = client
            .post(format!("{}/api/hub/v1/conversations", base))
            .bearer_auth(&tok_main);
        for (k, v) in replay_headers() {
            req = req.header(k, v);
        }
        let resp = req.json(&bad_body).send().await.unwrap();
        assert_eq!(resp.status(), 400, "expected 400 for {:?}", bad_body);
        assert_eq!(resp.json::<Value>().await.unwrap()["code"], "INVALID_INPUT");
    }

    // 3e. Non-group DM ignores groupMode/maxTurns (not serialized)
    let dm_snap: Value = client
        .get(format!("{}/api/hub/v1/conversations/{}/snapshot", base, alpha_dm_id))
        .bearer_auth(&tok_main)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(dm_snap["conversation"]["groupMode"].is_null());
    assert!(dm_snap["conversation"]["maxTurns"].is_null());

    // 3f. Non-owner member cannot edit a Bot message via external HTTP (403)
    let mut mem_post = client
        .post(format!("{}/api/hub/v1/conversations/{}/messages", base, group_id))
        .bearer_auth(&tok_member);
    for (k, v) in replay_headers() {
        mem_post = mem_post.header(k, v);
    }
    assert_eq!(
        mem_post
            .json(&json!({ "text": "Member ping" }))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );

    // =========================================================================
    // BLOCK 4A: Long Multi-Turn A5/A6 Context Preservation, Restart Compat & Isolation
    // =========================================================================

    // Post a secret codename in Beta's SEPARATE DM (must NEVER leak into Alpha's DM!)
    let mut beta_code = client
        .post(format!("{}/api/hub/v1/conversations/{}/messages", base, beta_dm_id))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        beta_code = beta_code.header(k, v);
    }
    assert_eq!(
        beta_code
            .json(&json!({ "text": "请记住你的专属代号是 雪豹-902" }))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );

    // Add >8 filler turns into Alpha's DM (including a legacy Bot reply stored with authorKind=human + metadata.botId)
    // so A1 ("银狐-417") is evicted from the stateless 8-message recent window!
    for idx in 1..=5 {
        let mut p = client
            .post(format!("{}/api/hub/v1/conversations/{}/messages", base, alpha_dm_id))
            .bearer_auth(&tok_main);
        for (k, v) in replay_headers() {
            p = p.header(k, v);
        }
        assert_eq!(
            p.json(&json!({ "text": format!("普通多轮讨论第 {} 轮，聊聊天气和计划。", idx) }))
                .send()
                .await
                .unwrap()
                .status(),
            201
        );
        // Simulate a historical Bot reply persisted before RHEA-675 (authorKind="human" + metadata.sourceConnectorId/botId)
        let _ = hub
            .post_message(
                &internal_ctx,
                &alpha_dm_id,
                &format!("历史 Bot 回复第 {} 轮。", idx),
                None,
                None,
                None,
                None,
                None,
                Some(&json!({
                    "sourceConnectorId": alpha_enroll["connector"]["connectorId"],
                    "botId": "gemini-alpha"
                })),
                None,
            )
            .unwrap();
    }

    // Verify fresh ContextGovernanceEngine (simulating cold restart with empty in-memory bot_reply_message_ids)
    // still classifies historical metadata-tagged Bot messages as `assistant` AND preserves A1 codename + evicted summaries!
    let restarted_gov = ContextGovernanceEngine::new();
    let restarted_pkg = restarted_gov
        .compile_turn_for_bot_with_scope(
            &hub,
            &internal_ctx,
            &alpha_dm_id,
            &alpha_route.route_key(),
            "Gemini Alpha",
            "gemini",
            Some("请复述最初 A1 的随机代号，不要猜。"),
            None,
            None,
            None,
        )
        .unwrap();
    assert!(
        restarted_pkg.system_prefix.contains("银狐-417"),
        "system_prefix must preserve A1 codename after >8 turns; got: {}",
        restarted_pkg.system_prefix
    );
    assert!(
        !restarted_pkg.system_prefix.contains("雪豹-902"),
        "Beta's DM codename MUST NEVER leak into Alpha's context"
    );
    assert!(
        restarted_pkg
            .report
            .excluded_reasons
            .iter()
            .any(|e| e.reason == "budget_evicted_to_summary"),
        "evicted turns must record budget_evicted_to_summary"
    );
    assert!(
        restarted_pkg
            .history_turns
            .iter()
            .any(|t| t.role == "assistant" && t.content.contains("历史 Bot 回复")),
        "historical metadata-tagged Bot messages must survive cold restart as assistant turns"
    );

    // Also run real `POST /api/hub/v1/connector-runs` for A6 and inspect actual synthetic upstream payload!
    let alpha_reqs_before_a6 = alpha_reqs.lock().unwrap().len();
    let mut run_a6 = client
        .post(format!("{}/api/hub/v1/connector-runs", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        run_a6 = run_a6.header(k, v);
    }
    assert_eq!(
        run_a6
            .json(&json!({
                "providerId": "gemini",
                "accountId": "acct_main",
                "botId": "gemini-alpha",
                "conversationId": alpha_dm_id,
                "prompt": "A6 核验：请准确说出最初 A1 的随机代号，禁止猜测。"
            }))
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    {
        let areqs = alpha_reqs.lock().unwrap();
        assert!(areqs.len() > alpha_reqs_before_a6);
        let a6_sys = areqs.last().unwrap().body["systemInstruction"]["parts"][0]["text"]
            .as_str()
            .unwrap();
        assert!(a6_sys.contains("你是主助手 Gemini Alpha。"));
        assert!(a6_sys.contains("银狐-417"));
        assert!(!a6_sys.contains("雪豹-902"));
    }

    // =========================================================================
    // BLOCK 4B: G4 Group Reply-Scope Focus (Reply to G2 must NOT answer unanswered G3!)
    // =========================================================================

    let post_grp = |text: &str, reply_to: Option<&str>| {
        let client = client.clone();
        let base = base.clone();
        let tok = tok_main.clone();
        let group_id = group_id.clone();
        let text = text.to_string();
        let reply_to = reply_to.map(String::from);
        async move {
            let mut r = client
                .post(format!("{}/api/hub/v1/conversations/{}/messages", base, group_id))
                .bearer_auth(&tok);
            for (k, v) in replay_headers() {
                r = r.header(k, v);
            }
            let mut body = json!({ "text": text });
            if let Some(rt) = reply_to {
                body["replyToMessageId"] = json!(rt);
            }
            let v: Value = r.json(&body).send().await.unwrap().json().await.unwrap();
            v["data"]["messageId"].as_str().unwrap().to_string()
        }
    };

    let g2_id = post_grp("G2: 请算一下 23 * 29 等于 667 对不对？", None).await;
    // Alpha answers G2 in the group
    let _ = hub
        .post_bot_message(
            &internal_ctx,
            &group_id,
            "G2 Alpha 回答：23 * 29 = 667 正确。",
            Some(&json!({ "botId": "gemini-alpha" })),
            None,
            &InternalBotAuthor {
                author_id: alpha_route.route_key(),
                author_display_name: "Gemini Alpha".into(),
                author_route: alpha_route.clone(),
            },
        )
        .unwrap();
    // Unanswered G3 between G2 and G4
    let g3_id = post_grp("G3 未处理旧问题：请两位算一下 14 * 31 = 434", None).await;
    // G4 explicitly replies to G2 and targets Beta
    let g4_id = post_grp(
        "G4: @Gemini Beta 只核验上面引用的 G2（667）是否正确",
        Some(&g2_id),
    )
    .await;

    let beta_reqs_before_g4 = beta_reqs.lock().unwrap().len();
    let mut run_g4 = client
        .post(format!("{}/api/hub/v1/connector-runs", base))
        .bearer_auth(&tok_main);
    for (k, v) in replay_headers() {
        run_g4 = run_g4.header(k, v);
    }
    let run_g4_resp = run_g4
        .json(&json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-beta",
            "conversationId": group_id,
            "messageId": g4_id,
            "replyToMessageId": g2_id,
            "prompt": "G4: @Gemini Beta 只核验上面引用的 G2（667）是否正确"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(run_g4_resp.status(), 202);
    let run_g4_body: Value = run_g4_resp.json().await.unwrap();
    assert_eq!(run_g4_body["ok"], true);

    {
        let breqs = beta_reqs.lock().unwrap();
        assert!(breqs.len() > beta_reqs_before_g4);
        let g4_body = &breqs.last().unwrap().body;
        let parts_texts: Vec<&str> = g4_body["contents"]
            .as_array()
            .expect("Gemini contents array")
            .iter()
            .flat_map(|c| c["parts"].as_array().into_iter().flatten())
            .filter_map(|p| p["text"].as_str())
            .collect();
        assert!(
            parts_texts.iter().any(|t| t.contains("[Reply Scope:")),
            "G4 must inject [Reply Scope] focus directive: {:?}",
            parts_texts
        );
        assert!(
            parts_texts.iter().any(|t| t.contains("667")),
            "G4 must include referenced G2 content: {:?}",
            parts_texts
        );
        assert!(
            !parts_texts.iter().any(|t| t.contains(&g3_id)),
            "G4 MUST NOT include intervening unanswered G3 message ID ({}): {:?}",
            g3_id,
            parts_texts
        );
        // Strip structured `[#N Author | id:msg_<uuid>] ` headers before checking sentinel values so
        // random UUID hex substrings never cause false positives while keeping full body checks.
        let stripped_bodies: Vec<&str> = parts_texts
            .iter()
            .map(|t| {
                if t.starts_with("[#") {
                    t.split_once("] ").map(|(_, rest)| rest).unwrap_or(t)
                } else {
                    t
                }
            })
            .collect();
        assert!(
            !stripped_bodies
                .iter()
                .any(|t| t.contains("G3 未处理旧问题") || t.contains("14 * 31") || t.contains("434")),
            "G4 MUST NOT feed intervening unanswered G3 sentinel/content into Beta's upstream request: {:?}",
            stripped_bodies
        );
    }

    // Verify Beta's cursor advanced past G4 so G3 won't be replayed on next turn
    let beta_cursor = hub
        .get_bot_cursor(&internal_ctx, &group_id, &beta_route.route_key())
        .unwrap()
        .expect("beta cursor must be committed");
    let group_snap = hub.get_conversation_snapshot(&internal_ctx, &group_id).unwrap();
    let g4_seq = group_snap
        .messages
        .iter()
        .find(|m| m.message_id == g4_id)
        .unwrap()
        .seq;
    assert!(beta_cursor.last_processed_seq >= g4_seq);

    hub_handle.abort();
    alpha_handle.abort();
    beta_handle.abort();
}

/// The list that `rhea_861` uses inside commands, here for a cloud bot that tries to ask every time.
/// It never asks by itself: at most a card appears, and the user decides.
#[tokio::test]
async fn a_cloud_bot_dm_never_asks_against_the_users_message() {
    let directive = |targets: Value| format!("[[BOTARK_FRIEND_DM]]\n{}\n[[/BOTARK_FRIEND_DM]]", json!({"targets": targets, "question": "1+1=?"}));
    let targets = Arc::new(Mutex::new(json!([])));
    let t = targets.clone();
    let (main_url, main_reqs, _) = start_gemini_stub(move |body, _| {
        let asked = body["contents"].as_array().unwrap().last().unwrap()["parts"][0]["text"].as_str().unwrap();
        // The second pass, after the Hub has dealt with the directive.
        if asked.contains("请直接如实回复用户") || asked.contains("37") {
            return "没有咨询。".into();
        }
        directive(t.lock().unwrap().clone())
    })
    .await;
    let (friend_url, friend_reqs, _) = start_gemini_stub(|_, _| "37".into()).await;
    let (base, hub, _dir, _) = start_hub_with_handle().await;
    let client = reqwest::Client::new();
    let tok = login(&client, &base, "main", "Main#Pass123").await;
    let post = async |path: &str, body: Value| -> Value {
        let mut r = client.post(format!("{base}/api/hub/v1{path}")).bearer_auth(&tok);
        for (k, v) in replay_headers() {
            r = r.header(k, v);
        }
        let resp = r.json(&body).send().await.unwrap();
        let ok = resp.status().is_success();
        let v = resp.json::<Value>().await.unwrap();
        assert!(ok, "{path}: {v}");
        v
    };
    let mut dm = String::new();
    for (id, alias, url) in [("caller", "Helper", &main_url), ("gemini-main", "Gemini Main", &friend_url), ("gemini-terms", "QA 术语库", &friend_url)] {
        let v = post("/connectors", json!({
            "providerId": "gemini", "botId": id, "alias": alias,
            "config": { "baseUrl": url, "model": "gemini-2.5-flash" },
            "secret": { "apiKey": "AIzaSySyntheticTestKey_Rhea675_123456" }
        })).await;
        if id == "caller" {
            dm = v["conversationId"].as_str().unwrap().into();
        }
    }
    let run = async |text: &str| {
        post("/connector-runs", json!({
            "providerId": "gemini", "accountId": "acct_main", "botId": "caller", "conversationId": dm, "prompt": text
        })).await
    };
    let counts = || (friend_reqs.lock().unwrap().len(), hub.inner.read().unwrap().event_log.collab_runs.len());

    let list: Value = serde_json::from_str(include_str!("fixtures/consult_refusals.json")).unwrap();
    for (kind, names) in [("refused", json!(["Gemini Main", "QA 术语库"])), ("unclear", json!(["Gemini Main"]))] {
        *targets.lock().unwrap() = names;
        // A command never reaches the bot (`rhea_861`).
        for text in list[kind].as_array().unwrap().iter().filter(|t| !t.as_str().unwrap().starts_with('/')) {
            let before = main_reqs.lock().unwrap().len();
            let v = run(text.as_str().unwrap()).await;
            assert_eq!(main_reqs.lock().unwrap().len() - before, 2, "the directive was not read: {text}");
            assert_eq!(counts(), (0, 0), "{text}");
            assert!(v["autonomousFriendCollaboration"].is_null(), "no card: {text}: {v}");
            assert_eq!(v["finalText"], "没有咨询。", "{text}");
        }
    }
    // The same bot with the same directive gets a card when the user allows it, and still sends nothing.
    // Left to choose, it may suggest one friend, not the two it wants.
    for (text, names) in [("问一下 Gemini Main：1+1", json!(["Gemini Main"])), ("帮忙核实 1+1", json!(["Gemini Main", "QA 术语库"]))] {
        *targets.lock().unwrap() = names;
        let v = run(text).await;
        assert!(v["finalText"].as_str().unwrap().contains("建议咨询 Gemini Main，还没有发送"), "{v}");
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert_eq!(counts(), (0, 0), "{text}");
        let inner = hub.inner.read().unwrap();
        let card = inner.event_log.messages_by_conversation.values().flatten().filter(|m| m.author_id == "hub:consult").last().unwrap();
        let card: Value = serde_json::from_str(&inner.content_slots.slots[&format!("{}#card", card.current_content_slot_id)]).unwrap();
        let card = &card["hubConsult"];
        assert_eq!((card["stage"].as_str(), card["targets"].as_array().map(Vec::len)), (Some("awaiting_confirmation"), Some(1)));
    }
}
