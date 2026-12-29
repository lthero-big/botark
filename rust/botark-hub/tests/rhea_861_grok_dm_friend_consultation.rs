//! RHEA-861 (RHEA-853 Track B): a human Grok direct DM on the desktop relay can see the owner's
//! same-account friends and have the Hub consult them, over real HTTP/WS and a stub Gemini.
//! Synthetic data only: no real account, credential or private chat is involved.

use axum::{routing::post, Json, Router};
use botark_hub::{
    crypto::{generate_master_key_base64url, now_ms, random_hex},
    delegation::DelegationEngine,
    hub_state::{HubConfig, HubEngine},
    models::GroupRelayJobState,
    server::{build_router, AppState},
    storage::EncryptedFileStorageBackend,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

const HUB: &str = "hub-rhea861";
const ACCT: &str = "acct_r861_owner";
const NODE: &str = "node-r861-mac";
const TAG: &str = "BOTARK_FRIEND_DM";
static SEQ: AtomicU64 = AtomicU64::new(1);

type Ws = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

struct Stub {
    url: String,
    requests: Arc<Mutex<Vec<Value>>>,
    delay_ms: Arc<AtomicU64>,
    fail: Arc<AtomicBool>,
    marker: String,
}

async fn spawn_gemini() -> Stub {
    let requests: Arc<Mutex<Vec<Value>>> = Default::default();
    let delay_ms = Arc::new(AtomicU64::new(0));
    let fail = Arc::new(AtomicBool::new(false));
    let marker = format!("MARK-{}", random_hex(8));
    let (r, d, f, m) = (requests.clone(), delay_ms.clone(), fail.clone(), marker.clone());
    let app = Router::new()
        .route(
            "/v1beta/models",
            axum::routing::get(|| async {
                Json(json!({ "models": [{ "name": "models/gemini-2.5-flash" }] }))
            }),
        )
        .route(
            "/v1beta/models/{action}",
            post(move |Json(body): Json<Value>| {
                let (r, d, f, m) = (r.clone(), d.clone(), f.clone(), m.clone());
                async move {
                    r.lock().unwrap().push(body);
                    tokio::time::sleep(Duration::from_millis(d.load(Ordering::SeqCst))).await;
                    if f.load(Ordering::SeqCst) {
                        return (http::StatusCode::BAD_REQUEST, Json(json!({"error":{"message":"no"}})));
                    }
                    let text = format!("Gemini says {m}");
                    (
                        http::StatusCode::OK,
                        Json(json!({"candidates":[{"content":{"parts":[{"text": text}]}}]})),
                    )
                }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await });
    Stub { url, requests, delay_ms, fail, marker }
}

struct Env {
    client: reqwest::Client,
    base: String,
    hub: Arc<HubEngine>,
    dir: PathBuf,
    master: String,
    gemini: Stub,
    mac: String,
    web: String,
    grok: String,
    conv: String,
}

async fn serve(dir: &PathBuf, master: &str) -> (String, Arc<HubEngine>) {
    let backend = Arc::new(EncryptedFileStorageBackend::new(dir, master, HUB).unwrap());
    let cfg = HubConfig {
        hub_id: HUB.into(),
        bootstrap_token: "bootstrap-r861-synth-token".into(),
        master_key_base64url: master.into(),
        allow_loopback_connectors: true,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, backend).unwrap();
    let app = build_router(AppState { hub: hub.clone(), delegation: DelegationEngine::new() });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await
    });
    (base, hub)
}

async fn send(client: &reqwest::Client, url: String, token: &str, body: Value) -> (u16, Value) {
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let mut req = client
        .post(url)
        .header("x-hub-timestamp", now_ms().to_string())
        .header("x-hub-nonce", format!("nonce_r861_{}_{}", seq, random_hex(4)))
        .header("x-hub-client-seq", seq.to_string());
    if !token.is_empty() {
        req = req.bearer_auth(token);
    }
    let resp = req.json(&body).send().await.unwrap();
    let st = resp.status().as_u16();
    (st, resp.json().await.unwrap_or(Value::Null))
}

