//! RHEA-1038: viewing tasks and automations from another device. Only synthetic data.
#![cfg(target_os = "linux")]

mod manage_lab;

use botark_hub::manage::Stage;
use manage_lab::*;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

const READ: &[&str] = &["read"];

async fn heartbeat(lab: &Lab, who: &Login, capabilities: &str) -> Value {
    let body = json!({
        "nodeId": NODE, "displayName": "Mac", "platform": "mac", "status": "online",
        "exposedBotKeys": lab.bots
    });
    let (st, v) = lab.post_as(who, "/nodes/status", body, capabilities).await;
    assert_eq!(st, 200, "{v}");
    v
}

async fn poll(lab: &Lab, capabilities: &str, wait_ms: u64) -> Value {
    let body = json!({ "exposedBotKeys": lab.bots, "waitMs": wait_ms });
    let path = format!("/nodes/{NODE}/collab-jobs/claim");
    let (st, v) = lab.post_as(&lab.mac, &path, body, capabilities).await;
    assert_eq!(st, 200, "{v}");
    v
}

async fn refresh(lab: &Lab, who: &Login, scope: &Value) -> (u16, Value) {
    lab.post(who, "/manage/refresh", json!({ "scope": scope }))
        .await
}

async fn take(lab: &Lab) -> Vec<Value> {
    let (st, v) = lab
        .post(&lab.mac, "/manage/refresh/claim", json!({ "nodeId": NODE }))
        .await;
    assert_eq!(st, 200, "{v}");
    v["refreshes"].as_array().unwrap().clone()
}

async fn copies(lab: &Lab, who: &Login) -> Vec<Value> {
    let (st, v) = lab.get(who, "/manage/copies").await;
    assert_eq!(st, 200, "{v}");
    v["copies"].as_array().unwrap().clone()
}

/// Read access for the web page only, plus a first copy.
async fn share(lab: &Lab, scope: &Value, content: &[u8]) -> String {
    let (st, v) = lab.grant(scope, &[(&lab.web, READ)]).await;
    assert_eq!(st, 200, "{v}");
    let epoch = v["epoch"].as_str().unwrap().to_string();
    lab.publish(scope, &epoch, 1, content).await;
    epoch
}

fn later(lab: &Lab, ms: i64) {
    lab.clock.fetch_add(ms, Ordering::Relaxed);
}

#[tokio::test]
async fn a_mac_recorded_as_linux_logs_in_again_and_takes_its_node_over() {
    let mut lab = Lab::new().await;
    // What desktop versions before this one reported.
    let (st, v) = lab.post(&lab.mac, "/auth/logout", json!({})).await;
    assert_eq!(st, 200, "{v}");
    lab.mac = lab.login("linux").await;
    // The node belongs to a login that calls itself Linux, and nothing it says changes that.
    let (st, _) = lab
        .post(
            &lab.mac,
            "/nodes/status",
            json!({
                "nodeId": "node-r1038-old", "displayName": "Mac", "platform": "mac",
                "status": "online", "exposedBotKeys": []
            }),
        )
        .await;
    assert_eq!(st, 200);
    let status = lab.status(&lab.mac).await;
    assert_eq!(status["macLogin"], false);
    let scope = scope_of(&lab.bots[0], "tasks");
    let (st, v) = lab.grant(&scope, &[(&lab.web, READ)]).await;
    assert_eq!((st, code(&v)), (403, "manage_source_only"), "{v}");
    let (st, v) = lab.refresh(&lab.mac).await;
    assert_eq!(st, 200, "{v}");
    // The old token ended with that.
    lab.mac.token = v["accessToken"].as_str().unwrap().to_string();
    let nodes = lab.status(&lab.web).await["nodes"].clone();
    let old = nodes.as_array().unwrap().iter();
    let old = old
        .clone()
        .find(|n| n["nodeId"] == "node-r1038-old")
        .unwrap();
    assert_eq!(
        old["macLogin"], false,
        "refreshing does not change the record"
    );

    lab.relogin_mac().await;
    assert_eq!(lab.status(&lab.mac).await["macLogin"], true);
    share(&lab, &scope, b"{\"v\":1}").await;
    lab.assert_readable(&lab.web, &scope, b"{\"v\":1}").await;
}

