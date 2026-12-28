//! RHEA-791: an old Mac must not undo a Bot rename the user made elsewhere.
//!
//! Drives a real Hub over HTTP. `Lab::old_mac_sync` repeats what desktop clients released before
//! `bot-user-fields-v1` do on every directory sync: read, compare verbatim, push the difference.
//! Accounts, devices and names are synthetic.

use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{EventLogSnapshot, HubConversation};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::{InMemoryStorageBackend, StorageBackend};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

const HUB_ID: &str = "hub-rhea791";
const NODE_ID: &str = "node-rhea791-mac";
const CAPABILITY: &str = "bot-user-fields-v1";
const PASSWORD: &str = "SynthPass!791";

/// Name on the old Mac, and in the directory before the rename.
const OLD: &str = "Mac Local Name";
/// Name the user chose on the web.
const NEW: &str = "Web Chosen Name";

#[derive(Clone)]
struct Device {
    token: String,
    id: String,
}

struct Lab {
    client: Client,
    cfg: HubConfig,
    storage: Arc<InMemoryStorageBackend>,
    hub: Arc<HubEngine>,
    api: String,
    server: JoinHandle<()>,
    mac: Device,
    web: Device,
}

async fn serve(
    cfg: &HubConfig,
    storage: &Arc<InMemoryStorageBackend>,
) -> (Arc<HubEngine>, String, JoinHandle<()>) {
    let backend: Arc<dyn StorageBackend> = storage.clone();
    let hub = HubEngine::new(cfg.clone(), backend).unwrap();
    let app = build_router(AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = format!("http://{}/api/hub/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (hub, api, server)
}

fn create_user(hub: &HubEngine, name: &str, role: &str) {
    hub.create_user(
        name,
        PASSWORD,
        Some(name),
        Some("default"),
        Some(&account(name)),
        None,
        Some(role),
    )
    .unwrap();
}

fn account(user: &str) -> String {
    format!("acct_{user}")
}

fn route_key(bot_id: &str) -> String {
    format!("{HUB_ID}::grok::{}::{bot_id}", account("owner791"))
}

fn bot_participant(bot_id: &str, display_name: &str) -> Value {
    json!({
        "participantId": format!("grok_{}_{bot_id}", account("owner791")),
        "kind": "bot",
        "role": "bot",
        "displayName": display_name,
        "platformId": "grok",
        "accountId": account("owner791"),
        "route": {
            "hubId": HUB_ID,
            "providerId": "grok",
            "accountId": account("owner791"),
            "botId": bot_id
        }
    })
}

impl Lab {
    /// One owner with an old Mac and a web client. The Mac published Bot `bot-a` as `OLD`.
    async fn start() -> Self {
        let cfg = HubConfig {
            hub_id: HUB_ID.to_string(),
            bootstrap_token: format!("synth-bootstrap-{}", random_hex(12)),
            master_key_base64url: generate_master_key_base64url(),
            ..HubConfig::default()
        };
        let storage = Arc::new(InMemoryStorageBackend::new());
        let (hub, api, server) = serve(&cfg, &storage).await;
        create_user(&hub, "owner791", "owner");
        let none = Device {
            token: String::new(),
            id: String::new(),
        };
        let mut lab = Self {
            client: Client::new(),
            cfg,
            storage,
            hub,
            api,
            server,
            mac: none.clone(),
            web: none,
        };
        lab.mac = lab.login("owner791", "mac").await;
        lab.web = lab.login("owner791", "web").await;
        let (status, body) = lab
            .post(&lab.mac, "/directory/bots", lab.registration("bot-a", OLD))
            .await;
        assert_eq!(status, 201, "{body}");
        lab
    }

    async fn restart(&mut self) {
        self.server.abort();
        let (hub, api, server) = serve(&self.cfg, &self.storage).await;
        self.hub = hub;
        self.api = api;
        self.server = server;
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        capability: bool,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.api))
            .header("X-Hub-Timestamp", now_ms().to_string())
            .header("X-Hub-Nonce", format!("r791_{}", random_hex(8)));
        if let Some(token) = token {
            req = req.bearer_auth(token);
        }
        if capability {
            req = req.header("X-Hub-Capabilities", CAPABILITY);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let resp = req.send().await.unwrap();
        let status = resp.status().as_u16();
        (status, resp.json().await.unwrap_or(Value::Null))
    }

    async fn login(&self, user: &str, platform: &str) -> Device {
        let body = json!({
            "username": user,
            "password": PASSWORD,
            "deviceName": format!("{user}-{platform}"),
            "platform": platform
        });
        let (status, body) = self
            .send(Method::POST, "/auth/login", None, false, Some(body))
            .await;
        assert_eq!(status, 200, "{body}");
        Device {
            token: body["accessToken"].as_str().unwrap().to_string(),
            id: body["device"]["deviceId"].as_str().unwrap().to_string(),
        }
    }

    async fn post(&self, device: &Device, path: &str, body: Value) -> (u16, Value) {
        self.send(Method::POST, path, Some(&device.token), false, Some(body))
            .await
    }

    async fn patch(&self, device: &Device, capability: bool, body: Value) -> (u16, Value) {
        self.patch_bot(&route_key("bot-a"), device, capability, body)
            .await
    }

    async fn patch_bot(
        &self,
        route_key: &str,
        device: &Device,
        capability: bool,
        body: Value,
    ) -> (u16, Value) {
        let path = format!(
            "/directory/bots/{}",
            utf8_percent_encode(route_key, NON_ALPHANUMERIC)
        );
        self.send(
            Method::PATCH,
            &path,
            Some(&device.token),
            capability,
            Some(body),
        )
        .await
    }

    async fn get(&self, device: &Device, capability: bool, path: &str) -> Value {
        let (status, body) = self
            .send(Method::GET, path, Some(&device.token), capability, None)
            .await;
        assert_eq!(status, 200, "{body}");
        body
    }

    /// `bot-a` as this client reads it from the directory.
    async fn read(&self, device: &Device, capability: bool) -> Value {
        let body = self.get(device, capability, "/directory/bots").await;
        body["bots"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["routeKey"] == route_key("bot-a"))
            .unwrap_or_else(|| panic!("bot-a is not in {body}"))
            .clone()
    }

    async fn web_name(&self) -> String {
        let bot = self.read(&self.web, true).await;
        bot["displayName"].as_str().unwrap().to_string()
    }

    async fn web_rename(&self, name: &str) {
        let (status, body) = self
            .patch(
                &self.web,
                true,
                json!({ "displayName": name, "userEdit": true }),
            )
            .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["nameProtected"], true, "{body}");
        assert_eq!(body["bot"]["displayName"], name, "{body}");
    }

    /// One old-client sync. Returns how many renames it sent.
    async fn old_mac_sync(&self, local_name: &str) -> usize {
        let bot = self.read(&self.mac, false).await;
        if bot["displayName"] == local_name {
            return 0;
        }
        let (status, body) = self
            .patch(
                &self.mac,
                false,
                json!({
                    "displayName": local_name,
                    "expectedConfigVersion": bot["configVersion"]
                }),
            )
            .await;
        assert_eq!(status, 200, "{body}");
        1
    }

    fn registration(&self, bot_id: &str, name: &str) -> Value {
        json!({
            "providerId": "grok",
            "botId": bot_id,
            "displayName": name,
            "locality": "desktop_local_node",
            "executionNodeId": NODE_ID,
            "visibilityScope": "owner_only",
            "connectorState": "ready"
        })
    }

    /// Tells the Hub which device runs the Bots.
    async fn report_node(&self) {
        let (status, body) = self
            .post(
                &self.mac,
                "/nodes/status",
                json!({
                    "nodeId": NODE_ID,
                    "displayName": "Synthetic Mac",
                    "platform": "mac",
                    "status": "online",
                    "exposedBotKeys": [route_key("bot-a")],
                    "catalogBotKeys": [route_key("bot-a")]
                }),
            )
            .await;
        assert_eq!(status, 200, "{body}");
    }

    fn stored(&self) -> EventLogSnapshot {
        self.storage.load_event_log().unwrap().unwrap()
    }

    fn config_seq(&self) -> u64 {
        self.stored().config_seq
    }

    fn stored_protection(&self) -> Value {
        json!(self.stored().protected_bot_names)
    }

    fn conversation(&self, id: &str) -> HubConversation {
        self.stored()
            .conversations
            .into_iter()
            .find(|c| c.conversation_id == id)
            .unwrap()
    }

    fn bot_names_in(&self, conversation_id: &str) -> Vec<String> {
        self.conversation(conversation_id)
            .participants
            .into_iter()
            .filter(|p| p.kind == "bot")
            .map(|p| p.display_name)
            .collect()
    }
}

