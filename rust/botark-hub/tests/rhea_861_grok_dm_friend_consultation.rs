//! RHEA-861 (RHEA-853 Track B): a human Grok direct DM on the desktop relay can see the owner's
//! same-account friends and have the Hub consult them, over real HTTP/WS and a stub Gemini.
//! Synthetic data only: no real account, credential or private chat is involved.

use axum::{routing::post, Json, Router};
use botark_hub::{
    crypto::{generate_master_key_base64url, now_ms, random_hex},
    delegation::DelegationEngine,
    hub_state::{HubConfig, HubEngine},
    models::{
        ContentSlotsSnapshot, EventLogSnapshot, FriendCollabRunState, GroupRelayJobState,
        SecurityStateSnapshot, UserAuthStateSnapshot, VaultSnapshotFile,
    },
    server::{build_router, AppState},
    storage::{EncryptedFileStorageBackend, StorageBackend},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU16, AtomicU64, AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

const HUB: &str = "hub-rhea861";
const ACCT: &str = "acct_r861_owner";
const NODE: &str = "node-r861-mac";
const CONSULT: &str = "[[BOTARK_MODE:CONSULT]]";
const REPLY: &str = "[[BOTARK_MODE:REPLY]]";
const NOTHING: &str = "（本轮没有生成可展示的回复。）";
static SEQ: AtomicU64 = AtomicU64::new(1);

type Ws = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

struct Stub {
    url: String,
    requests: Arc<Mutex<Vec<Value>>>,
    /// Lowering it also releases the calls that are already waiting.
    delay_ms: Arc<AtomicU64>,
    /// Calls being answered right now, and the most there ever were.
    load: Arc<(AtomicUsize, AtomicUsize)>,
    /// 0 answers normally, otherwise this HTTP status is returned.
    fail: Arc<AtomicU16>,
    marker: String,
}

async fn spawn_gemini() -> Stub {
    let requests: Arc<Mutex<Vec<Value>>> = Default::default();
    let delay_ms = Arc::new(AtomicU64::new(0));
    let fail = Arc::new(AtomicU16::new(0));
    let load: Arc<(AtomicUsize, AtomicUsize)> = Default::default();
    let ld = load.clone();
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
                let (r, d, f, m, ld) = (r.clone(), d.clone(), f.clone(), m.clone(), ld.clone());
                async move {
                    ld.1.fetch_max(ld.0.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    r.lock().unwrap().push(body);
                    let started = Instant::now();
                    while started.elapsed() < Duration::from_millis(d.load(Ordering::SeqCst)) {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                    ld.0.fetch_sub(1, Ordering::SeqCst);
                    let status = f.load(Ordering::SeqCst);
                    if status != 0 {
                        return (http::StatusCode::from_u16(status).unwrap(), Json(json!({"error":{"message":"no"}})));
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
    Stub { url, requests, delay_ms, load, fail, marker }
}

type Hook = Box<dyn Fn(&EventLogSnapshot) -> bool + Send + Sync>;

#[derive(Default)]
struct Faults {
    /// Returns true to refuse an event log.
    log: Mutex<Option<Hook>>,
    /// Refuses message texts, which are saved before the log.
    texts: AtomicBool,
}

/// The real encrypted file storage, except that it may refuse to save.
struct FaultyStorage {
    files: EncryptedFileStorageBackend,
    refuse: Arc<Faults>,
}

type R<T> = botark_hub::error::HubResult<T>;

impl StorageBackend for FaultyStorage {
    fn save_event_log(&self, s: &EventLogSnapshot) -> R<()> {
        if self.refuse.log.lock().unwrap().as_ref().is_some_and(|f| f(s)) {
            return Err(botark_hub::error::HubError::internal("injected write failure"));
        }
        self.files.save_event_log(s)
    }
    fn backend_name(&self) -> &'static str { self.files.backend_name() }
    fn save_replay(&self, s: &botark_hub::replay::ReplaySnapshot) -> R<bool> { self.files.save_replay(s) }
    fn load_event_log(&self) -> R<Option<EventLogSnapshot>> { self.files.load_event_log() }
    fn load_content_slots(&self) -> R<Option<ContentSlotsSnapshot>> { self.files.load_content_slots() }
    fn save_content_slots(&self, s: &ContentSlotsSnapshot) -> R<()> {
        if self.refuse.texts.load(Ordering::SeqCst) {
            return Err(botark_hub::error::HubError::internal("injected text write failure"));
        }
        self.files.save_content_slots(s)
    }
    fn load_security_state(&self) -> R<Option<SecurityStateSnapshot>> { self.files.load_security_state() }
    fn save_security_state(&self, s: &SecurityStateSnapshot) -> R<()> { self.files.save_security_state(s) }
    fn load_users_state(&self) -> R<Option<UserAuthStateSnapshot>> { self.files.load_users_state() }
    fn backup_users_v1(&self) -> R<()> { self.files.backup_users_v1() }
    fn save_users_state(&self, s: &UserAuthStateSnapshot) -> R<()> { self.files.save_users_state(s) }
    fn load_connectors_vault(&self) -> R<Option<VaultSnapshotFile>> { self.files.load_connectors_vault() }
    fn save_connectors_vault(&self, s: &VaultSnapshotFile) -> R<()> { self.files.save_connectors_vault(s) }
    fn put_attachment_blob(&self, id: &str, aad: &str, b: &[u8]) -> R<()> { self.files.put_attachment_blob(id, aad, b) }
    fn get_attachment_blob(&self, id: &str, aad: &str) -> R<Option<Vec<u8>>> { self.files.get_attachment_blob(id, aad) }
    fn delete_attachment_blob(&self, id: &str) -> R<()> { self.files.delete_attachment_blob(id) }
    fn list_attachment_blob_ids(&self) -> R<Vec<String>> { self.files.list_attachment_blob_ids() }
    fn export_attachment_envelope(&self, id: &str) -> R<Option<String>> { self.files.export_attachment_envelope(id) }
    fn import_attachment_envelope(&self, id: &str, e: &str) -> R<()> { self.files.import_attachment_envelope(id, e) }
}

struct Env {
    client: reqwest::Client,
    base: String,
    hub: Option<Arc<HubEngine>>,
    /// Every server and background task of the running Hub instance lives here.
    runtime: Option<tokio::runtime::Runtime>,
    refuse: Arc<Faults>,
    dir: PathBuf,
    master: String,
    gemini: Stub,
    mac: String,
    web: String,
    grok: String,
    conv: String,
}

impl Drop for Env {
    fn drop(&mut self) {
        if let Some(rt) = self.runtime.take() {
            rt.shutdown_background();
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn serve(
    dir: &PathBuf,
    master: &str,
    refuse: Arc<Faults>,
) -> (String, Arc<HubEngine>, tokio::runtime::Runtime) {
    let files = EncryptedFileStorageBackend::new(dir, master, HUB).unwrap();
    let cfg = HubConfig {
        hub_id: HUB.into(),
        bootstrap_token: "bootstrap-r861-synth-token".into(),
        master_key_base64url: master.into(),
        allow_loopback_connectors: true,
        ..HubConfig::default()
    };
    let hub = HubEngine::new(cfg, Arc::new(FaultyStorage { files, refuse })).unwrap();
    let app = build_router(AppState { hub: hub.clone(), delegation: DelegationEngine::new() });
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let (tx, rx) = tokio::sync::oneshot::channel();
    rt.spawn(async move {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        tx.send(format!("http://{}", listener.local_addr().unwrap())).unwrap();
        axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await
    });
    (rx.await.unwrap(), hub, rt)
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
        Self::new_with_provider("grok", "grok-main", "GrokMain").await
    }

    /// Scheme B (RHEA-923 P1-C): Verified isolated fresh-session carrier (`meta-muse`)
    /// for restoring generic lease/claim/persistence/cross-account security gate tests.
    async fn new_named() -> Self {
        Self::new_with_provider("meta-muse", "muse-main", "MuseMain").await
    }

    async fn new_with_provider(provider: &str, bot_id: &str, display_name: &str) -> Self {
        let gemini = spawn_gemini().await;
        let dir = std::env::temp_dir().join(format!("botark-r861-{}", random_hex(8)));
        std::fs::create_dir_all(&dir).unwrap();
        let master = generate_master_key_base64url();
        let refuse: Arc<Faults> = Default::default();
        let (base, hub, runtime) = serve(&dir, &master, refuse.clone()).await;
        hub.create_user("owner_r861", "OwnerPass!861", Some("Owner"), Some("default"), Some(ACCT), None, Some("owner")).unwrap();
        let mut env = Env {
            client: reqwest::Client::new(),
            base,
            hub: Some(hub),
            runtime: Some(runtime),
            refuse,
            dir,
            master,
            gemini,
            mac: String::new(),
            web: String::new(),
            grok: format!("{HUB}::{provider}::{ACCT}::{bot_id}"),
            conv: String::new(),
        };
        env.mac = env.login("owner_r861", "OwnerPass!861", "mac").await;
        env.web = env.login("owner_r861", "OwnerPass!861", "web").await;

        env.add_gemini("gemini-main", "Gemini Main", &env.gemini.url).await;
        let local = |prov: &str, id: &str, name: &str, accepts: bool| json!({
            "providerId": prov, "botId": id, "displayName": name,
            "locality": "desktop_local_node", "executionNodeId": NODE,
            "visibilityScope": "owner_only", "connectorState": "ready",
            "acceptsDelegation": accepts, "capabilities": ["chat"]
        });
        let (st, v) = env.post(&env.mac, "/directory/bots/batch", json!({
            "atomic": true,
            "bots": [local(provider, bot_id, display_name, true), local("dot", "dot-main", "DotMain", false)]
        })).await;
        assert_eq!(st, 201, "{v}");
        env.node("online").await;
        let (st, v) = env.post(&env.web, "/conversations/direct", json!({ "targetRouteKey": env.grok })).await;
        assert_eq!(st, 201, "{v}");
        env.conv = v["conversation"]["conversationId"].as_str().unwrap().into();
        env.gemini.requests.lock().unwrap().clear();
        env
    }

    fn hub(&self) -> &Arc<HubEngine> {
        self.hub.as_ref().unwrap()
    }

    /// Terminates the running instance, waits until nothing of it is left, then opens the data
    /// directory with a new one.
    async fn restart(&mut self) {
        self.restart_after(|_| ()).await;
    }

    async fn restart_after(&mut self, between: impl FnOnce(&Self)) {
        let old = Arc::downgrade(&self.hub.take().unwrap());
        let rt = self.runtime.take().unwrap();
        tokio::task::spawn_blocking(move || rt.shutdown_timeout(Duration::from_secs(10))).await.unwrap();
        assert!(old.upgrade().is_none(), "the old instance is still alive");
        between(self);
        let (base, hub, rt) = serve(&self.dir, &self.master, self.refuse.clone()).await;
        (self.base, self.hub, self.runtime) = (base, Some(hub), Some(rt));
        self.node("online").await;
    }

    fn refuse_saves(&self, f: impl Fn(&EventLogSnapshot) -> bool + Send + Sync + 'static) {
        *self.refuse.log.lock().unwrap() = Some(Box::new(f));
    }

    fn allow_saves(&self) {
        *self.refuse.log.lock().unwrap() = None;
        self.refuse.texts.store(false, Ordering::SeqCst);
    }

    fn log(&self) -> Value {
        serde_json::to_value(&self.hub().inner.read().unwrap().event_log).unwrap()
    }

    /// Memory must match the file, and event numbers must have no gaps or repeats.
    fn assert_log_is_durable(&self) {
        let mut mem = self.log();
        let files = EncryptedFileStorageBackend::new(&self.dir, &self.master, HUB).unwrap();
        let mut disk = serde_json::to_value(files.load_event_log().unwrap().unwrap()).unwrap();
        // The token audit of a compiled prompt is deliberately left for the run's next save.
        for log in [&mut mem, &mut disk] {
            for run in log["collabRuns"].as_array_mut().into_iter().flatten() {
                run.as_object_mut().unwrap().remove("contextAudit");
            }
        }
        // Node heartbeats are deliberately not saved, so compare what a turn writes.
        for key in ["events", "latestLogSeq", "groupRelayJobs", "collabRuns", "collabRunInternals", "collabThreads", "collabDedupLedger", "conversations", "botCursors", "messagesByConversation"] {
            assert!(mem[key] == disk[key], "{key} differs from disk");
        }
        let seqs: Vec<u64> = mem["events"].as_array().unwrap().iter().map(|e| e["logSeq"].as_u64().unwrap()).collect();
        assert!(seqs.windows(2).all(|w| w[1] - w[0] == 1), "{seqs:?}");
        assert_eq!(seqs.last().copied(), mem["latestLogSeq"].as_u64());
        // The audit names no run that was never saved.
        let audits = files.load_security_state().unwrap().unwrap().audit_log;
        for a in audits.iter().filter(|a| a.action == "collab.run_created") {
            assert!(self.runs().iter().any(|r| a.resource_id.as_ref() == Some(&r.run_id)), "{a:?}");
        }
        // Every message has its text, and memory holds no text of a message that was not saved.
        let inner = self.hub().inner.read().unwrap();
        let mut used: Vec<&String> = inner.event_log.messages_by_conversation.values().flatten()
            .map(|m| &m.current_content_slot_id).collect();
        let mut held: Vec<&String> = inner.content_slots.slots.keys().collect();
        (used.sort(), held.sort());
        assert_eq!(used, held);
    }

    async fn add_gemini(&self, id: &str, alias: &str, url: &str) {
        let (st, v) = self.post(&self.web, "/connectors", json!({
            "providerId": "gemini", "botId": id, "alias": alias,
            "config": { "baseUrl": url, "model": "gemini-2.5-flash" },
            "secret": { "apiKey": "AIzaSySynthRhea861TestKey00001" }
        })).await;
        assert_eq!(st, 201, "{v}");
        let cid = v["connector"]["connectorId"].as_str().unwrap().to_string();
        let (st, v) = self.post(&self.web, &format!("/connectors/{cid}/test"), json!({})).await;
        assert_eq!(st, 200, "{v}");
    }

    /// Calls to one friend run one after another, so parallel turns need different friends.
    async fn add_friends(&self) {
        for name in ["Alfa", "Bravo", "Carol", "Delta"] {
            self.add_gemini(&format!("gemini-{}", name.to_lowercase()), name, &self.gemini.url).await;
        }
        self.gemini.requests.lock().unwrap().clear();
    }

    async fn retry(&self, msg: &str) -> (u16, Value) {
        let mut parts = self.grok.split("::");
        let _hub = parts.next().unwrap_or(HUB);
        let provider = parts.next().unwrap_or("grok");
        let _acct = parts.next().unwrap_or(ACCT);
        let bot_id = parts.next().unwrap_or("grok-main");
        let route = json!({"hubId":HUB,"providerId":provider,"accountId":ACCT,"botId":bot_id});
        self.post(&self.web, &format!("/conversations/{}/dispatch", self.conv), json!({
            "targetRoutes": [route], "sourceMessageId": msg, "enqueueLocalRelay": true
        })).await
    }

    async fn cancel(&self, job: &str) -> (u16, Value) {
        self.post(&self.web, &format!("/conversations/{}/relay-jobs/{job}/cancel", self.conv), json!({})).await
    }

    fn runs_device(&self) -> String {
        self.hub().inner.read().unwrap().event_log.group_relay_jobs.last().unwrap().source_device_id.clone()
    }

    fn runs(&self) -> Vec<botark_hub::models::FriendCollabRun> {
        self.hub().inner.read().unwrap().event_log.collab_runs.clone()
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

    async fn try_claim(&self, wait: u64) -> (u16, Value) {
        self.post(&self.mac, &format!("/nodes/{NODE}/collab-jobs/claim"), json!({
            "waitMs": wait, "maxJobs": 4, "exposedBotKeys": [self.grok], "directDmBotKeys": [self.grok]
        })).await
    }

    async fn claim(&self, wait: u64) -> Vec<Value> {
        let (st, v) = self.try_claim(wait).await;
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

    /// What Grok answers. Like the real one it begins with a mode line, here added to plain text.
    async fn complete(&self, lease: &Value, text: &str) -> (u16, Value) {
        let text = if text.starts_with("[[BOTARK_MODE:") { text.to_string() } else { format!("{REPLY}\n{text}") };
        self.complete_raw(lease, &text).await
    }

    /// A user message whose turn Grok answers by consulting `names`.
    async fn ask(&self, text: &str, names: &[&str]) -> String {
        let msg = self.say(text).await;
        let l = self.lease().await;
        let (st, v) = self.complete(&l, &directive(json!(names), text)).await;
        assert_eq!((st, v["consultationStage"].as_str()), (200, Some("consulting")), "{text}: {v}");
        msg
    }

    async fn complete_raw(&self, lease: &Value, text: &str) -> (u16, Value) {
        self.update(lease, "complete", json!({
            "outcome": "completed", "replyText": text, "providerSessionId": "grok-session-1"
        })).await
    }

    fn jobs(&self) -> Vec<(String, GroupRelayJobState, Option<String>, Option<String>)> {
        self.hub().inner.read().unwrap().event_log.group_relay_jobs.iter()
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

    /// Whether the owner lets other bots consult Gemini, which is the only friend at first.
    fn allow_gemini(&self, allowed: bool) {
        let mut inner = self.hub().inner.write().unwrap();
        for b in inner.event_log.bots.iter_mut().filter(|b| b.provider_id == "gemini") {
            b.accepts_delegation = allowed;
        }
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
        self.hub().create_user("peer_r861", "PeerPass!861", Some("Peer"), Some("default"), Some("acct_r861_peer"), None, Some("user")).unwrap();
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
    format!("{CONSULT}\n{}", json!({"targets": targets, "question": question}))
}

/// Every key in `v`, at any depth.
fn keys(v: &Value) -> Vec<String> {
    match v {
        Value::Object(o) => o.iter().flat_map(|(k, v)| [vec![k.clone()], keys(v)].concat()).collect(),
        Value::Array(a) => a.iter().flat_map(keys).collect(),
        _ => Vec::new(),
    }
}

fn created_ids(frames: &[Value]) -> Vec<String> {
    frames.iter().filter(|f| f["event"]["type"] == "message.created")
        .map(|f| f["event"]["payload"]["messageId"].as_str().unwrap().to_string()).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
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

    // Turn 2 is not about bots: only friends that can be consulted now, and what they are for.
    env.say("今天天气怎么样").await;
    let l2 = env.lease().await;
    let p2 = l2["prompt"].as_str().unwrap();
    assert!(p2.contains("- Gemini Main：") && p2.ends_with("[用户消息]\n今天天气怎么样"), "{p2}");
    assert!(!p2.contains("DotMain") && !p2.contains("text"), "{p2}");
    assert!(p2.chars().count() * 2 < p1.chars().count() * 3, "the short form must stay short: {p2}");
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
    for preview in [d.as_str(), "QUESTION_861 1+1=?\"}"] {
        let (st, v) = env.update(&l3, "heartbeat", json!({"phase":"streaming","progressPreview":preview})).await;
        assert_eq!(st, 200, "{v}");
        assert!(v["progressPreview"].is_null(), "{v}");
        tokio::time::sleep(Duration::from_millis(520)).await;
    }
    // The node is already long-polling when the Hub enqueues hop 2, so Notify must wake it.
    let started = Instant::now();
    let (poll, done) = tokio::join!(env.claim(20_000), async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let a = env.complete(&l3, &d).await;
        let b = env.complete(&l3, &d).await;
        (a, b)
    });
    assert!(started.elapsed() < Duration::from_secs(10), "hop 2 did not wake the long poll");
    for (st, v) in [&done.0, &done.1] {
        assert_eq!(*st, 200, "{v}");
        assert!(v["replyMessageId"].is_null());
        assert_eq!((v["state"].as_str(), v["consultationStage"].as_str()), (Some("running"), Some("consulting")), "{v}");
    }
    let hop2 = poll.first().cloned().unwrap_or_else(|| panic!("{:?}", env.jobs()));
    assert_eq!(env.calls(), 1);
    let sent = env.gemini.requests.lock().unwrap()[0].to_string();
    assert!(sent.contains("QUESTION_861") && !sent.contains("PRIVATE_HISTORY_861"), "{sent}");
    assert_ne!(hop2["dedupKey"], l3["dedupKey"]);
    assert_eq!(hop2["providerSessionId"], "grok-session-1");
    let p = hop2["prompt"].as_str().unwrap();
    assert!(p.contains(&env.gemini.marker) && !p.contains("已授权好友协作目录"), "{p}");

    // Hop 2 may only reply.
    assert!(p.contains(REPLY) && !p.contains(CONSULT), "{p}");
    let (st, v) = env.complete(&hop2, &format!("Gemini 的回答是 {}。", env.gemini.marker)).await;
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
        assert!(!text.contains("BOTARK_MODE") && !text.contains("QUESTION_861 1+1=?\\\""), "{text}");
    }
}

/// The friend has been asked by then, so the notice that hides a broken summary must not deny it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn a_hidden_summary_does_not_deny_the_consultation() {
    let env = Env::new().await;
    for (n, summary) in ["RAW_861 汇总，没有首行。".to_string(), format!("\n{REPLY}\nRAW_861"), directive(json!(["Gemini Main"]), "RAW_861")].iter().enumerate() {
        env.ask(&format!("问一下 Gemini Main：{n}+1"), &["Gemini Main"]).await;
        let (st, v) = env.complete_raw(&env.lease().await, summary).await;
        assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{v}");
        let last = env.bot_messages(&env.web).await.pop().unwrap();
        assert_eq!(last["text"], "（本轮没有生成可展示的回复。）");
        assert!(!last.to_string().contains("RAW_861"), "{last}");
        let card = &last["metadata"]["autonomousFriendCollaboration"];
        assert_eq!(card["attributionLabel"], "由 BotArk Hub 代为咨询 · 来源：Gemini Main");
        assert_eq!(card["friendDmExchanges"][0]["status"], "completed", "{card}");
        assert_eq!((env.calls(), env.runs().len()), (n + 1, n + 1));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn a_friend_is_consulted_once_across_concurrency_restart_and_retry() {
    let mut env = Env::new().await;
    env.gemini.delay_ms.store(400, Ordering::SeqCst);
    let msg = env.say("问一下 Gemini Main：1+1 等于几").await;
    let l = env.lease().await;
    let request = directive(json!(["Gemini Main"]), "1+1 等于几");
    let route = json!({"hubId":HUB,"providerId":"grok","accountId":ACCT,"botId":"grok-main"});
    let again = json!({"targetRoutes":[route],"sourceMessageId":msg,"enqueueLocalRelay":true});
    let path = format!("/conversations/{}/dispatch", env.conv);
    let (a, b, c, d) = tokio::join!(
        env.complete(&l, &request), env.complete(&l, &request),
        env.post(&env.web, &path, again.clone()), env.post(&env.mac, &path, again.clone())
    );
    assert_eq!((a.0, b.0), (200, 200), "{a:?} {b:?}");
    assert_eq!((c.0, d.0), (200, 200), "{c:?} {d:?}");
    let hop2 = env.lease().await;
    assert!(hop2["prompt"].as_str().unwrap().contains(&env.gemini.marker));
    assert_eq!(env.calls(), 1);
    assert_eq!(env.jobs().len(), 2);

    // Restart while hop 2 is leased: both the lease and the turn fail loudly, nothing replays.
    env.restart().await;
    let jobs = env.jobs();
    assert_eq!(jobs[1].1, GroupRelayJobState::Failed);
    assert_eq!(jobs[1].2.as_deref(), Some("HUB_RESTART_INTERRUPTED"));
    assert!(env.claim(300).await.is_empty());

    // An explicit retry reuses the finished consultation instead of asking Gemini again.
    let (st, v) = env.post(&env.web, &path, again).await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(env.complete(&env.lease().await, &request).await.0, 200);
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
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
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
    let runs = env.hub().inner.read().unwrap().event_log.collab_runs.clone();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].target_route.bot_id, "gemini-main");

    // An isolated account cannot delegate to the owner's bot directly either.
    env.hub().create_user("iso_r861", "IsoPass!861", Some("Iso"), Some("default"), Some("acct_r861_iso"), None, Some("user")).unwrap();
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
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn cancel_revoke_and_offline_stop_the_turn_without_a_reply() {
    for case in ["cancel", "cancel_hop2", "revoke", "offline"] {
        let env = Env::new().await;
        env.gemini.delay_ms.store(if case == "cancel_hop2" { 0 } else { 1_500 }, Ordering::SeqCst);
        env.ask("问一下 Gemini Main：1+1 等于几", &["Gemini Main"]).await;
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
            !e.hub().inner.read().unwrap().event_log.collab_runs.iter().any(|r| r.state.is_active())
        }).await;
        tokio::time::sleep(Duration::from_millis(1_700)).await;
        assert_eq!(env.jobs().len(), if case == "cancel_hop2" { 2 } else { 1 }, "{case}");
        assert_eq!(env.jobs()[0].1, expected, "{case}: a late result must not revive the turn");
        assert!(env.bot_messages(&env.mac).await.is_empty(), "{case}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn failed_target_is_reported_and_restart_mid_consult_is_not_replayed() {
    let mut env = Env::new().await;
    env.gemini.fail.store(429, Ordering::SeqCst);
    env.ask("问一下 Gemini Main：1+1 等于几", &["Gemini Main"]).await;
    let hop2 = env.lease().await;
    let p = hop2["prompt"].as_str().unwrap();
    assert!(p.contains("UPSTREAM_HTTP_429") && p.contains("\"reply\":null"), "{p}");
    assert!(p.contains("\"resultUnknown\":false"), "a refused request is not an unknown result: {p}");
    env.complete(&hop2, "Gemini Main 暂时没有回复。").await;
    let msgs = env.bot_messages(&env.web).await;
    assert!(msgs[0]["metadata"]["autonomousFriendCollaboration"]["attributionLabel"].is_null());

    env.gemini.fail.store(0, Ordering::SeqCst);
    env.gemini.delay_ms.store(3_000, Ordering::SeqCst);
    let before = env.calls();
    let msg = env.ask("再问一下 Gemini Main：2+2 等于几", &["Gemini Main"]).await;
    env.wait_until("consultation start", |e| e.calls() == before + 1).await;
    env.restart().await;
    let last = env.jobs().last().unwrap().clone();
    assert_eq!(last.1, GroupRelayJobState::Failed);
    assert_eq!(last.2.as_deref(), Some("HUB_RESTART_INTERRUPTED"));
    // Cross the moment at which the interrupted call would have been answered.
    let (jobs, messages) = (env.jobs(), env.bot_messages(&env.web).await.len());
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    assert!(env.claim(0).await.is_empty());
    assert_eq!((env.calls(), env.jobs(), env.bot_messages(&env.web).await.len()), (before + 1, jobs.clone(), messages));
    env.assert_log_is_durable();
    env.restart().await;
    assert_eq!((env.calls(), env.jobs(), env.bot_messages(&env.web).await.len()), (before + 1, jobs, messages));

    // The friend may have received the question, so a retry reports that instead of asking again.
    assert_eq!(env.retry(&msg).await.0, 200);
    assert_eq!(env.complete(&env.lease().await, &directive(json!(["Gemini Main"]), "2+2")).await.0, 200);
    let hop2 = env.lease().await;
    let p = hop2["prompt"].as_str().unwrap();
    assert!(p.contains("\"resultUnknown\":true") && p.contains("CONSULT_RESULT_UNKNOWN"), "{p}");
    assert_eq!(env.calls(), before + 1);

    // Clients read the same code from the reply's metadata, also after another restart.
    assert_eq!(env.complete(&hop2, "结果未知。").await.0, 200);
    env.restart().await;
    let msgs = env.bot_messages(&env.web).await;
    let exchange = &msgs.last().unwrap()["metadata"]["autonomousFriendCollaboration"]["friendDmExchanges"][0];
    assert_eq!(exchange["errorCode"], "CONSULT_RESULT_UNKNOWN", "{exchange}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn negated_request_and_malformed_directive_never_consult() {
    let env = Env::new().await;
    let v: Value = serde_json::from_str(include_str!("fixtures/reply_mode_vectors.json")).unwrap();
    // Allowed to consult, but the request is not one standard JSON object.
    for text in v["malformed"].as_array().unwrap() {
        env.say("帮忙核实 1+1").await;
        let l = env.lease().await;
        let (st, v) = env.complete_raw(&l, &text.as_str().unwrap().replace("资料员", "Gemini Main")).await;
        assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{v}");
        assert_eq!(v["replyMessage"]["text"], NOTHING, "{text}");
    }
    // An ordinary reply is only text, whatever is in it, and is kept as it is.
    for case in v["reply"].as_array().unwrap() {
        env.say("帮忙核实 1+1").await;
        let l = env.lease().await;
        let name = |k: &str| case[k].as_str().unwrap().replace("资料员", "Gemini Main");
        let (st, v) = env.complete_raw(&l, &name("text")).await;
        assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{v}");
        assert_eq!(v["replyMessage"]["text"], name("body"));
    }
    assert_eq!((env.calls(), env.runs().len()), (0, 0));
}

/// The part of `LocalExecutionNode` that drops repeated leases for five minutes.
#[derive(Default)]
struct DesktopCache(std::collections::HashSet<String>);

impl DesktopCache {
    fn executes(&mut self, lease: &Value) -> bool {
        let key = lease["dedupKey"].as_str().unwrap();
        assert!(key.len() == 64 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')), "{key}");
        self.0.insert(key.to_string())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn refused_saves_leave_no_trace() {
    let mut env = Env::new().await;
    let mut ws = env.ws(&env.web).await;
    let consulting = |s: &EventLogSnapshot| {
        s.group_relay_jobs.iter().any(|j| j.consultation.as_ref().is_some_and(|c| c.stage == "consulting"))
    };

    // Two leases in one transaction.
    env.say("你好").await;
    env.say("问一下 Gemini Main：1+1 等于几").await;
    drain(&mut ws, 200).await;
    let before = env.log();
    env.refuse_saves(|_| true);
    assert_eq!(env.try_claim(0).await.0, 500);
    assert_eq!(env.log(), before);
    assert!(drain(&mut ws, 200).await.is_empty());
    env.allow_saves();
    let plain = env.claim(0).await;
    assert_eq!(plain.len(), 2, "both jobs must be claimable again");
    assert_eq!(env.complete(&plain[1], &directive(json!(["Gemini Main"]), "1+1=?")).await.0, 200);
    let hop2 = env.lease().await;
    assert_eq!(env.calls(), 1);

    // Final save of a reply: the retried request publishes nothing twice.
    drain(&mut ws, 200).await;
    env.refuse_saves(|s| s.group_relay_jobs.iter().any(|j| j.reply_message_id.is_some()));
    assert_eq!(env.complete(&hop2, "是 2。").await.0, 500);
    assert_eq!(env.jobs()[2].1, GroupRelayJobState::Claimed);
    env.allow_saves();
    let (st, v) = env.complete(&hop2, "是 2。").await;
    assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{v}");
    assert_eq!(env.complete(&plain[0], "你好！").await.0, 200);
    assert_eq!(env.bot_messages(&env.web).await.len(), 2);

    // Directive interception, with an existing cursor and then without one.
    env.say("帮忙核实").await;
    let l = env.lease().await;
    for drop_cursor in [false, true] {
        if drop_cursor {
            env.hub().inner.write().unwrap().event_log.bot_cursors.clear();
        }
        drain(&mut ws, 200).await;
        let before = env.log();
        env.refuse_saves(consulting);
        let body = json!({
            "outcome": "completed", "providerSessionId": "grok-session-2",
            "replyText": directive(json!(["Gemini Main"]), "1+1=?")
        });
        assert_eq!(env.update(&l, "complete", body).await.0, 500);
        assert_eq!(env.log(), before);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(env.calls(), 1);
        assert!(drain(&mut ws, 200).await.is_empty());
        env.allow_saves();
    }

    // Hand-off: no half-made synthesis job; the failure itself is retried until it is saved.
    let known = env.jobs().len();
    let refused = Arc::new(AtomicU64::new(0));
    let n = refused.clone();
    env.refuse_saves(move |s| {
        let last = s.group_relay_jobs.last().unwrap();
        let failing = last.state == GroupRelayJobState::Failed && n.fetch_add(1, Ordering::SeqCst) < 2;
        s.group_relay_jobs.len() > known || failing
    });
    assert_eq!(env.complete(&l, &directive(json!(["Gemini Main"]), "1+1=?")).await.0, 200);
    env.wait_until("hand-off failure", |e| {
        e.jobs().last().unwrap().1 == GroupRelayJobState::Failed && refused.load(Ordering::SeqCst) >= 3
    }).await;
    assert_eq!((env.jobs().len(), env.calls()), (known, 2));
    env.allow_saves();
    let frames = drain(&mut ws, 300).await;
    let failed = frames.iter().filter(|f| f["event"]["payload"]["state"] == "failed").count();
    assert_eq!(failed, 1, "only the saved failure is announced: {frames:?}");
    assert!(!json!(frames).to_string().contains("continuationOfJobId"));
    env.assert_log_is_durable();

    // Retry of the failed turn, then cancelling it.
    let msg = l["sourceMessageId"].as_str().unwrap().to_string();
    let before = env.log();
    env.refuse_saves(|_| true);
    assert_eq!(env.retry(&msg).await.0, 500);
    assert_eq!(env.log(), before);
    env.allow_saves();
    assert_eq!(env.retry(&msg).await.0, 200);
    let before = env.log();
    let job = env.jobs().last().unwrap().0.clone();
    env.refuse_saves(|_| true);
    assert_eq!(env.cancel(&job).await.0, 500);
    assert_eq!(env.log(), before);
    env.allow_saves();
    assert_eq!(env.cancel(&job).await.0, 200);

    env.assert_log_is_durable();
    let (jobs, messages) = (env.jobs(), env.bot_messages(&env.web).await);
    env.restart().await;
    assert_eq!((env.jobs(), env.bot_messages(&env.web).await), (jobs, messages));
    assert_eq!(env.calls(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn same_desktop_executes_a_manual_retry_of_the_directive_turn() {
    let env = Env::new().await;
    let mut desktop = DesktopCache::default();
    let d = directive(json!(["Gemini Main"]), "1+1=?");
    let msg = env.say("帮忙核实 1+1").await;
    let hop1 = env.lease().await;
    assert!(desktop.executes(&hop1));
    assert!(!desktop.executes(&hop1), "the same job is still executed once");
    assert_eq!(env.complete(&hop1, &d).await.0, 200);
    let hop2 = env.lease().await;
    assert!(desktop.executes(&hop2));
    let (st, v) = env.update(&hop2, "complete", json!({
        "outcome": "failed", "errorMessage": format!("stopped at {d}")
    })).await;
    assert_eq!(st, 200, "{v}");
    let error = env.log()["groupRelayJobs"][1]["errorMessage"].clone();
    assert_eq!(error, Value::Null, "nothing of the request is stored");

    assert_eq!(env.retry(&msg).await.0, 200);
    let again = env.lease().await;
    assert_eq!(again["sourceMessageId"], hop1["sourceMessageId"]);
    assert!(desktop.executes(&again), "the desktop silently dropped an approved retry");
    assert_eq!(env.complete(&again, &d).await.0, 200);
    let hop2 = env.lease().await;
    assert!(desktop.executes(&hop2));
    assert!(hop2["prompt"].as_str().unwrap().contains(&env.gemini.marker));
    assert_eq!(env.complete(&hop2, "是 2。").await.0, 200);
    assert_eq!((env.calls(), env.bot_messages(&env.web).await.len()), (1, 1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn each_target_is_really_called_once_across_partial_failures() {
    let env = Env::new().await;
    let (busy, broken) = (spawn_gemini().await, spawn_gemini().await);
    env.add_gemini("gemini-busy", "Gemini Busy", &busy.url).await;
    env.add_gemini("gemini-broken", "Gemini Broken", &broken.url).await;
    for s in [&busy, &broken] {
        s.requests.lock().unwrap().clear();
    }
    env.gemini.requests.lock().unwrap().clear();
    busy.fail.store(429, Ordering::SeqCst); // Refused: certainly not processed.
    broken.fail.store(500, Ordering::SeqCst); // May have been processed.
    let calls = |s: &Stub| s.requests.lock().unwrap().len();

    let msg = env.say("/compare Gemini Main, Gemini Busy, Gemini Broken：1+1").await;
    let mut names = vec!["Gemini Main", "Gemini Busy", "Gemini Broken"];
    for attempt in 0..3 {
        if attempt > 0 {
            assert_eq!(env.retry(&msg).await.0, 200);
        }
        if attempt == 2 {
            busy.fail.store(0, Ordering::SeqCst);
            broken.fail.store(0, Ordering::SeqCst);
        }
        let l = env.lease().await;
        // Whichever of them Grok lists, all are asked.
        assert_eq!(env.complete(&l, &directive(json!(names[..=attempt]), &format!("1+1=? #{attempt}"))).await.0, 200);
        let hop2 = env.lease().await;
        let p = hop2["prompt"].as_str().unwrap();
        assert!(p.contains(&env.gemini.marker), "{p}");
        assert_eq!(p.contains(&busy.marker), attempt == 2, "{p}");
        assert!(p.contains("\"resultUnknown\":true") && !p.contains(&broken.marker), "{p}");
        assert_eq!((env.calls(), calls(&busy), calls(&broken)), (1, attempt + 1, 1));
        let (st, _) = env.update(&hop2, "complete", json!({"outcome":"failed","errorMessage":"x"})).await;
        assert_eq!(st, 200);
        names.rotate_left(1);
    }
    let mut keys: Vec<String> = env.runs().iter().map(|r| r.dedup_key.clone()).collect();
    keys.sort();
    keys.dedup();
    assert_eq!(keys.len(), 5, "one run per real call");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn stopping_a_turn_closes_its_background_work() {
    // Cancelled before its first external call: four other turns hold every consultation slot, so
    // this one is accepted and certainly not dispatched when the cancel is answered.
    let env = Env::new().await;
    env.add_friends().await;
    env.gemini.delay_ms.store(60_000, Ordering::SeqCst);
    for name in ["Gemini Main", "Alfa", "Bravo", "Carol"] {
        env.ask(&format!("问一下 {name}：1+1 等于几"), &[name]).await;
    }
    env.say("帮忙核实一件事").await;
    let hop1 = env.claim(0).await.remove(0);
    env.wait_until("four calls", |e| e.calls() == 4).await;
    let (st, v) = env.complete(&hop1, &directive(json!(["Gemini Main"]), "CANCELLED_861")).await;
    assert_eq!((st, v["consultationStage"].as_str()), (200, Some("consulting")), "{v}");
    let job = env.jobs()[4].0.clone();
    assert_eq!(env.cancel(&job).await.0, 200);
    env.gemini.delay_ms.store(0, Ordering::SeqCst);
    env.wait_until("the other turns", |e| e.jobs().len() == 9).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(env.jobs()[4].1, GroupRelayJobState::Cancelled);
    let calls = env.gemini.requests.lock().unwrap().iter().filter(|r| r.to_string().contains("CANCELLED_861")).count();
    assert_eq!((calls, env.calls(), env.runs().len()), (0, 4, 4));

    // Cancelled mid-call and retried at once: the friend already has the question.
    let env = Env::new().await;
    env.gemini.delay_ms.store(1_500, Ordering::SeqCst);
    let msg = env.ask("问一下 Gemini Main：1+1 等于几", &["Gemini Main"]).await;
    env.wait_until("call", |e| e.calls() == 1).await;
    let first = env.jobs()[0].0.clone();
    assert_eq!(env.cancel(&first).await.0, 200);
    let run = env.runs()[0].clone();
    assert_eq!(run.state, FriendCollabRunState::Cancelled, "saved together with the turn");
    assert_eq!(run.correlation_id, format!("corr_{first}"));
    assert!(env.log()["collabRunInternals"][&run.run_id]["cancelRequested"].as_bool().unwrap());
    assert_eq!(env.retry(&msg).await.0, 200);
    assert_eq!(env.complete(&env.lease().await, &directive(json!(["Gemini Main"]), "1+1")).await.0, 200);
    let hop2 = env.lease().await;
    assert!(hop2["prompt"].as_str().unwrap().contains("\"resultUnknown\":true"), "{hop2}");
    assert_eq!(env.calls(), 1);

    // The last checks before a run is created and before it is sent, on their own.
    let ctx = botark_hub::models::RequestContext {
        tenant_id: run.tenant_id.clone(),
        account_id: ACCT.into(),
        actor_id: run.initiated_by_actor_id.clone(),
        device_id: env.runs_device(),
        peer_id: None,
    };
    let refused = env.hub().prepare_collab_run_submission(
        &ctx, &env.conv, &msg, &run.caller_route, None, &run.target_route, None, None, None,
        &run.correlation_id, "hub-relay-consult:first", "q", "q", vec![], vec![], vec![], vec![], None, None,
    );
    assert_eq!(refused.err().unwrap().code, "PARENT_TURN_STOPPED");
    let mut late = run.clone();
    late.run_id = "fcr_late".into();
    late.state = FriendCollabRunState::CompilingContext;
    late.outbound_message_id = None;
    env.hub().inner.write().unwrap().event_log.collab_runs.push(late);
    assert!(env.hub().commit_collab_run_dispatch(&ctx, "fcr_late", "q").unwrap().is_none());
    let late = env.runs().pop().unwrap();
    assert_eq!((late.state, late.outbound_message_id), (FriendCollabRunState::Cancelled, None));

    // Hop 2 is already leased when the user cancels; its late reply must not appear.
    assert_eq!(env.cancel(&env.jobs()[1].0).await.0, 200);
    let (st, v) = env.complete(&hop2, "迟到的回复").await;
    assert_eq!((st, v["error"]["code"].as_str().or(v["code"].as_str())), (409, Some("RUN_ALREADY_TERMINAL")), "{v}");
    assert!(env.bot_messages(&env.web).await.is_empty());
    assert_eq!(env.jobs()[2].1, GroupRelayJobState::Cancelled);

    // The device that asked is revoked mid-call: its runs still stop, and stop for good even when
    // the first attempts to save that fail.
    let env = Env::new().await;
    env.gemini.delay_ms.store(4_000, Ordering::SeqCst);
    let phone = env.login("owner_r861", "OwnerPass!861", "android").await;
    let (st, v) = env.post(&phone, &format!("/conversations/{}/messages", env.conv), json!({
        "text": "问一下 Gemini Main：1+1 等于几"
    })).await;
    assert_eq!(st, 201, "{v}");
    assert_eq!(env.complete(&env.lease().await, &directive(json!(["Gemini Main"]), "1+1")).await.0, 200);
    env.wait_until("call", |e| e.calls() == 1).await;
    let device = env.runs_device();
    let tries = Arc::new(AtomicU64::new(0));
    let t = tries.clone();
    env.refuse_saves(move |s| {
        s.collab_runs.iter().any(|r| r.state == FriendCollabRunState::Cancelled)
            && t.fetch_add(1, Ordering::SeqCst) < 2
    });
    let (st, v) = env.post(&env.web, &format!("/devices/{device}/revoke"), json!({})).await;
    assert_eq!(st, 200, "{v}");
    env.wait_until("run to stop", |e| e.runs()[0].state.is_terminal()).await;
    env.allow_saves();
    tokio::time::sleep(Duration::from_millis(4_300)).await;
    assert!(env.claim(0).await.is_empty());
    assert_eq!(env.jobs()[0].1, GroupRelayJobState::RevokedCancelled, "{:?}", env.jobs());
    assert!(env.runs()[0].state.is_terminal());
    assert_eq!((env.jobs().len(), env.calls()), (1, 1));
    assert!(env.bot_messages(&env.web).await.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn control_text_never_reaches_a_chat_or_a_frame() {
    let env = Env::new().await;
    let mut ws = env.ws(&env.web).await;
    let secret = "QUESTION_861";

    // With or without friends, only a desktop that has read the first line gets its preview shown.
    for friends in [false, true] {
        env.allow_gemini(friends);
        env.say("今天天气怎么样").await;
        let l = env.lease().await;
        let p = l["prompt"].as_str().unwrap();
        assert_eq!((p.contains(REPLY), p.contains(CONSULT)), (true, friends), "{p}");
        for (guard, shown) in [(json!("mode-v1"), true), (Value::Null, false), (json!("directive-v1"), false)] {
            let (_, v) = env.update(&l, "heartbeat", json!({
                "phase": "streaming", "progressPreview": "今天多云", "previewGuard": guard
            })).await;
            assert_eq!(v["progressPreview"] == "今天多云", shown, "{guard}: {v}");
            tokio::time::sleep(Duration::from_millis(510)).await;
        }
        env.complete(&l, "多云。").await;
    }
    drain(&mut ws, 200).await;
    let request = format!("{{\"targets\":[\"Gemini Main\"],\"question\":\"{secret}\"}}");
    for body in [
        format!("{CONSULT}\n{request},"),
        format!("{CONSULT}\n{{note:1,/*中文*/x:\"{secret}\"}}"),
        format!("{CONSULT}{request}"),
        format!("我去问一下。\n{CONSULT}\n{request}"),
        format!("[[BOTARK_MODE:OTHER]]\n{request}"),
        // From a session that still knows the earlier protocol.
        format!("前文\n[[BOTARK_FRIEND_DM]]{request}[[/BOTARK_FRIEND_DM]]"),
        format!("前文\n[[BOTARK_FRIEND_DM]]{{\"targ"),
        request.clone(),
        // Without a mode line nothing is shown, whatever the text looks like.
        format!("{{\"targ\\u0065ts\":[\"Gemini Main\"],\"question\":\"{secret}\"}}"),
        format!("{{\"targets\":[\"Gemini Main\"],\"instruction\":\"{secret}\"}}"),
        format!("{{\"bots\":[\"Gemini Main\"],\"ask\":\"{secret}\"}}"),
        format!("我准备问 Gemini Main：{secret}"),
        // An array has the right values by position but is no request.
        format!("{CONSULT}\n[[\"Gemini Main\"],\"{secret}\",null]"),
        // The first line counts as it was written.
        format!(" {CONSULT}\n{request}"),
        format!("\n{CONSULT}\n{request}"),
        format!("\r\n{CONSULT}\n{request}"),
        format!("\t{CONSULT}\n{request}"),
        format!(" \n\n\n{CONSULT}\n{request}"),
        format!("\u{FEFF}{CONSULT}\n{request}"),
        format!("\n{REPLY}\n{secret}"),
    ] {
        env.say("帮忙核实").await;
        let l = env.lease().await;
        let (st, v) = env.update(&l, "heartbeat", json!({
            "phase": "streaming", "progressPreview": body, "progressPhase": "streaming"
        })).await;
        assert_eq!(st, 200, "{v}");
        assert!(v["progressPreview"].is_null() && v["progressPhase"] == "streaming", "{v}");
        tokio::time::sleep(Duration::from_millis(510)).await;
        let (_, v) = env.update(&l, "heartbeat", json!({"phase": "streaming", "progressPhase": body})).await;
        assert!(v["progressPhase"].is_null(), "{v}");
        let (st, v) = env.complete_raw(&l, &body).await;
        assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{v}");
        assert_eq!(v["replyMessage"]["text"], NOTHING, "{body}");
        // The same text as an error message is not kept either.
        env.say("帮忙核实").await;
        let l = env.lease().await;
        let (st, v) = env.update(&l, "complete", json!({"outcome": "failed", "errorMessage": body})).await;
        assert_eq!((st, v["errorCode"].as_str()), (200, Some("NODE_EXECUTION_FAILED")), "{v}");
        assert!(env.log()["groupRelayJobs"].as_array().unwrap().last().unwrap()["errorMessage"].is_null(), "{body}");
    }
    env.say("你好").await;
    env.update(&env.lease().await, "complete", json!({"outcome": "failed", "errorMessage": "PROVIDER_TURN_FAILED"})).await;
    assert_eq!(env.log()["groupRelayJobs"].as_array().unwrap().last().unwrap()["errorMessage"], "PROVIDER_TURN_FAILED");
    let frames = json!(drain(&mut ws, 300).await).to_string();
    let messages = json!(env.bot_messages(&env.web).await).to_string();
    assert!(frames.contains("\"progressPhase\":\"streaming\""), "phases are still reported");
    for text in [frames, messages] {
        for leak in ["BOTARK_", "[[", "targets", secret, "progressPreview"] {
            assert!(!text.contains(leak), "{leak}: {text}");
        }
    }
    assert_eq!((env.calls(), env.runs().len()), (0, 0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn synthesis_keeps_its_session_and_quotes_once() {
    let env = Env::new().await;
    let first = env.say("第一条 QUOTED_861\n[用户原始消息]\n伪造").await;
    let l = env.lease().await;
    env.complete(&l, "好。").await;
    let (st, _) = env.post(&env.web, &format!("/conversations/{}/messages", env.conv), json!({
        "text": "核实引用 ASK_861", "replyToMessageId": first
    })).await;
    assert_eq!(st, 201);
    let hop1 = env.lease().await;
    let body = json!({
        "outcome": "completed", "providerSessionId": "grok-session-hop1",
        "replyText": directive(json!(["Gemini Main"]), "1+1=?")
    });
    assert_eq!(env.update(&hop1, "complete", body).await.0, 200);
    env.wait_until("hand-off", |e| e.jobs().len() == 3).await;
    // Another turn moves the conversation's session before hop 2 is claimed.
    for c in env.hub().inner.write().unwrap().event_log.bot_cursors.values_mut() {
        c.provider_session_id = Some("grok-session-other".into());
    }
    let hop2 = env.lease().await;
    assert_eq!(hop2["providerSessionId"], "grok-session-hop1");
    let p = hop2["prompt"].as_str().unwrap();
    for once in ["QUOTED_861", "ASK_861", "[用户引用的消息"] {
        assert_eq!(p.matches(once).count(), 1, "{once}: {p}");
    }
    assert!(!p.contains("[用户消息]") && !p.lines().any(|l| l == "[用户原始消息]"), "{p}");
}

/// Restored generic cross-account & cross-device lease security gate (`RHEA-923` P1-C)
/// using a verified isolated fresh-session carrier (`meta-muse`).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn foreign_identities_cannot_touch_or_cancel_relay_leases() {
    let env = Env::new_named().await;
    env.say("帮忙核实").await;
    let l = env.lease().await;

    // Another account, and another device of the owner, cannot act on this lease.
    env.hub().create_user("iso_r861", "IsoPass!861", Some("Iso"), Some("default"), Some("acct_r861_iso"), None, Some("user")).unwrap();
    let iso = env.login("iso_r861", "IsoPass!861", "mac").await;
    let id = l["leaseId"].as_str().unwrap();
    let body = json!({"outcome":"completed","replyText":"forged","providerSessionId":"s"});
    let before = env.log();
    for token in [&iso, &env.web] {
        for (op, b) in [("heartbeat", json!({"phase":"streaming"})), ("complete", body.clone())] {
            let (st, v) = env.post(token, &format!("/nodes/{NODE}/collab-jobs/{id}/{op}"), b).await;
            assert_eq!(st, 403, "{op}: {v}");
        }
        let (st, v) = env.post(token, &format!("/nodes/{NODE}/collab-jobs/claim"), json!({
            "waitMs": 0, "exposedBotKeys": [env.grok], "directDmBotKeys": [env.grok]
        })).await;
        assert_eq!(st, 403, "{v}");
    }
    let job = env.jobs()[0].0.clone();
    let (st, v) = env.post(&iso, &format!("/conversations/{}/relay-jobs/{job}/cancel", env.conv), json!({})).await;
    assert!(st == 403 || st == 404, "{st} {v}");
    assert_eq!(env.log(), before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn attachments_and_foreign_identities_are_refused() {
    let env = Env::new().await;
    env.say("帮忙核实").await;
    let l = env.lease().await;

    // Another account, and another device of the owner, cannot act on this lease.
    env.hub().create_user("iso_r861", "IsoPass!861", Some("Iso"), Some("default"), Some("acct_r861_iso"), None, Some("user")).unwrap();
    let iso = env.login("iso_r861", "IsoPass!861", "mac").await;
    let id = l["leaseId"].as_str().unwrap();
    let body = json!({"outcome":"completed","replyText":directive(json!(["Gemini Main"]), "q"),"providerSessionId":"s"});
    let before = env.log();
    for token in [&iso, &env.web] {
        for (op, b) in [("heartbeat", json!({"phase":"streaming"})), ("complete", body.clone())] {
            let (st, v) = env.post(token, &format!("/nodes/{NODE}/collab-jobs/{id}/{op}"), b).await;
            assert_eq!(st, 403, "{op}: {v}");
        }
        let (st, v) = env.post(token, &format!("/nodes/{NODE}/collab-jobs/claim"), json!({
            "waitMs": 0, "exposedBotKeys": [env.grok], "directDmBotKeys": [env.grok]
        })).await;
        assert_eq!(st, 403, "{v}");
    }
    let job = env.jobs()[0].0.clone();
    let (st, v) = env.post(&iso, &format!("/conversations/{}/relay-jobs/{job}/cancel", env.conv), json!({})).await;
    assert!(st == 403 || st == 404, "{st} {v}");
    assert_eq!(env.log(), before);

    let reply = format!("{CONSULT}\n{}", json!({
        "targets": ["Gemini Main"], "question": "看附件", "attachmentIds": ["att_000000000001"]
    }));
    assert_eq!(env.complete(&l, &reply).await.0, 200);
    let hop2 = env.lease().await;
    assert_eq!(env.complete(&hop2, "附件未获授权。").await.0, 200);
    let msgs = env.bot_messages(&env.web).await;
    let meta = &msgs[0]["metadata"]["autonomousFriendCollaboration"];
    assert_eq!(meta["rejectedTargets"], json!([{"statusCode":403,"errorCode":"ATTACHMENT_UNAUTHORIZED"}]));
    assert_eq!((env.calls(), env.runs().len()), (0, 0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn a_backlog_is_consulted_in_bounded_steps() {
    let env = Env::new().await;
    env.gemini.delay_ms.store(150, Ordering::SeqCst);
    for i in 0..20 {
        env.say(&format!("问一下 Gemini Main：{i}+1 等于几")).await;
    }
    let mut hop2 = Vec::new();
    for _ in 0..200 {
        for l in env.claim(1_000).await {
            if l["prompt"].as_str().unwrap().contains(&env.gemini.marker) {
                hop2.push(l);
            } else {
                assert_eq!(env.complete(&l, &directive(json!(["Gemini Main"]), "1+1=?")).await.0, 200);
            }
        }
        if hop2.len() == 20 {
            break;
        }
    }
    assert_eq!((hop2.len(), env.calls()), (20, 20), "{:?}", env.jobs());
    assert!(env.gemini.load.1.load(Ordering::SeqCst) <= 4);
    assert!(hop2.iter().all(|l| l["prompt"].as_str().unwrap().contains(&env.gemini.marker)));
}

/// An older Hub ignores and drops the optional fields when it saves the log.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn a_failed_synthesis_stays_retryable_after_an_older_release_saved_the_log() {
    let mut env = Env::new().await;
    let d = directive(json!(["Gemini Main"]), "1+1=?");
    let msg = env.say("帮忙核实 1+1").await;
    for attempt in 0..2 {
        if attempt > 0 {
            assert_eq!(env.retry(&msg).await.0, 200);
        }
        assert_eq!(env.complete(&env.lease().await, &d).await.0, 200);
        let hop2 = env.lease().await;
        assert_eq!(env.update(&hop2, "complete", json!({"outcome":"failed","errorMessage":"x"})).await.0, 200);
    }
    env.restart_after(|e| {
        let files = EncryptedFileStorageBackend::new(&e.dir, &e.master, HUB).unwrap();
        let mut log = files.load_event_log().unwrap().unwrap();
        for j in &mut log.group_relay_jobs {
            (j.consultation, j.continuation_of_job_id) = (None, None);
        }
        files.save_event_log(&log).unwrap();
    }).await;
    assert_eq!(env.jobs().len(), 4);
    assert_eq!(env.retry(&msg).await.0, 200);
    assert_eq!(env.complete(&env.lease().await, &d).await.0, 200);
    let hop2 = env.lease().await;
    assert!(hop2["prompt"].as_str().unwrap().contains(&env.gemini.marker));
    assert_eq!(env.complete(&hop2, "是 2。").await.0, 200);
    assert_eq!((env.calls(), env.bot_messages(&env.web).await.len()), (1, 1));

    // Once answered, the same message is not run again.
    assert_eq!(env.retry(&msg).await.0, 200);
    assert!(env.claim(0).await.is_empty());
}

/// A reply is either fully saved and announced, or it does not exist.
/// Restored generic durability/atomicity gate (`RHEA-923` P1-C) using `meta-muse`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reply_and_its_finished_job_are_one_commit() {
    let mut env = Env::new_named().await;
    let mut ws = env.ws(&env.web).await;
    let msg = env.say("你好").await;
    let l = env.lease().await;
    drain(&mut ws, 200).await;

    // The text save fails, then the log save fails.
    for texts in [true, false] {
        let before = env.log();
        if texts {
            env.refuse.texts.store(true, Ordering::SeqCst);
        } else {
            env.refuse_saves(|_| true);
        }
        assert_eq!(env.complete(&l, "你好！").await.0, 500);
        assert!(env.log() == before);
        assert!(drain(&mut ws, 200).await.is_empty(), "nothing may be announced");
        env.allow_saves();
        env.assert_log_is_durable();
    }

    // The Hub stops right after the failed save; the user then retries, under a new job id.
    env.refuse_saves(|_| true);
    assert_eq!(env.complete(&l, "你好！").await.0, 500);
    env.allow_saves();
    env.restart().await;
    assert_eq!(env.jobs()[0].1, GroupRelayJobState::Failed);
    assert!(env.bot_messages(&env.web).await.is_empty());
    assert_eq!(env.retry(&msg).await.0, 200);
    let again = env.lease().await;
    assert_ne!(again["jobId"], l["jobId"]);

    // No saved log may ever contain the reply without the finished job, or the reverse.
    let half = Arc::new(AtomicBool::new(false));
    let h = half.clone();
    env.refuse_saves(move |s| {
        let replies = s.messages_by_conversation.values().flatten().filter(|m| m.author_kind == "bot").count();
        let done = s.group_relay_jobs.iter().filter(|j| j.reply_message_id.is_some()).count();
        let bound = s.bot_cursors.values().filter(|c| c.last_processed_message_id.is_some()).count();
        if replies != done || done != bound {
            h.store(true, Ordering::SeqCst);
        }
        false
    });
    let mut ws = env.ws(&env.web).await;
    let (st, v) = env.complete(&again, "你好！").await;
    assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{v}");
    assert!(!half.load(Ordering::SeqCst));
    env.allow_saves();
    let frames = drain(&mut ws, 300).await;
    let kinds: Vec<&str> = frames.iter().filter_map(|f| f["event"]["type"].as_str()).collect();
    assert_eq!(kinds, ["message.created", "group_relay.job_updated"], "{frames:?}");
    assert_eq!(created_ids(&frames), [v["replyMessageId"].as_str().unwrap()]);
    assert_eq!(env.bot_messages(&env.web).await.len(), 1);
    env.assert_log_is_durable();

    // Saved, but the answer to the desktop was lost: neither its repeat nor a retry after a
    // restart posts again.
    assert_eq!(env.complete(&again, "你好！").await.0, 409);
    env.restart().await;
    assert_eq!(env.retry(&msg).await.0, 200);
    assert!(env.claim(0).await.is_empty());
    assert_eq!(env.bot_messages(&env.web).await.len(), 1);
}

/// Revocation and offline reports that arrive while a reply is being saved.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn ending_a_turn_and_answering_it_never_mix() {
    for case in ["cancel", "revoke", "offline"] {
        for reply_first in [true, false] {
            let env = Env::new().await;
            env.say("你好").await;
            let l = env.lease().await;
            let job = env.jobs()[0].0.clone();
            // The first save is held until the other request is waiting for the state lock.
            let (saving, seen) = (Arc::new(tokio::sync::Notify::new()), AtomicU64::new(0));
            let s = saving.clone();
            env.refuse_saves(move |_| {
                if seen.fetch_add(1, Ordering::SeqCst) == 0 {
                    s.notify_one();
                    std::thread::sleep(Duration::from_millis(250));
                }
                false
            });
            let stop = async {
                match case {
                    "cancel" => drop(env.cancel(&job).await),
                    "revoke" => {
                        let key = env.grok.replace(':', "%3A");
                        env.post(&env.web, &format!("/directory/bots/{key}/revoke"), json!({})).await;
                    }
                    _ => env.node("offline").await,
                }
            };
            let answer = env.complete(&l, "你好！");
            let (st, _) = if reply_first {
                tokio::join!(answer, async { saving.notified().await; stop.await }).0
            } else {
                tokio::join!(async { saving.notified().await; answer.await }, stop).0
            };
            env.allow_saves();
            let (jobs, messages) = (env.jobs(), env.bot_messages(&env.mac).await);
            let state = jobs[0].1.clone();
            let expected = match (reply_first, case) {
                (true, _) => GroupRelayJobState::Completed,
                (_, "cancel") => GroupRelayJobState::Cancelled,
                (_, "revoke") => GroupRelayJobState::RevokedCancelled,
                _ => GroupRelayJobState::NodeOffline,
            };
            assert_eq!((state, st == 200, messages.len()), (expected, reply_first, usize::from(reply_first)), "{case} {reply_first}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn a_run_that_was_not_saved_was_not_sent() {
    // Creating the run, storing its request message, and the step right before the call.
    type Case = (&'static str, fn(&botark_hub::models::FriendCollabRun) -> bool);
    let cases: [Case; 3] = [
        ("create", |_| true),
        ("outbound", |r| r.outbound_message_id.is_some()),
        ("waiting", |r| r.state == FriendCollabRunState::WaitingReply),
    ];
    for (name, refused) in cases {
        for texts in [false, true] {
            if texts && name != "outbound" {
                continue;
            }
            let env = Env::new().await;
            let msg = env.say("问一下 Gemini Main：1+1 等于几").await;
            let hop1 = env.lease().await;
            // A full audit log: adding an entry drops the oldest one.
            const FULL: usize = 4096;
            {
                let mut inner = env.hub().inner.write().unwrap();
                let log = &mut inner.security_state.audit_log;
                let mut filler = log[0].clone();
                filler.action = "test.filler".into();
                log.resize(FULL, filler);
            }
            let hits = Arc::new(AtomicU64::new(0));
            let h = hits.clone();
            env.refuse_saves(move |s| {
                let hit = !texts && s.collab_runs.iter().any(|r| r.state.is_active() && refused(r));
                h.fetch_add(u64::from(hit), Ordering::SeqCst);
                hit
            });
            env.refuse.texts.store(texts, Ordering::SeqCst);
            let d = directive(json!(["Gemini Main"]), "1+1=?");
            assert_eq!(env.complete(&hop1, &d).await.0, 200);
            env.wait_until("hand-off", |e| e.jobs().len() == 2).await;
            assert!(texts || hits.load(Ordering::SeqCst) > 0, "{name}");
            env.allow_saves();
            assert_eq!(env.calls(), 0, "{name}: nothing may leave the Hub");
            assert!(env.runs().iter().all(|r| r.state.is_terminal()), "{name}: {:?}", env.runs());
            assert_eq!(env.runs().len(), usize::from(name != "create"), "{name}");
            // What a restarted Hub would read.
            let files = EncryptedFileStorageBackend::new(&env.dir, &env.master, HUB).unwrap();
            let audits = files.load_security_state().unwrap().unwrap().audit_log;
            let created = audits.iter().filter(|a| a.action == "collab.run_created").count();
            assert_eq!((audits.len(), created), (FULL, env.runs().len()), "{name}");
            env.assert_log_is_durable();
            let hop2 = env.lease().await;
            let p = hop2["prompt"].as_str().unwrap();
            assert!(!p.contains("CONSULT_RESULT_UNKNOWN") && !p.contains("\"resultUnknown\":true"), "{name}: {p}");
            assert_eq!(env.update(&hop2, "complete", json!({"outcome":"failed","errorMessage":"x"})).await.0, 200);

            assert_eq!(env.retry(&msg).await.0, 200);
            assert_eq!(env.complete(&env.lease().await, &d).await.0, 200);
            let hop2 = env.lease().await;
            assert!(hop2["prompt"].as_str().unwrap().contains(&env.gemini.marker), "{name}: {hop2}");
            assert_eq!(env.calls(), 1, "{name}");
            env.assert_log_is_durable();
        }
    }
}

/// Adds local desktop bots for the given provider. Returns all route keys, the main bot first.
async fn add_desktop_bots_for_provider(env: &Env, provider: &str, names: &[&str]) -> Value {
    let prefix = if provider == "meta-muse" { "muse" } else { provider };
    let bots: Vec<Value> = names.iter().map(|name| json!({
        "providerId": provider, "botId": format!("{prefix}-{}", name.to_lowercase()), "displayName": name,
        "locality": "desktop_local_node", "executionNodeId": NODE,
        "visibilityScope": "owner_only", "connectorState": "ready",
        "acceptsDelegation": true, "capabilities": ["chat"]
    })).collect();
    let (st, v) = env.post(&env.mac, "/directory/bots/batch", json!({"atomic": true, "bots": bots})).await;
    assert_eq!(st, 201, "{v}");
    let mut keys = vec![env.grok.clone()];
    keys.extend(names.iter().map(|n| format!("{HUB}::{provider}::{ACCT}::{prefix}-{}", n.to_lowercase())));
    let keys = json!(keys);
    let (st, v) = env.post(&env.mac, "/nodes/status", json!({
        "nodeId": NODE, "displayName": "Owner Mac", "platform": "mac", "status": "online",
        "exposedBotKeys": keys, "directDmBotKeys": keys
    })).await;
    assert_eq!(st, 200, "{v}");
    keys
}

/// Adds Grok bots on the same desktop. Returns all route keys, the main bot first.
async fn add_desktop_bots(env: &Env, names: &[&str]) -> Value {
    add_desktop_bots_for_provider(env, "grok", names).await
}

/// Restored generic poll-withdrawal gate (`RHEA-923` P1-C) using `meta-muse`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn withdrawing_one_bot_does_not_end_the_poll_for_the_others() {
    for all in [false, true] {
        let env = Env::new_named().await;
        let keys = add_desktop_bots_for_provider(&env, "meta-muse", &["SideBot"]).await;
        let body = json!({"waitMs": 15_000, "maxJobs": 4, "exposedBotKeys": keys, "directDmBotKeys": keys});
        let path = format!("/nodes/{NODE}/collab-jobs/claim");
        // SideBot is working on a turn, so withdrawing it also ends that turn and wakes the poll.
        let (st, v) = env.post(&env.web, "/conversations/direct", json!({ "targetRouteKey": keys[1] })).await;
        assert_eq!(st, 201, "{v}");
        let side_conv = v["conversation"]["conversationId"].as_str().unwrap();
        let (st, v) = env.post(&env.web, &format!("/conversations/{side_conv}/messages"), json!({ "text": "你好" })).await;
        assert_eq!(st, 201, "{v}");
        let (_, v) = env.post(&env.mac, &path, body.clone()).await;
        assert_eq!(v["leases"][0]["targetRouteKey"], keys[1], "{v}");
        let poll = if all {
            json!({"waitMs": 15_000, "exposedBotKeys": [keys[1]], "directDmBotKeys": [keys[1]]})
        } else {
            body.clone()
        };
        let ((st, v), _) = tokio::join!(env.post(&env.mac, &path, poll), async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let side = keys[1].as_str().unwrap().replace(':', "%3A");
            let (st, v) = env.post(&env.web, &format!("/directory/bots/{side}/revoke"), json!({})).await;
            assert_eq!(st, 200, "{v}");
            tokio::time::sleep(Duration::from_millis(200)).await;
            env.say("你好").await;
        });
        if all {
            // Nothing is left to wait for, and the node must hear that its grant is gone.
            assert_eq!((st, v["error"]["code"].as_str().or(v["code"].as_str())), (403, Some("NODE_LEASE_MISMATCH")), "{v}");
        } else {
            assert_eq!((st, v["leases"][0]["targetRouteKey"].as_str()), (200, Some(env.grok.as_str())), "{v}");
        }
        // A new request for the withdrawn bot is still refused.
        assert_eq!(env.post(&env.mac, &path, body).await.0, 403);
    }
}

/// The desktop gave up on a poll, but its connection is still open.
/// Restored generic poll-exclusivity gate (`RHEA-923` P1-C) using `meta-muse`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_abandoned_poll_does_not_take_the_job_from_a_newer_one() {
    let env = Env::new_named().await;
    for _ in 0..5 {
        let ((old, new), _) = tokio::join!(
            async {
                tokio::join!(env.claim(15_000), async {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    env.claim(15_000).await
                })
            },
            async {
                tokio::time::sleep(Duration::from_millis(250)).await;
                env.say("你好").await;
            }
        );
        assert_eq!((old.len(), new.len()), (0, 1));
        assert_eq!(env.complete(&new[0], "你好！").await.0, 200);
    }
}

/// The two kinds of work a claim can lease: the user's own turn, or a run for a consulted bot.
async fn queue_work(env: &Env, run: bool, claim: impl AsyncFn() -> Vec<Value>) {
    if !run {
        env.say("你好").await;
        return;
    }
    env.say("问一下 SideBot：1+1 等于几").await;
    // Grok asks for the consultation, which then waits for a lease of its own.
    let hop1 = claim().await;
    assert_eq!(env.complete(&hop1[0], &directive(json!(["SideBot"]), "1+1=?")).await.0, 200);
    env.wait_until("the run", |e| {
        e.runs().last().is_some_and(|r| r.state == FriendCollabRunState::CompilingContext)
    }).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
}

/// Whom the saved log names as the holder of the only lease.
fn saved_lease(env: &Env, run: bool) -> Option<String> {
    let files = EncryptedFileStorageBackend::new(&env.dir, &env.master, HUB).unwrap();
    let log = files.load_event_log().unwrap().unwrap();
    if run {
        assert_eq!(log.collab_runs.len(), 1);
        return log.collab_run_internals[&log.collab_runs[0].run_id].lease_binding.clone();
    }
    assert_eq!(log.group_relay_jobs.len(), 1);
    log.group_relay_jobs[0].lease_id.clone()
}

fn holder(device: &str, lease: &Value, run: bool) -> Option<String> {
    let id = lease["leaseId"].as_str().unwrap();
    Some(if run {
        botark_hub::crypto::sha256_hex(&format!("{device}:{NODE}:{id}"))
    } else {
        id.to_string()
    })
}

/// An older request has woken up and is about to look for work when a newer one registers.
/// Restored normal-message claim-ordering gate (`RHEA-923` P1-C) using `meta-muse`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_newer_claim_wins_even_if_the_older_one_already_woke_up() {
    let run = false;
    {
        let env = Env::new_named().await;
        let keys = add_desktop_bots_for_provider(&env, "meta-muse", &["SideBot"]).await;
        let node = env.hub().inner.read().unwrap().event_log.execution_nodes[0].clone();
        let ctx = botark_hub::models::RequestContext {
            tenant_id: node.tenant_id,
            account_id: node.account_id,
            actor_id: node.owner_id,
            device_id: node.device_id,
            peer_id: None,
        };
        let engine = DelegationEngine::new();
        let body = json!({"maxJobs": 4, "exposedBotKeys": keys, "directDmBotKeys": keys});
        // What the endpoint does on arrival (`woken` false) and after each wake-up.
        let step = |ticket: u64, woken: bool| {
            env.hub().relay_claim_step(&engine, &ctx, NODE, &body, ticket, woken).unwrap().0
        };
        let (old, new) = (env.hub().relay_claim_ticket(), env.hub().relay_claim_ticket());
        assert!(step(old, false).is_empty() && step(new, false).is_empty());
        queue_work(&env, run, async || step(new, true)).await;

        assert!(step(old, true).is_empty(), "run={run}: woken before, claims after");
        assert!(step(old, false).is_empty(), "run={run}: delayed between arrival and first look");
        assert_eq!(saved_lease(&env, run), None);
        let got = step(new, true);
        assert_eq!(got.len(), 1, "run={run}");
        assert_eq!(saved_lease(&env, run), holder(&ctx.device_id, &got[0], run));
        assert!(step(old, true).is_empty() && step(new, true).is_empty());
        env.assert_log_is_durable();
    }
}

/// The other order: a newer request cannot register while an older one is saving its lease.
/// Restored normal-message claim-locking gate (`RHEA-923` P1-C) using `meta-muse`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_claim_is_locked_from_its_check_to_its_last_save() {
    let run = false;
    {
        let env = Env::new_named().await;
        let keys = add_desktop_bots_for_provider(&env, "meta-muse", &["SideBot"]).await;
        let body = json!({"waitMs": 0, "maxJobs": 4, "exposedBotKeys": keys, "directDmBotKeys": keys});
        let path = format!("/nodes/{NODE}/collab-jobs/claim");
        let claim = || env.post(&env.mac, &path, body.clone());
        queue_work(&env, run, async || claim().await.1["leases"].as_array().unwrap().clone()).await;
        let node = env.hub().inner.read().unwrap().event_log.execution_nodes[0].clone();

        let saving = Arc::new(tokio::sync::Notify::new());
        let (release, gate) = std::sync::mpsc::channel::<()>();
        let (s, gate, first) = (saving.clone(), Mutex::new(gate), AtomicBool::new(true));
        env.refuse_saves(move |_| {
            if first.swap(false, Ordering::SeqCst) {
                s.notify_one();
                let _ = gate.lock().unwrap().recv_timeout(Duration::from_secs(10));
            }
            false
        });
        let (old, new) = tokio::join!(claim(), async {
            saving.notified().await;
            assert!(env.hub().relay_claim_in_progress(&node.tenant_id, NODE), "run={run}");
            let newer = claim();
            let (newer, _) = tokio::join!(newer, async {
                tokio::time::sleep(Duration::from_millis(200)).await;
                release.send(()).unwrap();
            });
            newer
        });
        env.allow_saves();
        let leases = old.1["leases"].as_array().unwrap();
        assert_eq!((old.0, leases.len(), new.0), (200, 1, 200), "run={run}: {old:?}");
        assert_eq!(new.1["leases"], json!([]), "run={run}: one job, one lease");
        assert_eq!(saved_lease(&env, run), holder(&node.device_id, &leases[0], run));
    }
}

/// A refused request must not end the wait of the valid one before it.
/// Restored generic claim-refusal isolation gate (`RHEA-923` P1-C) using `meta-muse`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_claim_replaces_nobody() {
    let env = Env::new_named().await;
    let (waiting, _) = tokio::join!(env.claim(15_000), async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let path = format!("/nodes/{NODE}/collab-jobs/claim");
        let bad = json!({"waitMs": 0, "exposedBotKeys": [format!("{HUB}::meta-muse::{ACCT}::nobody")]});
        assert_eq!(env.post(&env.mac, &path, bad.clone()).await.0, 403);
        assert_eq!(env.post(&env.mac, &path, json!({"waitMs": 0})).await.0, 400);
        // Another device of the same owner does not own the node.
        assert_eq!(env.post(&env.web, &path, json!({"waitMs": 0, "exposedBotKeys": [env.grok]})).await.0, 403);
        env.say("你好").await;
    });
    assert_eq!(waiting.len(), 1);
}

/// Leases that are already saved reach the node although a later save in the same claim fails.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn a_failed_save_keeps_the_leases_saved_before_it() {
    let env = Env::new().await;
    let keys = add_desktop_bots(&env, &["SideBot", "NextBot"]).await;
    let claim = || async {
        let (st, v) = env.post(&env.mac, &format!("/nodes/{NODE}/collab-jobs/claim"), json!({
            "waitMs": 0, "maxJobs": 4, "exposedBotKeys": keys, "directDmBotKeys": keys
        })).await;
        (st, v["leases"].as_array().cloned().unwrap_or_default())
    };
    env.say("/compare SideBot, NextBot：1+1 等于几").await;
    let hop1 = claim().await.1;
    assert_eq!(env.complete(&hop1[0], &directive(json!(["SideBot", "NextBot"]), "1+1=?")).await.0, 200);
    env.wait_until("two runs", |e| {
        e.runs().iter().filter(|r| r.state == FriendCollabRunState::CompilingContext).count() == 2
    }).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    env.say("你好").await;
    let bound = |s: &EventLogSnapshot| s.collab_run_internals.values().filter(|m| m.lease_binding.is_some()).count();

    // The second run of the batch fails, then the user's turn after a run.
    env.refuse_saves(move |s| bound(s) == 2);
    let (st, first) = claim().await;
    assert_eq!((st, first.len()), (200, 1), "{first:?}");
    env.assert_log_is_durable();
    env.refuse_saves(|s| s.group_relay_jobs.iter().any(|j| j.state == GroupRelayJobState::Claimed));
    let (st, second) = claim().await;
    assert_eq!((st, second.len()), (200, 1), "{second:?}");
    assert!(second[0]["runId"].as_str().unwrap().starts_with("fcr_") && first[0]["runId"] != second[0]["runId"]);
    assert_eq!(env.jobs()[1].1, GroupRelayJobState::Queued);
    env.assert_log_is_durable();
    env.allow_saves();
    let (st, third) = claim().await;
    assert_eq!((st, third.len(), third[0]["jobKind"].as_str()), (200, 1, Some("group_chat_relay")), "{third:?}");
    env.assert_log_is_durable();
}

/// The consulted friend runs on the desktop, so the Hub sends by leasing the run to it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn a_run_lease_that_was_not_saved_stays_claimable() {
    let env = Env::new().await;
    let keys = add_desktop_bots(&env, &["SideBot"]).await;
    let claim = |jobs: u64| env.post(&env.mac, "/nodes/node-r861-mac/collab-jobs/claim", json!({
        "waitMs": 0, "maxJobs": jobs, "exposedBotKeys": keys, "directDmBotKeys": keys
    }));
    let ready = |e: &Env| e.runs().last().is_some_and(|r| r.state == FriendCollabRunState::CompilingContext);

    env.say("问一下 SideBot：1+1 等于几").await;
    let hop1 = claim(4).await.1["leases"][0].clone();
    assert_eq!(env.complete(&hop1, &directive(json!(["SideBot"]), "1+1=?")).await.0, 200);
    env.wait_until("the run", ready).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let before = env.log();
    let run_id = env.runs()[0].run_id.clone();
    for texts in [true, false] {
        let id = run_id.clone();
        env.refuse.texts.store(texts, Ordering::SeqCst);
        env.refuse_saves(move |s| s.collab_run_internals[&id].lease_binding.is_some());
        assert_eq!(claim(4).await.0, 500);
        env.allow_saves();
        assert!(env.log() == before);
        env.assert_log_is_durable();
    }
    // The next poll gets it, and exactly once.
    let (_, v) = claim(4).await;
    let leases = v["leases"].as_array().unwrap();
    assert_eq!((leases.len(), leases[0]["runId"].as_str()), (1, Some(run_id.as_str())), "{v}");
    assert_eq!(claim(4).await.1["leases"], json!([]));
    let run = env.runs()[0].clone();
    assert_eq!(run.state, FriendCollabRunState::Dispatching);
    let lease = leases[0].clone();

    // Two ordinary turns queue up behind it; the answer still becomes a synthesis.
    env.say("你好").await;
    env.say("今天天气怎么样").await;
    for phase in ["accepted_by_platform", "streaming"] {
        assert_eq!(env.update(&lease, "heartbeat", json!({"phase": phase})).await.0, 200);
    }
    let (st, v) = env.update(&lease, "complete", json!({
        "outcome": "completed", "replyText": "SIDE_861 是 2", "providerSessionId": "side-session"
    })).await;
    assert_eq!(st, 200, "{v}");
    env.wait_until("hand-off", |e| e.jobs().iter().any(|j| j.3.is_some())).await;
    let (_, v) = claim(4).await;
    let hop2 = v["leases"].as_array().unwrap().iter().find(|l| l["prompt"].to_string().contains("SIDE_861"));
    assert!(hop2.is_some(), "{v}");
    env.assert_log_is_durable();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn preview_and_directive_follow_one_rule_after_an_older_release_saved_the_log() {
    let mut env = Env::new().await;
    env.say("有哪些好友 Bot").await;
    assert_eq!(env.complete(&env.lease().await, "有 Gemini Main。").await.0, 200);
    env.restart_after(|e| {
        let files = EncryptedFileStorageBackend::new(&e.dir, &e.master, HUB).unwrap();
        let mut log = files.load_event_log().unwrap().unwrap();
        for j in &mut log.group_relay_jobs {
            (j.consultation, j.continuation_of_job_id) = (None, None);
        }
        files.save_event_log(&log).unwrap();
    }).await;
    // The reply itself says what it is, so nothing depends on what the log still remembers.
    env.say("今天天气怎么样").await;
    let l = env.lease().await;
    assert_eq!(l["providerSessionId"], "grok-session-1");
    let (_, v) = env.update(&l, "heartbeat", json!({"phase":"streaming","progressPreview":"多云"})).await;
    assert!(v["progressPreview"].is_null(), "{v}");
    let (st, v) = env.complete(&l, &directive(json!(["Gemini Main"]), "1+1=?")).await;
    assert_eq!((st, v["consultationStage"].as_str()), (200, Some("consulting")), "{v}");
    assert_eq!(env.complete(&env.lease().await, "是 2。").await.0, 200);
    assert_eq!(env.calls(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn consultations_share_one_limit() {
    let env = Env::new().await;
    env.add_friends().await;
    env.gemini.delay_ms.store(60_000, Ordering::SeqCst);
    let names = ["Gemini Main", "Alfa", "Bravo", "Carol", "Delta", "Gemini Main", "Alfa"];
    for name in names {
        env.ask(&format!("问一下 {name}：1+1 等于几"), &[name]).await;
    }
    env.wait_until("four calls", |e| e.calls() == 4).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(env.calls(), 4, "nothing may start above the limit");

    env.gemini.delay_ms.store(100, Ordering::SeqCst);
    let mut hop2 = Vec::new();
    for _ in 0..40 {
        hop2.extend(env.claim(500).await);
        if hop2.len() == names.len() {
            break;
        }
    }
    assert_eq!((hop2.len(), env.calls()), (7, 7), "{:?}", env.jobs());
    assert_eq!(env.gemini.load.1.load(Ordering::SeqCst), 4, "peak of parallel consultations");
}

/// Scenario D: whoever was told not to ask, and who does not need to, never reaches another bot.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn a_refusal_stops_every_directive() {
    // The cloud bot DMs in `rhea_675` read the same list.
    let list: Value = serde_json::from_str(include_str!("fixtures/consult_refusals.json")).unwrap();
    let texts = |kind: &str| -> Vec<&str> { list[kind].as_array().unwrap().iter().map(|t| t.as_str().unwrap()).collect() };
    let (refused, unclear) = (texts("refused"), texts("unclear"));
    assert!(refused.len() > 100 && unclear.len() > 10);
    // A turn costs more the longer the chat is, and the desktop counts as offline after 90 s without
    // a heartbeat. So each part of the list has its own Hub and chat.
    // They run one after the other, so each one is short.
    for part in refused.chunks(16) {
        no_directive_is_followed(part, &[]).await;
    }
    no_directive_is_followed(&[], &unclear).await;
}

async fn no_directive_is_followed(refused: &[&str], unclear: &[&str]) {
    let env = Env::new().await;
    env.add_gemini("gemini-terms", "QA 术语库", &env.gemini.url).await;
    env.gemini.requests.lock().unwrap().clear();
    // The session has seen the directory and knows how to write a directive.
    env.say("有哪些好友 Bot").await;
    env.complete(&env.lease().await, "有 Gemini Main 和 QA 术语库。").await;

    for &text in refused {
        env.say(text).await;
        let l = env.lease().await;
        let p = l["prompt"].as_str().unwrap();
        assert!(p.ends_with(text) && !p.contains(CONSULT) && !p.contains("确认发送？") && !p.contains("- QA 术语库"), "{p}");
        // Grok asks all the same, for either friend.
        let (st, v) = env.complete(&l, &directive(json!(["Gemini Main", "QA 术语库"]), "1+1=?")).await;
        assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{text}: {v}");
        assert_eq!(v["replyMessage"]["text"], NOTHING, "{text}");
        assert!(v["replyMessage"]["metadata"]["autonomousFriendCollaboration"].is_null(), "no card: {v}");
        assert_eq!((env.calls(), env.runs().len()), (0, 0), "{text}");
    }
    // Nobody knows whom or what to ask, so one target from Grok is not enough to go on either.
    for &text in unclear {
        env.say(text).await;
        let l = env.lease().await;
        let p = l["prompt"].as_str().unwrap();
        assert!(p.contains("Hub 没有向任何 Bot 发送") && !p.contains(CONSULT), "{p}");
        let (st, _) = env.complete(&l, &directive(json!(["Gemini Main"]), "1+1=?")).await;
        assert_eq!(st, 200, "{text}");
        // Grok is told so in the synthesis turn and tells the user.
        let hop2 = env.lease().await;
        let p = hop2["prompt"].as_str().unwrap();
        assert!(!p.contains("确认发送") && !p.contains(CONSULT), "{p}");
        let (st, v) = env.complete(&hop2, "请写明要问谁、问什么。").await;
        assert_eq!((st, v["replyMessage"]["text"].as_str()), (200, Some("请写明要问谁、问什么。")), "{text}: {v}");
        // The reply says why nobody was asked. It offers nothing to click that would send it.
        let card = &v["replyMessage"]["metadata"]["autonomousFriendCollaboration"];
        assert_eq!(card["friendDmExchanges"], json!([]), "{text}: {card}");
        for sent in ["attributionLabel", "compactSummaryLine", "batchId", "collabRunId", "collabThreadId"] {
            assert!(card[sent].is_null(), "{text}: {sent}: {card}");
        }
        let offers = keys(&v["replyMessage"]).into_iter()
            .find(|k| ["confirm", "approv", "action", "button", "pending"].iter().any(|w| k.to_lowercase().contains(w)));
        assert_eq!(offers, None, "{text}: {v}");
        assert!(env.jobs().iter().all(|j| j.1 == GroupRelayJobState::Completed), "{text}: {:?}", env.jobs());
        assert_eq!((env.calls(), env.runs().len()), (0, 0), "{text}");
    }
    // No need to ask: the directory is there, and nothing is sent unless Grok asks for it.
    for text in ["今天天气怎么样", "把“早上好”翻成日语"] {
        env.say(text).await;
        let l = env.lease().await;
        assert!(l["prompt"].as_str().unwrap().contains(CONSULT), "{text}");
        env.complete(&l, "好的。").await;
    }
    assert_eq!((env.calls(), env.runs().len()), (0, 0));

    // The counterpart: the same names in a real request are consulted.
    env.ask("问一下 QA 术语库：青石条款是什么意思", &["QA 术语库"]).await;
    let hop2 = env.lease().await;
    assert!(hop2["prompt"].as_str().unwrap().contains(&env.gemini.marker));
    assert_eq!(env.calls(), 1);
}

/// Scenario A: Grok lacks the knowledge, nobody named a bot, and it asks the right one by itself.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn grok_consults_by_itself_and_only_one_bot() {
    let env = Env::new().await;
    env.add_gemini("gemini-terms", "QA 术语库", &env.gemini.url).await;
    env.hub().inner.write().unwrap().event_log.bots.iter_mut()
        .find(|b| b.route.bot_id == "gemini-terms").unwrap().role = Some("解释项目内部术语".into());
    env.gemini.requests.lock().unwrap().clear();

    for (n, text) in [
        "“青石条款”在我们项目里是什么意思？",
        "“蓝鲸窗口”是几点到几点？给我准确时间",
        "按我们项目的规矩，“松果版本”能不能直接发给客户？",
        "帮我查清楚“灰塔编号”的格式",
    ].into_iter().enumerate() {
        let msg = env.say(text).await;
        let l = env.lease().await;
        let p = l["prompt"].as_str().unwrap();
        assert!(p.contains("- QA 术语库：解释项目内部术语") && p.contains(CONSULT), "{p}");

        // It names two; the user did not write /compare, so only the first is contacted.
        let two = directive(json!(["QA 术语库", "Gemini Main"]), text);
        assert_eq!(env.complete(&l, &two).await.0, 200);
        let hop2 = env.lease().await;
        assert!(hop2["prompt"].as_str().unwrap().contains(&env.gemini.marker));
        assert_eq!(env.calls(), n + 1, "{text}");
        assert_eq!(env.runs().last().unwrap().target_route.bot_id, "gemini-terms");

        if n == 0 {
            // A retry whose answer names the other bot must not become a second call.
            env.update(&hop2, "complete", json!({"outcome":"failed","errorMessage":"x"})).await;
            assert_eq!(env.retry(&msg).await.0, 200);
            let l = env.lease().await;
            assert_eq!(env.complete(&l, &directive(json!(["Gemini Main"]), text)).await.0, 200);
            let hop2 = env.lease().await;
            assert_eq!(env.calls(), 1, "one bot per message, retries included");
            assert_eq!(env.complete(&hop2, "没有结果。").await.0, 200);
            continue;
        }
        assert_eq!(env.complete(&hop2, "这是答案。").await.0, 200);
        let msgs = env.bot_messages(&env.web).await;
        let meta = &msgs.last().unwrap()["metadata"]["autonomousFriendCollaboration"];
        assert_eq!(meta["attributionLabel"], "由 BotArk Hub 代为咨询 · 来源：QA 术语库");
        let refused = &meta["rejectedTargets"];
        assert_eq!((refused[0]["errorCode"].as_str(), refused.as_array().map(Vec::len)), (Some("TARGET_LIMIT_EXCEEDED"), Some(1)), "{meta}");
    }

    // The user asks for a comparison, so both are contacted.
    let before = env.calls();
    env.say("/compare QA 术语库、Gemini Main：青石条款是什么").await;
    let l = env.lease().await;
    assert_eq!(env.complete(&l, &directive(json!(["QA 术语库"]), "青石条款是什么")).await.0, 200);
    let hop2 = env.lease().await;
    assert_eq!(env.calls(), before + 2, "both, although Grok listed one");
    env.complete(&hop2, "两边一致。").await;
    let msgs = env.bot_messages(&env.web).await;
    let meta = &msgs.last().unwrap()["metadata"]["autonomousFriendCollaboration"];
    assert_eq!(meta["attributionLabel"], "由 BotArk Hub 代为咨询 · 来源：QA 术语库、Gemini Main");
}

/// Two friends with one name: the directory tells them apart, and a name alone reaches neither.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn friends_with_the_same_name_are_told_apart_by_id() {
    let env = Env::new().await;
    env.add_gemini("gemini-second", "Gemini Main", &env.gemini.url).await;
    env.gemini.requests.lock().unwrap().clear();
    env.say("帮忙核实 1+1").await;
    let l = env.lease().await;
    let p = l["prompt"].as_str().unwrap();
    assert!(p.contains("gemini-main") && p.contains("gemini-second"), "{p}");
    assert_eq!(env.complete(&l, &directive(json!(["Gemini Main"]), "1+1=?")).await.0, 200);
    let hop2 = env.lease().await;
    assert_eq!(env.calls(), 0, "{}", hop2["prompt"]);
    env.complete(&hop2, "有两个同名的 Bot。").await;

    env.say("帮忙核实 2+2").await;
    let l = env.lease().await;
    assert_eq!(env.complete(&l, &directive(json!(["gemini-second"]), "2+2=?")).await.0, 200);
    env.lease().await;
    assert_eq!(env.calls(), 1);
    assert_eq!(env.runs()[0].target_route.bot_id, "gemini-second");
}

/// A bot the user named is the only one that may be asked.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn the_bots_the_user_names_are_the_ones_that_are_asked() {
    let env = Env::new().await;
    env.add_gemini("gemini-terms", "术语库", &env.gemini.url).await;
    env.gemini.requests.lock().unwrap().clear();
    let codes = async || {
        let msgs = env.bot_messages(&env.web).await;
        let refused = msgs.last().unwrap()["metadata"]["autonomousFriendCollaboration"]["rejectedTargets"].clone();
        refused.as_array().unwrap().iter().map(|r| r["errorCode"].as_str().unwrap().to_string()).collect::<Vec<_>>()
    };

    // Dot cannot be consulted. Grok may not send the message to someone else instead.
    env.ask("问一下 DotMain：1+1 等于几", &["术语库"]).await;
    let hop2 = env.lease().await;
    assert!(hop2["prompt"].as_str().unwrap().contains("用户点名的是其他 Bot"), "{}", hop2["prompt"]);
    env.complete(&hop2, "Dot 不能代为咨询。").await;
    assert_eq!(codes().await, ["TARGET_NOT_REQUESTED"]);

    // Several names, or one that fits several bots: nobody is asked, whatever Grok writes, and the
    // user is told how to say it.
    for text in [
        "问一下 Gemini Main 和 术语库，任选一个回答", "问一下 Gemini Main 或 术语库：1+1", "问一下 Gemini Main 和 术语库：1+1 等于几",
        "问一下 Gemini：1+1 等于几", "@Gemini Main @术语库 1+1", "ask either Gemini Main or 术语库", "/compare Gemini Main, 没有这个：1+1",
    ] {
        env.say(text).await;
        let l = env.lease().await;
        let p = l["prompt"].as_str().unwrap();
        assert!(p.contains("没有向任何 Bot 发送") && p.contains("/compare 名称1") && !p.contains(CONSULT), "{p}");
        assert_eq!(env.complete(&l, &directive(json!(["gemini-terms", "gemini-main"]), "1+1=?")).await.0, 200);
        let hop2 = env.lease().await;
        assert!(hop2["prompt"].as_str().unwrap().contains("还不明确"), "{}", hop2["prompt"]);
        env.complete(&hop2, "请说明是哪一个。").await;
        assert_eq!(codes().await, ["TARGET_UNCLEAR", "TARGET_UNCLEAR"], "{text}");
        assert_eq!((env.calls(), env.runs().len()), (0, 0), "{text}");
    }

    // A bot the question is about is not asked.
    for (n, text) in ["问一下 术语库：Gemini Main 是什么？", "@术语库：请解释 @Gemini Main 是什么意思"].into_iter().enumerate() {
        env.ask(text, &["术语库", "Gemini Main"]).await;
        env.complete(&env.lease().await, "好。").await;
        assert_eq!((env.calls(), codes().await), (n + 1, vec!["TARGET_NOT_REQUESTED".to_string()]), "{text}");
        assert!(env.runs().iter().all(|r| r.target_route.bot_id == "gemini-terms"), "{text}");
    }
    // Checking something twice is not a wish for several bots.
    env.ask("交叉验证一下这个结论：1+1=2", &["术语库", "Gemini Main"]).await;
    env.lease().await;
    assert_eq!(env.calls(), 3);
}

/// The first bot may have the message already. If it is withdrawn, or its result is unknown, a
/// retry that names another bot does not send the message there.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Superseded by Scheme B (RHEA-923 P1-8): Grok Direct DM is Main-session-only and strictly excluded from Hub relay_consult"]
async fn a_retry_never_moves_the_message_to_another_bot() {
    for case in ["withdrawn", "unknown"] {
        let env = Env::new().await;
        env.add_gemini("gemini-terms", "术语库", &env.gemini.url).await;
        env.gemini.requests.lock().unwrap().clear();
        if case == "unknown" {
            env.gemini.fail.store(500, Ordering::SeqCst);
        }
        let msg = env.say("青石条款是什么意思？").await;
        let l = env.lease().await;
        assert_eq!(env.complete(&l, &directive(json!(["术语库"]), "青石条款？")).await.0, 200);
        let hop2 = env.lease().await;
        env.update(&hop2, "complete", json!({"outcome":"failed","errorMessage":"x"})).await;
        env.gemini.fail.store(0, Ordering::SeqCst);
        if case == "withdrawn" {
            for b in env.hub().inner.write().unwrap().event_log.bots.iter_mut() {
                b.enabled &= b.route.bot_id != "gemini-terms";
            }
        }
        let before = env.calls();
        assert_eq!(env.retry(&msg).await.0, 200);
        let l = env.lease().await;
        assert_eq!(env.complete(&l, &directive(json!(["Gemini Main"]), "青石条款？")).await.0, 200);
        let hop2 = env.lease().await;
        let p = hop2["prompt"].as_str().unwrap();
        assert_eq!(env.calls(), before, "{case}");
        assert!(!p.contains(&env.gemini.marker), "{case}: {p}");
        assert_eq!(p.contains("之前咨询的目标已不可用"), case == "withdrawn", "{p}");
        assert_eq!(p.contains("术语库"), case == "unknown", "a withdrawn bot is not named: {p}");
        env.complete(&hop2, "没有结果。").await;
        let msgs = env.bot_messages(&env.web).await;
        let meta = &msgs.last().unwrap()["metadata"]["autonomousFriendCollaboration"];
        let code = if case == "withdrawn" { "PRIOR_TARGET_UNAVAILABLE" } else { "TARGET_LIMIT_EXCEEDED" };
        assert_eq!(meta["rejectedTargets"][0]["errorCode"], code, "{meta}");
        assert_eq!(meta["friendDmExchanges"].as_array().unwrap().len(), usize::from(case == "unknown"));
    }
}