#[tokio::test]
async fn only_a_mac_that_declares_support_sees_the_flag() {
    let lab = Lab::new().await;
    let old = heartbeat(&lab, &lab.mac, "").await;
    assert!(old.get("manageOpsPending").is_none(), "{old}");
    assert!(poll(&lab, "", 0).await.get("manageOpsPending").is_none());
    let node = lab.status(&lab.web).await["nodes"][0].clone();
    assert_eq!(node["supported"], false);
    assert_eq!(node["online"], true);

    // A page cannot send work to a Mac that would not understand it.
    let scope = scope_of(&lab.bots[0], "tasks");
    share(&lab, &scope, b"{\"v\":1}").await;
    later(&lab, 61_000);
    assert_eq!(refresh(&lab, &lab.web, &scope).await.1["state"], "offline");

    assert_eq!(
        heartbeat(&lab, &lab.mac, "manage-v1").await["manageOpsPending"],
        false
    );
    assert_eq!(lab.status(&lab.web).await["nodes"][0]["supported"], true);
    assert_eq!(
        refresh(&lab, &lab.web, &scope).await.1["state"],
        "requested"
    );
    assert_eq!(
        heartbeat(&lab, &lab.mac, "manage-v1").await["manageOpsPending"],
        true
    );
    assert!(poll(&lab, "", 0).await.get("manageOpsPending").is_none());
}

/// Not even `false`: for other systems nothing may look different, whatever they declare.
#[tokio::test]
async fn other_systems_never_see_the_flag() {
    let mut lab = Lab::new().await;
    for platform in ["windows", "linux"] {
        let (st, v) = lab.post(&lab.mac, "/auth/logout", json!({})).await;
        assert_eq!(st, 200, "{v}");
        lab.mac = lab.login(platform).await;
        let node = format!("node-r1038-{platform}");
        let body = json!({
            "nodeId": node, "displayName": platform, "platform": platform,
            "status": "online", "exposedBotKeys": []
        });
        let (st, v) = lab
            .post_as(&lab.mac, "/nodes/status", body, "manage-v1")
            .await;
        assert_eq!(st, 200, "{v}");
        assert!(v.get("manageOpsPending").is_none(), "{platform} {v}");
        let path = format!("/nodes/{node}/collab-jobs/claim");
        let body = json!({ "exposedBotKeys": [], "waitMs": 0 });
        let (st, v) = lab.post_as(&lab.mac, &path, body, "manage-v1").await;
        assert_eq!(st, 200, "{v}");
        assert!(v.get("manageOpsPending").is_none(), "{platform} {v}");
    }
}

fn grant_both(lab: &Lab, to: &Login) -> Value {
    json!({
        "scopes": [scope_of(&lab.bots[0], "tasks"), scope_of(&lab.bots[0], "automations")],
        "grantees": [{ "deviceId": to.device, "actions": READ }]
    })
}

/// Who may look, for every shared scope.
async fn viewers(lab: &Lab) -> Vec<Vec<String>> {
    let (st, v) = lab.get(&lab.mac, "/manage/grants").await;
    assert_eq!(st, 200, "{v}");
    let scopes = v["scopes"].as_array().unwrap().iter();
    scopes
        .map(|s| {
            let grantees = s["grantees"].as_array().unwrap().iter();
            grantees
                .map(|g| g["deviceId"].as_str().unwrap().to_string())
                .collect()
        })
        .collect()
}

