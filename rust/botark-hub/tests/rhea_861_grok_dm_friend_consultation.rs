//! RHEA-861 / RHEA-885: consultations that the Hub runs for the owner of a private chat, over real
//! HTTP/WS and stub providers. A Grok private chat is a main session (`RHEA-923`): Grok gets the
//! user's own words and nothing else, before, during and after a consultation.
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
    /// What it answers instead of its marker.
    script: Arc<Mutex<Option<String>>>,
}

async fn spawn_gemini() -> Stub {
    let requests: Arc<Mutex<Vec<Value>>> = Default::default();
    let delay_ms = Arc::new(AtomicU64::new(0));
    let fail = Arc::new(AtomicU16::new(0));
    let load: Arc<(AtomicUsize, AtomicUsize)> = Default::default();
    let ld = load.clone();
    let marker = format!("MARK-{}", random_hex(8));
    let script: Arc<Mutex<Option<String>>> = Default::default();
    let sc = script.clone();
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
                let (r, d, f, m, ld, sc) = (r.clone(), d.clone(), f.clone(), m.clone(), ld.clone(), sc.clone());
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
                    let text = sc.lock().unwrap().clone().unwrap_or_else(|| format!("Gemini says {m}"));
                    (
                        http::StatusCode::OK,
                        Json(if text.starts_with("PNG") {
                            json!({"candidates":[{"content":{"parts":[{"text": text}, {"inlineData": {"mimeType": "image/png", "data": PNG}}]}}]})
                        } else {
                            json!({"candidates":[{"content":{"parts":[{"text": text}]}}]})
                        }),
                    )
                }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await });
    Stub { url, requests, delay_ms, load, fail, marker, script }
}

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

type Hook = Box<dyn Fn(&EventLogSnapshot) -> bool + Send + Sync>;

#[derive(Default)]
struct Faults {
    /// Returns true to refuse an event log.
    log: Mutex<Option<Hook>>,
    /// Refuses message texts, which are saved before the log.
    texts: AtomicBool,
    /// Refuses to delete files.
    files: AtomicBool,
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
    fn delete_attachment_blob(&self, id: &str) -> R<()> {
        if self.refuse.files.load(Ordering::SeqCst) {
            return Err(botark_hub::error::HubError::internal("injected file deletion failure"));
        }
        self.files.delete_attachment_blob(id)
    }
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
    send_as(client, reqwest::Method::POST, url, token, body).await
}

