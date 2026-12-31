//! A Hub with remote management on real encrypted files, driven over HTTP and WebSocket.
//! Synthetic data only. The runtime and permit directories need tmpfs, so Linux only.
#![allow(dead_code)]

use axum::Router;
use botark_hub::{
    crypto::{generate_master_key_base64url, now_ms, random_hex},
    delegation::DelegationEngine,
    error::{HubError, HubResult as R},
    hub_state::{HubConfig, HubEngine},
    manage::{admin, FaultHook, ManageConfig, Stage, CHUNK_BYTES},
    models::{
        ContentSlotsSnapshot, CookieRefreshMode, EventLogSnapshot, SecurityStateSnapshot,
        UserAuthStateSnapshot, VaultSnapshotFile,
    },
    server::{build_router, AppState},
    storage::{EncryptedFileStorageBackend, StorageBackend},
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

pub const HUB: &str = "hub-rhea1009";
pub const ACCT: &str = "acct_r1009_owner";
pub const NODE: &str = "node-r1009-mac";
pub const PLATFORM: &str = "ref-platform-a";
/// For cookie sessions. Nothing listens there.
pub const ORIGIN: &str = "http://127.0.0.1:18852";
pub const OWNER_PW: &str = "OwnerPass!1009";
static SEQ: AtomicU64 = AtomicU64::new(1);

type Plan = Arc<dyn Fn(&str, Stage) -> bool + Send + Sync>;

/// Stops every write from the planned point on, as a power cut would, until the Hub is reopened.
#[derive(Default)]
pub struct Crash {
    dead: AtomicBool,
    plan: Mutex<Option<Plan>>,
    /// Everything that was written, in order.
    pub steps: Mutex<Vec<String>>,
}

impl Crash {
    fn hit(&self, kind: &str, stage: Stage) -> bool {
        if self.dead.load(Ordering::SeqCst) {
            // Decrypting is not a write.
            return stage != Stage::Decrypted;
        }
        self.steps.lock().unwrap().push(format!("{kind}:{stage:?}"));
        // Not under the lock: a plan may cause further writes itself.
        let plan = self.plan.lock().unwrap().clone();
        let hit = plan.is_some_and(|p| p(kind, stage));
        if hit && stage != Stage::Decrypted {
            self.dead.store(true, Ordering::SeqCst);
        }
        hit
    }
    pub fn at(&self, kind: &'static str, stage: Stage) {
        self.when(move |k, s| k == kind && s == stage);
    }
    pub fn when(&self, plan: impl Fn(&str, Stage) -> bool + Send + Sync + 'static) {
        *self.plan.lock().unwrap() = Some(Arc::new(plan));
    }
    pub fn clear(&self) {
        *self.plan.lock().unwrap() = None;
        self.dead.store(false, Ordering::SeqCst);
    }
    pub fn happened(&self) -> bool {
        self.dead.load(Ordering::SeqCst)
    }
}

struct Files {
    inner: EncryptedFileStorageBackend,
    dir: PathBuf,
    crash: Arc<Crash>,
    written: Written,
}

/// Per chat state file: how often and how many bytes.
pub type Written = Arc<Mutex<BTreeMap<String, (u64, u64)>>>;

impl Files {
    fn save(&self, kind: &str, file: &str, save: impl FnOnce() -> R<()>) -> R<()> {
        let lost = || HubError::internal("injected write failure");
        if self.crash.hit(kind, Stage::Before) {
            return Err(lost());
        }
        save()?;
        let len = std::fs::metadata(self.dir.join(file)).map_or(0, |m| m.len());
        let mut written = self.written.lock().unwrap();
        let entry = written.entry(file.to_string()).or_default();
        *entry = (entry.0 + 1, entry.1 + len);
        drop(written);
        if self.crash.hit(kind, Stage::Synced) {
            return Err(lost());
        }
        Ok(())
    }
}

impl StorageBackend for Files {
    fn backend_name(&self) -> &'static str {
        self.inner.backend_name()
    }
    fn save_replay(&self, s: &botark_hub::replay::ReplaySnapshot) -> R<bool> {
        let save = || self.inner.save_replay(s).map(|_| ());
        self.save("replay", "replay-state.json", save).map(|_| true)
    }
    fn load_event_log(&self) -> R<Option<EventLogSnapshot>> {
        self.inner.load_event_log()
    }
    fn save_event_log(&self, s: &EventLogSnapshot) -> R<()> {
        self.save("events", "event-log.json", || self.inner.save_event_log(s))
    }
    fn load_content_slots(&self) -> R<Option<ContentSlotsSnapshot>> {
        self.inner.load_content_slots()
    }
    fn save_content_slots(&self, s: &ContentSlotsSnapshot) -> R<()> {
        self.save("slots", "content-slots.json", || {
            self.inner.save_content_slots(s)
        })
    }
    fn load_security_state(&self) -> R<Option<SecurityStateSnapshot>> {
        self.inner.load_security_state()
    }
    fn save_security_state(&self, s: &SecurityStateSnapshot) -> R<()> {
        self.save("security", "security-state.json", || {
            self.inner.save_security_state(s)
        })
    }
    fn load_users_state(&self) -> R<Option<UserAuthStateSnapshot>> {
        self.inner.load_users_state()
    }
    fn backup_users_v1(&self) -> R<()> {
        self.inner.backup_users_v1()
    }
    fn save_users_state(&self, s: &UserAuthStateSnapshot) -> R<()> {
        self.save("users", "users-state.json", || {
            self.inner.save_users_state(s)
        })
    }
    fn load_connectors_vault(&self) -> R<Option<VaultSnapshotFile>> {
        self.inner.load_connectors_vault()
    }
    fn save_connectors_vault(&self, s: &VaultSnapshotFile) -> R<()> {
        self.save("vault", "connectors-vault.json", || {
            self.inner.save_connectors_vault(s)
        })
    }
    fn put_attachment_blob(&self, id: &str, aad: &str, b: &[u8]) -> R<()> {
        self.inner.put_attachment_blob(id, aad, b)
    }
    fn get_attachment_blob(&self, id: &str, aad: &str) -> R<Option<Vec<u8>>> {
        self.inner.get_attachment_blob(id, aad)
    }
    fn delete_attachment_blob(&self, id: &str) -> R<()> {
        self.inner.delete_attachment_blob(id)
    }
    fn list_attachment_blob_ids(&self) -> R<Vec<String>> {
        self.inner.list_attachment_blob_ids()
    }
    fn export_attachment_envelope(&self, id: &str) -> R<Option<String>> {
        self.inner.export_attachment_envelope(id)
    }
    fn import_attachment_envelope(&self, id: &str, e: &str) -> R<()> {
        self.inner.import_attachment_envelope(id, e)
    }
}