/// Two types that are switched on together never end up with different viewers, wherever the
/// change is cut off.
#[tokio::test]
async fn several_scopes_change_together() {
    let mut lab = Lab::new().await;
    let (st, v) = lab
        .post(&lab.mac, "/manage/grants", grant_both(&lab, &lab.web))
        .await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["epochs"].as_array().unwrap().len(), 2);
    assert_eq!(viewers(&lab).await, vec![vec![lab.web.device.clone()]; 2]);

    // One part that does not fit: nothing of it happens.
    let mut wrong = grant_both(&lab, &lab.phone);
    wrong["scopes"][1]["bot"] = json!(lab.bots[1]);
    let (st, v) = lab.post(&lab.mac, "/manage/grants", wrong).await;
    assert_eq!((st, code(&v)), (400, "manage_invalid_request"));
    let mut twice = grant_both(&lab, &lab.phone);
    twice["scopes"][1] = twice["scopes"][0].clone();
    assert_eq!(lab.post(&lab.mac, "/manage/grants", twice).await.0, 400);
    let foreign = grant_both(&lab, &lab.admin);
    assert_eq!(lab.post(&lab.mac, "/manage/grants", foreign).await.0, 400);
    assert_eq!(viewers(&lab).await, vec![vec![lab.web.device.clone()]; 2]);

    // The power goes at every write of the table while web is replaced by the phone and the
    // tablet stays. Allowed afterwards: the old list, the tablet alone, or the new list.
    let tablet = lab.login("web").await;
    let list = |a: &Login, b: &Login| {
        let mut ids = vec![a.device.clone(), b.device.clone()];
        ids.sort();
        ids
    };
    let change = |lab: &Lab, to: &Login| {
        let mut body = grant_both(lab, to);
        let also = json!({ "deviceId": tablet.device, "actions": READ });
        body["grantees"].as_array_mut().unwrap().push(also);
        body
    };
    let (before, wanted) = (list(&lab.web, &tablet), list(&lab.phone, &tablet));
    let between = vec![tablet.device.clone()];
    let body = change(&lab, &lab.web);
    assert_eq!(lab.post(&lab.mac, "/manage/grants", body).await.0, 200);
    let mut seen = std::collections::BTreeSet::new();
    for nth in 0..4 {
        for stage in [Stage::Before, Stage::Synced] {
            let writes = std::sync::atomic::AtomicUsize::new(0);
            lab.crash.when(move |kind, at| {
                kind == "grants" && at == stage && writes.fetch_add(1, Ordering::SeqCst) == nth
            });
            let body = change(&lab, &lab.phone);
            let (st, _) = lab.post(&lab.mac, "/manage/grants", body).await;
            let cut = lab.crash.happened();
            assert!(cut || st == 200, "{nth} {st}");
            lab.restart().await;
            lab.hub().manage_tick();
            let mut after = viewers(&lab).await;
            assert_eq!(after.len(), 2, "{nth} {after:?}");
            after.iter_mut().for_each(|ids| ids.sort());
            assert_eq!(after[0], after[1], "{nth}");
            let state = match &after[0] {
                ids if *ids == before => "before",
                ids if *ids == between => "between",
                ids if *ids == wanted => "wanted",
                ids => panic!("{nth} {stage:?} {ids:?}"),
            };
            assert!(st != 200 || state == "wanted", "{nth} {state}");
            seen.insert(state);
            // Asking again finishes it.
            for to in [&lab.phone, &lab.web] {
                let body = change(&lab, to);
                let (st, v) = lab.post(&lab.mac, "/manage/grants", body).await;
                assert_eq!(st, 200, "{v}");
                let mut now = viewers(&lab).await;
                now.iter_mut().for_each(|ids| ids.sort());
                assert_eq!(now, vec![list(to, &tablet); 2]);
            }
        }
    }
    assert_eq!(seen, ["before", "between", "wanted"].into());
}