impl Drop for Lab {
    fn drop(&mut self) {
        self.server.abort();
    }
}

#[tokio::test]
async fn hub_declares_the_capability() {
    let lab = Lab::start().await;
    let (_, body) = lab.send(Method::GET, "/health", None, false, None).await;
    assert!(
        body["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!(CAPABILITY)),
        "{body}"
    );
}

#[tokio::test]
async fn an_old_mac_neither_undoes_a_web_rename_nor_keeps_pushing() {
    let lab = Lab::start().await;
    lab.report_node().await;
    lab.web_rename(NEW).await;
    let seq = lab.config_seq();

    for _ in 0..3 {
        assert_eq!(lab.old_mac_sync(OLD).await, 0);
    }
    assert_eq!(lab.web_name().await, NEW);
    assert_eq!(lab.config_seq(), seq);

    // The old client sees its own name everywhere in the entry, and nobody else does.
    let on_mac = lab.read(&lab.mac, false).await;
    let label = on_mac["disambiguationLabel"].as_str().unwrap();
    assert!(label.starts_with(OLD) && !label.contains(NEW), "{label}");
    let on_web = lab.read(&lab.web, false).await;
    assert_eq!(on_web["displayName"], NEW);
    let label = on_web["disambiguationLabel"].as_str().unwrap();
    assert!(label.starts_with(NEW) && !label.contains(OLD), "{label}");
    let availability = lab
        .get(&lab.mac, false, "/directory/bots/availability")
        .await;
    assert_eq!(availability["bots"][0]["bot"]["displayName"], OLD);
}

#[tokio::test]
async fn an_unknown_host_pushes_once_without_a_new_version() {
    let lab = Lab::start().await;
    lab.web_rename(NEW).await;
    let seq = lab.config_seq();

    let (status, body) = lab
        .patch(&lab.mac, false, json!({ "displayName": OLD }))
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["bot"]["displayName"], NEW);
    assert_eq!(body["nameProtected"], true);

    assert_eq!(lab.old_mac_sync(OLD).await, 0);
    assert_eq!(lab.config_seq(), seq);
    assert_eq!(lab.web_name().await, NEW);
}

