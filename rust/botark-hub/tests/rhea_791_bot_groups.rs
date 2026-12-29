//! RHEA-791: Bot groups shared between clients, and old Macs that must not overwrite them.
//!
//! Drives a real Hub over HTTP. `Lab::old_mac_sync` repeats what clients released before
//! `bot-group-sync-v1` do on every directory sync. Accounts, devices and keys are synthetic.

use botark_hub::crypto::{generate_master_key_base64url, now_ms, random_hex};
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine};
use botark_hub::models::{BotGroupRecord, EventLogSnapshot};
use botark_hub::server::{build_router, AppState};
use botark_hub::storage::{InMemoryStorageBackend, StorageBackend};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

const HUB_ID: &str = "hub-rhea791g";
const PASSWORD: &str = "SynthPass!791";
/// Group ID that every old Mac uses for its default group.
const LOCAL: &str = "g-work";

/// `X-Hub-Capabilities` of the three client generations.
const OLD: &str = "";
const NAMES_ONLY: &str = "bot-user-fields-v1";
const NEW: &str = "bot-user-fields-v1,bot-group-sync-v1";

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

fn account(user: &str) -> String {
    format!("acct_{user}")
}

fn route_key(bot_id: &str) -> String {
    format!("{HUB_ID}::grok::{}::{bot_id}", account("owner"))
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

fn registration(bot_id: &str, group_id: Option<&str>) -> Value {
    let mut body = json!({
        "providerId": "grok",
        "botId": bot_id,
        "displayName": bot_id,
        "locality": "desktop_local_node",
        "executionNodeId": "node-rhea791g",
        "visibilityScope": "owner_only",
        "connectorState": "ready"
    });
    if let Some(group_id) = group_id {
        body["groupId"] = json!(group_id);
    }
    body
}

impl Lab {
    async fn start() -> Self {
        Self::start_with(EventLogSnapshot::default()).await
    }

    async fn start_with(data: EventLogSnapshot) -> Self {
        let cfg = HubConfig {
            hub_id: HUB_ID.to_string(),
            bootstrap_token: format!("synth-bootstrap-{}", random_hex(12)),
            master_key_base64url: generate_master_key_base64url(),
            ..HubConfig::default()
        };
        let storage = Arc::new(InMemoryStorageBackend::new());
        storage.save_event_log(&data).unwrap();
        let (hub, api, server) = serve(&cfg, &storage).await;
        create_user(&hub, "owner", "owner");
        let nobody = || Device {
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
            mac: nobody(),
            web: nobody(),
        };
        lab.mac = lab.login("owner", "mac").await;
        lab.web = lab.login("owner", "web").await;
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
        token: &str,
        capabilities: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.api))
            .header("X-Hub-Timestamp", now_ms().to_string())
            .header("X-Hub-Nonce", format!("r791g_{}", random_hex(8)));
        if !token.is_empty() {
            req = req.bearer_auth(token);
        }
        if !capabilities.is_empty() {
            req = req.header("X-Hub-Capabilities", capabilities);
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
            .send(Method::POST, "/auth/login", "", OLD, Some(body))
            .await;
        assert_eq!(status, 200, "{body}");
        Device {
            token: body["accessToken"].as_str().unwrap().to_string(),
            id: body["device"]["deviceId"].as_str().unwrap().to_string(),
        }
    }

    async fn post(&self, device: &Device, caps: &str, path: &str, body: Value) -> (u16, Value) {
        self.send(Method::POST, path, &device.token, caps, Some(body))
            .await
    }

    async fn register(&self, caps: &str, bot_id: &str, group_id: Option<&str>) -> Value {
        let (status, body) = self
            .post(
                &self.mac,
                caps,
                "/directory/bots",
                registration(bot_id, group_id),
            )
            .await;
        assert_eq!(status, 201, "{body}");
        body["bot"].clone()
    }

    async fn patch_bot(
        &self,
        device: &Device,
        caps: &str,
        bot_id: &str,
        body: Value,
    ) -> (u16, Value) {
        let key = route_key(bot_id);
        let path = format!(
            "/directory/bots/{}",
            utf8_percent_encode(&key, NON_ALPHANUMERIC)
        );
        self.send(Method::PATCH, &path, &device.token, caps, Some(body))
            .await
    }

    /// Moves a Bot from the web client. Returns the group it is in afterwards.
    async fn move_bot(&self, bot_id: &str, group_id: Value) -> Value {
        let (status, body) = self
            .patch_bot(&self.web, NEW, bot_id, json!({ "groupId": group_id }))
            .await;
        assert_eq!(status, 200, "{body}");
        body["bot"]["groupId"].clone()
    }

    async fn new_group(&self, name: &str) -> String {
        let (status, body) = self
            .post(&self.web, NEW, "/bot-groups", json!({ "name": name }))
            .await;
        assert_eq!(status, 201, "{body}");
        body["group"]["groupId"].as_str().unwrap().to_string()
    }

    async fn change_group(&self, method: Method, id: &str, body: Option<Value>) -> (u16, Value) {
        let path = format!("/bot-groups/{id}");
        self.send(method, &path, &self.web.token, NEW, body).await
    }

    async fn read(&self, device: &Device, caps: &str, bot_id: &str) -> Value {
        let (status, body) = self
            .send(Method::GET, "/directory/bots", &device.token, caps, None)
            .await;
        assert_eq!(status, 200, "{body}");
        body["bots"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["routeKey"] == route_key(bot_id))
            .unwrap_or_else(|| panic!("{bot_id} is not in {body}"))
            .clone()
    }

    /// The Bot's real group, as a new client reads it.
    async fn group_of(&self, bot_id: &str) -> Value {
        self.read(&self.web, NEW, bot_id).await["groupId"].clone()
    }

    /// One sync of a Mac that uses local group IDs. Returns how many changes it sent.
    async fn old_mac_sync(&self, caps: &str, bot_id: &str, local_group: &str) -> usize {
        let bot = self.read(&self.mac, caps, bot_id).await;
        if bot["groupId"] == local_group {
            return 0;
        }
        let (status, body) = self
            .patch_bot(
                &self.mac,
                caps,
                bot_id,
                json!({ "groupId": local_group, "expectedConfigVersion": bot["configVersion"] }),
            )
            .await;
        assert_eq!(status, 200, "{body}");
        1
    }

    fn stored(&self) -> EventLogSnapshot {
        self.storage.load_event_log().unwrap().unwrap()
    }

    fn config_seq(&self) -> u64 {
        self.stored().config_seq
    }
}