/// What a Mac keeps for a logout the Hub did not hear of: good for that logout, nothing else.
#[tokio::test]
async fn a_withdraw_ticket_ends_one_login_and_can_do_nothing_else() {
    let mut lab = Lab::new().await;
    for who in [&lab.web, &lab.phone, &lab.admin] {
        let (st, v) = lab.post(who, "/manage/withdraw-ticket", json!({})).await;
        assert_eq!((st, code(&v)), (403, "manage_source_only"), "{v}");
    }
    assert_eq!(lab.status(&lab.mac).await["withdrawTicket"], true);
    let (st, v) = lab
        .post(&lab.mac, "/manage/withdraw-ticket", json!({}))
        .await;
    assert_eq!(st, 200, "{v}");
    let ticket = v["ticket"].as_str().unwrap().to_string();
    let scope = scope_of(&lab.bots[0], "tasks");
    share(&lab, &scope, b"{\"v\":1}").await;

    // It is not a login.
    let nobody = Login {
        token: ticket.clone(),
        refresh: ticket.clone(),
        device: lab.mac.device.clone(),
    };
    assert_eq!(lab.get(&nobody, "/directory/bots").await.0, 401);
    assert_eq!(lab.get(&nobody, "/manage/copies").await.0, 401);
    assert!(lab.refresh(&nobody).await.0 >= 400);
    let anyone = Login {
        token: String::new(),
        ..nobody
    };
    for wrong in ["", "x", &ticket[..ticket.len() - 4]] {
        let body = json!({ "hubId": HUB, "ticket": wrong });
        let (st, v) = lab.post(&anyone, "/manage/withdraw", body).await;
        assert_eq!((st, code(&v)), (403, "manage_withdraw_invalid"), "{v}");
    }
    let body = json!({ "hubId": "hub-other", "ticket": ticket });
    let (st, v) = lab.post(&anyone, "/manage/withdraw", body).await;
    assert_eq!((st, code(&v)), (400, "manage_invalid_request"), "{v}");
    lab.assert_readable(&lab.web, &scope, b"{\"v\":1}").await;

    // Closed after a power cut: no confirmation, and not called void either.
    lab.reboot().await;
    let body = json!({ "hubId": HUB, "ticket": ticket });
    let (st, v) = lab.post(&anyone, "/manage/withdraw", body.clone()).await;
    assert_eq!((st, code(&v)), (503, "manage_awaiting_confirmation"), "{v}");
    assert!(v.get("withdrawn").is_none(), "{v}");
    lab.confirm().unwrap();

    // Still good afterwards, and as often as needed.
    for _ in 0..2 {
        let (st, v) = lab.post(&anyone, "/manage/withdraw", body.clone()).await;
        assert_eq!((st, &v["withdrawn"]), (200, &json!(true)), "{v}");
        assert!(!v.to_string().contains(&lab.mac.device), "{v}");
    }
    lab.assert_unreadable(&lab.web, &scope).await;
    assert_eq!(lab.copy_files(), 0);
    assert_eq!(lab.get(&lab.mac, "/directory/bots").await.0, 401);

    // The next login of the same Mac is another one.
    lab.mac = lab.login("mac").await;
    lab.report_node(&lab.mac).await;
    share(&lab, &scope, b"{\"v\":2}").await;
    assert_eq!(
        lab.post(&anyone, "/manage/withdraw", body).await.0,
        200,
        "the old one is over already"
    );
    lab.assert_readable(&lab.web, &scope, b"{\"v\":2}").await;
    lab.chat_works(&lab.web).await;
}

#[tokio::test]
async fn nothing_changes_while_management_is_off() {
    let mut lab = Lab::new().await;
    lab.stop().await;
    lab.enabled = false;
    lab.start().await;
    let v = heartbeat(&lab, &lab.mac, "manage-v1").await;
    assert!(v.get("manageOpsPending").is_none(), "{v}");
    let v = poll(&lab, "manage-v1", 0).await;
    assert!(v.get("manageOpsPending").is_none(), "{v}");
    assert_eq!(lab.get(&lab.web, "/manage/status").await.0, 404);
    lab.chat_works(&lab.web).await;
}