struct Running {
    hub: Arc<HubEngine>,
    runtime: tokio::runtime::Runtime,
    base: String,
}

#[derive(Clone, Debug)]
pub struct Login {
    pub token: String,
    pub refresh: String,
    pub device: String,
}

pub struct Lab {
    client: reqwest::Client,
    running: Option<Running>,
    pub crash: Arc<Crash>,
    /// Whether the next start turns management on.
    pub enabled: bool,
    /// Whether grants and operations that change something are accepted.
    pub allow_changes: bool,
    pub written: Written,
    pub clock: Arc<AtomicI64>,
    pub boot: String,
    /// Holds data, manage, anchor and logs.
    pub disk: PathBuf,
    /// Holds run and permit.
    pub shm: PathBuf,
    pub master: String,
    pub mac: Login,
    pub web: Login,
    pub phone: Login,
    pub admin: Login,
    pub bots: Vec<String>,
}

impl Drop for Lab {
    fn drop(&mut self) {
        if let Some(r) = self.running.take() {
            r.runtime.shutdown_background();
        }
        let _ = std::fs::remove_dir_all(&self.disk);
        let _ = std::fs::remove_dir_all(&self.shm);
    }
}

pub fn copy_dir(from: &Path, to: &Path) {
    let _ = std::fs::remove_dir_all(to);
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

pub fn code(v: &Value) -> &str {
    v["error"]["code"]
        .as_str()
        .or(v["code"].as_str())
        .unwrap_or("")
}

pub fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn scope_of(bot: &str, data_type: &str) -> Value {
    json!({ "nodeId": NODE, "platformAccount": PLATFORM, "bot": bot, "dataType": data_type })
}

pub fn manifest(scope: &Value, epoch: &str, seq: u64, content: &[u8]) -> Value {
    let chunks: Vec<Value> = content
        .chunks(CHUNK_BYTES)
        .map(|c| json!({ "bytes": c.len(), "sha256": sha(c) }))
        .collect();
    json!({
        "scope": scope, "epoch": epoch, "snapshotSeq": seq,
        "totalBytes": content.len(), "sha256": sha(content), "chunks": chunks
    })
}

impl Lab {
    /// Management is set up, confirmed and empty. One Mac, a web page, a phone and an admin.
    pub async fn new() -> Self {
        Self::with_bots(2).await
    }

    pub async fn with_bots(bots: usize) -> Self {
        let id = random_hex(8);
        let disk = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("r1009-{id}"));
        let shm = Path::new("/dev/shm").join(format!("botark-r1009-{id}"));
        for dir in [disk.join("data"), shm.join("run")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let none = Login {
            token: String::new(),
            refresh: String::new(),
            device: String::new(),
        };
        let mut lab = Lab {
            client: reqwest::Client::new(),
            running: None,
            crash: Default::default(),
            enabled: true,
            allow_changes: true,
            written: Default::default(),
            clock: Default::default(),
            boot: format!("boot-{id}"),
            disk,
            shm,
            master: generate_master_key_base64url(),
            mac: none.clone(),
            web: none.clone(),
            phone: none.clone(),
            admin: none,
            bots: (0..bots)
                .map(|n| format!("{HUB}::grok::{ACCT}::grok-{n}"))
                .collect(),
        };
        lab.reset().unwrap();
        lab.start().await;
        let hub = lab.hub();
        let user = |name: &str, pw: &str, acct: &str, role: &str| {
            hub.create_user(name, pw, None, None, Some(acct), None, Some(role))
                .unwrap();
        };
        user("owner_r1009", OWNER_PW, ACCT, "member");
        user("admin_r1009", "AdminPass!1009", "acct_r1009_admin", "admin");
        lab.mac = lab.login("mac").await;
        lab.web = lab.login("web").await;
        lab.phone = lab.login("ios").await;
        lab.admin = lab.login_as("admin_r1009", "AdminPass!1009", "web").await;
        lab.register().await;
        lab.confirm().unwrap();
        lab
    }

    pub fn hub(&self) -> Arc<HubEngine> {
        self.running.as_ref().unwrap().hub.clone()
    }

    pub fn dir(&self, name: &str) -> PathBuf {
        match name.split('/').next() {
            Some("run" | "permit") => self.shm.join(name),
            _ => self.disk.join(name),
        }
    }

    pub fn config(&self) -> ManageConfig {
        let dir = |n: &str| self.dir(n);
        let mut cfg = ManageConfig::new(
            dir("data"),
            dir("manage"),
            dir("anchor"),
            dir("run"),
            dir("permit"),
        );
        cfg.test.allow_self_owned_permit = true;
        cfg.test.allow_changes = self.allow_changes;
        cfg.test.boot_id = Some(self.boot.clone());
        cfg.test.clock_offset_ms = self.clock.clone();
        let crash = self.crash.clone();
        cfg.test.fault = FaultHook(Some(Arc::new(move |kind, stage| crash.hit(kind, stage))));
        cfg
    }

    pub fn files(&self) -> EncryptedFileStorageBackend {
        EncryptedFileStorageBackend::new(&self.dir("data"), &self.master, HUB).unwrap()
    }

    // --- operator --------------------------------------------------------

    pub fn reset(&self) -> Result<usize, String> {
        assert!(self.running.is_none(), "stop the Hub first");
        admin::reset(self.config(), &self.master, HUB, self.fence())
    }

    pub fn confirm(&self) -> Result<(), String> {
        admin::confirm_boot(self.config(), &self.master, HUB, self.fence())
    }

    pub fn fence(&self) -> u64 {
        self.files()
            .load_security_state()
            .unwrap()
            .map_or(0, |s| s.manage_fence)
    }

    pub async fn stop(&mut self) {
        let Some(r) = self.running.take() else { return };
        let old = Arc::downgrade(&r.hub);
        drop(r.hub);
        let runtime = r.runtime;
        tokio::task::spawn_blocking(move || runtime.shutdown_timeout(Duration::from_secs(10)))
            .await
            .unwrap();
        for _ in 0..200 {
            if old.upgrade().is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(old.upgrade().is_none(), "the old Hub is still alive");
        self.crash.clear();
    }

    pub async fn start(&mut self) {
        let hub = HubEngine::new(
            HubConfig {
                hub_id: HUB.into(),
                master_key_base64url: self.master.clone(),
                manage: self.enabled.then(|| self.config()),
                cookie_refresh_mode: CookieRefreshMode::Enabled,
                allowed_origins: vec![ORIGIN.into()],
                // The clock of this limit is the real one, and all devices share an address.
                pre_auth_max_requests: 100_000,
                ..HubConfig::default()
            },
            Arc::new(Files {
                inner: self.files(),
                dir: self.dir("data"),
                crash: self.crash.clone(),
                written: self.written.clone(),
            }),
        )
        .unwrap();
        let state = AppState {
            hub: hub.clone(),
            delegation: DelegationEngine::new(),
        };
        let app: Router = build_router(state);
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        runtime.spawn(async move {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            tx.send(format!("http://{}", listener.local_addr().unwrap()))
                .unwrap();
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
        });
        let base = rx.await.unwrap();
        self.running = Some(Running { hub, runtime, base });
    }

    /// Only the Hub process.
    pub async fn restart(&mut self) {
        self.stop().await;
        self.start().await;
    }

    /// The whole machine: tmpfs is empty afterwards.
    pub async fn reboot(&mut self) {
        self.stop().await;
        self.power_cycle();
        self.start().await;
    }

    pub fn power_cycle(&mut self) {
        assert!(self.running.is_none());
        let _ = std::fs::remove_dir_all(self.dir("permit"));
        let _ = std::fs::remove_dir_all(self.dir("run"));
        std::fs::create_dir_all(self.dir("run")).unwrap();
        self.boot = format!("boot-{}", random_hex(8));
    }

    pub fn save(&self, dirs: &[&str], name: &str) {
        for d in dirs {
            copy_dir(&self.dir(d), &self.disk.join("saved").join(name).join(d));
        }
    }

    pub fn put_back(&self, dirs: &[&str], name: &str) {
        for d in dirs {
            copy_dir(&self.disk.join("saved").join(name).join(d), &self.dir(d));
        }
    }

    // --- requests --------------------------------------------------------

    fn request(&self, method: &str, token: &str, path: &str) -> reqwest::RequestBuilder {
        let base = &self.running.as_ref().unwrap().base;
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let mut r = self
            .client
            .request(method.parse().unwrap(), format!("{base}/api/hub/v1{path}"))
            .header("x-hub-timestamp", now_ms().to_string())
            .header(
                "x-hub-nonce",
                format!("nonce_r1009_{seq}_{}", random_hex(4)),
            )
            .header("x-hub-client-seq", seq.to_string());
        if !token.is_empty() {
            r = r.bearer_auth(token);
        }
        r
    }

    async fn answer(r: reqwest::RequestBuilder) -> (u16, Value) {
        let resp = r.send().await.unwrap();
        let status = resp.status().as_u16();
        (status, resp.json().await.unwrap_or(Value::Null))
    }

    pub async fn call(&self, method: &str, who: &Login, path: &str, body: Value) -> (u16, Value) {
        Self::answer(self.request(method, &who.token, path).json(&body)).await
    }

    pub async fn post(&self, who: &Login, path: &str, body: Value) -> (u16, Value) {
        self.call("POST", who, path, body).await
    }

    /// Declares what the client can do, as the desktop app does.
    pub async fn post_as(
        &self,
        who: &Login,
        path: &str,
        body: Value,
        capabilities: &str,
    ) -> (u16, Value) {
        let request = self.request("POST", &who.token, path);
        let request = request.header("x-hub-capabilities", capabilities);
        Self::answer(request.json(&body)).await
    }

    pub async fn get(&self, who: &Login, path: &str) -> (u16, Value) {
        Self::answer(self.request("GET", &who.token, path)).await
    }

    pub async fn text(&self, who: &Login, path: &str) -> String {
        let answer = self.request("GET", &who.token, path).send().await;
        answer.unwrap().text().await.unwrap()
    }

    pub async fn raw(&self, who: &Login, path: &str, body: Vec<u8>) -> (u16, Value) {
        Self::answer(self.request("POST", &who.token, path).body(body)).await
    }

    pub async fn login(&self, platform: &str) -> Login {
        self.login_as("owner_r1009", OWNER_PW, platform).await
    }

    /// Logout and login on the same Mac, which is a new device for the Hub.
    pub async fn relogin_mac(&mut self) {
        let (st, v) = self.post(&self.mac, "/auth/logout", json!({})).await;
        assert_eq!(st, 200, "{v}");
        self.mac = self.login("mac").await;
        self.report_node(&self.mac).await;
    }

    pub async fn login_as(&self, user: &str, password: &str, platform: &str) -> Login {
        let body = json!({
            "username": user, "password": password, "deviceName": platform, "platform": platform
        });
        let (st, v) = Self::answer(self.request("POST", "", "/auth/login").json(&body)).await;
        assert_eq!(st, 200, "{v}");
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let login = Login {
            token: text(&v["accessToken"]),
            refresh: text(&v["refreshToken"]),
            device: text(&v["device"]["deviceId"]),
        };
        assert!(!login.token.is_empty() && !login.device.is_empty(), "{v}");
        login
    }

    pub async fn refresh(&self, who: &Login) -> (u16, Value) {
        let body = json!({ "refreshToken": who.refresh, "deviceId": who.device });
        Self::answer(self.request("POST", "", "/sessions/refresh").json(&body)).await
    }

    pub async fn register(&self) {
        self.register_with(true).await;
    }

    pub async fn register_with(&self, enabled: bool) {
        let bots: Vec<Value> = self
            .bots
            .iter()
            .map(|b| {
                json!({
                    "providerId": "grok", "botId": b.rsplit("::").next(), "displayName": "Grok",
                    "locality": "desktop_local_node", "executionNodeId": NODE,
                    "visibilityScope": "owner_only", "enabled": enabled
                })
            })
            .collect();
        for bots in bots.chunks(20) {
            let body = json!({ "atomic": true, "bots": bots });
            let (st, v) = self.post(&self.mac, "/directory/bots/batch", body).await;
            assert_eq!(st, 201, "{v}");
        }
        self.report_node(&self.mac).await;
    }

    pub async fn report_node(&self, who: &Login) {
        let (st, v) = self
            .post(
                who,
                "/nodes/status",
                json!({
                    "nodeId": NODE, "displayName": "Mac", "platform": "mac", "status": "online",
                    "exposedBotKeys": self.bots
                }),
            )
            .await;
        assert_eq!(st, 200, "{v}");
    }

    pub async fn chat_works(&self, who: &Login) {
        let (st, v) = self.get(who, "/directory/bots").await;
        assert_eq!(st, 200, "{v}");
    }

    // --- management ------------------------------------------------------

    pub async fn status(&self, who: &Login) -> Value {
        let (st, v) = self.get(who, "/manage/status").await;
        assert_eq!(st, 200, "{v}");
        v
    }

    /// What `status` says when the gate is closed, empty when it is open.
    pub async fn closed(&self) -> String {
        let v = self.status(&self.web).await;
        v["code"].as_str().unwrap_or_default().to_string()
    }

    pub async fn grant(&self, scope: &Value, to: &[(&Login, &[&str])]) -> (u16, Value) {
        let grantees: Vec<Value> = to
            .iter()
            .map(|(l, actions)| json!({ "deviceId": l.device, "actions": actions }))
            .collect();
        let body = json!({ "scope": scope, "grantees": grantees });
        self.post(&self.mac, "/manage/grants", body).await
    }

    /// Lets the web page and the phone read, and the web page change things. Returns the epoch.
    pub async fn allow(&self, scope: &Value) -> String {
        let actions: &[&str] = match scope["dataType"].as_str().unwrap() {
            "tasks" => &["read", "task.complete"],
            "automations" => &["read", "automation.set_enabled"],
            _ => &["read"],
        };
        let (st, v) = self
            .grant(scope, &[(&self.web, actions), (&self.phone, &["read"])])
            .await;
        assert_eq!(st, 200, "{v}");
        v["epoch"].as_str().unwrap().to_string()
    }

    pub async fn begin(&self, manifest: &Value) -> (u16, Value) {
        self.post(&self.mac, "/manage/uploads", manifest.clone())
            .await
    }

    pub async fn chunk(&self, upload: &str, n: usize, bytes: &[u8]) -> (u16, Value) {
        let path = format!("/manage/uploads/{upload}/chunks/{n}");
        self.raw(&self.mac, &path, bytes.to_vec()).await
    }

    pub async fn commit(&self, upload: &str) -> (u16, Value) {
        self.post(
            &self.mac,
            &format!("/manage/uploads/{upload}/commit"),
            json!({}),
        )
        .await
    }

    /// Everything but the last step. Returns the upload id.
    pub async fn stage(&self, scope: &Value, epoch: &str, seq: u64, content: &[u8]) -> String {
        let (st, v) = self.begin(&manifest(scope, epoch, seq, content)).await;
        assert_eq!(st, 200, "{v}");
        let upload = v["upload"]["uploadId"].as_str().unwrap().to_string();
        for (n, c) in content.chunks(CHUNK_BYTES).enumerate() {
            let (st, v) = self.chunk(&upload, n, c).await;
            assert_eq!(st, 200, "{v}");
        }
        upload
    }

    pub async fn publish(&self, scope: &Value, epoch: &str, seq: u64, content: &[u8]) {
        let upload = self.stage(scope, epoch, seq, content).await;
        let (st, v) = self.commit(&upload).await;
        assert_eq!(st, 200, "{v}");
    }

    /// Grant plus first copy.
    pub async fn share(&self, scope: &Value, content: &[u8]) -> String {
        let epoch = self.allow(scope).await;
        self.publish(scope, &epoch, 1, content).await;
        epoch
    }

    pub async fn read(&self, who: &Login, scope: &Value) -> (u16, Value) {
        self.post(who, "/manage/copies/read", json!({ "scope": scope }))
            .await
    }

    pub async fn assert_readable(&self, who: &Login, scope: &Value, content: &[u8]) {
        use base64::Engine;
        let (st, v) = self.read(who, scope).await;
        assert_eq!(st, 200, "{v}");
        let engine = base64::engine::general_purpose::STANDARD;
        let got = engine.decode(v["contentBase64"].as_str().unwrap()).unwrap();
        assert!(got == content);
    }

    pub async fn assert_unreadable(&self, who: &Login, scope: &Value) {
        let (st, v) = self.read(who, scope).await;
        assert!(st >= 400 && v.get("contentBase64").is_none(), "{st} {v}");
    }

    pub async fn submit(&self, who: &Login, op: &str, bot: &str, task: &str) -> (u16, Value) {
        let start = self.status(who).await["startGeneration"].clone();
        self.submit_from(who, op, bot, task, start).await
    }

    pub async fn submit_from(
        &self,
        who: &Login,
        op: &str,
        bot: &str,
        task: &str,
        start: Value,
    ) -> (u16, Value) {
        let body = json!({
            "opId": op, "startGeneration": start,
            "createdAtMs": now_ms() + self.clock.load(Ordering::Relaxed),
            "scope": scope_of(bot, "tasks"),
            "action": { "kind": "grok.task.complete", "taskId": task, "seenState": "open" }
        });
        self.post(who, "/manage/ops", body).await
    }

    pub async fn claim(&self) -> Value {
        let body = json!({ "nodeId": NODE, "waitMs": 0 });
        let (st, v) = self.post(&self.mac, "/manage/ops/claim", body).await;
        assert_eq!(st, 200, "{v}");
        v["op"].clone()
    }

    pub async fn claim_status(&self) -> u16 {
        let body = json!({ "nodeId": NODE, "waitMs": 0 });
        self.post(&self.mac, "/manage/ops/claim", body).await.0
    }

    /// The owner's login state is no longer the one from the setup.
    pub fn owner_changed(&self) -> bool {
        let users = self.files().load_users_state().unwrap().unwrap().users;
        let owner = users.iter().find(|u| u.account_id == ACCT).unwrap();
        owner.token_version != 1 || owner.status != "active"
    }

    pub async fn permit(&self, claimed: &Value) -> (u16, Value) {
        let path = format!("/manage/ops/{}/permit", claimed["opId"].as_str().unwrap());
        let body = json!({
            "leaseId": claimed["leaseId"], "requestDigest": claimed["requestDigest"]
        });
        self.post(&self.mac, &path, body).await
    }

    pub async fn complete(&self, claimed: &Value, outcome: &str) -> (u16, Value) {
        let path = format!("/manage/ops/{}/complete", claimed["opId"].as_str().unwrap());
        let body = json!({
            "nodeId": NODE, "leaseId": claimed["leaseId"], "epoch": claimed["epoch"],
            "outcome": outcome
        });
        self.post(&self.mac, &path, body).await
    }

    pub async fn op_verb(&self, who: &Login, op: &str, verb: &str) -> (u16, Value) {
        self.post(who, &format!("/manage/ops/{op}/{verb}"), json!({}))
            .await
    }

    pub async fn op_state(&self, op: &str) -> String {
        let (_, v) = self.get(&self.web, &format!("/manage/ops/{op}")).await;
        v["op"]["state"]
            .as_str()
            .unwrap_or_else(|| code(&v))
            .to_string()
    }

    /// Files of published or staged copies.
    pub fn copy_files(&self) -> usize {
        std::fs::read_dir(self.dir("manage/copies"))
            .unwrap()
            .count()
    }

    pub async fn socket(&self, who: &Login) -> Socket {
        let base = &self.running.as_ref().unwrap().base;
        let url = format!("{}/api/hub/v1/ws", base.replace("http://", "ws://"));
        let mut request = url.into_client_request().unwrap();
        let h = request.headers_mut();
        h.insert(
            "authorization",
            format!("Bearer {}", who.token).parse().unwrap(),
        );
        h.insert("x-hub-capabilities", "manage-v1".parse().unwrap());
        let (ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        let mut socket = Socket {
            ws,
            seen: Vec::new(),
        };
        assert!(socket.wait_for("ws.ready").await);
        socket
    }
}

pub struct Socket {
    ws: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    pub seen: Vec<String>,
}

impl Socket {
    async fn next(&mut self, wait: Duration) -> Option<String> {
        let message = tokio::time::timeout(wait, self.ws.next())
            .await
            .ok()??
            .ok()?;
        let text = message.to_text().unwrap_or_default().to_string();
        self.seen.push(text.clone());
        Some(text)
    }

    pub async fn wait_for(&mut self, kind: &str) -> bool {
        while let Some(text) = self.next(Duration::from_secs(5)).await {
            if text.contains(&format!("\"type\":\"{kind}\"")) {
                return true;
            }
        }
        false
    }

    /// Reads until nothing has come for a moment.
    pub async fn drain(&mut self) {
        while self.next(Duration::from_millis(400)).await.is_some() {}
    }

    pub fn count(&self, kind: &str) -> usize {
        let needle = format!("\"type\":\"{kind}\"");
        self.seen.iter().filter(|t| t.contains(&needle)).count()
    }
}