#[tokio::test]
async fn old_macs_cannot_change_groups_and_stop_pushing() {
    for caps in [OLD, NAMES_ONLY] {
        let mut lab = Lab::start().await;
        let group = lab.new_group("Research").await;
        lab.register(NEW, "bot-a", Some(&group)).await;
        assert_eq!(lab.group_of("bot-a").await, group);

        let before = lab.config_seq();
        assert_eq!(lab.old_mac_sync(caps, "bot-a", LOCAL).await, 1);
        assert_eq!(lab.config_seq(), before, "no new version and no broadcast");
        assert_eq!(lab.old_mac_sync(caps, "bot-a", LOCAL).await, 0);
        assert_eq!(lab.group_of("bot-a").await, group);

        // Only the reporting device sees its own value, and an upgraded client never does.
        assert_eq!(lab.read(&lab.web, OLD, "bot-a").await["groupId"], group);
        assert_eq!(lab.read(&lab.mac, NEW, "bot-a").await["groupId"], group);

        lab.restart().await;
        assert_eq!(lab.old_mac_sync(caps, "bot-a", LOCAL).await, 0);

        // Moving the Bot elsewhere does not start the loop again.
        let other = lab.new_group("Design").await;
        assert_eq!(lab.move_bot("bot-a", json!(other)).await, other);
        assert_eq!(lab.old_mac_sync(caps, "bot-a", LOCAL).await, 0);
        assert_eq!(lab.group_of("bot-a").await, other);
    }
}