#[tokio::test]
async fn a_refresh_ends_the_long_poll_once_and_is_merged() {
    let lab = Lab::new().await;
    heartbeat(&lab, &lab.mac, "manage-v1").await;
    let scope = scope_of(&lab.bots[0], "tasks");
    let epoch = share(&lab, &scope, b"{\"v\":1}").await;
    assert_eq!(refresh(&lab, &lab.web, &scope).await.1["state"], "recent");
    later(&lab, 61_000);

    let begun = Instant::now();
    let (answer, asked) = tokio::join!(poll(&lab, "manage-v1", 20_000), async {
        tokio::time::sleep(Duration::from_millis(300)).await;
        refresh(&lab, &lab.web, &scope).await
    });
    assert_eq!(asked.1["state"], "requested");
    assert_eq!(answer["manageOpsPending"], true);
    assert!(begun.elapsed() < Duration::from_secs(10));
    assert_eq!(refresh(&lab, &lab.web, &scope).await.1["state"], "pending");
    // Announced already: the next poll waits for chat work as usual.
    let begun = Instant::now();
    poll(&lab, "manage-v1", 1_000).await;
    assert!(begun.elapsed() >= Duration::from_millis(900));

    let jobs = take(&lab).await;
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0]["scope"], scope);
    assert_eq!(jobs[0]["epoch"], epoch.as_str());
    assert_eq!(jobs[0]["requestedBy"], lab.web.device.as_str());
    assert!(take(&lab).await.is_empty());
    assert_eq!(copies(&lab, &lab.web).await[0]["refresh"]["pending"], true);
    lab.publish(&scope, &epoch, 2, b"{\"v\":2}").await;
    let copy = copies(&lab, &lab.web).await[0].clone();
    assert_eq!(copy["refresh"]["pending"], false);
    assert_eq!(copy["copy"]["snapshotSeq"], 2);
}

#[tokio::test]
async fn a_failed_read_keeps_the_copy_and_says_so() {
    let lab = Lab::new().await;
    heartbeat(&lab, &lab.mac, "manage-v1").await;
    let scope = scope_of(&lab.bots[0], "tasks");
    let epoch = share(&lab, &scope, b"{\"v\":1}").await;
    let mut socket = lab.socket(&lab.web).await;
    let failed = |failure: &str| json!({ "scope": scope, "epoch": epoch, "failure": failure });
    let path = "/manage/refresh/failed";
    let (st, v) = lab.post(&lab.mac, path, failed("read_failed")).await;
    assert_eq!(st, 200, "{v}");
    assert!(socket.wait_for("manage.changed").await);
    let copy = copies(&lab, &lab.web).await[0].clone();
    assert_eq!(copy["refresh"]["failure"], "read_failed");
    assert_eq!(copy["copy"]["snapshotSeq"], 1);
    lab.assert_readable(&lab.web, &scope, b"{\"v\":1}").await;

    // Free text is refused and not repeated. Nobody but the Mac can report.
    let (st, v) = lab.post(&lab.mac, path, failed("MARK-free-text")).await;
    assert_eq!(st, 400);
    assert!(!v.to_string().contains("MARK"), "{v}");
    assert_eq!(lab.post(&lab.web, path, failed("read_failed")).await.0, 403);

    // A failure may be tried again at once, and the same content clears it.
    assert_eq!(
        refresh(&lab, &lab.web, &scope).await.1["state"],
        "requested"
    );
    let item = json!({ "scope": scope, "epoch": epoch, "sha256": sha(b"{\"v\":1}") });
    let (_, v) = lab
        .post(&lab.mac, "/manage/digests", json!({ "items": [item] }))
        .await;
    assert_eq!(v["results"][0], "current", "{v}");
    let copy = copies(&lab, &lab.web).await[0].clone();
    assert_eq!(
        copy["refresh"],
        json!({ "pending": false, "failure": null, "failedAtMs": null })
    );
}

