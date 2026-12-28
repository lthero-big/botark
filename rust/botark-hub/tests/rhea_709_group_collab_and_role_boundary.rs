//! RHEA-709 Synthetic Regression & Security Matrix:
//! - P0: Group-chat natural-language friend collaboration via `/api/hub/v1/connector-runs`
//!   (A->B, reverse B->A, `@` candidate, same-topic continuity, cross-topic isolation,
//!   controlled single-hop `[[BOTARK_FRIEND_DM]]` loopback, raw B receipt + A synthesis,
//!   ordinary conversation list non-growth, ActiveRuns draining to 0).
//! - P1: Group-chat multi-bot speaker role boundary (`@A @B` parallel addressing injects
//!   `[Group Speaker Role Boundary]`, preserves distinct bot authors, never mis-triggers
//!   background collab, and preserves G4 `[Reply Scope]` quote verification).
//! - Negative & Security Boundaries: plain no-`@` group chat / role discussion / negation
//!   never mis-triggers; private DM history strictly isolated (`includesFullUserDm == false`);
//!   duplicate-name ambiguity, isolated account, per-pair isolation, non-member / observer
//!   rejection, mid-flight revocation fail-closed; same-`sourceMessageId` sequential replay
//!   and concurrent race deduplication (1 event -> 1 collab run); A->B->A cycle blocking.

use axum::extract::State as AxumState;
use axum::http::header;
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::{
    build_group_speaker_role_boundary_prompt, detect_autonomous_friend_targets_for_conversation,
    distill_friend_consultation_prompt, is_negated_friend_delegation,
    is_parallel_group_peer_mention, DelegationEngine,
};
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{BotRouteTuple, HubParticipant};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::EncryptedFileStorageBackend;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