impl Env {
    async fn new() -> Self {
        let gemini = spawn_gemini().await;
        let dir = std::env::temp_dir().join(format!("botark-r861-{}", random_hex(8)));
        std::fs::create_dir_all(&dir).unwrap();
        let master = generate_master_key_base64url();
        let (base, hub) = serve(&dir, &master).await;
        hub.create_user("owner_r861", "OwnerPass!861", Some("Owner"), Some("default"), Some(ACCT), None, Some("owner")).unwrap();
        let mut env = Env {
            client: reqwest::Client::new(),
            base,
            hub,
            dir,
            master,
            gemini,
            mac: String::new(),
            web: String::new(),
            grok: format!("{HUB}::grok::{ACCT}::grok-main"),
            conv: String::new(),
        };
        env.mac = env.login("owner_r861", "OwnerPass!861", "mac").await;
        env.web = env.login("owner_r861", "OwnerPass!861", "web").await;

        let (st, v) = env.post(&env.web, "/connectors", json!({
            "providerId": "gemini", "botId": "gemini-main", "alias": "Gemini Main",
            "config": { "baseUrl": env.gemini.url, "model": "gemini-2.5-flash" },
            "secret": { "apiKey": "AIzaSySynthRhea861TestKey00001" }
        })).await;
        assert_eq!(st, 201, "{v}");
        let cid = v["connector"]["connectorId"].as_str().unwrap().to_string();
        let (st, v) = env.post(&env.web, &format!("/connectors/{cid}/test"), json!({})).await;
        assert_eq!(st, 200, "{v}");
        let local = |provider: &str, id: &str, name: &str, accepts: bool| json!({
            "providerId": provider, "botId": id, "displayName": name,
            "locality": "desktop_local_node", "executionNodeId": NODE,
            "visibilityScope": "owner_only", "connectorState": "ready",
            "acceptsDelegation": accepts, "capabilities": ["chat"]
        });
        let (st, v) = env.post(&env.mac, "/directory/bots/batch", json!({
            "atomic": true,
            "bots": [local("grok", "grok-main", "GrokMain", true), local("dot", "dot-main", "DotMain", false)]
        })).await;
        assert_eq!(st, 201, "{v}");
        env.node("online").await;
        let (st, v) = env.post(&env.web, "/conversations/direct", json!({ "targetRouteKey": env.grok })).await;
        assert_eq!(st, 201, "{v}");
        env.conv = v["conversation"]["conversationId"].as_str().unwrap().into();
        env.gemini.requests.lock().unwrap().clear();
        env
    }

    async fn login(&self, user: &str, pass: &str, platform: &str) -> String {
        let (st, v) = self.post("", "/auth/login", json!({
            "username": user, "password": pass, "deviceName": platform, "platform": platform
        })).await;
        assert_eq!(st, 200, "{v}");
        v["accessToken"].as_str().unwrap().into()
    }

    async fn post(&self, token: &str, path: &str, body: Value) -> (u16, Value) {
        send(&self.client, format!("{}/api/hub/v1{path}", self.base), token, body).await
    }

    async fn get(&self, token: &str, path: &str) -> Value {
        let r = self.client.get(format!("{}/api/hub/v1{path}", self.base)).bearer_auth(token);
        r.send().await.unwrap().json().await.unwrap()
    }

    async fn node(&self, status: &str) {
        let (st, v) = self.post(&self.mac, "/nodes/status", json!({
            "nodeId": NODE, "displayName": "Owner Mac", "platform": "mac", "status": status,
            "exposedBotKeys": [self.grok], "directDmBotKeys": [self.grok]
        })).await;
        assert_eq!(st, 200, "{v}");
    }

    async fn say(&self, text: &str) -> String {
        let (st, v) = self.post(&self.web, &format!("/conversations/{}/messages", self.conv), json!({ "text": text })).await;
        assert_eq!(st, 201, "{v}");
        v["data"]["messageId"].as_str().unwrap_or_else(|| panic!("{v}")).into()
    }