#[tokio::test]
async fn refreshes_are_limited_and_only_for_readers() {
    let lab = Lab::new().await;
    heartbeat(&lab, &lab.mac, "manage-v1").await;
    let scope = scope_of(&lab.bots[0], "tasks");
    let epoch = share(&lab, &scope, b"{\"v\":1}").await;
    for who in [&lab.phone, &lab.admin, &lab.mac] {
        let (st, v) = refresh(&lab, who, &scope).await;
        assert_eq!((st, code(&v)), (403, "manage_not_authorized"), "{v}");
    }
    for who in [&lab.phone, &lab.web, &lab.admin] {
        let body = json!({ "nodeId": NODE });
        let (st, v) = lab.post(who, "/manage/refresh/claim", body).await;
        assert_eq!((st, code(&v)), (403, "manage_source_only"), "{v}");
    }
    let failed = json!({ "scope": scope, "epoch": epoch, "failure": "read_failed" });
    for n in 0..7 {
        let (st, _) = lab
            .post(&lab.mac, "/manage/refresh/failed", failed.clone())
            .await;
        assert_eq!(st, 200);
        let (st, v) = refresh(&lab, &lab.web, &scope).await;
        assert_eq!(st, if n < 6 { 200 } else { 429 }, "{n} {v}");
    }
}

#[tokio::test]
async fn a_revoked_reader_gets_nothing_and_a_late_upload_revives_nothing() {
    let lab = Lab::new().await;
    heartbeat(&lab, &lab.mac, "manage-v1").await;
    let scope = scope_of(&lab.bots[0], "tasks");
    let epoch = share(&lab, &scope, b"{\"v\":1}").await;
    later(&lab, 61_000);
    assert_eq!(
        refresh(&lab, &lab.web, &scope).await.1["state"],
        "requested"
    );
    let upload = lab.stage(&scope, &epoch, 2, b"{\"v\":2}").await;
    let (st, v) = lab
        .post(
            &lab.web,
            "/manage/disable",
            json!({ "kind": "bot", "bot": lab.bots[0] }),
        )
        .await;
    assert_eq!(st, 200, "{v}");
    assert!(lab.commit(&upload).await.0 >= 400);
    assert!(take(&lab).await.is_empty());
    assert!(copies(&lab, &lab.web).await.is_empty());
    lab.assert_unreadable(&lab.web, &scope).await;
    assert_eq!(lab.copy_files(), 0);
    lab.chat_works(&lab.web).await;
}

#[tokio::test]
async fn an_entry_with_a_secret_is_never_published() {
    let lab = Lab::new().await;
    let scope = scope_of(&lab.bots[0], "tasks");
    let epoch = share(&lab, &scope, b"{\"v\":1}").await;
    // Put together here so that no scanner takes this file for a leak.
    let secret = format!("rotate {}{}", "sk-", "synthetic0123456789abcd");
    let content = json!({ "v": 1, "items": [{ "title": "fine" }, { "title": secret }] });
    let upload = lab
        .stage(&scope, &epoch, 2, content.to_string().as_bytes())
        .await;
    let (st, v) = lab.commit(&upload).await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(v["copy"], Value::Null);
    assert_eq!(v["secretItems"], json!([1]));
    assert!(!v.to_string().contains("synthetic"));
    lab.assert_readable(&lab.web, &scope, b"{\"v\":1}").await;
    assert_eq!(lab.copy_files(), 1);
    let hidden = json!({ "v": 1, "items": [{ "title": "fine" }, { "hidden": true }] });
    lab.publish(&scope, &epoch, 3, hidden.to_string().as_bytes())
        .await;

    // Outside the list there is no entry to hide. The Mac is told so and can say why.
    let odd = json!({ "v": 1, "items": [], "note": content["items"][1]["title"] });
    let upload = lab
        .stage(&scope, &epoch, 4, odd.to_string().as_bytes())
        .await;
    let (_, v) = lab.commit(&upload).await;
    assert_eq!((&v["copy"], &v["secretItems"]), (&Value::Null, &json!([])));
    let body = json!({ "scope": scope, "epoch": epoch, "failure": "withheld" });
    let (st, v) = lab.post(&lab.mac, "/manage/refresh/failed", body).await;
    assert_eq!(st, 200, "{v}");
    let row = copies(&lab, &lab.web).await.remove(0);
    assert_eq!(row["refresh"]["failure"], "withheld", "{row}");
    lab.assert_readable(&lab.web, &scope, hidden.to_string().as_bytes())
        .await;
}