#[tokio::test]
async fn surrounding_whitespace_does_not_repeat_pushes() {
    let lab = Lab::start().await;
    lab.web_rename(NEW).await;
    let local = format!(" {OLD} ");

    assert_eq!(lab.old_mac_sync(&local).await, 1);
    assert_eq!(lab.old_mac_sync(&local).await, 0);
    assert_eq!(lab.read(&lab.mac, false).await["displayName"], local);
    assert_eq!(lab.web_name().await, NEW);
}

#[tokio::test]
async fn name_and_login_state_together_only_change_the_state() {
    let lab = Lab::start().await;
    lab.web_rename(NEW).await;
    let seq = lab.config_seq();

    let (status, body) = lab
        .patch(
            &lab.mac,
            false,
            json!({ "displayName": "Another Mac Name", "connectorState": "login_required" }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["bot"]["displayName"], NEW);
    assert_eq!(body["bot"]["connectorState"], "login_required");

    let changes = lab
        .get(
            &lab.web,
            true,
            &format!("/config/events?afterConfigSeq={seq}"),
        )
        .await;
    let events = changes["events"].as_array().unwrap();
    assert_eq!(events.len(), 1, "{changes}");
    let text = changes.to_string();
    assert!(
        text.contains("login_required") && text.contains(NEW),
        "{text}"
    );
    assert!(!text.contains("Another Mac Name"), "{text}");
    assert!(!text.contains("previousDisplayName"), "{text}");
}

#[tokio::test]
async fn registering_or_publishing_again_keeps_the_chosen_name() {
    let lab = Lab::start().await;
    lab.web_rename(NEW).await;

    // Single registration, then turning sync off and on, from an old and from a new client.
    let (status, body) = lab
        .post(&lab.mac, "/directory/bots", lab.registration("bot-a", OLD))
        .await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["bot"]["displayName"], NEW);

    for capability in [false, true] {
        let (status, body) = lab
            .post(
                &lab.mac,
                "/directory/bots/batch-revoke",
                json!({ "routeKeys": [route_key("bot-a")] }),
            )
            .await;
        assert_eq!(status, 200, "{body}");
        let (status, body) = lab
            .send(
                Method::POST,
                "/directory/bots/batch",
                Some(&lab.mac.token),
                capability,
                Some(json!({
                    "atomic": true,
                    "bots": [lab.registration("bot-a", OLD), lab.registration("bot-b", "Bot B")]
                })),
            )
            .await;
        assert_eq!(status, 201, "{body}");
        assert_eq!(body["bots"][0]["displayName"], NEW);
        assert_eq!(body["bots"][1]["displayName"], "Bot B");
        assert_eq!(lab.web_name().await, NEW);
        assert_eq!(lab.old_mac_sync(OLD).await, 0);
    }
}