fn replay_headers() -> Vec<(&'static str, String)> {
    vec![
        ("X-Hub-Timestamp", now_ms().to_string()),
        ("X-Hub-Nonce", format!("r709_{}", random_hex(8))),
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
    delay_ms: Arc<Mutex<u64>>,
    barrier: Option<(Arc<Semaphore>, Arc<Semaphore>)>,
}

async fn start_gemini_stub_with_opts(
    responder: impl Fn(&Value, usize) -> String + Send + Sync + 'static,
    delay_ms: u64,
    barrier: Option<(Arc<Semaphore>, Arc<Semaphore>)>,
) -> (
    String,
    Arc<Mutex<Vec<RecordedGeminiReq>>>,
    Arc<Mutex<u64>>,
    tokio::task::JoinHandle<()>,
) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let delay_arc = Arc::new(Mutex::new(delay_ms));
    let st = GeminiStubState {
        requests: requests.clone(),
        responder: Arc::new(responder),
        delay_ms: delay_arc.clone(),
        barrier,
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
        if let Some((ref entered, ref release)) = st.barrier {
            entered.add_permits(1);
            let _ = release.acquire().await;
        }
        let d = *st.delay_ms.lock().unwrap();
        if d > 0 {
            tokio::time::sleep(Duration::from_millis(d)).await;
        }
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
        ([(header::CONTENT_TYPE, "text/event-stream")], sse)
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
    (format!("http://{}", addr), requests, delay_arc, handle)
}

async fn start_hub() -> (
    String,
    Arc<HubEngine>,
    tempfile_dir::TempDir,
    tokio::task::JoinHandle<()>,
) {
    let dir = tempfile_dir::TempDir::new("rhea709");
    let master = generate_master_key_base64url();
    let storage = Arc::new(
        EncryptedFileStorageBackend::new(dir.path(), &master, "hub-rhea709-test").unwrap(),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hub = HubEngine::new(
        HubConfig {
            allowed_origins: vec![format!("http://{}", addr)],
            hub_id: "hub-rhea709-test".into(),
            bootstrap_token: "bootstrap_rhea709_secret_123456".into(),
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
        "observer",
        "Obs#Pass123",
        Some("Group Observer"),
        Some("default"),
        Some("acct_observer"),
        Some("usr_observer"),
        Some("member"),
    );
    let _ = hub.ensure_user(
        "peer1",
        "Peer1#Pass123",
        Some("Workspace Peer 1"),
        Some("default"),
        Some("acct_peer1"),
        Some("usr_peer1"),
        Some("member"),
    );
    let _ = hub.ensure_user(
        "peer2",
        "Peer2#Pass123",
        Some("Workspace Peer 2"),
        Some("default"),
        Some("acct_peer2"),
        Some("usr_peer2"),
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
    let resp = req
        .json(&json!({
            "username": u,
            "password": p,
            "deviceName": format!("{}-dev", u),
            "platform": "web"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let v: Value = resp.json().await.unwrap();
    v["accessToken"].as_str().unwrap().to_string()
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    tok: &str,
    body: Value,
) -> (u16, Value) {
    let mut req = client.post(url).bearer_auth(tok);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.json(&body).send().await.unwrap();
    let st = resp.status().as_u16();
    let v: Value = resp.json().await.unwrap();
    (st, v)
}

async fn patch_json(
    client: &reqwest::Client,
    url: &str,
    tok: &str,
    body: Value,
) -> (u16, Value) {
    let mut req = client.patch(url).bearer_auth(tok);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.json(&body).send().await.unwrap();
    let st = resp.status().as_u16();
    let v: Value = resp.json().await.unwrap();
    (st, v)
}

async fn delete_json(client: &reqwest::Client, url: &str, tok: &str) -> (u16, Value) {
    let mut req = client.delete(url).bearer_auth(tok);
    for (k, v) in replay_headers() {
        req = req.header(k, v);
    }
    let resp = req.send().await.unwrap();
    let st = resp.status().as_u16();
    let v: Value = resp.json().await.unwrap();
    (st, v)
}

async fn get_json(client: &reqwest::Client, url: &str, tok: &str) -> (u16, Value) {
    let resp = client.get(url).bearer_auth(tok).send().await.unwrap();
    let st = resp.status().as_u16();
    let v: Value = resp.json().await.unwrap();
    (st, v)
}

async fn enroll_gemini(
    client: &reqwest::Client,
    base: &str,
    tok: &str,
    bot_id: &str,
    alias: &str,
    endpoint: &str,
) -> String {
    let (st, v) = post_json(
        client,
        &format!("{}/api/hub/v1/connectors", base),
        tok,
        json!({
            "providerId": "gemini",
            "botId": bot_id,
            "alias": alias,
            "apiKey": format!("AIzaSyRHEA709SyntheticKey_{}", bot_id),
            "model": "gemini-2.5-pro",
            "baseUrl": endpoint
        }),
    )
    .await;
    assert_eq!(st, 201, "enroll failed: {}", v);
    v["connector"]["connectorId"]
        .as_str()
        .unwrap()
        .to_string()
}

fn extract_gemini_system_text(body: &Value) -> String {
    body["systemInstruction"]["parts"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn extract_gemini_last_turn_text(body: &Value) -> String {
    body["contents"]
        .as_array()
        .and_then(|arr| arr.last())
        .and_then(|c| c["parts"].as_array())
        .map(|parts| {
            parts
                .iter()
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn extract_gemini_contents_text(body: &Value) -> String {
    body["contents"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .flat_map(|c| c["parts"].as_array().into_iter().flatten())
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

// ============================================================================
// 1. Unit Tests: Group Intent Detection, Distillation & Role Boundary Prompt
// ============================================================================

#[test]
fn rhea_709_unit_group_intent_distill_and_role_boundary() {
    let hub_id = "hub-rhea709-test";
    let friend_a = json!({
        "route": { "hubId": hub_id, "providerId": "gemini", "accountId": "acct_main", "botId": "gemini-a" },
        "routeKey": format!("{}::gemini::acct_main::gemini-a", hub_id),
        "displayName": "Gemini A",
        "accountAlias": "Main Owner",
        "providerId": "gemini",
        "disambiguationLabel": "Gemini A (Main Owner)"
    });
    let friend_b = json!({
        "route": { "hubId": hub_id, "providerId": "gemini", "accountId": "acct_main", "botId": "gemini-b" },
        "routeKey": format!("{}::gemini::acct_main::gemini-b", hub_id),
        "displayName": "Gemini B",
        "accountAlias": "Main Owner",
        "providerId": "gemini",
        "disambiguationLabel": "Gemini B (Main Owner)"
    });
    let friend_c = json!({
        "route": { "hubId": hub_id, "providerId": "gemini", "accountId": "acct_main", "botId": "gemini-c" },
        "routeKey": format!("{}::gemini::acct_main::gemini-c", hub_id),
        "displayName": "Gemini C",
        "accountAlias": "Main Owner",
        "providerId": "gemini",
        "disambiguationLabel": "Gemini C (Main Owner)"
    });
    let twin1 = json!({
        "route": { "hubId": hub_id, "providerId": "gemini", "accountId": "acct_peer1", "botId": "twin-1" },
        "routeKey": format!("{}::gemini::acct_peer1::twin-1", hub_id),
        "displayName": "TwinBot",
        "accountAlias": "Peer1",
        "providerId": "gemini",
        "disambiguationLabel": "TwinBot (Peer1)"
    });
    let twin2 = json!({
        "route": { "hubId": hub_id, "providerId": "gemini", "accountId": "acct_peer2", "botId": "twin-2" },
        "routeKey": format!("{}::gemini::acct_peer2::twin-2", hub_id),
        "displayName": "TwinBot",
        "accountAlias": "Peer2",
        "providerId": "gemini",
        "disambiguationLabel": "TwinBot (Peer2)"
    });

    let friends_of_a = vec![friend_b.clone(), friend_c.clone(), twin1.clone(), twin2.clone()];
    let friends_of_b = vec![friend_a.clone(), friend_c.clone()];

    // Positive 1: Dot's exact P0 prompt (A -> B)
    let dot_prompt = "请 A 现在去找好友 B 协作，问他 31×23 等于多少，只汇报收到的真实答案。";
    let (m1, amb1, mode1) = detect_autonomous_friend_targets_for_conversation(
        dot_prompt,
        &friends_of_a,
        Some("Gemini A"),
        Some("gemini-a"),
        Some("group"),
    );
    assert_eq!(m1.len(), 1);
    assert_eq!(m1[0].bot_id, "gemini-b");
    assert!(amb1.is_empty());
    assert_eq!(mode1, "natural_language");

    // Verify distillation strips outer wrapper cleanly
    let dist = distill_friend_consultation_prompt(
        dot_prompt,
        "Gemini A",
        "Gemini B",
        Some(&m1[0]),
    );
    assert_eq!(dist.core_question, "31×23 等于多少");

    // Safety: running B on the SAME prompt ("请 A 现在去找好友 B 协作...") MUST NOT falsely target A!
    let (m_b_on_a_prompt, _, _) = detect_autonomous_friend_targets_for_conversation(
        dot_prompt,
        &friends_of_b,
        Some("Gemini B"),
        Some("gemini-b"),
        Some("group"),
    );
    assert!(
        m_b_on_a_prompt.is_empty(),
        "caller B must NOT falsely match A from '请 A 现在去找好友 B 协作': {:?}",
        m_b_on_a_prompt
    );

    // Positive 2: Reverse B -> A (single-letter 'A' with space after '好友')
    let rev_prompt = "请 B 现在去找好友 A 协作，问他 43×12 等于多少，只汇报收到的真实答案。";
    let (m_rev, _, _) = detect_autonomous_friend_targets_for_conversation(
        rev_prompt,
        &friends_of_b,
        Some("Gemini B"),
        Some("gemini-b"),
        Some("group"),
    );
    assert_eq!(m_rev.len(), 1);
    assert_eq!(m_rev[0].bot_id, "gemini-a");

    // Positive 3: `@` candidate with explicit delegation intent
    let (m_at, _, mode_at) = detect_autonomous_friend_targets_for_conversation(
        "@Gemini A 请去找好友 @Gemini B 协作，问他 19×17 等于多少",
        &friends_of_a,
        Some("Gemini A"),
        Some("gemini-a"),
        Some("group"),
    );
    assert_eq!(m_at.len(), 1);
    assert_eq!(m_at[0].bot_id, "gemini-b");
    assert_eq!(mode_at, "explicit_mention");

    // Positive 4: Parallel multi-target delegation in group
    let (m_multi, _, _) = detect_autonomous_friend_targets_for_conversation(
        "请 A 找好友 B 和 C 协作问一下这个方案的风险",
        &friends_of_a,
        Some("Gemini A"),
        Some("gemini-a"),
        Some("group"),
    );
    assert_eq!(m_multi.len(), 2);

    // Positive 5: English delegation
    let (m_en, _, _) = detect_autonomous_friend_targets_for_conversation(
        "A, please ask B what 31*23 is and report back",
        &friends_of_a,
        Some("Gemini A"),
        Some("gemini-a"),
        Some("group"),
    );
    assert_eq!(m_en.len(), 1);
    assert_eq!(m_en[0].bot_id, "gemini-b");

    // Negative 1: Explicit dual `@A @B` parallel addressing (MUST NOT trigger!)
    let dual_at = "@Gemini A 14×17 等于多少？ @Gemini B 22×19 等于多少？";
    let (m_dual_a, _, _) = detect_autonomous_friend_targets_for_conversation(
        dual_at,
        &friends_of_a,
        Some("Gemini A"),
        Some("gemini-a"),
        Some("group"),
    );
    let (m_dual_b, _, _) = detect_autonomous_friend_targets_for_conversation(
        dual_at,
        &friends_of_b,
        Some("Gemini B"),
        Some("gemini-b"),
        Some("group"),
    );
    assert!(m_dual_a.is_empty(), "dual @A @B must not trigger A->B");
    assert!(m_dual_b.is_empty(), "dual @A @B must not trigger B->A");

    let participants = vec![
        HubParticipant {
            participant_id: format!("{}::gemini::acct_main::gemini-a", hub_id),
            kind: "bot".into(),
            role: "bot".into(),
            display_name: "Gemini A".into(),
            platform_id: Some("gemini".into()),
            account_id: Some("acct_main".into()),
            account_alias: Some("Main Owner".into()),
            route: Some(BotRouteTuple {
                hub_id: hub_id.into(),
                provider_id: "gemini".into(),
                account_id: "acct_main".into(),
                bot_id: "gemini-a".into(),
            }),
            muted: None,
            joined_at_ms: 1,
            left_at_ms: None,
        },
        HubParticipant {
            participant_id: format!("{}::gemini::acct_main::gemini-b", hub_id),
            kind: "bot".into(),
            role: "bot".into(),
            display_name: "Gemini B".into(),
            platform_id: Some("gemini".into()),
            account_id: Some("acct_main".into()),
            account_alias: Some("Main Owner".into()),
            route: Some(BotRouteTuple {
                hub_id: hub_id.into(),
                provider_id: "gemini".into(),
                account_id: "acct_main".into(),
                bot_id: "gemini-b".into(),
            }),
            muted: None,
            joined_at_ms: 1,
            left_at_ms: None,
        },
    ];
    assert!(is_parallel_group_peer_mention(dual_at, &participants));
    assert!(!is_parallel_group_peer_mention(
        "@Gemini A 请去找好友 @Gemini B 协作，问他 19×17 等于多少",
        &participants
    ));

    // Negative 2: Plain no-@ group chat / role discussion / quote review / negation
    for benign in [
        "今天大家讨论一下架构，我觉得 Gemini B 适合做设计，Gemini A 适合做后端。",
        "这个群里有 A 和 B 两个好友，我们先聊一下需求背景。",
        "请 Gemini A 复核一下上面 B 算的 22×19=418 对不对",
        "请 Gemini A 看看上面 B 刚才算的 418 对不对",
        "请 Gemini A 不要去找好友 B，直接回答我 15×15 等于多少。",
        "我找不到 B 刚才发的消息，先继续讨论吧。",
    ] {
        let (m, _, _) = detect_autonomous_friend_targets_for_conversation(
            benign,
            &friends_of_a,
            Some("Gemini A"),
            Some("gemini-a"),
            Some("group"),
        );
        assert!(m.is_empty(), "benign group message '{}' must NOT trigger collab", benign);
    }
    assert!(is_negated_friend_delegation(
        "请 Gemini A 不要去找好友 B，直接回答我 15×15 等于多少。"
    ));

    // Negative 3: Duplicate-name ambiguity fail-closed
    let (m_dup, amb_dup, _) = detect_autonomous_friend_targets_for_conversation(
        "请 Gemini A 去问一下 TwinBot 的意见",
        &friends_of_a,
        Some("Gemini A"),
        Some("gemini-a"),
        Some("group"),
    );
    assert!(m_dup.is_empty());
    assert_eq!(amb_dup, vec!["TwinBot".to_string()]);

    // Role boundary prompt check
    let boundary = build_group_speaker_role_boundary_prompt(
        "QA Group",
        "Gemini A",
        "gemini-a",
        "gemini",
        &[("Gemini B".into(), "gemini-b".into())],
    );
    assert!(boundary.contains("[Group Speaker Role Boundary]"));
    assert!(boundary.contains("Gemini A"));
    assert!(boundary.contains("Gemini B"));
    assert!(boundary.contains("严禁代替同群其他 Bot 发言"));
}

// ============================================================================
// 2. Integration Test: P0 Group Collab + P1 Role Boundary + Quote Preservation
// ============================================================================

#[tokio::test]
async fn rhea_709_group_natural_collab_reverse_loopback_and_role_boundary() {
    let (base, _hub, _dir, _srv) = start_hub().await;
    let client = reqwest::Client::new();
    let tok_main = login(&client, &base, "main", "Main#Pass123").await;
    let hub_id = "hub-rhea709-test";

    let (ep_a, reqs_a, _, _ha) = start_gemini_stub_with_opts(
        |body, _| {
            let contents = extract_gemini_last_turn_text(body);
            if contents.contains("713") {
                "【Gemini A 汇总】收到好友 Gemini B 的真实回复：31×23 = 713。".to_string()
            } else if contents.contains("323") {
                "【Gemini A 汇总】收到好友 Gemini B 的真实回复：19×17 = 323。".to_string()
            } else if contents.contains("143") {
                "【Gemini A 汇总】经结构化协作收到 Gemini B 的真实答案：11×13 = 143。".to_string()
            } else if contents.contains("内部对齐一下 11×13") {
                "[[BOTARK_FRIEND_DM]]\n{\"targets\":[\"gemini-b\"],\"question\":\"11×13 等于多少\"}\n[[/BOTARK_FRIEND_DM]]"
                    .to_string()
            } else if contents.contains("向未知外部好友核实这条引用") && !contents.contains("[好友协作提示]") {
                "[[BOTARK_FRIEND_DM]]\n{\"targets\":[\"no-such-bot\"],\"question\":\"核实418\"}\n[[/BOTARK_FRIEND_DM]]"
                    .to_string()
            } else if contents.contains("向未知外部好友核实这条引用") && contents.contains("[好友协作提示]") {
                "Gemini A：目标不在已授权目录中，已保留原引用核验范围。".to_string()
            } else if contents.contains("43×12") {
                "516".to_string()
            } else if contents.contains("14×17") {
                "Gemini A 回答：14×17 = 238。".to_string()
            } else if contents.contains("复核一下") && contents.contains("418") {
                "Gemini A 复核：22×19 = 418 正确。".to_string()
            } else {
                "Gemini A 正常直接回复。".to_string()
            }
        },
        0,
        None,
    )
    .await;

    let (ep_b, reqs_b, _, _hb) = start_gemini_stub_with_opts(
        |body, _| {
            let contents = extract_gemini_last_turn_text(body);
            if contents.contains("516") {
                "【Gemini B 汇总】收到好友 Gemini A 的真实回复：43×12 = 516。".to_string()
            } else if contents.contains("31×23") {
                "713".to_string()
            } else if contents.contains("19×17") {
                "323".to_string()
            } else if contents.contains("11×13") {
                "143".to_string()
            } else if contents.contains("22×19") {
                "Gemini B 回答：22×19 = 418。".to_string()
            } else if contents.contains("第2轮追问") {
                "第2轮继续同主题：713 + 7 = 720".to_string()
            } else if contents.contains("预算主题") {
                "新主题独立回复：UNKNOWN".to_string()
            } else {
                "Gemini B 正常直接回复。".to_string()
            }
        },
        0,
        None,
    )
    .await;

    let _conn_a = enroll_gemini(&client, &base, &tok_main, "gemini-a", "Gemini A", &ep_a).await;
    let _conn_b = enroll_gemini(&client, &base, &tok_main, "gemini-b", "Gemini B", &ep_b).await;

    let route_a = json!({ "hubId": hub_id, "providerId": "gemini", "accountId": "acct_main", "botId": "gemini-a" });
    let route_b = json!({ "hubId": hub_id, "providerId": "gemini", "accountId": "acct_main", "botId": "gemini-b" });

    // Seed private 1:1 DMs containing secret sentinels that MUST NEVER leak into group collab
    let (_, dm_a_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_main,
        json!({
            "kind": "dm",
            "title": "Private DM A",
            "participants": [
                { "participantId": format!("{}::gemini::acct_main::gemini-a", hub_id), "kind": "bot", "role": "bot", "displayName": "Gemini A", "route": route_a }
            ]
        }),
    )
    .await;
    let dm_a_id = dm_a_resp["data"]["conversationId"].as_str().unwrap().to_string();
    let _ = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, dm_a_id),
        &tok_main,
        json!({ "text": "记住我私聊机密代号 PRIVATE_DM_A_SENTINEL_709" }),
    )
    .await;

    let (_, dm_b_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_main,
        json!({
            "kind": "dm",
            "title": "Private DM B",
            "participants": [
                { "participantId": format!("{}::gemini::acct_main::gemini-b", hub_id), "kind": "bot", "role": "bot", "displayName": "Gemini B", "route": route_b }
            ]
        }),
    )
    .await;
    let dm_b_id = dm_b_resp["data"]["conversationId"].as_str().unwrap().to_string();
    let _ = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, dm_b_id),
        &tok_main,
        json!({ "text": "记住我私聊机密代号 PRIVATE_DM_B_SENTINEL_709" }),
    )
    .await;

    // Create group/manual conversation containing A and B
    let (st_grp, grp_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_main,
        json!({
            "kind": "group",
            "title": "QA Manual Group A+B",
            "groupMode": "manual",
            "maxTurns": 12,
            "participants": [
                { "participantId": "usr_main", "kind": "human", "role": "owner", "displayName": "Main Owner" },
                { "participantId": format!("{}::gemini::acct_main::gemini-a", hub_id), "kind": "bot", "role": "bot", "displayName": "Gemini A", "platformId": "gemini", "accountId": "acct_main", "route": route_a },
                { "participantId": format!("{}::gemini::acct_main::gemini-b", hub_id), "kind": "bot", "role": "bot", "displayName": "Gemini B", "platformId": "gemini", "accountId": "acct_main", "route": route_b }
            ]
        }),
    )
    .await;
    assert_eq!(st_grp, 201);
    let group_id = grp_resp["data"]["conversationId"].as_str().unwrap().to_string();

    let (_, convs_before) = get_json(&client, &format!("{}/api/hub/v1/conversations/previews", base), &tok_main).await;
    let ordinary_count_before = convs_before["previews"].as_array().unwrap().len();
    assert!(ordinary_count_before >= 3);

    // ----- 2A: Dot P0 exact natural-language group collab (A -> B) -----
    let p0_prompt = "请 A 现在去找好友 B 协作，问他 31×23 等于多少，只汇报收到的真实答案。";
    let (_, m1) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": p0_prompt }),
    )
    .await;
    let m1_id = m1["data"]["messageId"].as_str().unwrap().to_string();

    let (st_p0, p0_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "messageId": m1_id,
            "prompt": p0_prompt
        }),
    )
    .await;
    assert_eq!(st_p0, 202, "P0 group connector-run failed: {}", p0_resp);
    let fdm = &p0_resp["autonomousFriendCollaboration"];
    assert!(fdm.is_object(), "expected autonomousFriendCollaboration metadata: {}", p0_resp);
    assert_eq!(fdm["triggerMode"], "natural_language");
    let cth_ab_default = fdm["collabThreadId"].as_str().unwrap().to_string();
    let run_ab_1 = fdm["collabRunId"].as_str().unwrap().to_string();
    assert_eq!(fdm["turnIndex"], 1);
    assert_eq!(fdm["friendDmExchanges"][0]["rawResponse"], "713");
    assert!(p0_resp["finalText"].as_str().unwrap().contains("713"));
    let p0_msg_id = p0_resp["messageId"].as_str().unwrap().to_string();
    let (_, snap_p0) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base, group_id),
        &tok_main,
    )
    .await;
    let p0_msg = snap_p0["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["messageId"] == p0_msg_id)
        .unwrap();
    assert_eq!(p0_msg["authorKind"], "bot");
    assert_eq!(p0_msg["authorDisplayName"], "Gemini A");
    assert!(p0_msg["metadata"]["autonomousFriendCollaboration"].is_object());

    // Verify B upstream received distilled question & ZERO private DM sentinels
    {
        let b_reqs = reqs_b.lock().unwrap();
        assert_eq!(b_reqs.len(), 1);
        let b_txt = format!(
            "{}\n{}",
            extract_gemini_system_text(&b_reqs[0].body),
            extract_gemini_contents_text(&b_reqs[0].body)
        );
        assert!(b_txt.contains("31×23 等于多少"));
        assert!(!b_txt.contains("PRIVATE_DM_A_SENTINEL_709"));
        assert!(!b_txt.contains("PRIVATE_DM_B_SENTINEL_709"));
    }

    // Verify /collab/runs has 1 completed run, includesFullUserDm == false, activeCount == 0
    let (_, runs_p0) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs?conversationId={}", base, group_id),
        &tok_main,
    )
    .await;
    let runs_arr = runs_p0["runs"].as_array().unwrap();
    assert_eq!(runs_arr.len(), 1);
    assert_eq!(runs_arr[0]["runId"], run_ab_1);
    assert_eq!(runs_arr[0]["state"], "completed");
    assert_eq!(runs_arr[0]["contextAudit"]["includesFullUserDm"], false);

    let (_, active_p0) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs?activeOnly=true", base),
        &tok_main,
    )
    .await;
    assert_eq!(active_p0["activeCount"], 0);

    // ----- 2B: Same topic Turn 2 reuses collabThreadId; new topicKey isolates thread -----
    let (_, m2) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": "请 A 去问一下好友 B 第2轮追问，上次结果加 7 等于多少" }),
    )
    .await;
    let m2_id = m2["data"]["messageId"].as_str().unwrap().to_string();
    let (st_t2, t2_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "messageId": m2_id,
            "prompt": "请 A 去问一下好友 B 第2轮追问，上次结果加 7 等于多少"
        }),
    )
    .await;
    assert_eq!(st_t2, 202);
    assert_eq!(
        t2_resp["autonomousFriendCollaboration"]["collabThreadId"],
        cth_ab_default
    );
    assert_eq!(t2_resp["autonomousFriendCollaboration"]["turnIndex"], 2);

    let (_, m3) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": "请 A 去问一下好友 B 预算主题还记得之前吗" }),
    )
    .await;
    let m3_id = m3["data"]["messageId"].as_str().unwrap().to_string();
    let (st_t3, t3_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "messageId": m3_id,
            "topicKey": "budget",
            "topicLabel": "预算主题",
            "prompt": "请 A 去问一下好友 B 预算主题还记得之前吗"
        }),
    )
    .await;
    assert_eq!(st_t3, 202);
    assert_ne!(
        t3_resp["autonomousFriendCollaboration"]["collabThreadId"],
        cth_ab_default
    );
    assert_eq!(t3_resp["autonomousFriendCollaboration"]["turnIndex"], 1);

    // ----- 2C: Reverse B -> A in same group -----
    let rev_prompt = "请 B 现在去找好友 A 协作，问他 43×12 等于多少，只汇报收到的真实答案。";
    let (_, m_rev) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": rev_prompt }),
    )
    .await;
    let m_rev_id = m_rev["data"]["messageId"].as_str().unwrap().to_string();
    let (st_rev, rev_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-b",
            "conversationId": group_id,
            "messageId": m_rev_id,
            "prompt": rev_prompt
        }),
    )
    .await;
    assert_eq!(st_rev, 202);
    assert_eq!(rev_resp["autonomousFriendCollaboration"]["friendDmExchanges"][0]["rawResponse"], "516");
    assert_ne!(rev_resp["autonomousFriendCollaboration"]["collabThreadId"], cth_ab_default);
    assert!(rev_resp["finalText"].as_str().unwrap().contains("516"));
    let rev_msg_id = rev_resp["messageId"].as_str().unwrap().to_string();
    let (_, snap_rev) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base, group_id),
        &tok_main,
    )
    .await;
    let rev_msg = snap_rev["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["messageId"] == rev_msg_id)
        .unwrap();
    assert_eq!(rev_msg["authorKind"], "bot");
    assert_eq!(rev_msg["authorDisplayName"], "Gemini B");

    // ----- 2D: `@` candidate explicit delegation in group -----
    let at_del_prompt = "@Gemini A 请去找好友 @Gemini B 协作，问他 19×17 等于多少";
    let (_, m_at) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": at_del_prompt }),
    )
    .await;
    let m_at_id = m_at["data"]["messageId"].as_str().unwrap().to_string();
    let (st_at, at_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "messageId": m_at_id,
            "prompt": at_del_prompt
        }),
    )
    .await;
    assert_eq!(st_at, 202);
    assert_eq!(at_resp["autonomousFriendCollaboration"]["triggerMode"], "explicit_mention");
    assert_eq!(at_resp["autonomousFriendCollaboration"]["friendDmExchanges"][0]["rawResponse"], "323");

    // ----- 2E: Controlled structured `[[BOTARK_FRIEND_DM]]` single-hop loopback in group -----
    let loop_prompt = "请帮我内部对齐一下 11×13 等于多少后再汇报";
    let (_, m_loop) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": loop_prompt }),
    )
    .await;
    let m_loop_id = m_loop["data"]["messageId"].as_str().unwrap().to_string();
    let a_reqs_before_loop = reqs_a.lock().unwrap().len();
    let (st_loop, loop_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "messageId": m_loop_id,
            "prompt": loop_prompt
        }),
    )
    .await;
    assert_eq!(st_loop, 202);
    assert_eq!(loop_resp["autonomousFriendCollaboration"]["friendDmExchanges"][0]["rawResponse"], "143");
    assert!(loop_resp["finalText"].as_str().unwrap().contains("143"));
    {
        let a_reqs = reqs_a.lock().unwrap();
        assert_eq!(a_reqs.len(), a_reqs_before_loop + 2, "must execute pass 1 + single-hop synthesis pass");
        let pass1_sys = extract_gemini_system_text(&a_reqs[a_reqs_before_loop].body);
        let pass2_sys = extract_gemini_system_text(&a_reqs[a_reqs_before_loop + 1].body);
        assert!(pass1_sys.contains("[[BOTARK_FRIEND_DM]]"));
        assert!(pass1_sys.contains("群聊防误触发硬约束"));
        assert!(pass1_sys.contains("[Group Speaker Role Boundary]"));
        assert!(!pass2_sys.contains("[[BOTARK_FRIEND_DM]]"), "synthesis pass must strip friend directory (single-hop)");
        assert!(pass2_sys.contains("[Group Speaker Role Boundary]"), "synthesis pass must preserve group role boundary");
    }

    // Record total collab runs before negative/P1 checks
    let (_, runs_before_neg) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs?conversationId={}", base, group_id),
        &tok_main,
    )
    .await;
    let collab_count_before_neg = runs_before_neg["runs"].as_array().unwrap().len();
    assert_eq!(collab_count_before_neg, 6);

    // ----- 2F: P1 explicit dual `@A @B` role boundary + ZERO false collab -----
    let dual_prompt = "@Gemini A 14×17 等于多少？ @Gemini B 22×19 等于多少？";
    let (_, m_dual) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": dual_prompt }),
    )
    .await;
    let m_dual_id = m_dual["data"]["messageId"].as_str().unwrap().to_string();

    let a_idx_dual = reqs_a.lock().unwrap().len();
    let (st_da, da_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "messageId": m_dual_id,
            "prompt": dual_prompt
        }),
    )
    .await;
    assert_eq!(st_da, 202);
    assert!(da_resp.get("autonomousFriendCollaboration").is_none());
    let a_reply_msg_id = da_resp["messageId"].as_str().unwrap().to_string();

    let b_idx_dual = reqs_b.lock().unwrap().len();
    let (st_db, db_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-b",
            "conversationId": group_id,
            "messageId": m_dual_id,
            "prompt": dual_prompt
        }),
    )
    .await;
    assert_eq!(st_db, 202);
    assert!(db_resp.get("autonomousFriendCollaboration").is_none());
    let b_reply_msg_id = db_resp["messageId"].as_str().unwrap().to_string();
    let (_, snap_dual) = get_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/snapshot", base, group_id),
        &tok_main,
    )
    .await;
    let dual_msgs = snap_dual["messages"].as_array().unwrap();
    let a_msg = dual_msgs.iter().find(|m| m["messageId"] == a_reply_msg_id).unwrap();
    let b_msg = dual_msgs.iter().find(|m| m["messageId"] == b_reply_msg_id).unwrap();
    assert_eq!(a_msg["authorKind"], "bot");
    assert_eq!(a_msg["authorDisplayName"], "Gemini A");
    assert_eq!(b_msg["authorKind"], "bot");
    assert_eq!(b_msg["authorDisplayName"], "Gemini B");

    {
        let a_sys = extract_gemini_system_text(&reqs_a.lock().unwrap()[a_idx_dual].body);
        let b_sys = extract_gemini_system_text(&reqs_b.lock().unwrap()[b_idx_dual].body);
        assert!(a_sys.contains("[Group Speaker Role Boundary]"));
        assert!(a_sys.contains("你的唯一身份：Gemini A (botId=gemini-a"));
        assert!(a_sys.contains("同群其他 Bot 成员：Gemini B (gemini-b)"));
        assert!(a_sys.contains("严禁代替同群其他 Bot 发言"));
        assert!(!a_sys.contains("[[BOTARK_FRIEND_DM]]"), "parallel @A @B must not expose loopback directive");

        assert!(b_sys.contains("[Group Speaker Role Boundary]"));
        assert!(b_sys.contains("你的唯一身份：Gemini B (botId=gemini-b"));
        assert!(b_sys.contains("同群其他 Bot 成员：Gemini A (gemini-a)"));
        assert!(!b_sys.contains("[[BOTARK_FRIEND_DM]]"));
    }

    // ----- 2G: Quote B's 418 reply -> A verifies with BOTH [Group Speaker Role Boundary] AND [Reply Scope] -----
    let quote_prompt = "@Gemini A 请复核一下 B 算的 418 对不对";
    let (_, m_quote) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": quote_prompt, "replyToMessageId": b_reply_msg_id }),
    )
    .await;
    let m_quote_id = m_quote["data"]["messageId"].as_str().unwrap().to_string();
    let a_idx_quote = reqs_a.lock().unwrap().len();
    let (st_q, q_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "messageId": m_quote_id,
            "replyToMessageId": b_reply_msg_id,
            "prompt": quote_prompt
        }),
    )
    .await;
    assert_eq!(st_q, 202);
    assert!(q_resp.get("autonomousFriendCollaboration").is_none());
    assert!(q_resp["finalText"].as_str().unwrap().contains("418"));
    {
        let req = &reqs_a.lock().unwrap()[a_idx_quote].body;
        let q_sys = extract_gemini_system_text(req);
        let q_contents = extract_gemini_contents_text(req);
        assert!(q_sys.contains("[Group Speaker Role Boundary]"));
        assert!(!q_sys.contains("[[BOTARK_FRIEND_DM]]"), "quote-only review must not inject loopback directive");
        assert!(q_contents.contains("[Reply Scope:"));
        assert!(q_contents.contains("418"));
    }

    // ----- 2G-bis: Loopback fallback on quoted reply preserves `[Reply Scope]` (Review Fix #3) -----
    let quote_fb_prompt = "请向未知外部好友核实这条引用消息";
    let (_, m_qfb) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": quote_fb_prompt, "replyToMessageId": b_reply_msg_id }),
    )
    .await;
    let m_qfb_id = m_qfb["data"]["messageId"].as_str().unwrap().to_string();
    let a_idx_qfb = reqs_a.lock().unwrap().len();
    let (st_qfb, qfb_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "messageId": m_qfb_id,
            "replyToMessageId": b_reply_msg_id,
            "prompt": quote_fb_prompt
        }),
    )
    .await;
    assert_eq!(st_qfb, 202);
    assert!(qfb_resp.get("autonomousFriendCollaboration").is_none());
    {
        let a_reqs = reqs_a.lock().unwrap();
        assert_eq!(a_reqs.len(), a_idx_qfb + 2, "must execute pass 1 + fallback synthesis pass");
        let fb_contents = extract_gemini_contents_text(&a_reqs[a_idx_qfb + 1].body);
        assert!(
            fb_contents.contains("[Reply Scope:") && fb_contents.contains("418"),
            "loopback fallback pass MUST preserve [Reply Scope] quoted message: {}",
            fb_contents
        );
        assert!(fb_contents.contains("[好友协作提示]"));
    }

    // ----- 2H: No-@ plain group chat & explicit negation -> ZERO false collab -----
    for (label, text, expect_no_loopback) in [
        (
            "plain_discussion",
            "今天大家讨论一下架构，我觉得 Gemini B 适合做设计评审，Gemini A 适合做后端。",
            false,
        ),
        (
            "negated_collab",
            "请 Gemini A 不要去找好友 B，直接回答我 15×15 等于多少。",
            true,
        ),
    ] {
        let (_, m_neg) = post_json(
            &client,
            &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
            &tok_main,
            json!({ "text": text }),
        )
        .await;
        let mid = m_neg["data"]["messageId"].as_str().unwrap().to_string();
        let idx_before = reqs_a.lock().unwrap().len();
        let (st, resp) = post_json(
            &client,
            &format!("{}/api/hub/v1/connector-runs", base),
            &tok_main,
            json!({
                "providerId": "gemini",
                "accountId": "acct_main",
                "botId": "gemini-a",
                "conversationId": group_id,
                "messageId": mid,
                "prompt": text
            }),
        )
        .await;
        assert_eq!(st, 202, "case {} failed", label);
        assert!(resp.get("autonomousFriendCollaboration").is_none(), "case {} mis-triggered collab", label);
        if expect_no_loopback {
            let sys = extract_gemini_system_text(&reqs_a.lock().unwrap()[idx_before].body);
            assert!(!sys.contains("[[BOTARK_FRIEND_DM]]"), "negated prompt must disable loopback");
        }
    }

    // Verify ZERO new collab runs during 2F/2G/2H and ordinary conversation list NEVER grew!
    let (_, runs_after_neg) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs?conversationId={}", base, group_id),
        &tok_main,
    )
    .await;
    assert_eq!(
        runs_after_neg["runs"].as_array().unwrap().len(),
        collab_count_before_neg,
        "2F/2G/2H must create ZERO background collab runs"
    );

    let (_, convs_after) = get_json(&client, &format!("{}/api/hub/v1/conversations/previews", base), &tok_main).await;
    assert_eq!(
        convs_after["previews"].as_array().unwrap().len(),
        ordinary_count_before,
        "ordinary conversation list must NEVER grow after group background collaborations"
    );
}