#[tokio::test]
async fn changes_cannot_be_granted_or_submitted() {
    let mut lab = Lab::new().await;
    lab.stop().await;
    lab.allow_changes = false;
    lab.start().await;
    let scope = scope_of(&lab.bots[0], "tasks");
    let (st, v) = lab
        .grant(&scope, &[(&lab.web, &["read", "task.complete"])])
        .await;
    assert_eq!((st, code(&v)), (409, "manage_action_unavailable"), "{v}");
    share(&lab, &scope, b"{\"v\":1}").await;
    let (st, v) = lab
        .submit(&lab.web, "op-r1038-000001", &lab.bots[0], "t1")
        .await;
    assert_eq!((st, code(&v)), (409, "manage_action_unavailable"), "{v}");
}

/// Sharing a bot shares the chat with it, not what the owner allowed for the own devices.
#[tokio::test]
async fn members_a_bot_is_shared_with_get_nothing() {
    let lab = Lab::new().await;
    heartbeat(&lab, &lab.mac, "manage-v1").await;
    let (user, password) = ("member_r1038", "MemberPass!1038");
    lab.hub()
        .create_user(
            user,
            password,
            None,
            None,
            Some("acct_r1038_member"),
            None,
            Some("member"),
        )
        .unwrap();
    let member = lab.login_as(user, password, "web").await;

    let body = json!({ "name": "Shared", "activate": true });
    let (st, v) = lab.post(&lab.mac, "/workspaces", body).await;
    assert_eq!(st, 201, "{v}");
    let workspace = v["workspace"]["workspaceId"].as_str().unwrap().to_string();
    let path = format!("/workspaces/{workspace}/invites");
    let (st, v) = lab
        .post(&lab.mac, &path, json!({ "singleUseCode": true }))
        .await;
    assert_eq!(st, 201, "{v}");
    let path = format!(
        "/workspaces/invites/{}/accept",
        v["invite"]["inviteId"].as_str().unwrap()
    );
    let body = json!({ "inviteCode": v["inviteCode"], "activate": true });
    let (st, v) = lab.post(&member, &path, body).await;
    assert_eq!(st, 200, "{v}");
    let body = json!({ "atomic": true, "bots": [{
        "providerId": "grok", "botId": lab.bots[0].rsplit("::").next(), "displayName": "Grok",
        "locality": "desktop_local_node", "executionNodeId": NODE, "enabled": true,
        "visibilityScope": "shared_workspace", "workspaceId": workspace
    }] });
    let (st, v) = lab.post(&lab.mac, "/directory/bots/batch", body).await;
    assert_eq!(st, 201, "{v}");
    // The bot itself really is shared.
    let (_, v) = lab.get(&member, "/directory/bots").await;
    let seen = v["bots"].as_array().unwrap();
    assert!(
        seen.iter().any(|b| b["routeKey"] == lab.bots[0].as_str()),
        "{v}"
    );

    let scope = scope_of(&lab.bots[0], "tasks");
    share(&lab, &scope, b"{\"v\":1}").await;
    lab.assert_unreadable(&member, &scope).await;
    assert!(copies(&lab, &member).await.is_empty());
    let (_, v) = lab.get(&member, "/manage/grants").await;
    assert!(v["scopes"].as_array().unwrap().is_empty(), "{v}");
    assert_eq!(refresh(&lab, &member, &scope).await.0, 403);
    // The owner cannot let the member in either, and the member cannot switch it off.
    assert_eq!(lab.grant(&scope, &[(&member, READ)]).await.0, 400);
    let body = json!({ "kind": "bot", "bot": lab.bots[0] });
    lab.post(&member, "/manage/disable", body).await;
    lab.assert_readable(&lab.web, &scope, b"{\"v\":1}").await;
}