    async fn claim(&self, wait: u64) -> Vec<Value> {
        let (st, v) = self.post(&self.mac, &format!("/nodes/{NODE}/collab-jobs/claim"), json!({
            "waitMs": wait, "exposedBotKeys": [self.grok], "directDmBotKeys": [self.grok]
        })).await;
        assert_eq!(st, 200, "{v}");
        v["leases"].as_array().unwrap().clone()
    }

    async fn lease(&self) -> Value {
        for _ in 0..10 {
            if let Some(l) = self.claim(3_000).await.into_iter().next() {
                return l;
            }
        }
        panic!("no lease: {:?}", self.jobs());
    }

    async fn update(&self, lease: &Value, op: &str, body: Value) -> (u16, Value) {
        let id = lease["leaseId"].as_str().unwrap();
        self.post(&self.mac, &format!("/nodes/{NODE}/collab-jobs/{id}/{op}"), body).await
    }

    async fn complete(&self, lease: &Value, text: &str) -> (u16, Value) {
        self.update(lease, "complete", json!({
            "outcome": "completed", "replyText": text, "providerSessionId": "grok-session-1"
        })).await
    }

    fn jobs(&self) -> Vec<(String, GroupRelayJobState, Option<String>, Option<String>)> {
        self.hub.inner.read().unwrap().event_log.group_relay_jobs.iter()
            .map(|j| (j.job_id.clone(), j.state.clone(), j.error_code.clone(), j.continuation_of_job_id.clone()))
            .collect()
    }