#[tokio::test]
async fn protection_survives_a_hub_restart() {
    let mut lab = Lab::start().await;
    lab.web_rename(NEW).await;
    assert_eq!(lab.old_mac_sync(OLD).await, 1);

    lab.restart().await;
    assert_eq!(lab.old_mac_sync(OLD).await, 0);
    assert_eq!(lab.web_name().await, NEW);
}

#[tokio::test]
async fn an_upgraded_mac_reads_the_real_name() {
    let lab = Lab::start().await;
    lab.report_node().await;
    lab.web_rename(NEW).await;
    assert_eq!(lab.read(&lab.mac, false).await["displayName"], OLD);
    assert_eq!(lab.read(&lab.mac, true).await["displayName"], NEW);

    // Its automatic push is ignored too, and its own rename counts.
    let (_, body) = lab
        .patch(&lab.mac, true, json!({ "displayName": OLD }))
        .await;
    assert_eq!(body["bot"]["displayName"], NEW);
    let (_, body) = lab
        .patch(
            &lab.mac,
            true,
            json!({ "displayName": "Renamed On Mac", "userEdit": true }),
        )
        .await;
    assert_eq!(body["bot"]["displayName"], "Renamed On Mac");
    assert_eq!(lab.web_name().await, "Renamed On Mac");
}

#[tokio::test]
async fn without_a_user_edit_old_macs_still_sync_names() {
    let lab = Lab::start().await;
    // Neither the header nor a value other than `true` counts as a user edit.
    for (capability, name, extra) in [
        (false, "Renamed 1", Value::Null),
        (true, "Renamed 2", Value::Null),
        (true, "Renamed 3", json!("true")),
    ] {
        let (status, body) = lab
            .patch(
                &lab.mac,
                capability,
                json!({ "displayName": name, "userEdit": extra }),
            )
            .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["nameProtected"], false);
        assert_eq!(lab.web_name().await, name);
    }
    assert_eq!(lab.old_mac_sync("Renamed 4").await, 1);
    assert_eq!(lab.web_name().await, "Renamed 4");
}