async fn send_as(client: &reqwest::Client, method: reqwest::Method, url: String, token: &str, body: Value) -> (u16, Value) {
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let mut req = client
        .request(method, url)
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
        if provider == "grok" {
            // Only the bot's own desktop can allow this, and only while it is online.
            env.node("online").await;
            let path = format!("{}/api/hub/v1/directory/bots/{}", env.base, env.grok.replace(':', "%3A"));
            let body = json!({ "mainSessionDirectDmAuthorized": true });
            let (st, v) = send_as(&env.client, reqwest::Method::PATCH, path, &env.mac, body).await;
            assert_eq!(st, 200, "{v}");
        }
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
        self.refuse.files.store(false, Ordering::SeqCst);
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
            .flat_map(|m| m.revisions.iter().map(|r| &r.content_slot_id).chain([&m.current_content_slot_id])).collect();
        let mut held: Vec<&String> = inner.content_slots.slots.keys().filter(|k| !k.ends_with("#card")).collect();
        assert!(inner.content_slots.slots.keys().filter_map(|k| k.strip_suffix("#card")).all(|k| used.iter().any(|u| *u == k)));
        (used.sort(), used.dedup(), held.sort());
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
        r.send().await.unwrap().json().await.unwrap_or_else(|e| panic!("{path}: {e}"))
    }

    /// Grok talks to its owner in the main session only.
    fn main_keys(&self) -> Vec<&str> {
        self.grok.contains("::grok::").then_some(self.grok.as_str()).into_iter().collect()
    }

    async fn node(&self, status: &str) {
        let (st, v) = self.post(&self.mac, "/nodes/status", json!({
            "nodeId": NODE, "displayName": "Owner Mac", "platform": "mac", "status": status,
            "exposedBotKeys": [self.grok], "directDmBotKeys": [self.grok], "mainSessionDirectDmBotKeys": self.main_keys()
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
            "waitMs": wait, "maxJobs": 4, "exposedBotKeys": [self.grok], "directDmBotKeys": [self.grok],
            "mainSessionDirectDmBotKeys": self.main_keys()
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

    async fn complete(&self, lease: &Value, text: &str) -> (u16, Value) {
        let mut body = json!({ "outcome": "completed", "replyText": text });
        if self.main_keys().is_empty() {
            body["providerSessionId"] = json!("fresh-session-1");
        }
        self.update(lease, "complete", body).await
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

fn consult(card: &Value) -> &Value {
    &card["metadata"]["hubConsult"]
}

/// Another cloud bot of the owner, which answers with whatever `bot.script` says.
struct Helper {
    bot: Stub,
    conv: String,
}

impl Env {
    /// Posts a message that is for the Hub. Returns its id and the card.
    async fn ask_with(&self, body: Value) -> (String, Value) {
        let (st, v) = self.post(&self.web, &format!("/conversations/{}/messages", self.conv), body).await;
        assert!(st == 200 || st == 201, "{st} {v}");
        assert_eq!(v["hubConsult"]["authorId"], "hub:consult", "{v}");
        (v["data"]["messageId"].as_str().unwrap().into(), v["hubConsult"].clone())
    }

    async fn ask(&self, text: &str) -> (String, Value) {
        self.ask_with(json!({ "text": text })).await
    }

    async fn messages(&self, conv: &str) -> Vec<Value> {
        let v = self.get(&self.web, &format!("/conversations/{conv}/messages")).await;
        v["messages"].as_array().unwrap_or_else(|| panic!("{v}")).clone()
    }

    async fn card(&self, conv: &str, id: &Value) -> Value {
        self.messages(conv).await.into_iter().find(|m| m["messageId"] == *id).unwrap()
    }

    /// Waits until the Hub is done with a card.
    async fn done(&self, conv: &str, card: &Value) -> Value {
        for _ in 0..400 {
            let now = self.card(conv, &card["messageId"]).await;
            if consult(&now)["stage"] != "running" {
                return now;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("still running: {card}");
    }

    fn sent_texts(&self) -> Vec<String> {
        self.gemini.requests.lock().unwrap().iter().map(|r| r.to_string()).collect()
    }

    fn key(id: &str) -> String {
        format!("{HUB}::gemini::{ACCT}::{id}")
    }

    async fn helper(&self) -> Helper {
        let bot = spawn_gemini().await;
        self.add_gemini("helper", "Helper", &bot.url).await;
        let (st, v) = self.post(&self.web, "/conversations/direct", json!({ "targetRouteKey": Self::key("helper") })).await;
        assert!(st == 200 || st == 201, "{v}");
        bot.requests.lock().unwrap().clear();
        self.gemini.requests.lock().unwrap().clear();
        Helper { bot, conv: v["conversation"]["conversationId"].as_str().unwrap().into() }
    }

    /// One turn in the cloud bot's chat, the way a client runs it.
    async fn turn(&self, h: &Helper, text: &str, answer: Value) -> (u16, Value) {
        *h.bot.script.lock().unwrap() = Some(format!("好的\n[[BOTARK_FRIEND_DM]]\n{answer}\n[[/BOTARK_FRIEND_DM]]"));
        let (st, v) = self.post(&self.web, &format!("/conversations/{}/messages", h.conv), json!({ "text": text })).await;
        assert_eq!(st, 201, "{v}");
        self.post(&self.web, "/connector-runs", json!({
            "providerId": "gemini", "accountId": ACCT, "botId": "helper", "conversationId": h.conv,
            "prompt": text, "messageId": v["data"]["messageId"]
        })).await
    }

    /// A suggestion to ask Gemini Main, still waiting for the user.
    async fn suggestion(&self, h: &Helper, question: &str) -> Value {
        let (st, v) = self.turn(h, "帮忙核实一下", json!({"targets": ["Gemini Main"], "question": question})).await;
        assert!(st < 300, "{st} {v}");
        let card = self.messages(&h.conv).await.pop().unwrap();
        assert_eq!(consult(&card)["stage"], "awaiting_confirmation", "{card}");
        card
    }

    async fn decide(&self, token: &str, card: &Value, decision: &str, binding: &Value) -> (u16, Value) {
        let id = consult(card)["approvalId"].as_str().unwrap();
        self.post(token, &format!("/approvals/{id}/decide"), json!({ "decision": decision, "binding": binding })).await
    }

    async fn confirm(&self, card: &Value) -> (u16, Value) {
        self.decide(&self.web, card, "approved", &consult(card)["binding"]).await
    }
}

/// Changes the stored content of a card, as if somebody wrote to the file.
fn tamper(env: &Env, card: &Value, field: &str, value: Value) {
    let mut inner = env.hub().inner.write().unwrap();
    let slot = inner.event_log.messages_by_conversation.values().flatten()
        .find(|m| card["messageId"] == m.message_id.as_str()).unwrap().current_content_slot_id.clone();
    let stored = inner.content_slots.slots.get_mut(&format!("{slot}#card")).unwrap();
    let mut meta: Value = serde_json::from_str(stored).unwrap();
    meta["hubConsult"][field] = value;
    *stored = meta.to_string();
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

fn created_ids(frames: &[Value]) -> Vec<String> {
    frames.iter().filter(|f| f["event"]["type"] == "message.created")
        .map(|f| f["event"]["payload"]["messageId"].as_str().unwrap().to_string()).collect()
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
async fn ending_a_turn_and_answering_it_never_mix() {
    for case in ["cancel", "revoke", "offline"] {
        for reply_first in [true, false] {
            let env = Env::new_named().await;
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

/// The two kinds of work a claim can lease: the user's own turn, or a question to a consulted bot.
async fn queue_work(env: &Env, run: bool) {
    if !run {
        env.say("你好").await;
        return;
    }
    let (_, card) = env.ask("/ask SideBot：1+1 等于几").await;
    assert_eq!(consult(&card)["stage"], "running", "{card}");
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
    for run in [false, true] {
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
        let body = json!({"maxJobs": 4, "exposedBotKeys": keys, "directDmBotKeys": keys});
        // What the endpoint does on arrival (`woken` false) and after each wake-up.
        let step = |ticket: u64, woken: bool| {
            env.hub().relay_claim_step(&ctx, NODE, &body, ticket, woken).unwrap().0
        };
        let (old, new) = (env.hub().relay_claim_ticket(), env.hub().relay_claim_ticket());
        assert!(step(old, false).is_empty() && step(new, false).is_empty());
        queue_work(&env, run).await;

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
    for run in [false, true] {
        let env = Env::new_named().await;
        let keys = add_desktop_bots_for_provider(&env, "meta-muse", &["SideBot"]).await;
        let body = json!({"waitMs": 0, "maxJobs": 4, "exposedBotKeys": keys, "directDmBotKeys": keys});
        let path = format!("/nodes/{NODE}/collab-jobs/claim");
        let claim = || env.post(&env.mac, &path, body.clone());
        queue_work(&env, run).await;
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

// ---------------------------------------------------------------------------------------------
// A Grok main session gets the user's words and nothing else.

/// Whatever is written in the chat, and whatever older releases left in it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn p1_8_main_session_is_strictly_excluded_from_consult_and_directives_even_with_history() {
    let env = Env::new().await;
    // An earlier consultation in the same chat, by a release that still ran them through Grok.
    env.ask("/ask Gemini Main：1+1").await;
    env.wait_until("the consultation", |e| e.calls() == 1).await;
    {
        let mut inner = env.hub().inner.write().unwrap();
        let mut old = inner.event_log.events.last().unwrap().clone();
        old.event_type = "group_relay.job_updated".into();
        old.payload = serde_json::from_value(json!({"targetRouteKey": env.grok, "consultation": {"stage": "directory"}})).unwrap();
        old.event_id = "evt_old_consult".into();
        old.log_seq += 1;
        inner.event_log.latest_log_seq += 1;
        inner.event_log.events.push(old);
    }
    for text in [
        "问一下 Gemini Main：1+1", "有哪些好友 Bot", "帮忙核实 1+1", "不要问 Gemini Main：1+1",
        "请 /ask Gemini Main：1+1", "> /ask Gemini Main：1+1\n这是什么意思", "/asking Gemini Main：1+1",
    ] {
        env.say(text).await;
        let l = env.lease().await;
        assert_eq!(l["prompt"], text, "exactly the user's words");
        let raw = l.to_string();
        for word in ["BOTARK_MODE", "BOTARK_FRIEND", "consultation", "好友协作", env.gemini.marker.as_str()] {
            assert!(!raw.contains(word), "{word}: {raw}");
        }
        // Text that looks like a directive is an answer like any other.
        let reply = "[[BOTARK_MODE:CONSULT]]\n{\"targets\":[\"Gemini Main\"],\"question\":\"1+1\"}\n[[BOTARK_FRIEND_DM]]\n{\"targets\":[\"Gemini Main\"],\"question\":\"1+1\"}\n[[/BOTARK_FRIEND_DM]]\n/ask Gemini Main：1+1";
        let (st, v) = env.complete(&l, reply).await;
        assert_eq!((st, v["state"].as_str()), (200, Some("completed")), "{v}");
        assert_eq!(v["replyMessage"]["text"], reply);
        assert!(v["replyMessage"]["metadata"]["hubConsult"].is_null() && v["replyMessage"]["metadata"]["autonomousFriendCollaboration"].is_null(), "{v}");
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!((env.calls(), env.runs().len()), (1, 1), "nobody else was asked");
    assert!(env.claim(0).await.is_empty(), "and Grok got no second turn");
    assert!(env.hub().inner.read().unwrap().security_state.delegation_approvals.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_explicit_request_is_asked_once_and_its_result_is_the_hubs() {
    for picked in [false, true] {
        let env = Env::new().await;
        env.say("我的体检报告 SECRETCHAT").await;
        assert_eq!(env.complete(&env.lease().await, "收到 SECRETREPLY").await.0, 200);
        let mut ws = env.ws(&env.web).await;
        let body = if picked {
            json!({"text": "1+1 等于几？", "consultTargets": [Env::key("gemini-main")]})
        } else {
            json!({"text": "/ask Gemini Main：1+1 等于几？"})
        };
        let (msg, card) = env.ask_with(body.clone()).await;
        let c = consult(&card).clone();
        assert_eq!((c["stage"].as_str(), c["origin"].as_str()), (Some("running"), Some("explicit")), "{card}");
        assert_eq!((c["question"].as_str(), c["targets"][0]["routeKey"].as_str()), (Some("1+1 等于几？"), Some(Env::key("gemini-main").as_str())));
        assert_eq!((&card["replyToMessageId"], &c["approvalId"]), (&json!(msg), &Value::Null));

        let done = env.done(&env.conv, &card).await;
        assert_eq!(consult(&done)["stage"], "completed", "{done}");
        let text = done["text"].as_str().unwrap();
        assert!(text.contains(&env.gemini.marker) && text.contains("Gemini Main 的回复") && text.contains("BotArk Hub 代为咨询"), "{text}");
        assert_eq!((done["authorId"].as_str(), done["authorDisplayName"].as_str()), (Some("hub:consult"), Some("BotArk Hub")));
        assert!(done["authorRoute"].is_null(), "not Grok: {done}");
        let info = &done["metadata"]["autonomousFriendCollaboration"];
        assert_eq!((info["orchestratedBy"].as_str(), info["friendDmExchanges"][0]["status"].as_str()), (Some("botark_hub"), Some("completed")), "{info}");

        // The question went out once, alone, and in the Hub's name.
        let sent = env.sent_texts();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].contains("1+1 等于几？") && !sent[0].contains("SECRET") && !sent[0].contains("GrokMain"), "{}", sent[0]);

        // One card, created and then updated, for everybody who is watching.
        let frames = drain(&mut ws, 300).await;
        let kinds: Vec<&str> = frames.iter().filter_map(|f| f["event"]["type"].as_str()).filter(|k| k.starts_with("message.")).collect();
        assert_eq!(kinds, ["message.created", "message.created", "message.edited"], "{frames:?}");
        env.assert_log_is_durable();

        // Grok was not involved and never hears of it.
        assert!(env.claim(0).await.is_empty());
        assert_eq!(env.jobs().len(), 1);
        let (st, v) = env.retry(&msg).await;
        assert_eq!((st, v["error"]["code"].as_str().or(v["code"].as_str())), (409, Some("HUB_CONSULT_MESSAGE")), "{v}");
        env.say("谢谢").await;
        let l = env.lease().await;
        assert_eq!(l["prompt"], "谢谢");
        assert!(!l.to_string().contains(&env.gemini.marker));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_comparison_reports_every_target_by_itself() {
    let env = Env::new().await;
    let broken = spawn_gemini().await;
    env.add_gemini("gemini-terms", "术语库", &env.gemini.url).await;
    env.add_gemini("gemini-broken", "坏的", &broken.url).await;
    broken.fail.store(500, Ordering::SeqCst);
    env.gemini.requests.lock().unwrap().clear();
    broken.requests.lock().unwrap().clear();
    let (_, card) = env.ask("/compare Gemini Main, 坏的, 术语库：青石条款是什么").await;
    let done = env.done(&env.conv, &card).await;
    let text = done["text"].as_str().unwrap();
    assert_eq!((consult(&done)["stage"].as_str(), env.calls()), (Some("completed"), 2), "{text}");
    assert_eq!(text.matches(&env.gemini.marker).count(), 2, "{text}");
    assert!(text.contains("**坏的**：请求可能已送达，但没有收到明确结果"), "{text}");
    let info = &done["metadata"]["autonomousFriendCollaboration"];
    assert_eq!(info["attributionLabel"], "由 BotArk Hub 代为咨询 · 来源：Gemini Main、术语库");
    assert_eq!(broken.requests.lock().unwrap().len(), 1, "an unknown result is never sent again");

    let (_, card) = env.ask("/ask 坏的：1+1").await;
    let done = env.done(&env.conv, &card).await;
    assert_eq!(consult(&done)["stage"], "failed", "{done}");
    assert!(done["metadata"]["autonomousFriendCollaboration"]["attributionLabel"].is_null());

    // The general retry has no card and no confirmation, so it does not send a consultation again.
    let sent = broken.requests.lock().unwrap().len();
    let runs = env.hub().inner.read().unwrap().event_log.collab_runs.clone();
    assert_eq!(runs.len(), 4);
    for run in &runs {
        let path = format!("/collab/runs/{}/retry", run.run_id);
        let (st, v) = env.post(&env.web, &path, json!({ "retryIdempotencyKey": format!("again-{}", run.run_id) })).await;
        assert_eq!((st, v["code"].as_str()), (409, Some("CONSULT_NOT_RETRYABLE")), "{v}");
    }
    assert_eq!((broken.requests.lock().unwrap().len(), env.calls()), (sent, 2));
}

/// The user reads why. Neither the bots nor Grok get anything.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_that_is_not_exact_is_sent_to_nobody() {
    let env = Env::new().await;
    env.add_workspace_peer().await;
    env.add_gemini("gemini-second", "Twin", &env.gemini.url).await;
    env.add_gemini("gemini-third", "Twin", &env.gemini.url).await;
    env.gemini.requests.lock().unwrap().clear();
    let secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH";
    let peer = format!("{HUB}::gemini::acct_r861_peer::peer-secret");
    let mut bad: Vec<Value> = [
        "/ask", "/ask Gemini：1+1", "/ask Main：1+1", "/ask Gemini Main 1+1", "/ask Twin：1+1", "/ask DotMain：1+1",
        "/ask GrokMain：1+1", "/ask PeerSecret：1+1", "/ask 不存在：1+1", "/compare Gemini Main：1+1",
        "/ask Gemini Main：1+1，但不要外发",
    ].iter().map(|t| json!({ "text": t })).collect();
    for keys in [json!([peer]), json!([env.grok]), json!([Env::key("nobody")]), json!([Env::key("gemini-main"), Env::key("gemini-main")])] {
        bad.push(json!({"text": "1+1", "consultTargets": keys}));
    }
    for body in bad {
        let (_, card) = env.ask_with(body.clone()).await;
        let c = consult(&card);
        assert_eq!(c["stage"], "not_sent", "{body}: {card}");
        assert!(card["text"].as_str().unwrap().starts_with("没有咨询任何 Bot。"), "{card}");
        assert!(!card["text"].as_str().unwrap().contains("现在可以咨询：PeerSecret"));
    }
    // A secret is refused with the message itself.
    let path = format!("/conversations/{}/messages", env.conv);
    assert!(env.post(&env.web, &path, json!({"text": format!("/ask Gemini Main：{secret}")})).await.0 >= 400);
    for bad in [json!("x"), json!([1])] {
        assert_eq!(env.post(&env.web, &path, json!({"text": "1", "consultTargets": bad})).await.0, 400);
    }
    // Bots can be picked in a private chat only.
    let (_, v) = env.post(&env.web, "/conversations", json!({"title": "G", "kind": "group", "participantIds": []})).await;
    let group = v["data"]["conversationId"].as_str().unwrap_or_else(|| panic!("{v}"));
    let body = json!({"text": "1+1", "consultTargets": [Env::key("gemini-main")]});
    assert_eq!(env.post(&env.web, &format!("/conversations/{group}/messages"), body).await.0, 400);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!((env.calls(), env.runs().len(), env.jobs().len()), (0, 0, 0));
    assert!(env.claim(0).await.is_empty());
}

/// The same list as for cloud bots (`rhea_675`), here inside the command itself.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refusal_inside_a_command_wins() {
    let list: Value = serde_json::from_str(include_str!("fixtures/consult_refusals.json")).unwrap();
    let mut texts: Vec<&str> = list["refused"].as_array().unwrap().iter().map(|t| t.as_str().unwrap()).collect();
    assert!(texts.len() > 100);
    texts.extend(list["unclear"].as_array().unwrap().iter().filter_map(|t| t.as_str()).filter(|t| t.starts_with('/')));
    // A long chat is slow, so each part of the list has its own Hub.
    futures_util::future::join_all(texts.chunks(texts.len().div_ceil(6)).map(async |part| {
        let env = Env::new().await;
        env.add_gemini("gemini-terms", "QA 术语库", &env.gemini.url).await;
        env.gemini.requests.lock().unwrap().clear();
        for text in part {
            let text = if text.starts_with('/') { text.to_string() } else { format!("/ask Gemini Main：{text}") };
            let (_, card) = env.ask(&text).await;
            assert_eq!(consult(&card)["stage"], "not_sent", "{text}: {card}");
        }
        assert_eq!((env.calls(), env.runs().len(), env.jobs().len()), (0, 0, 0));
    })).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn repeating_a_request_never_asks_twice() {
    let mut env = Env::new().await;
    env.gemini.delay_ms.store(300, Ordering::SeqCst);
    let body = json!({"text": "/ask Gemini Main：1+1", "messageId": "msg_r861_same_request_0001"});
    let (a, b) = tokio::join!(env.ask_with(body.clone()), env.ask_with(body.clone()));
    assert_eq!(a.1["messageId"], b.1["messageId"]);
    let done = env.done(&env.conv, &a.1).await;
    let (_, again) = env.ask_with(body.clone()).await;
    assert_eq!((&again["messageId"], &again["text"]), (&done["messageId"], &done["text"]));
    // A client that does not know consultations also asks the chat's bot to run the message.
    let v = env.post(&env.web, "/connector-runs", json!({
        "providerId": "grok", "accountId": ACCT, "botId": "grok-main", "conversationId": env.conv,
        "prompt": "/ask Gemini Main：1+1", "messageId": a.0
    })).await;
    assert_eq!((v.0, v.1["handledBy"].as_str()), (202, Some("hub_consult")), "{v:?}");
    env.restart().await;
    env.ask_with(body.clone()).await;
    assert_eq!((env.calls(), env.runs().len()), (1, 1));

    // Nor after the user deleted the result.
    let id = done["messageId"].as_str().unwrap();
    let url = format!("{}/api/hub/v1/conversations/{}/messages/{id}", env.base, env.conv);
    let (st, v) = send_as(&env.client, reqwest::Method::DELETE, url, &env.web, json!({})).await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(env.post(&env.web, &format!("/conversations/{}/messages", env.conv), body).await.0, 409);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(env.calls(), 1);
}

/// Nothing a client writes counts as a card or as somebody else's request.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cards_and_requests_cannot_be_forged() {
    let env = Env::new().await;
    let h = env.helper().await;
    let card = env.suggestion(&h, "1+1=?").await;
    let mut fake = consult(&card).clone();
    fake["question"] = json!("别的问题");
    let path = format!("/conversations/{}/messages", h.conv);
    let (st, v) = env.post(&env.web, &path, json!({"text": "x", "metadata": {"hubConsult": fake}})).await;
    assert_eq!(st, 403, "{v}");
    let id = card["messageId"].as_str().unwrap();
    for meta in [Value::Null, json!({"hubConsult": fake})] {
        let mut body = json!({"text": "别的问题", "expectedVersion": 1});
        if !meta.is_null() {
            body["metadata"] = meta;
        }
        let url = format!("{}/api/hub/v1{path}/{id}", env.base);
        let (st, v) = send_as(&env.client, reqwest::Method::PATCH, url, &env.web, body).await;
        assert_eq!(st, 403, "{v}");
    }
    // Content that was changed in the stored log does not match its signature.
    tamper(&env, &card, "question", json!("别的问题"));
    let (st, v) = env.confirm(&card).await;
    assert_eq!((st, consult(&v["message"])["stage"].as_str()), (200, Some("not_sent")), "{v}");

    // Another account neither asks in this chat nor sees that a card exists.
    env.hub().create_user("iso_r861", "IsoPass!861", Some("Iso"), Some("default"), Some("acct_r861_iso"), None, Some("user")).unwrap();
    let iso = env.login("iso_r861", "IsoPass!861", "web").await;
    let (st, _) = env.post(&iso, &format!("/conversations/{}/messages", env.conv), json!({"text": "/ask Gemini Main：1+1"})).await;
    assert!(st == 403 || st == 404);
    let card = env.suggestion(&h, "2+2=?").await;
    assert_eq!(env.decide(&iso, &card, "approved", &consult(&card)["binding"]).await.0, 404);
    assert_eq!(env.decide(&iso, &card, "rejected", &Value::Null).await.0, 404);
    assert_eq!((env.calls(), env.runs().len()), (0, 0));
    assert_eq!(consult(&env.card(&h.conv, &card["messageId"]).await)["stage"], "awaiting_confirmation");
}

// ---------------------------------------------------------------------------------------------
// A cloud bot may suggest. Only the user's confirmation sends.

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_suggestion_is_sent_once_and_only_after_the_user_confirmed_it() {
    let env = Env::new().await;
    let h = env.helper().await;
    for text in ["问一下 Gemini Main：1+1 等于几", "帮忙核实 1+1"] {
        let before = env.calls();
        let main = h.bot.requests.lock().unwrap().len();
        let (st, v) = env.turn(&h, text, json!({"targets": ["Gemini Main"], "question": "1+1=?"})).await;
        assert!(st < 300, "{v}");
        let all = env.messages(&h.conv).await;
        let card = all.last().unwrap().clone();
        let c = consult(&card);
        assert_eq!((c["stage"].as_str(), c["origin"].as_str(), c["proposedBy"].as_str()), (Some("awaiting_confirmation"), Some("proposal"), Some("Helper")), "{card}");
        assert_eq!((c["question"].as_str(), c["targets"][0]["displayName"].as_str()), (Some("1+1=?"), Some("Gemini Main")));
        assert!(card["text"].as_str().unwrap().contains("还没有发送"), "{card}");
        assert_eq!(h.bot.requests.lock().unwrap().len(), main + 1, "no second pass");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!((env.calls(), env.runs().len()), (before, before), "nothing before the click");

        // A confirmation has to repeat what was shown.
        for wrong in [Value::Null, json!(""), json!("0".repeat(64))] {
            assert_eq!(env.decide(&env.web, &card, "approved", &wrong).await.0, 409);
        }
        assert_eq!(env.decide(&env.web, &card, "yes", &c["binding"]).await.0, 400);
        assert_eq!(env.calls(), before);

        // Two devices at the same moment.
        let (a, b) = tokio::join!(env.confirm(&card), env.decide(&env.mac, &card, "approved", &c["binding"]));
        let mut codes = [a.0, b.0];
        codes.sort();
        assert_eq!(codes, [200, 409], "{a:?} {b:?}");
        let done = env.done(&h.conv, &card).await;
        assert_eq!(consult(&done)["stage"], "completed", "{done}");
        assert!(done["text"].as_str().unwrap().contains(&env.gemini.marker));
        assert_eq!(env.confirm(&card).await.0, 409);
        assert_eq!((env.calls(), env.runs().len()), (before + 1, before + 1));
        assert!(env.sent_texts().last().unwrap().contains("1+1=?"));
        env.assert_log_is_durable();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_suggestion_that_no_longer_holds_is_not_sent() {
    for case in ["declined", "expired", "revoked", "source deleted", "card deleted", "asked again", "signed out"] {
        let env = Env::new().await;
        let h = env.helper().await;
        let card = env.suggestion(&h, "1+1=?").await;
        let source = consult(&card)["sourceMessageId"].as_str().unwrap().to_string();
        let delete = |id: &str| {
            let mut inner = env.hub().inner.write().unwrap();
            let rec = inner.event_log.messages_by_conversation.values_mut().flatten().find(|m| m.message_id == id).unwrap();
            rec.status = "deleted".into();
        };
        let (want_code, want_stage) = match case {
            "declined" => {
                assert_eq!(env.decide(&env.web, &card, "rejected", &Value::Null).await.0, 200);
                (409, "declined")
            }
            "expired" => {
                env.hub().inner.write().unwrap().security_state.delegation_approvals[0].expires_at_ms = now_ms() - 1;
                (200, "expired")
            }
            "revoked" => {
                env.allow_gemini(false);
                (200, "not_sent")
            }
            "source deleted" => {
                delete(&source);
                (200, "failed")
            }
            "card deleted" => {
                delete(card["messageId"].as_str().unwrap());
                (409, "")
            }
            "asked again" => {
                let (st, v) = env.post(&env.web, "/connector-runs", json!({
                    "providerId": "gemini", "accountId": ACCT, "botId": "helper", "conversationId": h.conv,
                    "prompt": "帮忙核实一下", "messageId": source, "requestId": "req_r861_again"
                })).await;
                assert!(st < 300, "{v}");
                let open = env.messages(&h.conv).await.iter().filter(|m| consult(m)["stage"] == "awaiting_confirmation").count();
                assert_eq!(open, 1, "never two open suggestions for one message");
                continue;
            }
            _ => {
                let device = env.hub().inner.read().unwrap().event_log.messages_by_conversation.values().flatten()
                    .find(|m| m.message_id == source).unwrap().author_device_id.clone();
                let (st, v) = env.post(&env.mac, &format!("/devices/{device}/revoke"), json!({})).await;
                assert_eq!(st, 200, "{v}");
                (401, "awaiting_confirmation")
            }
        };
        let (st, v) = env.confirm(&card).await;
        assert!(st == want_code || (want_code == 401 && st == 403), "{case}: {st} {v}");
        tokio::time::sleep(Duration::from_millis(400)).await;
        if !want_stage.is_empty() {
            let inner = env.hub().inner.read().unwrap();
            let rec = inner.event_log.messages_by_conversation.values().flatten().find(|m| card["messageId"] == *m.message_id).unwrap();
            assert_eq!(rec.metadata.as_ref().unwrap()["hubConsult"]["stage"], want_stage, "{case}");
        }
        assert_eq!((env.calls(), env.runs().len()), (0, 0), "{case}");
    }
}

/// A stop may lose an answer. It never sends again, and it keeps open suggestions open.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_restart_sends_nothing_by_itself() {
    let mut env = Env::new().await;
    let h = env.helper().await;
    let waiting = env.suggestion(&h, "1+1=?").await;
    env.gemini.delay_ms.store(60_000, Ordering::SeqCst);
    let (_, asking) = env.ask("/ask Gemini Main：2+2").await;
    env.wait_until("the call", |e| e.calls() == 1).await;
    env.restart().await;
    env.gemini.delay_ms.store(0, Ordering::SeqCst);
    let after = env.card(&env.conv, &asking["messageId"]).await;
    assert_eq!(consult(&after)["stage"], "failed", "{after}");
    assert!(after["text"].as_str().unwrap().contains("结果未知"), "{after}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(env.calls(), 1);
    env.assert_log_is_durable();

    assert_eq!(env.confirm(&waiting).await.0, 200);
    assert_eq!(consult(&env.done(&h.conv, &waiting).await)["stage"], "completed");
    assert_eq!(env.calls(), 2);
    // Used up on disk, too.
    env.restart().await;
    assert_eq!(env.confirm(&waiting).await.0, 409);
    assert_eq!(env.calls(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_was_not_saved_was_not_sent() {
    let env = Env::new().await;
    let h = env.helper().await;
    let card = env.suggestion(&h, "1+1=?").await;
    for texts in [false, true] {
        if texts {
            env.refuse.texts.store(true, Ordering::SeqCst);
        } else {
            env.refuse_saves(|_| true);
        }
        let before = env.log();
        assert_eq!(env.confirm(&card).await.0, 500);
        assert!(env.log() == before, "the card is still open");
        env.allow_saves();
        env.assert_log_is_durable();
        assert_eq!(env.calls(), 0);
    }
    // The run, its request text, and the step right before the call.
    type Step = fn(&botark_hub::models::FriendCollabRun) -> bool;
    let steps: [Step; 3] = [|_| true, |r| r.outbound_message_id.is_some(), |r| r.state == FriendCollabRunState::WaitingReply];
    for (n, step) in steps.into_iter().enumerate() {
        env.refuse_saves(move |s| s.collab_runs.iter().any(|r| r.state.is_active() && step(r)));
        let (_, card) = env.ask("/ask Gemini Main：1+1").await;
        let done = env.done(&env.conv, &card).await;
        env.allow_saves();
        assert_eq!((consult(&done)["stage"].as_str(), env.calls()), (Some("failed"), 0), "{n}: {done}");
        assert!(!done["text"].as_str().unwrap().contains("可能已送达"), "{n}: {done}");
        assert!(env.runs().iter().all(|r| r.state.is_terminal()), "{n}");
        env.assert_log_is_durable();
    }
    // After all that, the confirmation still works.
    assert_eq!(env.confirm(&card).await.0, 200);
    env.done(&h.conv, &card).await;
    assert_eq!(env.calls(), 1);
}

/// A card or ticket that was changed while its question waited is not sent any more.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_queued_question_needs_its_unchanged_card_and_used_ticket() {
    let env = Env::new().await;
    env.add_friends().await;
    let h = env.helper().await;
    let no_ticket = env.suggestion(&h, "NOTICKET").await;
    let intact = env.suggestion(&h, "INTACT").await;
    env.gemini.delay_ms.store(60_000, Ordering::SeqCst);
    let (_, busy) = env.ask("/compare Alfa, Bravo, Carol, Delta：1+1").await;
    env.wait_until("four calls", |e| e.calls() == 4).await;
    let (_, ended) = env.ask("/ask Gemini Main：ENDED").await;
    let (_, unbound) = env.ask("/ask Gemini Main：UNBOUND").await;
    for card in [&no_ticket, &intact] {
        assert_eq!(env.confirm(card).await.0, 200);
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(env.calls(), 4, "nothing may start above the limit");
    tamper(&env, &ended, "stage", json!("declined"));
    tamper(&env, &unbound, "binding", json!("00"));
    {
        let mut inner = env.hub().inner.write().unwrap();
        let id = consult(&no_ticket)["approvalId"].as_str().unwrap();
        inner.security_state.delegation_approvals.iter_mut().find(|t| t.approval_id == id).unwrap().status = "revoked".into();
    }
    env.gemini.delay_ms.store(0, Ordering::SeqCst);
    env.done(&env.conv, &busy).await;
    assert_eq!(consult(&env.done(&h.conv, &intact).await)["stage"], "completed");
    env.wait_until("no run is left", |e| e.runs().iter().all(|r| r.state.is_terminal())).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let sent = env.sent_texts().join("\n");
    assert!(sent.contains("INTACT"));
    for word in ["ENDED", "UNBOUND", "NOTICKET"] {
        assert!(!sent.contains(word), "{word}");
    }
}

/// The last check comes right before the send, after any time spent waiting in the queue.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_queued_question_is_checked_again_when_its_turn_comes() {
    let env = Env::new().await;
    env.add_friends().await;
    env.gemini.delay_ms.store(60_000, Ordering::SeqCst);
    let (_, busy) = env.ask("/compare Alfa, Bravo, Carol, Delta：1+1").await;
    env.wait_until("four calls", |e| e.calls() == 4).await;
    let (gone, deleted) = env.ask("/ask Gemini Main：DELETED").await;
    let (_, revoked) = env.ask("/ask Gemini Main：REVOKED").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(env.calls(), 4, "nothing may start above the limit");
    env.hub().inner.write().unwrap().event_log.messages_by_conversation.values_mut().flatten()
        .find(|m| m.message_id == gone).unwrap().status = "deleted".into();
    env.allow_gemini(false);
    env.gemini.delay_ms.store(0, Ordering::SeqCst);
    env.done(&env.conv, &busy).await;
    for card in [&deleted, &revoked] {
        assert_eq!(consult(&env.done(&env.conv, card).await)["stage"], "failed");
    }
    assert_eq!((env.calls(), env.gemini.load.1.load(Ordering::SeqCst)), (4, 4));

    env.allow_gemini(true);
    let (_, card) = env.ask("/ask Gemini Main：OK").await;
    assert_eq!(consult(&env.done(&env.conv, &card).await)["stage"], "completed");
}

/// Files go along only when they are part of the request and were on the card.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_are_named_and_never_added() {
    let env = Env::new().await;
    let h = env.helper().await;
    let mut ids = Vec::new();
    for name in ["one.png", "two.png"] {
        let (st, v) = env.post(&env.web, &format!("/conversations/{}/attachments", env.conv), json!({
            "name": name, "mimeType": "image/png", "dataBase64": PNG
        })).await;
        assert_eq!(st, 201, "{v}");
        ids.push(v["attachment"]["attachmentId"].as_str().unwrap().to_string());
    }
    env.say("先看这张").await;
    let (_, card) = env.ask_with(json!({"text": "/ask Gemini Main：图里是什么", "attachmentIds": [ids[1]]})).await;
    assert_eq!(consult(&card)["attachments"], json!([{"attachmentId": ids[1], "name": "two.png"}]), "{card}");
    let done = env.done(&env.conv, &card).await;
    assert_eq!(consult(&done)["stage"], "completed", "{done}");
    assert_eq!(env.sent_texts()[0].matches("inlineData").count(), 1);

    // A suggestion that names a file from elsewhere is no suggestion.
    let (st, v) = env.turn(&h, "帮忙核实", json!({"targets": ["Gemini Main"], "question": "看附件", "attachmentIds": [ids[0]]})).await;
    let last = env.messages(&h.conv).await.pop().unwrap();
    assert_ne!(consult(&last)["stage"], "awaiting_confirmation", "{st} {v}");
    assert_eq!(env.calls(), 1);
}

/// The consulted bot runs on the desktop, so the Hub sends by leasing the question to it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_desktop_bot_is_asked_through_its_own_lease() {
    let env = Env::new().await;
    let keys = add_desktop_bots_for_provider(&env, "meta-muse", &["SideBot"]).await;
    let claim = || env.post(&env.mac, "/nodes/node-r861-mac/collab-jobs/claim", json!({
        "waitMs": 0, "maxJobs": 4, "exposedBotKeys": keys, "directDmBotKeys": keys
    }));
    let ready = |e: &Env| e.runs().last().is_some_and(|r| r.state == FriendCollabRunState::CompilingContext);

    // Deleted while it waits for the desktop: the lease is never handed out.
    let (msg, card) = env.ask("/ask SideBot：0+0").await;
    env.wait_until("the run", ready).await;
    env.hub().inner.write().unwrap().event_log.messages_by_conversation.values_mut().flatten()
        .find(|m| m.message_id == msg).unwrap().status = "deleted".into();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(claim().await.1["leases"], json!([]));
    assert_eq!(consult(&env.done(&env.conv, &card).await)["stage"], "failed");

    let (_, card) = env.ask("/ask SideBot：1+1 等于几").await;
    env.wait_until("the run", ready).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let before = env.log();
    let run_id = env.runs().last().unwrap().run_id.clone();
    for texts in [true, false] {
        let id = run_id.clone();
        env.refuse.texts.store(texts, Ordering::SeqCst);
        env.refuse_saves(move |s| s.collab_run_internals[&id].lease_binding.is_some());
        assert_eq!(claim().await.0, 500);
        env.allow_saves();
        assert!(env.log() == before);
        env.assert_log_is_durable();
    }
    // The next poll gets it, exactly once, and it is no turn of the chat's own bot.
    let (_, v) = claim().await;
    let leases = v["leases"].as_array().unwrap();
    assert_eq!((leases.len(), leases[0]["runId"].as_str()), (1, Some(run_id.as_str())), "{v}");
    assert_eq!((&leases[0]["targetRoute"]["botId"], &leases[0]["callerDisplayName"]), (&json!("muse-sidebot"), &json!("BotArk Hub")));
    assert!(leases[0]["coreQuestion"].as_str().unwrap().contains("1+1 等于几"), "{v}");
    assert_eq!(claim().await.1["leases"], json!([]));
    for phase in ["accepted_by_platform", "streaming"] {
        assert_eq!(env.update(&leases[0], "heartbeat", json!({"phase": phase})).await.0, 200);
    }
    let (st, v) = env.update(&leases[0], "complete", json!({
        "outcome": "completed", "replyText": "SIDE_861 是 2", "providerSessionId": "side-session"
    })).await;
    assert_eq!(st, 200, "{v}");
    let done = env.done(&env.conv, &card).await;
    assert!(done["text"].as_str().unwrap().contains("SIDE_861 是 2"), "{done}");
    assert!(env.jobs().is_empty() && claim().await.1["leases"] == json!([]));
    env.assert_log_is_durable();
}

// ---------------------------------------------------------------------------------------------
// What stays true when something is deleted, repeated or changed.

impl Env {
    /// The bot of this chat must not get a message that was for the Hub, by either way in.
    async fn assert_grok_never_gets(&self, msg: &str, text: &str) {
        for (key, prompt) in [("messageId", text), ("sourceMessageId", text), ("messageId", "")] {
            let (st, v) = self.post(&self.web, "/connector-runs", json!({
                "providerId": "grok", "accountId": ACCT, "botId": "grok-main", "conversationId": self.conv,
                "prompt": prompt, key: msg
            })).await;
            assert_eq!((st, v["code"].as_str()), (409, Some("HUB_CONSULT_MESSAGE")), "{key} {prompt}: {v}");
        }
        let (st, v) = self.retry(msg).await;
        assert_eq!((st, v["code"].as_str()), (409, Some("HUB_CONSULT_MESSAGE")), "{v}");
        assert!(self.jobs().is_empty() && self.claim(0).await.is_empty(), "no main session job");
    }

    async fn try_delete(&self, conv: &str, id: &Value) -> (u16, Value) {
        let url = format!("{}/api/hub/v1/conversations/{conv}/messages/{}", self.base, id.as_str().unwrap());
        send_as(&self.client, reqwest::Method::DELETE, url, &self.web, json!({})).await
    }

    async fn delete(&self, conv: &str, id: &Value) {
        let (st, v) = self.try_delete(conv, id).await;
        assert_eq!(st, 200, "{v}");
    }

    async fn edit(&self, id: &str, version: u64, text: &str) {
        let url = format!("{}/api/hub/v1/conversations/{}/messages/{id}", self.base, self.conv);
        let body = json!({"text": text, "expectedVersion": version});
        let (st, v) = send_as(&self.client, reqwest::Method::PATCH, url, &self.web, body).await;
        assert_eq!(st, 200, "{v}");
    }

    fn disk(&self) -> EncryptedFileStorageBackend {
        EncryptedFileStorageBackend::new(&self.dir, &self.master, HUB).unwrap()
    }

    async fn upload(&self, conv: &str, name: &str) -> String {
        let (st, v) = self.post(&self.web, &format!("/conversations/{conv}/attachments"), json!({
            "name": name, "mimeType": "image/png", "dataBase64": PNG
        })).await;
        assert_eq!(st, 201, "{v}");
        v["attachment"]["attachmentId"].as_str().unwrap().into()
    }

    fn message_count(&self) -> usize {
        self.hub().inner.read().unwrap().event_log.messages_by_conversation.values().map(Vec::len).sum()
    }
}

/// The user's message stays, the card is gone or was never written. Grok still never gets it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_consultation_stays_away_from_the_main_session_without_its_card() {
    let mut env = Env::new().await;
    let body = |n: u8| json!({
        "text": format!("普通的话，没有命令 {n}"), "consultTargets": [Env::key("gemini-main")], "messageId": format!("msg_r885_no_card_000{n}")
    });
    let path = format!("/conversations/{}/messages", env.conv);

    let (msg, card) = env.ask_with(body(1)).await;
    env.done(&env.conv, &card).await;
    env.delete(&env.conv, &card["messageId"]).await;
    env.assert_grok_never_gets(&msg, "普通的话，没有命令 1").await;

    // The message is saved, its card is not.
    env.refuse_saves(|s| s.messages_by_conversation.values().flatten().filter(|m| m.author_id == "hub:consult" && m.status == "active").count() > 0);
    assert_eq!(env.post(&env.web, &path, body(2)).await.0, 500);
    env.allow_saves();
    let msg = "msg_r885_no_card_0002";
    assert!(env.messages(&env.conv).await.iter().any(|m| m["messageId"] == msg));
    env.assert_grok_never_gets(msg, "普通的话，没有命令 2").await;
    env.restart().await;
    env.assert_grok_never_gets(msg, "普通的话，没有命令 2").await;
    env.assert_grok_never_gets("msg_r885_no_card_0001", "普通的话，没有命令 1").await;
    assert_eq!(env.calls(), 1);

    // Sending the same request again finishes it. The mark itself is not shown to clients.
    let (_, card) = env.ask_with(body(2)).await;
    assert_eq!(consult(&env.done(&env.conv, &card).await)["stage"], "completed");
    assert_eq!(env.calls(), 2);
    assert!(!json!(env.messages(&env.conv).await).to_string().contains("consultIntent"));
    // An ordinary message still reaches Grok.
    env.say("你好").await;
    assert_eq!(env.lease().await["prompt"], "你好");
}

/// Refused before anything is stored: no message, no card, no question, no turn for Grok.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn contradicting_or_misplaced_requests_are_not_even_stored() {
    let env = Env::new().await;
    let (st, v) = env.post(&env.web, "/conversations", json!({
        "kind": "group", "title": "Group", "participants": [
            {"participantId": env.grok, "kind": "bot", "displayName": "GrokMain", "route": {"hubId": HUB, "providerId": "grok", "accountId": ACCT, "botId": "grok-main"}},
            {"participantId": Env::key("gemini-main"), "kind": "bot", "displayName": "Gemini Main", "route": {"hubId": HUB, "providerId": "gemini", "accountId": ACCT, "botId": "gemini-main"}}
        ]
    })).await;
    assert!(st == 200 || st == 201, "{st} {v}");
    let group = v["data"]["conversationId"].as_str().or(v["conversation"]["conversationId"].as_str()).unwrap_or_else(|| panic!("{v}")).to_string();
    let g = Env::key("gemini-main");
    let before = env.message_count();
    for (conv, body, code) in [
        (&env.conv, json!({"text": "/ask Gemini Main：1", "consultTargets": [g]}), "CONSULT_INPUT_CONFLICT"),
        (&env.conv, json!({"text": "/compare a, b：1", "consultTargets": [g]}), "CONSULT_INPUT_CONFLICT"),
        (&env.conv, json!({"text": " /ask", "consultTargets": []}), "CONSULT_INPUT_CONFLICT"),
        (&env.conv, json!({"text": "1", "consultTargets": []}), "INVALID_INPUT"),
        (&env.conv, json!({"text": "1", "consultTargets": g}), "INVALID_INPUT"),
        (&env.conv, json!({"text": "1", "consultTargets": [1]}), "INVALID_INPUT"),
        (&group, json!({"text": "/ask Gemini Main：1"}), "CONSULT_DM_ONLY"),
        (&group, json!({"text": "/compare Gemini Main, GrokMain：1"}), "CONSULT_DM_ONLY"),
        (&group, json!({"text": "/ask"}), "CONSULT_DM_ONLY"),
        (&group, json!({"text": "1", "consultTargets": [g]}), "CONSULT_DM_ONLY"),
    ] {
        let (st, v) = env.post(&env.web, &format!("/conversations/{conv}/messages"), body.clone()).await;
        assert_eq!((st, v["code"].as_str()), (400, Some(code)), "{body}: {v}");
    }
    // Nor by asking a bot of the group to run it.
    let (st, v) = env.post(&env.web, "/connector-runs", json!({
        "providerId": "gemini", "accountId": ACCT, "botId": "gemini-main", "conversationId": group, "prompt": "/ask Gemini Main：1"
    })).await;
    assert_eq!(st, 400, "{v}");
    assert_eq!(env.message_count(), before);
    // A picked key that is not exact is stored as a request that asked nobody.
    for wrong in ["Gemini Main", "gemini-main", &g.to_uppercase(), &format!("{g} "), "x::gemini::y::gemini-main"] {
        let (msg, card) = env.ask_with(json!({"text": "1", "consultTargets": [wrong]})).await;
        assert_eq!(consult(&card)["stage"], "not_sent", "{wrong}");
        assert_eq!(env.retry(&msg).await.0, 409);
    }
    assert_eq!((env.calls(), env.runs().len(), env.jobs().len()), (0, 0, 0));
}

/// One messageId is one request: the same words with another choice or another file are refused.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_id_is_bound_to_its_targets_files_and_purpose() {
    let env = Env::new().await;
    env.add_friends().await;
    let (a, b) = (env.upload(&env.conv, "a.png").await, env.upload(&env.conv, "b.png").await);
    let path = format!("/conversations/{}/messages", env.conv);
    let (gem, alfa) = (Env::key("gemini-main"), Env::key("gemini-alfa"));
    for by_key in [false, true] {
        let id = if by_key { "idempotencyKey" } else { "messageId" };
        let file = if by_key { &b } else { &a };
        let name = format!("msg_r885_bound_{by_key}");
        let first = json!({id: name, "text": "图里是什么", "consultTargets": [gem], "attachmentIds": [file]});
        let (_, card) = env.ask_with(first.clone()).await;
        env.done(&env.conv, &card).await;
        let calls = env.calls();
        for other in [
            json!({"consultTargets": [alfa]}), json!({"consultTargets": [gem, alfa]}), json!({"consultTargets": null}),
            json!({"attachmentIds": []}), json!({"attachmentIds": [a, b]}), json!({"text": "别的"}),
        ] {
            let mut body = first.clone();
            body.as_object_mut().unwrap().extend(other.as_object().unwrap().clone());
            let (st, v) = env.post(&env.web, &path, body).await;
            assert_eq!((st, v["code"].as_str()), (409, Some("IDEMPOTENCY_CONFLICT")), "{id} {other}: {v}");
        }
        assert_eq!(env.ask_with(first).await.1["messageId"], card["messageId"]);
        assert_eq!((env.calls(), env.jobs().len()), (calls, 0));
    }
    // An ordinary message does not turn into a consultation either.
    let plain = json!({"messageId": "msg_r885_bound_plain", "text": "你好"});
    assert_eq!(env.post(&env.web, &path, plain.clone()).await.0, 201);
    let mut asked = plain.clone();
    asked["consultTargets"] = json!([gem]);
    let calls = env.calls();
    assert_eq!(env.post(&env.web, &path, asked).await.0, 409);
    assert_eq!(env.post(&env.web, &path, plain).await.0, 200);
    assert_eq!(env.calls(), calls);
}

/// "Only the above is sent": the second question knows nothing of the first.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_second_consultation_carries_nothing_of_the_first() {
    let env = Env::new().await;
    let keys = add_desktop_bots_for_provider(&env, "meta-muse", &["SideBot"]).await;
    for n in 1..=2 {
        let (_, card) = env.ask(&format!("/ask Gemini Main：QUESTION_{n}")).await;
        assert_eq!(consult(&env.done(&env.conv, &card).await)["stage"], "completed");
    }
    let sent = env.gemini.requests.lock().unwrap().clone();
    assert_eq!((sent.len(), sent[1]["contents"].as_array().map(Vec::len)), (2, Some(1)), "{}", sent[1]);
    let raw = sent[1].to_string();
    assert!(raw.contains("QUESTION_2") && !raw.contains("QUESTION_1") && !raw.contains(&env.gemini.marker), "{raw}");
    assert!(!raw.contains("Thread Memory") && sent[1]["systemInstruction"].is_null() && sent[1]["system_instruction"].is_null(), "{raw}");

    // The same for a bot that could continue its session.
    for n in 1..=2 {
        let (_, card) = env.ask(&format!("/ask SideBot：QUESTION_{n}")).await;
        env.wait_until("the run", |e| e.runs().last().is_some_and(|r| r.state == FriendCollabRunState::CompilingContext)).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        let (_, v) = env.post(&env.mac, "/nodes/node-r861-mac/collab-jobs/claim", json!({
            "waitMs": 0, "maxJobs": 4, "exposedBotKeys": keys, "directDmBotKeys": keys
        })).await;
        let l = v["leases"][0].clone();
        let raw = l.to_string();
        assert!(raw.contains(&format!("QUESTION_{n}")), "{v}");
        assert!(n == 1 || !(raw.contains("QUESTION_1") || raw.contains("SIDE_FIRST") || raw.contains("side-session")), "{raw}");
        assert!(l["collabProviderSessionId"].is_null() && l["systemPrefix"] == "", "{raw}");
        for phase in ["accepted_by_platform", "streaming"] {
            assert_eq!(env.update(&l, "heartbeat", json!({"phase": phase})).await.0, 200);
        }
        let (st, v) = env.update(&l, "complete", json!({
            "outcome": "completed", "replyText": "SIDE_FIRST", "providerSessionId": format!("side-session-{n}")
        })).await;
        assert_eq!(st, 200, "{v}");
        env.done(&env.conv, &card).await;
    }
    let runs = env.runs();
    let threads: std::collections::HashSet<&str> = runs.iter().map(|r| r.collab_thread_id.as_str()).collect();
    assert_eq!((runs.len(), threads.len()), (4, 4), "every consultation has its own thread");
    // And no other collaboration can join one of them.
    let r = &runs[0];
    let ctx = env.ctx();
    let err = env.hub().prepare_collab_run_submission(
        &ctx, &env.conv, &r.source_message_id, &r.caller_route, None, &r.target_route, Some(&r.topic_key), None, None, "corr_r885",
        "idem_r885_join", "1", "1", vec![], vec![], vec![], vec![], None, None,
    ).err().unwrap();
    assert_eq!(err.code, "INVALID_INPUT");
}

impl Env {
    /// The web login, as the engine sees it.
    fn ctx(&self) -> botark_hub::models::RequestContext {
        let inner = self.hub().inner.read().unwrap();
        let r = inner.event_log.collab_runs.last();
        let msg = inner.event_log.messages_by_conversation.values().flatten().filter(|m| m.author_kind == "human").last().unwrap();
        assert!(r.is_none_or(|r| r.initiated_by_actor_id == msg.author_id));
        botark_hub::models::RequestContext {
            tenant_id: msg.tenant_id.clone(), account_id: ACCT.into(), actor_id: msg.author_id.clone(),
            device_id: msg.author_device_id.clone(), peer_id: None,
        }
    }
}

/// The files that go out are compared with the signed list, when a run is made and when it is sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_the_signed_files_can_be_sent() {
    let env = Env::new().await;
    env.add_friends().await;
    let (a, b) = (env.upload(&env.conv, "a.png").await, env.upload(&env.conv, "b.png").await);
    env.gemini.delay_ms.store(60_000, Ordering::SeqCst);
    env.ask("/compare Alfa, Bravo, Carol, Delta：1+1").await;
    env.wait_until("four calls", |e| e.calls() == 4).await;
    // Waits in the queue, so that this test can play its executor.
    let (msg, card) = env.ask_with(json!({"text": "/ask Gemini Main：图里是什么", "attachmentIds": [a]})).await;
    let c = consult(&card).clone();
    let route = |v: &Value| serde_json::from_value(v.clone()).unwrap();
    let topic = format!("hub-consult:{}", c["consultId"].as_str().unwrap());
    let key = format!("hub-consult:{}", c["consultId"].as_str().unwrap());
    let ctx = env.ctx();
    let prepare = |files: Vec<String>, artifacts: Vec<String>, excerpts: Vec<Value>| {
        env.hub().prepare_collab_run_submission(
            &ctx, &env.conv, &msg, &route(&c["chatRoute"]), Some("BotArk Hub"), &route(&c["targets"][0]["route"]), Some(&topic), None, None,
            "corr_r885", &key, "图里是什么", "图里是什么", excerpts, vec![], artifacts, files, None, None,
        )
    };
    let excerpt = json!({"messageId": "m", "author": "x", "text": "旧消息"});
    for (files, artifacts, excerpts) in [
        (vec![], vec![], vec![]), (vec![b.clone()], vec![], vec![]), (vec![a.clone(), b.clone()], vec![], vec![]),
        (vec![a.clone(), a.clone()], vec![], vec![]), (vec![a.clone()], vec![b.clone()], vec![]), (vec![a.clone()], vec![], vec![excerpt.clone()]),
    ] {
        let err = prepare(files.clone(), artifacts, excerpts).err().unwrap_or_else(|| panic!("{files:?}"));
        assert_eq!(err.code, "CONSULT_NOT_ACTIVE", "{files:?}");
    }
    let run = prepare(vec![a.clone()], vec![], vec![]).unwrap().run;
    let good = env.runs().pop().unwrap();
    assert_eq!((run.run_id.as_str(), good.forwarded_attachments.len()), (good.run_id.as_str(), 1));
    let mut other = good.forwarded_attachments.clone();
    other[0].attachment_id = Some(b.clone());
    let both = [good.forwarded_attachments.clone(), other.clone()].concat();
    for (case, files, excerpts) in [
        ("other file", other, vec![]), ("one more", both, vec![]), ("none", vec![], vec![]),
        ("old message", good.forwarded_attachments.clone(), vec![excerpt]), ("as signed", good.forwarded_attachments.clone(), vec![]),
    ] {
        {
            let mut inner = env.hub().inner.write().unwrap();
            let r = inner.event_log.collab_runs.iter_mut().find(|r| r.run_id == run.run_id).unwrap();
            *r = good.clone();
            r.state = FriendCollabRunState::CompilingContext;
            r.forwarded_attachments = files;
            inner.event_log.collab_run_internals.get_mut(&run.run_id).unwrap().excerpts = excerpts;
        }
        let sent = env.hub().commit_collab_run_dispatch(&ctx, &run.run_id, "图里是什么").unwrap();
        let state = env.runs().pop().unwrap().state;
        if case == "as signed" {
            assert!(sent.is_some() && state == FriendCollabRunState::Dispatching);
        } else {
            assert!(sent.is_none() && state == FriendCollabRunState::RevokedCancelled, "{case}");
        }
    }
}

/// Deleting a card erases what was asked and answered, wherever the Hub kept it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_deleted_card_leaves_no_content_behind() {
    let mut env = Env::new().await;
    let h = env.helper().await;
    let words = ["ERASEDQ", "ERASEDF", "ERASEDA", "ERASEDLATE"];
    // Made by a bot, so no message of the user has the question.
    let file = env.upload(&h.conv, "ERASEDF.png").await;
    let (st, v) = {
        let answer = json!({"targets": ["Gemini Main"], "question": "ERASEDQ 是什么", "attachmentIds": [file]});
        *h.bot.script.lock().unwrap() = Some(format!("[[BOTARK_FRIEND_DM]]\n{answer}\n[[/BOTARK_FRIEND_DM]]"));
        let (_, m) = env.post(&env.web, &format!("/conversations/{}/messages", h.conv), json!({"text": "看看这张", "attachmentIds": [file]})).await;
        env.post(&env.web, "/connector-runs", json!({
            "providerId": "gemini", "accountId": ACCT, "botId": "helper", "conversationId": h.conv,
            "prompt": "看看这张", "messageId": m["data"]["messageId"], "requestId": "req_r885_erase"
        })).await
    };
    assert!(st < 300, "{v}");
    let card = env.messages(&h.conv).await.pop().unwrap();
    assert_eq!(consult(&card)["attachments"][0]["name"], "ERASEDF.png", "{card}");
    *env.gemini.script.lock().unwrap() = Some("ERASEDA 回答".into());
    assert_eq!(env.confirm(&card).await.0, 200);
    assert!(env.done(&h.conv, &card).await["text"].as_str().unwrap().contains("ERASEDA"));
    let (st, quote) = env.post(&env.web, &format!("/conversations/{}/messages", h.conv), json!({
        "text": "引用", "mentions": [], "references": [{
            "refType": "message", "sourceHubId": HUB, "sourceConversationId": h.conv, "sourceMessageId": card["messageId"],
            "selection": {"version": 1, "start": 0, "end": 7, "exact": "ERASEDA"}
        }]
    })).await;
    assert_eq!(st, 201, "{quote}");

    // One more is deleted while its answer is still on the way.
    let late = env.suggestion(&h, "ERASEDLATE 是什么").await;
    env.gemini.delay_ms.store(60_000, Ordering::SeqCst);
    *env.gemini.script.lock().unwrap() = Some("ERASEDLATE 回答".into());
    assert_eq!(env.confirm(&late).await.0, 200);
    env.wait_until("the call", |e| e.calls() == 2).await;

    let source = card["replyToMessageId"].as_str().unwrap().to_string();
    // The user's own message keeps its own file. Everything else has to be clean.
    let clean = async |env: &Env, when: &str| {
        let mut seen = Vec::new();
        for path in [
            format!("/conversations/{}/events?limit=500", h.conv), "/events?limit=500".into(),
            format!("/conversations/{}/messages", h.conv), "/conversations/previews".into(), "/audit?limit=500".into(), format!("/conversations/{}/snapshot", h.conv),
            format!("/conversations/{}/messages/{}/context", h.conv, quote["data"]["messageId"].as_str().unwrap()),
            format!("/conversations/{}/messages/{}/context", h.conv, card["messageId"].as_str().unwrap()),
            "/messages/search?q=ERASED".into(), "/collab/runs".into(), "/collab/threads".into(),
            format!("/conversations/{}/export?format=json", h.conv),
        ] {
            seen.push((path.clone(), env.get(&env.web, &path).await));
        }
        let files = EncryptedFileStorageBackend::new(&env.dir, &env.master, HUB).unwrap();
        seen.push(("log".into(), json!(files.load_event_log().unwrap())));
        seen.push(("slots".into(), json!(files.load_content_slots().unwrap())));
        seen.push(("security".into(), json!(files.load_security_state().unwrap())));
        for (path, v) in seen {
            // Only the deleted card itself is no longer found.
            assert!(v["error"].is_null() || path.contains(card["messageId"].as_str().unwrap()), "{path}: {v}");
            let raw = v.to_string().replace(&format!("\"attachmentId\":\"{file}\""), "");
            for word in words.iter().filter(|w| **w != "ERASEDF") {
                assert!(!raw.contains(word), "{when}: {word} in {path}: {raw}");
            }
            // The file's name is left only with the user's own message and upload.
            if path.contains("/export") {
                assert_eq!(raw.matches("ERASEDF").count(), 1, "{when}: {raw}");
                continue;
            }
            find(&v, &mut |o| if o.values().any(|x| x.as_str().is_some_and(|s| s.contains("ERASEDF"))) {
                assert!(o.get("attachmentId").is_some_and(|x| *x == file.as_str()) && o.get("collabRunId").is_none(), "{when}: {path}: {o:?}");
            });
            for m in v["messages"].as_array().into_iter().flatten().chain(v["events"].as_array().into_iter().flatten()) {
                let id = m["messageId"].as_str().or(m["payload"]["messageId"].as_str());
                assert!(id == Some(source.as_str()) || !m.to_string().contains("ERASEDF"), "{when}: {path}: {m}");
            }
        }
    };
    env.delete(&h.conv, &card["messageId"]).await;
    env.delete(&h.conv, &late["messageId"]).await;
    env.gemini.delay_ms.store(0, Ordering::SeqCst);
    env.wait_until("the end", |e| e.runs().iter().all(|r| r.state.is_terminal())).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    clean(&env, "after deletion").await;
    // Asking for the finished turn again shows nothing either, and asks nobody.
    let (_, v) = env.post(&env.web, "/connector-runs", json!({
        "providerId": "gemini", "accountId": ACCT, "botId": "helper", "conversationId": h.conv,
        "prompt": "看看这张", "messageId": source
    })).await;
    assert!(!v.to_string().contains("ERASED"), "{v}");
    env.restart().await;
    clean(&env, "after a cold start").await;
    // The record of what happened is still there.
    assert_eq!((env.calls(), env.runs().len()), (2, 2));
    assert!(env.runs().iter().all(|r| r.idempotency_key.starts_with("hub-consult:")));
}

/// The Hub stopped after the card was deleted and before its answer was cleaned up.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cold_start_finishes_an_interrupted_deletion() {
    let mut env = Env::new().await;
    let (_, kept) = env.ask("/ask Gemini Main：KEPT").await;
    env.done(&env.conv, &kept).await;
    env.gemini.delay_ms.store(60_000, Ordering::SeqCst);
    let (_, card) = env.ask_with(json!({"text": "HALFWAY", "consultTargets": [Env::key("gemini-main")]})).await;
    env.wait_until("the call", |e| e.calls() == 2).await;
    env.delete(&env.conv, &card["messageId"]).await;
    let run = env.runs().pop().unwrap().run_id;
    env.restart_after(|e| {
        let files = EncryptedFileStorageBackend::new(&e.dir, &e.master, HUB).unwrap();
        let mut log = files.load_event_log().unwrap().unwrap();
        let r = log.collab_runs.iter_mut().find(|r| r.run_id == run).unwrap();
        r.core_question = "HALFWAY".into();
        r.reply_summary = Some("HALFWAY".into());
        files.save_event_log(&log).unwrap();
    }).await;
    let runs = env.runs();
    assert!(runs[1].core_question.is_empty() && runs[1].reply_summary.is_none());
    assert_eq!(runs[0].core_question, "KEPT", "other consultations are left alone");
    assert_eq!(consult(&env.card(&env.conv, &kept["messageId"]).await)["question"], "KEPT");
}

fn find(v: &Value, f: &mut impl FnMut(&serde_json::Map<String, Value>)) {
    match v {
        Value::Object(o) => {
            f(o);
            o.values().for_each(|x| find(x, f));
        }
        Value::Array(a) => a.iter().for_each(|x| find(x, f)),
        _ => {}
    }
}

/// A deletion that stops halfway after its first save hides everything at once, and is finished by
/// a retry or a restart.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_interrupted_deletion_is_hidden_at_once_and_finished_later() {
    let mut env = Env::new().await;
    let h = env.helper().await;
    let mut n = 0;
    for fault in ["log, first", "texts", "log, after texts", "file"] {
        for restart in [false, true] {
            n += 1;
            let case = format!("{fault}, restart: {restart}");
            let (question, answer) = (format!("HALFQ{n} 是什么"), format!("PNG HALFA{n}"));
            *env.gemini.script.lock().unwrap() = Some(answer);
            let card = env.suggestion(&h, &question).await;
            assert_eq!(env.confirm(&card).await.0, 200);
            let done = env.done(&h.conv, &card).await;
            let file = done["attachments"][0]["attachmentId"].as_str().unwrap_or_else(|| panic!("{done}")).to_string();
            let id = card["messageId"].as_str().unwrap().to_string();
            let source = card["replyToMessageId"].as_str().unwrap().to_string();
            let words = [format!("HALFQ{n}"), format!("HALFA{n}")];
            let has = |v: &Value| words.iter().any(|w| v.to_string().contains(w));
            assert!(has(&json!(env.disk().load_event_log().unwrap())) && env.disk().list_attachment_blob_ids().unwrap().contains(&file));

            match fault {
                "log, first" => env.refuse_saves(|_| true),
                "texts" => env.refuse.texts.store(true, Ordering::SeqCst),
                "log, after texts" => {
                    let id = id.clone();
                    env.refuse_saves(move |s| {
                        s.pending_deletes.is_empty()
                            && s.messages_by_conversation.values().flatten().any(|m| m.message_id == id && m.status == "deleted")
                    })
                }
                _ => env.refuse.files.store(true, Ordering::SeqCst),
            }
            for _ in 0..2 {
                let (st, v) = env.try_delete(&h.conv, &card["messageId"]).await;
                assert_eq!(st, 500, "{case}: a deletion that is not finished is not reported as done: {v}");
            }
            if fault != "log, first" {
                let log = env.disk().load_event_log().unwrap().unwrap();
                assert_eq!(log.pending_deletes.len(), 1, "{case}");
                assert_eq!(log.pending_deletes[0].attachment_ids, [file.clone()], "{case}");
                assert!(!has(&json!(log)), "{case}: runs and stored answers are erased with the mark");
                assert_eq!(has(&json!(env.disk().load_content_slots().unwrap())), fault == "texts", "{case}");
            }

            let hidden = async |env: &Env, when: &str| {
                for path in [
                    format!("/conversations/{}/messages?limit=100", h.conv), format!("/conversations/{}/events?limit=500", h.conv),
                    format!("/conversations/{}/snapshot", h.conv), format!("/conversations/{}/export?format=json", h.conv),
                    "/messages/search?q=HALF".into(), "/collab/runs".into(), "/collab/threads".into(), "/conversations/previews".into(),
                ] {
                    let v = env.get(&env.web, &path).await;
                    assert!(v["error"].is_null() && !has(&v), "{case}, {when}: {path}: {v}");
                }
                let v = env.get(&env.web, &format!("/conversations/{}/attachments/{file}", h.conv)).await;
                assert!(!v["error"].is_null() || v["ok"] == false, "{case}, {when}: {v}");
                let (_, v) = env.post(&env.web, "/connector-runs", json!({
                    "providerId": "gemini", "accountId": ACCT, "botId": "helper", "conversationId": h.conv,
                    "prompt": "帮忙核实一下", "messageId": source
                })).await;
                assert!(!has(&v), "{case}, {when}: {v}");
            };
            if fault == "log, first" {
                // Nothing was saved, so nothing has changed: the card is whole and can be deleted again.
                assert_eq!(env.card(&h.conv, &card["messageId"]).await, done, "{case}");
            } else {
                hidden(&env, "before the retry").await;
            }
            if restart {
                env.restart_after(|e| e.allow_saves()).await;
                if fault == "log, first" {
                    // Nothing was saved and the user was told so. The card is whole, not half erased.
                    assert_eq!(env.card(&h.conv, &card["messageId"]).await["text"], done["text"]);
                    env.delete(&h.conv, &card["messageId"]).await;
                }
            } else {
                env.allow_saves();
                env.delete(&h.conv, &card["messageId"]).await;
            }
            hidden(&env, "afterwards").await;
            let log = env.disk().load_event_log().unwrap().unwrap();
            assert!(log.pending_deletes.is_empty() && !has(&json!(log)), "{case}");
            assert!(!has(&json!(env.disk().load_content_slots().unwrap())), "{case}");
            assert!(!env.disk().list_attachment_blob_ids().unwrap().contains(&file), "{case}: the file is gone");
            assert!(log.connector_run_dedup_ledger.values().any(|e| e.message_id.as_ref() == Some(&id)), "{case}: the mark stays");
            env.delete(&h.conv, &card["messageId"]).await;
        }
    }
    assert_eq!(env.calls(), n);

    // The file of an answer that came in after the deletion is not forgotten either.
    env.gemini.delay_ms.store(60_000, Ordering::SeqCst);
    let card = env.suggestion(&h, "LATE").await;
    assert_eq!(env.confirm(&card).await.0, 200);
    env.wait_until("the call", |e| e.calls() == n + 1).await;
    env.delete(&h.conv, &card["messageId"]).await;
    env.refuse.files.store(true, Ordering::SeqCst);
    env.gemini.delay_ms.store(0, Ordering::SeqCst);
    let left = |e: &Env| e.hub().inner.read().unwrap().event_log.pending_deletes.len();
    env.wait_until("the late file", |e| left(e) == 1).await;
    env.restart_after(|e| {
        assert_eq!(e.disk().list_attachment_blob_ids().unwrap().len(), 1);
        e.allow_saves();
    }).await;
    assert_eq!(left(&env), 0);
    assert!(env.disk().list_attachment_blob_ids().unwrap().is_empty());
}

/// An edit changes what the message says, not what was asked with its id.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_edited_message_cannot_ask_again_under_its_id() {
    let env = Env::new().await;
    let path = format!("/conversations/{}/messages", env.conv);
    for (n, with_card) in [true, false].into_iter().enumerate() {
        let id = format!("msg_r885_edited_{n}");
        for (a, b, picked) in [("问题 A", "问题 B", json!([Env::key("gemini-main")])), ("/ask Gemini Main：A", "/ask Gemini Main：B", Value::Null)] {
            let id = format!("{id}_{}", picked.is_null());
            let body = |text: &str| json!({"messageId": id, "text": text, "consultTargets": picked});
            if with_card {
                let (_, card) = env.ask_with(body(a)).await;
                env.done(&env.conv, &card).await;
            } else {
                let m = id.clone();
                env.refuse_saves(move |s| s.messages_by_conversation.values().flatten()
                    .any(|c| c.author_id == "hub:consult" && c.reply_to_message_id.as_ref() == Some(&m)));
                assert_eq!(env.post(&env.web, &path, body(a)).await.0, 500);
                env.allow_saves();
            }
            let calls = env.calls();
            env.edit(&id, 1, b).await;
            for key in [Value::Null, json!(format!("idem_r885_{id}"))] {
                let mut again = body(b);
                again["idempotencyKey"] = key;
                let (st, v) = env.post(&env.web, &path, again).await;
                assert_eq!((st, v["code"].as_str()), (409, Some("IDEMPOTENCY_CONFLICT")), "card: {with_card}, {b}: {v}");
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert_eq!((env.calls(), env.jobs().len()), (calls, 0));
        }
    }
    // An ordinary message may still be repeated with its current text.
    let plain = |text: &str| json!({"messageId": "msg_r885_plain_edit", "text": text, "mentions": []});
    assert_eq!(env.post(&env.web, &path, plain("一")).await.0, 201);
    env.edit("msg_r885_plain_edit", 1, "二").await;
    assert_eq!(env.post(&env.web, &path, plain("二")).await.0, 200);
    assert_eq!(env.post(&env.web, &path, plain("三")).await.0, 409);
}

/// The card is deleted before the turn that made it has stored its answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_turn_does_not_store_a_card_that_is_already_deleted() {
    let mut env = Env::new().await;
    let h = env.helper().await;
    h.bot.delay_ms.store(60_000, Ordering::SeqCst);
    let words = |v: &Value| v.to_string().contains("EARLYQ");
    let play = async {
        let before = env.messages(&h.conv).await.len();
        env.wait_until("the turn", |_| h.bot.requests.lock().unwrap().len() == 1).await;
        // The turn cannot store its answer while this is held.
        let flights = env.hub().connector_run_flights.lock().unwrap();
        h.bot.delay_ms.store(0, Ordering::SeqCst);
        let card = loop {
            let all = env.messages(&h.conv).await;
            if all.len() > before && all.last().unwrap()["authorId"] == "hub:consult" {
                break all.last().unwrap().clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        tokio::time::sleep(Duration::from_millis(300)).await;
        env.delete(&h.conv, &card["messageId"]).await;
        drop(flights);
        card
    };
    let (card, (st, v)) = tokio::join!(play, env.turn(&h, "帮忙核实一下", json!({"targets": ["Gemini Main"], "question": "EARLYQ 是什么"})));
    assert!(st < 300 && !words(&v), "{v}");
    let check = |env: &Env| {
        let hub = env.hub();
        let inner = hub.inner.read().unwrap();
        let ledger = &inner.event_log.connector_run_dedup_ledger;
        let entry = ledger.values().find(|e| e.message_id.as_deref() == card["messageId"].as_str()).unwrap();
        assert_eq!(entry.final_text.as_deref(), Some(""), "that it was answered is kept");
        assert!(!words(&json!(inner.event_log)) && !words(&json!(inner.run_chunks)) && !words(&json!(inner.content_slots)));
        assert!(!words(&json!(env.disk().load_event_log().unwrap())));
    };
    check(&env);
    env.restart().await;
    let before = h.bot.requests.lock().unwrap().len();
    let (st, v) = env.post(&env.web, "/connector-runs", json!({
        "providerId": "gemini", "accountId": ACCT, "botId": "helper", "conversationId": h.conv,
        "prompt": "帮忙核实一下", "messageId": card["replyToMessageId"]
    })).await;
    assert!(st < 300 && v["deduplicated"] == true && !words(&v), "{v}");
    assert_eq!(h.bot.requests.lock().unwrap().len(), before, "nobody is asked again");
    check(&env);
}

/// ① Neither the first answer to a DELETE nor a repeated one shows anything of the card.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_answer_to_a_delete_shows_nothing_of_the_card() {
    let env = Env::new().await;
    let h = env.helper().await;
    let file = env.upload(&env.conv, "DELFILE.png").await;
    *env.gemini.script.lock().unwrap() = Some("DELANSWER 回答".into());
    let (_, asked) = env.ask_with(json!({
        "text": "DELQUESTION 是什么", "consultTargets": [Env::key("gemini-main")], "attachmentIds": [file]
    })).await;
    let asked = env.done(&env.conv, &asked).await;
    let suggested = env.suggestion(&h, "DELQUESTION 是什么").await;
    for word in ["DELQUESTION", "DELFILE", "DELANSWER"] {
        assert!(asked.to_string().contains(word), "{word}: {asked}");
    }
    for (conv, card) in [(&env.conv, &asked), (&h.conv, &suggested)] {
        let binding = consult(card)["binding"].as_str().filter(|b| !b.is_empty()).unwrap().to_string();
        for repeated in [false, true] {
            let (st, v) = env.try_delete(conv, &card["messageId"]).await;
            assert_eq!((st, v["data"]["status"].as_str(), v["deduplicated"].as_bool()), (200, Some("deleted"), Some(repeated)), "{v}");
            let raw = v.to_string();
            for word in ["DELQUESTION", "DELFILE", "DELANSWER", "binding", binding.as_str()] {
                assert!(!raw.contains(word), "repeated: {repeated}: {word} in {raw}");
            }
        }
    }
}

/// ② A deletion whose first save fails has not happened. Whatever is written afterwards, the card
/// is whole or gone, never an active card without its content.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn other_writes_after_a_failed_deletion_never_save_half_a_card() {
    let mut env = Env::new().await;
    let h = env.helper().await;
    let path = format!("/conversations/{}/messages", env.conv);
    let mut n = 0;
    for write in ["post", "edit"] {
        for then in ["log fails again", "texts fail", "succeeds"] {
            n += 1;
            let case = format!("{write}, {then}");
            let plain = format!("msg_r885_between_{n}");
            let body = |id: &str| json!({"messageId": id, "text": "普通消息", "mentions": []});
            assert_eq!(env.post(&env.web, &path, body(&plain)).await.0, 201);
            *env.gemini.script.lock().unwrap() = Some(format!("PNG WHOLEA{n}"));
            let card = env.suggestion(&h, &format!("WHOLEQ{n} 是什么")).await;
            assert_eq!(env.confirm(&card).await.0, 200);
            let done = env.done(&h.conv, &card).await;
            let file = done["attachments"][0]["attachmentId"].as_str().unwrap().to_string();
            let id = card["messageId"].as_str().unwrap().to_string();

            // The card with its run, its stored answer, its texts and its file, in memory and on the disk.
            let whole = async |env: &Env, when: &str| {
                assert_eq!(env.card(&h.conv, &card["messageId"]).await, done, "{case}, {when}");
                let log = env.disk().load_event_log().unwrap().unwrap();
                let slots = env.disk().load_content_slots().unwrap().unwrap();
                let rec = log.messages_by_conversation.values().flatten().find(|m| m.message_id == id).unwrap();
                assert_eq!(rec.status, "active", "{case}, {when}");
                for slot in [rec.current_content_slot_id.clone(), format!("{}#card", rec.current_content_slot_id)] {
                    assert!(slots.slots.contains_key(&slot), "{case}, {when}: an active card without its content");
                }
                assert!(log.collab_runs.iter().any(|r| r.core_question.contains(&format!("WHOLEQ{n}")) && r.reply_summary.is_some()), "{case}, {when}");
                assert!(log.connector_run_dedup_ledger.values().any(|e| {
                    e.message_id.as_ref() == Some(&id) && e.final_text.as_ref().is_some_and(|t| t.contains(&format!("WHOLEQ{n}")))
                }), "{case}, {when}");
                assert!(log.pending_deletes.is_empty(), "{case}, {when}");
                assert!(env.disk().list_attachment_blob_ids().unwrap().contains(&file), "{case}, {when}");
            };

            env.refuse_saves(|_| true);
            assert_eq!(env.try_delete(&h.conv, &card["messageId"]).await.0, 500, "{case}");
            match then {
                "texts fail" => {
                    env.allow_saves();
                    env.refuse.texts.store(true, Ordering::SeqCst);
                }
                "succeeds" => env.allow_saves(),
                // Texts are saved, the log is not: the same as a stop between the two.
                _ => {}
            }
            let st = if write == "post" {
                env.post(&env.web, &path, body(&format!("{plain}_new"))).await.0
            } else {
                let url = format!("{}/api/hub/v1{path}/{plain}", env.base);
                send_as(&env.client, reqwest::Method::PATCH, url, &env.web, json!({"text": "改过", "expectedVersion": 1})).await.0
            };
            assert_eq!(st < 300, then == "succeeds", "{case}: {st}");
            whole(&env, "after the other write").await;
            env.restart_after(|e| e.allow_saves()).await;
            whole(&env, "after a cold start").await;

            env.delete(&h.conv, &card["messageId"]).await;
            for when in ["deleted", "after another start"] {
                let log = env.disk().load_event_log().unwrap().unwrap();
                let slots = env.disk().load_content_slots().unwrap();
                let raw = json!([log, slots, env.messages(&h.conv).await]).to_string();
                assert!(!raw.contains(&format!("WHOLEQ{n}")) && !raw.contains(&format!("WHOLEA{n}")), "{case}, {when}");
                assert!(log.pending_deletes.is_empty(), "{case}, {when}");
                assert!(!env.disk().list_attachment_blob_ids().unwrap().contains(&file), "{case}, {when}");
                env.restart().await;
            }
        }
    }
    assert_eq!(env.calls(), n);
}

/// ③ A file that came in after the deletion belongs to the card: its DELETE fails until it is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_delete_is_not_done_while_a_late_file_is_left() {
    let mut env = Env::new().await;
    let h = env.helper().await;
    *env.gemini.script.lock().unwrap() = Some("PNG LATEFILE".into());
    for restart in [false, true] {
        env.gemini.delay_ms.store(60_000, Ordering::SeqCst);
        let calls = env.calls();
        let card = env.suggestion(&h, "LATEFILE").await;
        assert_eq!(env.confirm(&card).await.0, 200);
        env.wait_until("the call", |e| e.calls() == calls + 1).await;
        env.delete(&h.conv, &card["messageId"]).await;
        env.refuse.files.store(true, Ordering::SeqCst);
        env.gemini.delay_ms.store(0, Ordering::SeqCst);
        env.wait_until("the late file", |e| e.hub().inner.read().unwrap().event_log.pending_deletes.len() == 1).await;
        if restart {
            // The files still cannot be deleted when the Hub starts.
            env.restart().await;
        }
        for _ in 0..2 {
            assert_eq!(env.disk().list_attachment_blob_ids().unwrap().len(), 1);
            let (st, v) = env.try_delete(&h.conv, &card["messageId"]).await;
            assert_eq!(st, 500, "restart: {restart}: a file of this card is still on the disk: {v}");
        }
        env.allow_saves();
        env.delete(&h.conv, &card["messageId"]).await;
        assert!(env.disk().list_attachment_blob_ids().unwrap().is_empty(), "restart: {restart}");
        assert!(env.disk().load_event_log().unwrap().unwrap().pending_deletes.is_empty(), "restart: {restart}");
    }
}

/// ④ A turn without a trigger message has no stored answer, but it still answers its caller.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_turn_without_a_trigger_message_does_not_answer_with_a_deleted_card() {
    let mut env = Env::new().await;
    let h = env.helper().await;
    env.suggestion(&h, "先来一个").await;
    let ctx = env.ctx();
    let mut hit = None;
    // The deletion waits for the lock while the card is saved. It nearly always gets it before the
    // turn saves its cursor, which is before the turn answers. Only such a try counts.
    for n in 0..40 {
        let word = format!("NOTRIGGER{n}Q");
        let answer = json!({"targets": ["Gemini Main"], "question": word});
        *h.bot.script.lock().unwrap() = Some(format!("好的\n[[BOTARK_FRIEND_DM]]\n{answer}\n[[/BOTARK_FRIEND_DM]]"));
        let known: std::collections::HashSet<String> = env.hub().inner.read().unwrap()
            .event_log.messages_by_conversation.values().flatten().map(|m| m.message_id.clone()).collect();
        let deleted_first = Arc::new(AtomicBool::new(false));
        let thread: Arc<Mutex<Option<std::thread::JoinHandle<()>>>> = Default::default();
        let (hub, ctx, conv, first, slot) = (env.hub().clone(), ctx.clone(), h.conv.clone(), deleted_first.clone(), thread.clone());
        let new_card: Mutex<Option<String>> = Mutex::new(None);
        env.refuse_saves(move |s| {
            let mut new_card = new_card.lock().unwrap();
            let mut cards = s.messages_by_conversation.values().flatten().filter(|m| m.author_id == "hub:consult");
            if let Some(id) = new_card.as_ref() {
                let by_turn = std::thread::current().name() != Some("late-delete");
                if by_turn && cards.any(|m| m.message_id == *id && m.status == "deleted") {
                    first.store(true, Ordering::SeqCst);
                }
            } else if let Some(card) = cards.find(|m| !known.contains(&m.message_id)) {
                *new_card = Some(card.message_id.clone());
                let (hub, ctx, conv, id) = (hub.clone(), ctx.clone(), conv.clone(), card.message_id.clone());
                let delete = move || {
                    hub.delete_message(&ctx, &conv, &id, None, None).unwrap();
                };
                *slot.lock().unwrap() = Some(std::thread::Builder::new().name("late-delete".into()).spawn(delete).unwrap());
                std::thread::sleep(Duration::from_millis(100));
            }
            false
        });
        let (st, v) = env.post(&env.web, "/connector-runs", json!({
            "providerId": "gemini", "accountId": ACCT, "botId": "helper", "conversationId": h.conv, "prompt": "帮忙核实一下"
        })).await;
        let thread = thread.lock().unwrap().take().unwrap_or_else(|| panic!("no card: {v}"));
        thread.join().unwrap();
        env.allow_saves();
        assert!(st < 300, "{st} {v}");
        if deleted_first.load(Ordering::SeqCst) {
            hit = Some((word, v));
            break;
        }
    }
    let (word, v) = hit.expect("the deletion never came before the answer");
    assert!(!v.to_string().contains(&word), "the answer shows a card that was already deleted: {v}");
    assert!(v["messageId"].is_string(), "{v}");
    for when in ["now", "after a cold start"] {
        {
            let inner = env.hub().inner.read().unwrap();
            let raw = json!([inner.event_log, inner.run_chunks, inner.content_slots]).to_string();
            assert!(!raw.contains(&word), "{when}");
        }
        let disk = json!([env.disk().load_event_log().unwrap(), env.disk().load_content_slots().unwrap()]);
        assert!(!disk.to_string().contains(&word), "{when}");
        for path in ["messages", "events", "snapshot"] {
            let v = env.get(&env.web, &format!("/conversations/{}/{path}", h.conv)).await;
            assert!(v["error"].is_null() && !v.to_string().contains(&word), "{when}: {path}: {v}");
        }
        env.restart().await;
    }
}