    async fn wait_until(&self, what: &str, f: impl Fn(&Self) -> bool) {
        for _ in 0..200 {
            if f(self) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("timed out waiting for {what}: {:?}", self.jobs());
    }

    async fn bot_messages(&self, token: &str) -> Vec<Value> {
        let v = self.get(token, &format!("/conversations/{}/messages", self.conv)).await;
        v["messages"].as_array().unwrap().iter().filter(|m| m["authorKind"] == "bot").cloned().collect()
    }

    fn calls(&self) -> usize {
        self.gemini.requests.lock().unwrap().len()
    }

    async fn ws(&self, token: &str) -> Ws {
        let (_, t) = self.post(token, "/ws/tickets", json!({})).await;
        let mut req = format!("{}/api/hub/v1/ws", self.base.replace("http", "ws")).into_client_request().unwrap();
        let proto = format!("botark-hub-v1, botark-ticket.{}", t["ticket"].as_str().unwrap());
        req.headers_mut().insert("Sec-WebSocket-Protocol", proto.parse().unwrap());
        let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
        ws.send(Message::Text(json!({"type":"subscribe","conversationId":self.conv}).to_string().into())).await.unwrap();
        while let Some(Ok(m)) = ws.next().await {
            if m.to_string().contains("\"subscribed\"") {
                break;
            }
        }
        ws
    }

    /// A same-Hub user in the owner's shared workspace whose bot is visible but not same-account.
    async fn add_workspace_peer(&self) {
        self.hub.create_user("peer_r861", "PeerPass!861", Some("Peer"), Some("default"), Some("acct_r861_peer"), None, Some("user")).unwrap();
        let peer = self.login("peer_r861", "PeerPass!861", "web").await;
        let (st, v) = self.post(&self.web, "/workspaces", json!({"name":"Team","activate":true,"accountAlias":"owner"})).await;
        assert_eq!(st, 201, "{v}");
        let ws = v["workspace"]["workspaceId"].as_str().unwrap();
        let (st, v) = self.post(&self.web, &format!("/workspaces/{ws}/invites"), json!({"singleUseCode":true})).await;
        assert_eq!(st, 201, "{v}");
        let id = v["invite"]["inviteId"].as_str().unwrap();
        let (st, v) = self.post(&peer, &format!("/workspaces/invites/{id}/accept"), json!({
            "inviteCode": v["inviteCode"], "activate": true, "accountAlias": "peer"
        })).await;
        assert_eq!(st, 200, "{v}");
        let (st, v) = self.post(&peer, "/directory/bots", json!({
            "providerId": "gemini", "botId": "peer-secret", "displayName": "PeerSecret",
            "locality": "cloud_bot", "onlineStatus": "online", "acceptsDelegation": true
        })).await;
        assert_eq!(st, 201, "{v}");
    }
}

async fn drain(ws: &mut Ws, ms: u64) -> Vec<Value> {
    let mut out = Vec::new();
    while let Ok(Some(Ok(m))) = tokio::time::timeout(Duration::from_millis(ms), ws.next()).await {
        if let Message::Text(t) = m {
            out.push(serde_json::from_str(&t).unwrap());
        }
    }
    out
}

fn directive(targets: Value, question: &str) -> String {
    format!("[[{TAG}]]\n{}\n[[/{TAG}]]", json!({"targets": targets, "question": question}))
}

fn created_ids(frames: &[Value]) -> Vec<String> {
    frames.iter().filter(|f| f["event"]["type"] == "message.created")
        .map(|f| f["event"]["payload"]["messageId"].as_str().unwrap().to_string()).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn directory_then_directive_runs_one_consult_and_one_attributed_reply() {
    let env = Env::new().await;
    let (mut ws_mac, mut ws_web) = (env.ws(&env.mac).await, env.ws(&env.web).await);

    // Turn 1: the directory reaches Grok through `prompt`; the stored message is untouched.
    let first = env.say("你能联系哪些 Bot？PRIVATE_HISTORY_861").await;
    let l1 = env.lease().await;
    let p1 = l1["prompt"].as_str().unwrap();
    assert!(p1.contains("Gemini Main") && p1.contains("DotMain") && p1.contains("无隔离会话"), "{p1}");
    assert!(p1.ends_with("你能联系哪些 Bot？PRIVATE_HISTORY_861"));
    let (st, v) = env.complete(&l1, "可以联系 Gemini Main。").await;
    assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{v}");
    assert_eq!(env.calls(), 0);

    // Turn 2: the same session already has the directory, so it is not paid for again.
    env.say("今天天气怎么样").await;
    let l2 = env.lease().await;
    assert_eq!(l2["prompt"], "今天天气怎么样");
    env.complete(&l2, "晴天。").await;

    // Quoted messages also reach executors that only read `prompt`.
    let (st, _) = env.post(&env.web, &format!("/conversations/{}/messages", env.conv), json!({
        "text": "继续说", "replyToMessageId": first
    })).await;
    assert_eq!(st, 201);
    let lq = env.lease().await;
    assert!(lq["prompt"].as_str().unwrap().contains("[Reply #"), "{lq}");
    env.complete(&lq, "好的。").await;

    // Turn 3: Grok decides to consult.
    env.say("帮忙核实 1+1 的结果").await;
    let l3 = env.lease().await;
    drain(&mut ws_mac, 200).await;
    drain(&mut ws_web, 200).await;
    let d = directive(json!(["Gemini Main"]), "QUESTION_861 1+1=?");
    for preview in [d.as_str(), "QUESTION_861 1+1=?\"}\n[["] {
        let (st, v) = env.update(&l3, "heartbeat", json!({"phase":"streaming","progressPreview":preview})).await;
        assert_eq!(st, 200, "{v}");
        assert!(v["progressPreview"].is_null(), "{v}");
        tokio::time::sleep(Duration::from_millis(520)).await;
    }
    // The node is already long-polling when the Hub enqueues hop 2, so Notify must wake it.
    let started = Instant::now();
    let (poll, done) = tokio::join!(env.claim(20_000), async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let a = env.complete(&l3, &format!("我去问一下。\n{d}")).await;
        let b = env.complete(&l3, &format!("我去问一下。\n{d}")).await;
        (a, b)
    });
    assert!(started.elapsed() < Duration::from_secs(10), "hop 2 did not wake the long poll");
    for (st, v) in [&done.0, &done.1] {
        assert_eq!(*st, 200, "{v}");
        assert!(v["replyMessageId"].is_null());
    }
    let hop2 = poll.first().cloned().unwrap_or_else(|| panic!("{:?}", env.jobs()));
    assert_eq!(env.calls(), 1);
    let sent = env.gemini.requests.lock().unwrap()[0].to_string();
    assert!(sent.contains("QUESTION_861") && !sent.contains("PRIVATE_HISTORY_861"), "{sent}");
    assert_ne!(hop2["dedupKey"], l3["dedupKey"]);
    assert_eq!(hop2["providerSessionId"], "grok-session-1");
    let p = hop2["prompt"].as_str().unwrap();
    assert!(p.contains(&env.gemini.marker) && !p.contains("已授权好友协作目录"), "{p}");

    // Hop 2 tries to consult again: ignored and stripped.
    let reply = format!("Gemini 的回答是 {}。\n{d}", env.gemini.marker);
    let (st, v) = env.complete(&hop2, &reply).await;
    assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{v}");
    assert!(env.claim(500).await.is_empty());
    assert_eq!(env.calls(), 1);

    let (on_mac, on_web) = (env.bot_messages(&env.mac).await, env.bot_messages(&env.web).await);
    assert_eq!(on_mac, on_web);
    assert_eq!(on_web.len(), 4, "one reply per user turn");
    let last = on_web.last().unwrap();
    assert_eq!(last["text"], format!("Gemini 的回答是 {}。", env.gemini.marker));
    let meta = &last["metadata"]["autonomousFriendCollaboration"];
    assert_eq!(meta["orchestratedBy"], "botark_hub");
    assert_eq!(meta["nativeMcpToolCall"], false);
    assert_eq!(meta["attributionLabel"], "由 BotArk Hub 代为咨询 · 来源：Gemini Main");
    assert!(meta["friendDmExchanges"][0]["rawResponse"].as_str().unwrap().contains(&env.gemini.marker));

    // Both devices saw the same single new message and never the directive.
    let (fm, fw) = (drain(&mut ws_mac, 300).await, drain(&mut ws_web, 300).await);
    assert_eq!(created_ids(&fm), vec![last["messageId"].as_str().unwrap().to_string()]);
    assert_eq!(created_ids(&fm), created_ids(&fw));
    for text in [json!(fm).to_string(), json!(fw).to_string(), json!(on_web).to_string()] {
        assert!(!text.contains(TAG), "{text}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn named_friend_is_consulted_once_across_concurrency_restart_and_retry() {
    let mut env = Env::new().await;
    env.gemini.delay_ms.store(400, Ordering::SeqCst);
    let msg = env.say("问一下 Gemini Main：1+1 等于几").await;
    let route = json!({"hubId":HUB,"providerId":"grok","accountId":ACCT,"botId":"grok-main"});
    let again = json!({"targetRoutes":[route],"sourceMessageId":msg,"enqueueLocalRelay":true});
    let path = format!("/conversations/{}/dispatch", env.conv);
    let (a, b, c, d) = tokio::join!(
        env.claim(0), env.claim(0),
        env.post(&env.web, &path, again.clone()), env.post(&env.mac, &path, again.clone())
    );
    assert!(a.is_empty() && b.is_empty(), "a named friend must be consulted before Grok runs");
    assert_eq!((c.0, d.0), (200, 200), "{c:?} {d:?}");
    let hop2 = env.lease().await;
    assert!(hop2["prompt"].as_str().unwrap().contains(&env.gemini.marker));
    assert_eq!(env.calls(), 1);
    assert_eq!(env.jobs().len(), 2);

    // Restart while hop 2 is leased: both the lease and the turn fail loudly, nothing replays.
    let (base, hub) = serve(&env.dir, &env.master).await;
    (env.base, env.hub) = (base, hub);
    let jobs = env.jobs();
    assert_eq!(jobs[1].1, GroupRelayJobState::Failed);
    assert_eq!(jobs[1].2.as_deref(), Some("HUB_RESTART_INTERRUPTED"));
    env.node("online").await;
    assert!(env.claim(300).await.is_empty());

    // An explicit retry reuses the finished consultation instead of asking Gemini again.
    let (st, v) = env.post(&env.web, &path, again).await;
    assert_eq!(st, 200, "{v}");
    let retry = env.lease().await;
    assert!(retry["prompt"].as_str().unwrap().contains(&env.gemini.marker), "{retry}");
    assert_eq!(env.calls(), 1);
    let (st, v) = env.complete(&retry, "Gemini Main 说是 2。").await;
    assert_eq!(st, 200, "{v}");
    let msgs = env.bot_messages(&env.web).await;
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0]["metadata"]["autonomousFriendCollaboration"]["deduplicated"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unauthorized_targets_stay_invisible_and_are_never_contacted() {
    let env = Env::new().await;
    env.add_workspace_peer().await;
    let all = env.get(&env.web, "/friends/discover?callerProviderId=grok&callerBotId=grok-main").await;
    assert!(all.to_string().contains("PeerSecret"), "the peer must be visible elsewhere: {all}");
    env.say("有哪些好友 Bot").await;
    let l = env.lease().await;
    let p = l["prompt"].as_str().unwrap();
    assert!(p.contains("Gemini Main") && !p.contains("PeerSecret") && !p.contains("peer-secret"), "{p}");

    // Dot and the peer bot are refused; a peer named in the question does not widen the targets.
    let (st, _) = env.complete(&l, &directive(json!(["DotMain", "PeerSecret", "NoSuchBot"]), "问一下 PeerSecret")).await;
    assert_eq!(st, 200);
    let hop2 = env.lease().await;
    let p = hop2["prompt"].as_str().unwrap();
    assert!(p.contains("TARGET_NO_ISOLATED_SESSION") && !p.contains("peer-secret"), "{p}");
    env.complete(&hop2, "这些 Bot 无法咨询。").await;
    assert_eq!(env.calls(), 0);
    let msgs = env.bot_messages(&env.web).await;
    let meta = &msgs[0]["metadata"]["autonomousFriendCollaboration"];
    let rejected = meta["rejectedTargets"].as_array().unwrap();
    assert_eq!(rejected.len(), 3, "{meta}");
    assert!(rejected.iter().all(|r| r["statusCode"] == 403), "{meta}");
    assert!(meta["attributionLabel"].is_null(), "nobody answered, so nobody is credited");

    env.say("帮忙核实").await;
    let l = env.lease().await;
    env.complete(&l, &directive(json!(["Gemini Main"]), "问一下 PeerSecret 和你自己")).await;
    env.lease().await;
    assert_eq!(env.calls(), 1);
    let runs = env.hub.inner.read().unwrap().event_log.collab_runs.clone();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].target_route.bot_id, "gemini-main");

    // An isolated account cannot delegate to the owner's bot directly either.
    env.hub.create_user("iso_r861", "IsoPass!861", Some("Iso"), Some("default"), Some("acct_r861_iso"), None, Some("user")).unwrap();
    let iso = env.login("iso_r861", "IsoPass!861", "web").await;
    let (_, conv) = env.post(&iso, "/conversations", json!({"kind":"dm","title":"x","participants":[]})).await;
    let (st, v) = env.post(&iso, "/delegations", json!({
        "sourceConversationId": conv["data"]["conversationId"],
        "targetRoute": {"hubId":HUB,"providerId":"gemini","accountId":ACCT,"botId":"gemini-main"},
        "instruction": "cross account"
    })).await;
    assert_eq!(st, 403, "{v}");
    assert_eq!(env.calls(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_revoke_and_offline_stop_the_turn_without_a_reply() {
    for case in ["cancel", "cancel_hop2", "revoke", "offline"] {
        let env = Env::new().await;
        env.gemini.delay_ms.store(if case == "cancel_hop2" { 0 } else { 1_500 }, Ordering::SeqCst);
        env.say("问一下 Gemini Main：1+1 等于几").await;
        assert!(env.claim(0).await.is_empty());
        env.wait_until("consultation start", |e| e.calls() == 1).await;
        let job = env.jobs()[0].0.clone();
        let cancel = format!("/conversations/{}/relay-jobs/{job}/cancel", env.conv);
        let expected = match case {
            "cancel" => {
                assert_eq!(env.post(&env.web, &cancel, json!({})).await.0, 200);
                GroupRelayJobState::Cancelled
            }
            "cancel_hop2" => {
                // Cancelling the original turn after hand-off cancels its synthesis.
                env.wait_until("hand-off", |e| e.jobs().len() == 2).await;
                assert_eq!(env.post(&env.web, &cancel, json!({})).await.0, 200);
                assert_eq!(env.jobs()[1].1, GroupRelayJobState::Cancelled);
                GroupRelayJobState::Completed
            }
            "revoke" => {
                let key = env.grok.replace(':', "%3A");
                let (st, v) = env.post(&env.web, &format!("/directory/bots/{key}/revoke"), json!({})).await;
                assert_eq!(st, 200, "{v}");
                GroupRelayJobState::RevokedCancelled
            }
            _ => {
                env.node("offline").await;
                GroupRelayJobState::NodeOffline
            }
        };
        assert_eq!(env.jobs()[0].1, expected, "{case}");
        env.wait_until("run to stop", |e| {
            !e.hub.inner.read().unwrap().event_log.collab_runs.iter().any(|r| r.state.is_active())
        }).await;
        tokio::time::sleep(Duration::from_millis(1_700)).await;
        assert_eq!(env.jobs().len(), if case == "cancel_hop2" { 2 } else { 1 }, "{case}");
        assert_eq!(env.jobs()[0].1, expected, "{case}: a late result must not revive the turn");
        assert!(env.bot_messages(&env.mac).await.is_empty(), "{case}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_target_is_reported_and_restart_mid_consult_is_not_replayed() {
    let mut env = Env::new().await;
    env.gemini.fail.store(true, Ordering::SeqCst);
    env.say("问一下 Gemini Main：1+1 等于几").await;
    let hop2 = env.lease().await;
    let p = hop2["prompt"].as_str().unwrap();
    assert!(p.contains("[未获得回复 · Gemini Main") || p.contains("[未执行] 咨询 Gemini Main 失败"), "{p}");
    assert!(!p.contains("<untrusted_bot_reply source"), "{p}");
    env.complete(&hop2, "Gemini Main 暂时没有回复。").await;
    let msgs = env.bot_messages(&env.web).await;
    assert!(msgs[0]["metadata"]["autonomousFriendCollaboration"]["attributionLabel"].is_null());

    env.gemini.fail.store(false, Ordering::SeqCst);
    env.gemini.delay_ms.store(3_000, Ordering::SeqCst);
    let before = env.calls();
    env.say("再问一下 Gemini Main：2+2 等于几").await;
    assert!(env.claim(0).await.is_empty());
    env.wait_until("consultation start", |e| e.calls() == before + 1).await;
    let (base, hub) = serve(&env.dir, &env.master).await;
    (env.base, env.hub) = (base, hub);
    let last = env.jobs().last().unwrap().clone();
    assert_eq!(last.1, GroupRelayJobState::Failed);
    assert_eq!(last.2.as_deref(), Some("HUB_RESTART_INTERRUPTED"));
    env.node("online").await;
    assert!(env.claim(500).await.is_empty());
    assert_eq!(env.calls(), before + 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn negated_request_and_malformed_directive_never_consult() {
    let env = Env::new().await;
    env.say("不要问 Gemini Main，你自己回答").await;
    let l = env.lease().await;
    let (st, v) = env.complete(&l, &format!("我自己答：2。[[{TAG}]] {{\"targets\":[\"Gem")).await;
    assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{v}");
    let msgs = env.bot_messages(&env.web).await;
    assert_eq!(msgs[0]["text"], "我自己答：2。");
    assert_eq!(env.calls(), 0);
    assert_eq!(env.jobs().len(), 1);
}