#[tokio::test]
async fn an_existing_local_style_group_id_does_not_let_old_macs_in() {
    // Created through the API before the Hub generated every ID.
    let data = EventLogSnapshot {
        bot_groups: vec![BotGroupRecord {
            group_id: LOCAL.to_string(),
            tenant_id: "default".to_string(),
            account_id: account("owner"),
            name: "Legacy".to_string(),
            sort_order: 0,
            bot_route_keys: Vec::new(),
            creation_key: None,
            config_version: 0,
            created_at_ms: 1,
            updated_at_ms: 1,
        }],
        ..EventLogSnapshot::default()
    };
    let lab = Lab::start_with(data).await;
    let group = lab.new_group("Research").await;
    lab.register(NEW, "bot-a", Some(&group)).await;

    assert_eq!(lab.old_mac_sync(NAMES_ONLY, "bot-a", LOCAL).await, 1);
    assert_eq!(lab.group_of("bot-a").await, group);
    lab.register(OLD, "bot-b", Some(LOCAL)).await;
    assert_eq!(lab.group_of("bot-b").await, Value::Null);

    // The group itself keeps working for clients that use Hub group IDs.
    assert_eq!(lab.move_bot("bot-a", json!(LOCAL)).await, LOCAL);
}

#[tokio::test]
async fn registering_again_never_moves_a_bot() {
    let lab = Lab::start().await;
    let group = lab.new_group("Research").await;
    let other = lab.new_group("Design").await;
    lab.register(NEW, "bot-a", Some(&group)).await;

    for (caps, sent) in [(OLD, LOCAL), (NAMES_ONLY, LOCAL), (NEW, other.as_str())] {
        let bot = lab.register(caps, "bot-a", Some(sent)).await;
        assert_eq!(bot["groupId"], group, "{caps}");
        let (status, body) = lab
            .post(
                &lab.mac,
                caps,
                "/directory/bots/batch",
                json!({ "bots": [registration("bot-a", Some(sent))] }),
            )
            .await;
        assert_eq!(status, 201, "{body}");
        assert_eq!(body["bots"][0]["groupId"], group, "{caps}");
    }
    lab.register(NEW, "bot-a", None).await;
    assert_eq!(lab.group_of("bot-a").await, group);
    // What the old Mac registered with counts as reported.
    assert_eq!(lab.old_mac_sync(OLD, "bot-a", LOCAL).await, 0);

    // The first registration takes an existing group only.
    lab.register(NEW, "bot-b", Some("bgrp_missing")).await;
    assert_eq!(lab.group_of("bot-b").await, Value::Null);
    let (status, body) = lab
        .post(
            &lab.mac,
            NEW,
            "/directory/bots/batch",
            json!({ "bots": [registration("bot-c", Some(&other))] }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(lab.group_of("bot-c").await, other);
}

#[tokio::test]
async fn name_group_and_login_state_are_judged_separately() {
    let lab = Lab::start().await;
    let group = lab.new_group("Research").await;
    lab.register(NEW, "bot-a", Some(&group)).await;

    // Not protected yet: the name is stored, the group is not.
    let (status, body) = lab
        .patch_bot(
            &lab.mac,
            OLD,
            "bot-a",
            json!({ "displayName": "Mac Name", "groupId": LOCAL }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["bot"]["displayName"], "Mac Name");
    assert_eq!(body["bot"]["groupId"], group);
    assert_eq!(
        body["nameProtected"], false,
        "a group push protects no name"
    );

    let (status, body) = lab
        .patch_bot(
            &lab.web,
            NEW,
            "bot-a",
            json!({ "displayName": "Web Name", "userEdit": true }),
        )
        .await;
    assert_eq!(status, 200, "{body}");

    let before = lab.config_seq();
    let push = json!({ "displayName": "Mac Name", "groupId": LOCAL });
    let (status, _) = lab.patch_bot(&lab.mac, OLD, "bot-a", push).await;
    assert_eq!(status, 200);
    assert_eq!(lab.config_seq(), before);

    let push = json!({
        "displayName": "Mac Name",
        "groupId": LOCAL,
        "connectorState": "login_required"
    });
    let (status, body) = lab.patch_bot(&lab.mac, OLD, "bot-a", push).await;
    assert_eq!(status, 200, "{body}");
    assert!(lab.config_seq() > before);
    let bot = lab.read(&lab.web, NEW, "bot-a").await;
    assert_eq!(bot["connectorState"], "login_required");
    assert_eq!(bot["displayName"], "Web Name");
    assert_eq!(bot["groupId"], group);

    // A user rename that repeats the current name still protects it, even with an ignored group.
    lab.register(NEW, "bot-b", None).await;
    let (status, body) = lab
        .patch_bot(
            &lab.web,
            NAMES_ONLY,
            "bot-b",
            json!({ "displayName": "bot-b", "userEdit": true, "groupId": LOCAL }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["nameProtected"], true);
}

#[tokio::test]
async fn revoking_a_device_forgets_what_it_reported() {
    let lab = Lab::start().await;
    lab.register(OLD, "bot-a", Some(LOCAL)).await;
    assert!(!lab.stored().reported_bot_groups.is_empty());
    let (status, body) = lab
        .post(
            &lab.web,
            NEW,
            &format!("/auth/devices/{}/revoke", lab.mac.id),
            json!({}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert!(lab.stored().reported_bot_groups.is_empty());
}

#[tokio::test]
async fn a_creation_key_creates_one_group_and_never_revives_it() {
    let mut lab = Lab::start().await;
    let keep = lab.new_group("Keep").await;
    let request = json!({ "name": "Research", "creationKey": "mac-key-1" });

    let (status, first) = lab
        .post(&lab.mac, NEW, "/bot-groups", request.clone())
        .await;
    assert_eq!(status, 201, "{first}");
    assert_eq!(first["created"], true);
    let id = first["group"]["groupId"].as_str().unwrap().to_string();
    let (status, _) = lab
        .change_group(Method::PATCH, &id, Some(json!({ "name": "Renamed" })))
        .await;
    assert_eq!(status, 200);

    lab.restart().await;
    let before = lab.config_seq();
    let (status, again) = lab
        .post(&lab.mac, NEW, "/bot-groups", request.clone())
        .await;
    assert_eq!(status, 200, "{again}");
    assert_eq!(again["created"], false);
    assert_eq!(again["group"]["groupId"], id);
    assert_eq!(again["group"]["name"], "Renamed");
    assert_eq!(lab.config_seq(), before);

    assert_eq!(lab.change_group(Method::DELETE, &id, None).await.0, 200);
    lab.restart().await;
    let (status, gone) = lab.post(&lab.mac, NEW, "/bot-groups", request).await;
    assert_eq!(status, 410, "{gone}");
    assert_eq!(gone["code"], "BOT_GROUP_DELETED");
    let groups = lab.stored().bot_groups;
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].group_id, keep);
}

#[tokio::test]
async fn the_hub_assigns_ids_and_order_and_limits_the_count() {
    let lab = Lab::start().await;
    let (status, body) = lab
        .post(
            &lab.web,
            NEW,
            "/bot-groups",
            json!({ "name": "Mine", "groupId": LOCAL }),
        )
        .await;
    assert_eq!(status, 400, "{body}");

    lab.new_group("First").await;
    let (status, body) = lab
        .post(
            &lab.web,
            NEW,
            "/bot-groups",
            json!({ "name": "Tenth", "sortOrder": 10 }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    lab.new_group("Last").await;
    let orders: Vec<i32> = lab
        .stored()
        .bot_groups
        .iter()
        .map(|g| g.sort_order)
        .collect();
    assert_eq!(orders, [0, 10, 11]);

    let mut data = lab.stored();
    let template = data.bot_groups[0].clone();
    while data.bot_groups.len() < 128 {
        let mut group = template.clone();
        group.group_id = format!("bgrp_fill{}", data.bot_groups.len());
        data.bot_groups.push(group);
    }
    let full = Lab::start_with(data).await;
    let (status, body) = full
        .post(&full.web, NEW, "/bot-groups", json!({ "name": "One more" }))
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["code"], "BOT_GROUP_LIMIT_REACHED");
}

#[tokio::test]
async fn deleting_a_group_moves_all_its_bots() {
    let lab = Lab::start().await;
    let first = lab.new_group("First").await;
    let second = lab.new_group("Second").await;
    for bot_id in ["bot-a", "bot-off"] {
        lab.register(NEW, bot_id, Some(&second)).await;
    }
    lab.register(NEW, "bot-none", None).await;
    let (status, body) = lab
        .patch_bot(&lab.web, NEW, "bot-off", json!({ "enabled": false }))
        .await;
    assert_eq!(status, 200, "{body}");

    let before = lab.stored();
    let (status, body) = lab.change_group(Method::DELETE, &second, None).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["movedToGroupId"], first);
    let moved = [route_key("bot-a"), route_key("bot-off")];
    assert_eq!(body["movedBotRouteKeys"], json!(moved));

    let after = lab.stored();
    for bot in &after.bots {
        if !moved.contains(&bot.route_key) {
            assert_eq!(bot.group_id, None);
            continue;
        }
        assert_eq!(bot.group_id.as_deref(), Some(first.as_str()));
        assert!(bot.config_version > before.config_seq);
    }
    // The Bot moves first, then the group disappears.
    let events: Vec<_> = after
        .config_events
        .iter()
        .filter(|e| e.config_seq > before.config_seq)
        .collect();
    assert_eq!(events.len(), 2, "{events:?}");
    assert_eq!(events[0].event_type, "bot.updated");
    assert_eq!(events[0].payload["groupId"], first);
    assert_eq!(events[1].domain, "bot_group");
    assert_eq!(events[1].payload["deleted"], true);
    assert_eq!(events[1].payload["movedToGroupId"], first);

    // Neither a rename nor a repeated delete brings it back, and one group always remains.
    let rename = Some(json!({ "name": "Back again" }));
    assert_eq!(
        lab.change_group(Method::PATCH, &second, rename).await.0,
        404
    );
    assert_eq!(lab.change_group(Method::DELETE, &second, None).await.0, 404);
    let (status, body) = lab.change_group(Method::DELETE, &first, None).await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["code"], "LAST_BOT_GROUP");
    assert_eq!(lab.stored().bot_groups.len(), 1);

    // Only the deletion that happened is in the audit log, with who did it and from which device.
    let (status, body) = lab
        .send(Method::GET, "/audit", &lab.web.token, NEW, None)
        .await;
    assert_eq!(status, 200, "{body}");
    let deletions: Vec<_> = body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["action"] == "bot_group.deleted")
        .collect();
    assert_eq!(deletions.len(), 1, "{deletions:?}");
    assert_eq!(deletions[0]["resourceId"], second);
    assert_eq!(deletions[0]["deviceId"], lab.web.id);
    assert_eq!(deletions[0]["outcome"], "allow");
}

#[tokio::test]
async fn bots_move_to_the_first_listed_group_even_when_names_and_order_tie() {
    let lab = Lab::start().await;
    for _ in 0..6 {
        let body = json!({ "name": "Workspace", "sortOrder": 0 });
        let (status, body) = lab.post(&lab.web, NEW, "/bot-groups", body).await;
        assert_eq!(status, 201, "{body}");
    }
    loop {
        let (status, body) = lab
            .send(Method::GET, "/bot-groups", &lab.web.token, NEW, None)
            .await;
        assert_eq!(status, 200, "{body}");
        let groups = body["groups"].as_array().unwrap();
        if groups.len() == 1 {
            break;
        }
        let first = groups[0]["groupId"].as_str().unwrap();
        let (status, body) = lab.change_group(Method::DELETE, first, None).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["movedToGroupId"], groups[1]["groupId"]);
    }
}

#[tokio::test]
async fn moving_into_a_group_while_it_is_deleted_loses_nothing() {
    let lab = Lab::start().await;
    let first = lab.new_group("First").await;
    let home = lab.new_group("Home").await;

    // Move, then delete: the Bot goes on to the receiving group.
    let target = lab.new_group("Target").await;
    lab.register(NEW, "bot-a", Some(&home)).await;
    assert_eq!(lab.move_bot("bot-a", json!(target)).await, target);
    assert_eq!(lab.change_group(Method::DELETE, &target, None).await.0, 200);
    assert_eq!(lab.group_of("bot-a").await, first);

    // Delete, then move: the Bot stays where it was, and the response says so.
    let target = lab.new_group("Target").await;
    lab.register(NEW, "bot-b", Some(&home)).await;
    assert_eq!(lab.change_group(Method::DELETE, &target, None).await.0, 200);
    let before = lab.config_seq();
    assert_eq!(lab.move_bot("bot-b", json!(target)).await, home);
    assert_eq!(lab.config_seq(), before);
}

#[tokio::test]
async fn clearing_a_group_is_announced() {
    let lab = Lab::start().await;
    let group = lab.new_group("Research").await;
    lab.register(NEW, "bot-a", Some(&group)).await;
    assert_eq!(lab.move_bot("bot-a", Value::Null).await, Value::Null);
    let stored = lab.stored();
    let event = stored.config_events.last().unwrap();
    assert_eq!(event.event_type, "bot.updated");
    assert_eq!(event.payload.get("groupId"), Some(&Value::Null));
}

#[tokio::test]
async fn other_accounts_cannot_use_or_see_groups() {
    let lab = Lab::start().await;
    create_user(&lab.hub, "peer", "member");
    let peer = lab.login("peer", "mac").await;
    let (status, body) = lab
        .post(
            &lab.mac,
            NEW,
            "/workspaces",
            json!({ "name": "Shared", "activate": true }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    let workspace = body["workspace"]["workspaceId"].as_str().unwrap();
    let (status, body) = lab
        .post(
            &lab.mac,
            NEW,
            &format!("/workspaces/{workspace}/invites"),
            json!({ "targetAccountId": account("peer"), "singleUseCode": false }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
    let invite = body["invite"]["inviteId"].as_str().unwrap();
    let (status, body) = lab
        .post(
            &peer,
            NEW,
            &format!("/workspaces/invites/{invite}/accept"),
            json!({ "activate": true }),
        )
        .await;
    assert_eq!(status, 200, "{body}");

    let group = lab.new_group("Private").await;
    lab.new_group("Other").await;
    let mut shared = registration("bot-a", Some(&group));
    shared["visibilityScope"] = json!("shared_workspace");
    shared["workspaceId"] = json!(workspace);
    let (status, body) = lab.post(&lab.mac, NEW, "/directory/bots", shared).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["bot"]["groupId"], group);

    // The peer sees the shared Bot, but not its group.
    let bot = lab.read(&peer, NEW, "bot-a").await;
    assert_eq!(bot["groupId"], Value::Null);
    for path in [
        "/directory/bots",
        "/directory/bots/availability",
        "/bot-groups",
        "/config/events",
    ] {
        for caps in [OLD, NEW] {
            let (status, body) = lab.send(Method::GET, path, &peer.token, caps, None).await;
            assert_eq!(status, 200, "{path}: {body}");
            assert!(!body.to_string().contains(&group), "{path}: {body}");
        }
    }

    let path = format!("/bot-groups/{group}");
    let rename = Some(json!({ "name": "Hijacked" }));
    for (method, body) in [(Method::PATCH, rename), (Method::DELETE, None)] {
        let (status, _) = lab.send(method, &path, &peer.token, NEW, body).await;
        assert_eq!(status, 403);
    }
    let push = json!({ "groupId": null });
    assert_eq!(lab.patch_bot(&peer, NEW, "bot-a", push).await.0, 403);

    // A group of another account is not a valid target.
    let (status, body) = lab
        .post(&peer, NEW, "/bot-groups", json!({ "name": "Peer" }))
        .await;
    assert_eq!(status, 201, "{body}");
    let foreign = body["group"]["groupId"].clone();
    assert_eq!(lab.move_bot("bot-a", foreign).await, group);
}

#[tokio::test]
async fn a_connector_update_keeps_the_directory_group() {
    let lab = Lab::start().await;
    let first = lab.new_group("First").await;
    let second = lab.new_group("Second").await;
    let enroll = |name: &str, group: &str| {
        json!({
            "providerId": "gemini",
            "botId": name,
            "displayName": name,
            "secret": { "apiKey": format!("AIzaSy{}", random_hex(16)) },
            "config": { "model": "gemini-2.5-flash", "groupId": group }
        })
    };
    let stored_group = |lab: &Lab, bot_id: &str| {
        lab.stored()
            .bots
            .iter()
            .find(|b| b.route.bot_id == bot_id)
            .unwrap()
            .group_id
            .clone()
    };

    let (status, body) = lab
        .post(&lab.web, NEW, "/connectors", enroll("cloud-x", LOCAL))
        .await;
    assert!((200..300).contains(&status), "{body}");
    assert_eq!(stored_group(&lab, "cloud-x"), None);

    let (status, body) = lab
        .post(&lab.web, NEW, "/connectors", enroll("cloud-a", &first))
        .await;
    assert!((200..300).contains(&status), "{body}");
    assert_eq!(stored_group(&lab, "cloud-a"), Some(first.clone()));

    let connector = body["connector"]["connectorId"].as_str().unwrap();
    let key = lab
        .stored()
        .bots
        .iter()
        .find(|b| b.route.bot_id == "cloud-a")
        .unwrap()
        .route_key
        .clone();
    let (status, moved) = lab
        .send(
            Method::PATCH,
            &format!(
                "/directory/bots/{}",
                utf8_percent_encode(&key, NON_ALPHANUMERIC)
            ),
            &lab.web.token,
            NEW,
            Some(json!({ "groupId": second })),
        )
        .await;
    assert_eq!(status, 200, "{moved}");

    let (status, updated) = lab
        .send(
            Method::PATCH,
            &format!("/connectors/{connector}/config"),
            &lab.web.token,
            NEW,
            Some(json!({ "config": { "model": "gemini-2.5-pro" } })),
        )
        .await;
    assert_eq!(status, 200, "{updated}");
    assert_eq!(stored_group(&lab, "cloud-a"), Some(second));
}

#[tokio::test]
async fn data_saved_by_an_older_hub_still_loads() {
    let lab = Lab::start().await;
    lab.new_group("Research").await;
    lab.register(NEW, "bot-a", None).await;

    // Neither new list is written while it is empty, so an older file looks just like this.
    let mut raw = json!(lab.stored());
    for field in ["reportedBotGroups", "deletedBotGroups"] {
        assert!(raw.get(field).is_none(), "{field}");
    }
    assert!(raw["botGroups"][0].get("creationKey").is_none());
    raw["bots"][0]["groupId"] = json!(LOCAL);

    let lab = Lab::start_with(serde_json::from_value(raw).unwrap()).await;
    // An ID that belongs to no group reads as "no group", without rewriting the data.
    assert_eq!(lab.group_of("bot-a").await, Value::Null);
    assert_eq!(lab.stored().bots[0].group_id.as_deref(), Some(LOCAL));
}

#[tokio::test]
async fn the_hub_declares_group_sync() {
    let lab = Lab::start().await;
    let capabilities = lab.hub.handshake_info().capabilities;
    assert!(capabilities.iter().any(|c| c == "bot-group-sync-v1"));
}