#[tokio::test]
async fn cloud_bots_are_not_protected() {
    let lab = Lab::start().await;
    let (status, body) = lab
        .post(
            &lab.web,
            "/directory/bots",
            json!({ "providerId": "grok", "botId": "cloud-1", "displayName": "Cloud" }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    let (status, body) = lab
        .patch_bot(
            &route_key("cloud-1"),
            &lab.web,
            true,
            json!({ "displayName": "Cloud 2", "userEdit": true }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["bot"]["displayName"], "Cloud 2");
    assert_eq!(body["nameProtected"], false);
}

#[tokio::test]
async fn rejected_requests_change_nothing() {
    let lab = Lab::start().await;
    let stale = lab.read(&lab.mac, false).await["configVersion"].clone();

    let (status, _) = lab
        .patch(
            &lab.web,
            true,
            json!({ "displayName": NEW, "userEdit": true, "role": 5 }),
        )
        .await;
    assert_eq!(status, 400);
    lab.web_rename("Web Chosen First").await;
    lab.web_rename(NEW).await;
    let protection = lab.stored_protection();

    // A stale version is still a conflict, even when only an ignorable name is sent.
    let (status, body) = lab
        .patch(
            &lab.mac,
            false,
            json!({ "displayName": OLD, "expectedConfigVersion": stale }),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["code"], "CONFIG_VERSION_CONFLICT");
    for body in [
        json!({ "displayName": OLD, "role": 5 }),
        json!({ "displayName": "x".repeat(121) }),
        json!({ "displayName": "  " }),
    ] {
        assert_eq!(lab.patch(&lab.mac, false, body).await.0, 400);
    }
    assert_eq!(lab.stored_protection(), protection);
    assert_eq!(lab.web_name().await, NEW);
}

#[tokio::test]
async fn conversations_an_old_mac_opens_use_the_chosen_name() {
    let lab = Lab::start().await;
    lab.report_node().await;
    lab.web_rename(NEW).await;

    let (status, body) = lab
        .post(
            &lab.mac,
            "/conversations",
            json!({
                "kind": "group",
                "title": "Planning",
                "participants": [bot_participant("bot-a", OLD)]
            }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    let group = body["data"]["conversationId"].as_str().unwrap();
    assert_eq!(lab.bot_names_in(group), [NEW]);
    assert_eq!(lab.conversation(group).title, "Planning");

    let (status, body) = lab
        .post(
            &lab.mac,
            "/conversations",
            json!({
                "kind": "dm",
                "title": OLD,
                "participants": [bot_participant("bot-a", OLD)]
            }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    let dm = body["data"]["conversationId"].as_str().unwrap();
    assert_eq!(lab.bot_names_in(dm), [NEW]);
    assert_eq!(lab.conversation(dm).title, NEW);

    let (status, body) = lab
        .post(
            &lab.mac,
            "/conversations",
            json!({ "kind": "group", "title": "Empty", "participants": [] }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    let empty = body["data"]["conversationId"].as_str().unwrap();
    let (status, body) = lab
        .post(
            &lab.mac,
            &format!("/conversations/{empty}/participants"),
            bot_participant("bot-a", OLD),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["data"]["displayName"], NEW);
    assert_eq!(lab.bot_names_in(empty), [NEW]);
}

#[tokio::test]
async fn a_direct_chat_titled_with_the_bot_name_follows_later_renames() {
    for title in [OLD, NEW] {
        let lab = Lab::start().await;
        lab.report_node().await;
        lab.web_rename(NEW).await;
        let (status, body) = lab
            .post(
                &lab.mac,
                "/conversations/direct",
                json!({ "targetRouteKey": route_key("bot-a"), "title": title }),
            )
            .await;
        assert_eq!(status, 201, "{body}");
        assert_eq!(body["conversation"]["title"], NEW);
        assert_eq!(body["conversation"]["titleCustomized"], false);

        lab.web_rename("Third Name").await;
        let id = body["conversation"]["conversationId"].as_str().unwrap();
        assert_eq!(lab.conversation(id).title, "Third Name");
    }
}

#[tokio::test]
async fn a_title_the_user_typed_stays() {
    let lab = Lab::start().await;
    lab.report_node().await;
    lab.web_rename(NEW).await;
    let (status, body) = lab
        .post(
            &lab.mac,
            "/conversations/direct",
            json!({ "targetRouteKey": route_key("bot-a"), "title": "Trip notes" }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["conversation"]["title"], "Trip notes");
    assert_eq!(body["conversation"]["titleCustomized"], true);
}

#[tokio::test]
async fn other_accounts_cannot_rename_the_bot_or_see_the_reported_name() {
    let lab = Lab::start().await;
    create_user(&lab.hub, "peer791", "member");
    let peer = lab.login("peer791", "mac").await;

    let (status, body) = lab
        .post(
            &lab.mac,
            "/workspaces",
            json!({ "name": "Shared", "activate": true }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    let workspace = body["workspace"]["workspaceId"].as_str().unwrap();
    let (status, body) = lab
        .post(
            &lab.mac,
            &format!("/workspaces/{workspace}/invites"),
            json!({ "targetAccountId": account("peer791"), "singleUseCode": false }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    let invite = body["invite"]["inviteId"].as_str().unwrap();
    let (status, body) = lab
        .post(
            &peer,
            &format!("/workspaces/invites/{invite}/accept"),
            json!({ "activate": true }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let mut shared = lab.registration("bot-a", OLD);
    shared["visibilityScope"] = json!("shared_workspace");
    shared["workspaceId"] = json!(workspace);
    let (status, body) = lab.post(&lab.mac, "/directory/bots", shared).await;
    assert_eq!(status, 201, "{body}");

    lab.web_rename(NEW).await;
    let reported = "Private Name On Mac";
    assert_eq!(lab.old_mac_sync(reported).await, 1);
    assert_eq!(lab.read(&lab.mac, false).await["displayName"], reported);

    for body in [
        json!({ "displayName": "Hijacked" }),
        json!({ "displayName": "Hijacked", "userEdit": true }),
    ] {
        assert_eq!(lab.patch(&peer, true, body).await.0, 403);
    }
    for capability in [false, true] {
        assert_eq!(lab.read(&peer, capability).await["displayName"], NEW);
        for path in [
            "/directory/bots",
            "/directory/bots/availability",
            "/config/events",
        ] {
            let body = lab.get(&peer, capability, path).await.to_string();
            assert!(!body.contains(reported), "{path}: {body}");
        }
    }
    // The owner's other device does not see it either.
    assert_eq!(lab.read(&lab.web, false).await["displayName"], NEW);
}

#[tokio::test]
async fn revoking_the_mac_forgets_its_name_but_keeps_protection() {
    let lab = Lab::start().await;
    lab.web_rename(NEW).await;
    lab.old_mac_sync("Private Name On Mac").await;
    assert!(lab
        .stored_protection()
        .to_string()
        .contains("Private Name On Mac"));

    let (status, body) = lab
        .post(
            &lab.web,
            &format!("/auth/devices/{}/revoke", lab.mac.id),
            json!({}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let protection = lab.stored_protection();
    assert_eq!(protection.as_array().unwrap().len(), 1);
    assert!(!protection.to_string().contains("Private Name On Mac"));
}