// ============================================================================
// 3. Integration Test: Ambiguity, Isolation, Event Dedup/Race, Anti-Loop,
//    Group Member/Observer ACL & Mid-Flight Revocation
// ============================================================================

#[tokio::test]
async fn rhea_709_security_acl_dedup_race_antiloop_and_revocation() {
    let (base, _hub, _dir, _srv) = start_hub().await;
    let client = reqwest::Client::new();
    let tok_main = login(&client, &base, "main", "Main#Pass123").await;
    let tok_obs = login(&client, &base, "observer", "Obs#Pass123").await;
    let tok_p1 = login(&client, &base, "peer1", "Peer1#Pass123").await;
    let tok_p2 = login(&client, &base, "peer2", "Peer2#Pass123").await;
    let tok_iso = login(&client, &base, "isolated", "Iso#Pass123").await;
    let hub_id = "hub-rhea709-test";

    // Put main, peer1, peer2 in a real shared workspace via create + invite + accept (iso stays isolated_account)
    let (st_ws, ws_body) = post_json(
        &client,
        &format!("{}/api/hub/v1/workspaces", base),
        &tok_main,
        json!({ "name": "RHEA-709 Shared Workspace", "activate": true, "accountAlias": "Main" }),
    )
    .await;
    assert_eq!(st_ws, 201, "{ws_body}");
    let ws_id = ws_body["workspace"]["workspaceId"].as_str().unwrap();
    for (tok, alias) in [(&tok_p1, "Peer1"), (&tok_p2, "Peer2")] {
        let (st_inv, inv_body) = post_json(
            &client,
            &format!("{}/api/hub/v1/workspaces/{}/invites", base, ws_id),
            &tok_main,
            json!({ "singleUseCode": true }),
        )
        .await;
        assert_eq!(st_inv, 201, "{inv_body}");
        let (st_acc, acc_body) = post_json(
            &client,
            &format!(
                "{}/api/hub/v1/workspaces/invites/{}/accept",
                base,
                inv_body["invite"]["inviteId"].as_str().unwrap()
            ),
            tok,
            json!({
                "inviteCode": inv_body["inviteCode"].as_str().unwrap(),
                "activate": true,
                "accountAlias": alias
            }),
        )
        .await;
        assert_eq!(st_acc, 200, "{acc_body}");
    }

    let (ep_a, reqs_a, _, _ha) = start_gemini_stub_with_opts(
        |body, _| {
            let txt = extract_gemini_contents_text(body);
            if txt.contains("888") {
                "A 汇总：收到 B 回复 888".to_string()
            } else {
                "A 直接回复".to_string()
            }
        },
        0,
        None,
    )
    .await;
    let (ep_b, reqs_b, delay_b, _hb) = start_gemini_stub_with_opts(
        |_, _| "888".to_string(),
        0,
        None,
    )
    .await;
    let (ep_misc, reqs_misc, _, _hm) = start_gemini_stub_with_opts(|_, _| "MISC_OK".to_string(), 0, None).await;

    let _conn_a = enroll_gemini(&client, &base, &tok_main, "gemini-a", "Gemini A", &ep_a).await;
    let _conn_b = enroll_gemini(&client, &base, &tok_main, "gemini-b", "Gemini B", &ep_b).await;
    let _conn_outsider = enroll_gemini(&client, &base, &tok_main, "gemini-outsider", "Gemini Outsider", &ep_misc).await;
    let _conn_t1 = enroll_gemini(&client, &base, &tok_p1, "twin-1", "TwinBot", &ep_misc).await;
    let _conn_t2 = enroll_gemini(&client, &base, &tok_p2, "twin-2", "TwinBot", &ep_misc).await;
    let _conn_iso = enroll_gemini(&client, &base, &tok_iso, "iso-secret", "IsoSecretBot", &ep_misc).await;

    let route_a = json!({ "hubId": hub_id, "providerId": "gemini", "accountId": "acct_main", "botId": "gemini-a" });
    let route_b = json!({ "hubId": hub_id, "providerId": "gemini", "accountId": "acct_main", "botId": "gemini-b" });
    let route_outsider = json!({ "hubId": hub_id, "providerId": "gemini", "accountId": "acct_main", "botId": "gemini-outsider" });

    let (st_g, g_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations", base),
        &tok_main,
        json!({
            "kind": "group",
            "title": "Security Matrix Group",
            "groupMode": "manual",
            "maxTurns": 12,
            "participants": [
                { "participantId": "usr_main", "kind": "human", "role": "owner", "displayName": "Main Owner" },
                { "participantId": "usr_observer", "kind": "human", "role": "observer", "displayName": "Group Observer" },
                { "participantId": format!("{}::gemini::acct_main::gemini-a", hub_id), "kind": "bot", "role": "bot", "displayName": "Gemini A", "route": route_a },
                { "participantId": format!("{}::gemini::acct_main::gemini-b", hub_id), "kind": "bot", "role": "bot", "displayName": "Gemini B", "route": route_b }
            ]
        }),
    )
    .await;
    assert_eq!(st_g, 201);
    let group_id = g_resp["data"]["conversationId"].as_str().unwrap().to_string();

    // ----- 3A: Duplicate-name ambiguity fail-closed -----
    let a_idx_dup = reqs_a.lock().unwrap().len();
    let (st_dup, dup_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "prompt": "请 Gemini A 去问一下 TwinBot 的意见"
        }),
    )
    .await;
    assert_eq!(st_dup, 202);
    assert!(dup_resp.get("autonomousFriendCollaboration").is_none());
    {
        let contents = extract_gemini_contents_text(&reqs_a.lock().unwrap()[a_idx_dup].body);
        assert!(contents.contains("同名好友歧义"), "expected ambiguity notice in A's prompt: {}", contents);
    }

    // ----- 3B: Isolated account fail-closed & zero existence leak -----
    let a_idx_iso = reqs_a.lock().unwrap().len();
    let (st_iso, iso_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "prompt": "请 Gemini A 去找好友 IsoSecretBot 协作问一下方案"
        }),
    )
    .await;
    assert_eq!(st_iso, 202);
    assert!(iso_resp.get("autonomousFriendCollaboration").is_none());
    {
        let sys = extract_gemini_system_text(&reqs_a.lock().unwrap()[a_idx_iso].body);
        assert!(!sys.contains("IsoSecretBot"), "isolated bot must NEVER appear in system prompt");
    }

    // ----- 3C: Per-pair friend isolation fail-closed -----
    let (st_iso_pair, _) = patch_json(
        &client,
        &format!("{}/api/hub/v1/friends/relationships", base),
        &tok_main,
        json!({
            "callerRoute": route_a,
            "targetRoute": route_b,
            "isolated": true
        }),
    )
    .await;
    assert_eq!(st_iso_pair, 200);
    let b_before_pair_iso = reqs_b.lock().unwrap().len();
    let (st_pi, pi_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "prompt": "请 A 现在去找好友 B 协作，问他 9×9 等于多少"
        }),
    )
    .await;
    assert_eq!(st_pi, 202);
    assert!(pi_resp.get("autonomousFriendCollaboration").is_none());
    assert_eq!(reqs_b.lock().unwrap().len(), b_before_pair_iso);

    // Re-enable pair for remaining tests
    let (st_uniso, _) = patch_json(
        &client,
        &format!("{}/api/hub/v1/friends/relationships", base),
        &tok_main,
        json!({
            "callerRoute": route_a,
            "targetRoute": route_b,
            "isolated": false
        }),
    )
    .await;
    assert_eq!(st_uniso, 200);

    // ----- 3D: Non-member, observer, & non-member group caller bot ACL + zero loopback directory leak -----
    let (st_nonmem, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_iso,
        json!({
            "providerId": "gemini",
            "accountId": "acct_iso",
            "botId": "iso-secret",
            "conversationId": group_id,
            "prompt": "intrusion"
        }),
    )
    .await;
    assert_eq!(st_nonmem, 403);

    let (st_obs_fdm, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_obs,
        json!({
            "sourceConversationId": group_id,
            "callerRoute": route_a,
            "userPrompt": "observer tries collab",
            "explicitTargetRoutes": [route_b]
        }),
    )
    .await;
    assert_eq!(st_obs_fdm, 403);

    // Same-account Bot NOT in this group MUST be rejected with 403 (`caller_active_in_group`)
    let (st_out_caller, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_main,
        json!({
            "sourceConversationId": group_id,
            "callerRoute": route_outsider,
            "userPrompt": "non-group caller bot tries collab",
            "explicitTargetRoutes": [route_b]
        }),
    )
    .await;
    assert_eq!(st_out_caller, 403, "same-account bot not in group must be rejected 403");

    // Observer connector-run MUST NOT inject friend directory loopback instructions into systemInstruction
    let a_idx_obs = reqs_a.lock().unwrap().len();
    let (st_obs_run, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_obs,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "prompt": "observer normal question"
        }),
    )
    .await;
    assert_eq!(st_obs_run, 403);
    {
        let a_reqs = reqs_a.lock().unwrap();
        if a_reqs.len() > a_idx_obs {
            let obs_sys = extract_gemini_system_text(&a_reqs[a_idx_obs].body);
            assert!(
                !obs_sys.contains("[[BOTARK_FRIEND_DM]]")
                    && !obs_sys.contains("[已授权好友协作目录与私信能力]"),
                "observer run must NEVER receive friend directory loopback prompt: {}",
                obs_sys
            );
        }
    }

    // Non-member same-account bot connector-run on group MUST NOT receive friend directory loopback prompt
    let misc_idx_out = reqs_misc.lock().unwrap().len();
    let _ = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-outsider",
            "conversationId": group_id,
            "prompt": "outsider bot plain group question"
        }),
    )
    .await;
    {
        let m_reqs = reqs_misc.lock().unwrap();
        if m_reqs.len() > misc_idx_out {
            let out_sys = extract_gemini_system_text(&m_reqs[misc_idx_out].body);
            assert!(
                !out_sys.contains("[[BOTARK_FRIEND_DM]]")
                    && !out_sys.contains("[已授权好友协作目录与私信能力]"),
                "inactive/non-group caller bot must NEVER receive friend directory loopback prompt: {}",
                out_sys
            );
        }
    }

    // ----- 3E: Real Web sequential replay (same `messageId`, DIFFERENT random `requestId`s) -> EXACTLY 1 collab run -----
    let (_, m_seq) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": "请 A 现在去找好友 B 协作，问他 111×8 等于多少" }),
    )
    .await;
    let m_seq_id = m_seq["data"]["messageId"].as_str().unwrap().to_string();
    let b_before_seq = reqs_b.lock().unwrap().len();

    let (st_s1, s1) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "requestId": "run_seq_web_1",
            "messageId": m_seq_id,
            "prompt": "请 A 现在去找好友 B 协作，问他 111×8 等于多少"
        }),
    )
    .await;
    assert_eq!(st_s1, 202);
    let run_id_s1 = s1["autonomousFriendCollaboration"]["collabRunId"]
        .as_str()
        .unwrap()
        .to_string();

    let (st_s2, s2) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "requestId": "run_seq_web_2",
            "messageId": m_seq_id,
            "prompt": "请 A 现在去找好友 B 协作，问他 111×8 等于多少"
        }),
    )
    .await;
    assert_eq!(st_s2, 202);
    assert_eq!(s2["autonomousFriendCollaboration"]["collabRunId"], run_id_s1);
    assert_eq!(s2["autonomousFriendCollaboration"]["deduplicated"], true);
    assert_eq!(
        reqs_b.lock().unwrap().len(),
        b_before_seq + 1,
        "replaying same sourceMessageId with different random requestId must invoke B upstream AT MOST ONCE"
    );
    let (_, runs_seq) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs?conversationId={}", base, group_id),
        &tok_main,
    )
    .await;
    let seq_runs_count = runs_seq["runs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["sourceMessageId"] == m_seq_id)
        .count();
    assert_eq!(seq_runs_count, 1, "same sourceMessageId must have exactly 1 FriendCollabRun");

    // Explicit `idempotencyKey` still overrides `event_msg:<messageId>` for intentional explicit retry,
    // and replaying that same explicit `idempotencyKey` with a different `requestId` deduplicates cleanly.
    let (st_s3, s3) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "requestId": "run_seq_explicit_1",
            "idempotencyKey": "explicit_idem_retry_709",
            "messageId": m_seq_id,
            "prompt": "请 A 现在去找好友 B 协作，问他 111×8 等于多少"
        }),
    )
    .await;
    assert_eq!(st_s3, 202);
    let run_id_s3 = s3["autonomousFriendCollaboration"]["collabRunId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(run_id_s3, run_id_s1);
    let (st_s4, s4) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "requestId": "run_seq_explicit_2",
            "idempotencyKey": "explicit_idem_retry_709",
            "messageId": m_seq_id,
            "prompt": "请 A 现在去找好友 B 协作，问他 111×8 等于多少"
        }),
    )
    .await;
    assert_eq!(st_s4, 202);
    assert_eq!(s4["autonomousFriendCollaboration"]["collabRunId"], run_id_s3);
    assert_eq!(s4["autonomousFriendCollaboration"]["deduplicated"], true);
    assert_eq!(reqs_b.lock().unwrap().len(), b_before_seq + 2);

    // ----- 3F: Real Web concurrent race (same `messageId`, DIFFERENT random `requestId`s) -> EXACTLY 1 collab run -----
    *delay_b.lock().unwrap() = 150;
    let (_, m_race) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": "请 A 现在去找好友 B 协作，问他 222×4 等于多少" }),
    )
    .await;
    let m_race_id = m_race["data"]["messageId"].as_str().unwrap().to_string();
    let b_before_race = reqs_b.lock().unwrap().len();
    let race_body_1 = json!({
        "providerId": "gemini",
        "accountId": "acct_main",
        "botId": "gemini-a",
        "conversationId": group_id,
        "requestId": "run_race_web_1",
        "messageId": m_race_id,
        "prompt": "请 A 现在去找好友 B 协作，问他 222×4 等于多少"
    });
    let race_body_2 = json!({
        "providerId": "gemini",
        "accountId": "acct_main",
        "botId": "gemini-a",
        "conversationId": group_id,
        "requestId": "run_race_web_2",
        "messageId": m_race_id,
        "prompt": "请 A 现在去找好友 B 协作，问他 222×4 等于多少"
    });
    let race_url = format!("{}/api/hub/v1/connector-runs", base);
    let ((st_r1, r1), (st_r2, r2)) = tokio::join!(
        post_json(&client, &race_url, &tok_main, race_body_1),
        post_json(&client, &race_url, &tok_main, race_body_2)
    );
    *delay_b.lock().unwrap() = 0;
    assert_eq!(st_r1, 202);
    assert_eq!(st_r2, 202);
    assert_eq!(
        r1["autonomousFriendCollaboration"]["collabRunId"],
        r2["autonomousFriendCollaboration"]["collabRunId"],
        "concurrent race on same sourceMessageId with different requestIds must share a single collabRunId"
    );
    assert_eq!(
        reqs_b.lock().unwrap().len(),
        b_before_race + 1,
        "concurrent race must hit B upstream AT MOST ONCE"
    );
    let (_, runs_race) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs?conversationId={}", base, group_id),
        &tok_main,
    )
    .await;
    let race_runs_count = runs_race["runs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["sourceMessageId"] == m_race_id)
        .count();
    assert_eq!(race_runs_count, 1, "concurrent race on same sourceMessageId must have exactly 1 FriendCollabRun");

    // ----- 3G: A -> B -> A cycle anti-loop guard -----
    let shared_corr = format!("corr_rhea709_cycle_{}", random_hex(4));
    let (_, m_c1) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": "请 A 现在去找好友 B 协作，问他环路测试第一跳" }),
    )
    .await;
    let m_c1_id = m_c1["data"]["messageId"].as_str().unwrap().to_string();
    let (st_c1, _) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-a",
            "conversationId": group_id,
            "messageId": m_c1_id,
            "correlationId": shared_corr,
            "prompt": "请 A 现在去找好友 B 协作，问他环路测试第一跳"
        }),
    )
    .await;
    assert_eq!(st_c1, 202);

    let (_, m_c2) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": "请 B 现在去找好友 A 协作，问他环路测试第二跳" }),
    )
    .await;
    let m_c2_id = m_c2["data"]["messageId"].as_str().unwrap().to_string();
    let (st_c2, c2_err) = post_json(
        &client,
        &format!("{}/api/hub/v1/connector-runs", base),
        &tok_main,
        json!({
            "providerId": "gemini",
            "accountId": "acct_main",
            "botId": "gemini-b",
            "conversationId": group_id,
            "messageId": m_c2_id,
            "correlationId": shared_corr,
            "prompt": "请 B 现在去找好友 A 协作，问他环路测试第二跳"
        }),
    )
    .await;
    assert_eq!(st_c2, 403, "B->A cycle must be blocked: {}", c2_err);
    assert_eq!(c2_err["code"], "DELEGATION_GUARD_BLOCKED");

    // ----- 3H: Mid-flight revocation fail-closed -----
    let entered = Arc::new(Semaphore::new(0));
    let release = Arc::new(Semaphore::new(0));
    let (ep_rev, _, _, _hr) = start_gemini_stub_with_opts(
        |_, _| "LATE_REVOKED_REPLY_MUST_NOT_COMMIT".to_string(),
        0,
        Some((entered.clone(), release.clone())),
    )
    .await;
    let conn_rev = enroll_gemini(&client, &base, &tok_main, "gemini-rev", "Gemini Rev", &ep_rev).await;

    let (_, m_rv) = post_json(
        &client,
        &format!("{}/api/hub/v1/conversations/{}/messages", base, group_id),
        &tok_main,
        json!({ "text": "请 A 现在去找好友 Gemini Rev 协作，问他撤权测试" }),
    )
    .await;
    let m_rv_id = m_rv["data"]["messageId"].as_str().unwrap().to_string();

    let (st_async, async_resp) = post_json(
        &client,
        &format!("{}/api/hub/v1/friends/autonomous-dm", base),
        &tok_main,
        json!({
            "sourceConversationId": group_id,
            "sourceMessageId": m_rv_id,
            "callerRoute": route_a,
            "userPrompt": "请 A 现在去找好友 Gemini Rev 协作，问他撤权测试",
            "asyncMode": true
        }),
    )
    .await;
    assert_eq!(st_async, 201, "expected async group natural-language collab start: {}", async_resp);
    let rev_run_id = async_resp["collabRunId"].as_str().unwrap().to_string();

    // Wait until Gemini Rev is actively in flight
    let _p = tokio::time::timeout(Duration::from_secs(3), entered.acquire())
        .await
        .expect("revocation target should enter upstream barrier")
        .unwrap();
    _p.forget();

    // Revoke target connector mid-flight!
    let (st_del, _) = delete_json(
        &client,
        &format!("{}/api/hub/v1/connectors/{}", base, conn_rev),
        &tok_main,
    )
    .await;
    assert_eq!(st_del, 200);
    release.add_permits(1);

    // Poll briefly until run reaches revoked_cancelled and ActiveRuns == 0
    let mut final_state = String::new();
    let mut final_reply = Value::Null;
    for _ in 0..30 {
        let (_, rlist) = get_json(
            &client,
            &format!("{}/api/hub/v1/collab/runs?conversationId={}", base, group_id),
            &tok_main,
        )
        .await;
        if let Some(r) = rlist["runs"]
            .as_array()
            .and_then(|arr| arr.iter().find(|x| x["runId"] == rev_run_id))
        {
            final_state = r["state"].as_str().unwrap_or("").to_string();
            final_reply = r["replySummary"].clone();
            if final_state == "revoked_cancelled" {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(final_state, "revoked_cancelled");
    assert!(final_reply.is_null(), "revoked run must never commit late reply: {}", final_reply);

    let (_, active_end) = get_json(
        &client,
        &format!("{}/api/hub/v1/collab/runs?activeOnly=true", base),
        &tok_main,
    )
    .await;
    assert_eq!(active_end["activeCount"], 0);
}
