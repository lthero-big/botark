//! RHEA-1009: restarts, reboots, restores and rollbacks (design 9.1). "Zero" means that old devices
//! read nothing and that no permit is given, so nothing could be sent to a platform.
#![cfg(target_os = "linux")]

mod manage_lab;

use botark_hub::manage::{OP_KEEP_MS, RELEASE_AFTER_MS};
use manage_lab::*;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;

const A: &str = "op-recovery-a-0001";
const B: &str = "op-recovery-b-0001";
const C: &str = "op-recovery-c-0001";
const LOCKED: &str = "manage_locked";
const AWAITING: &str = "manage_awaiting_confirmation";

async fn shared() -> (Lab, Value) {
    let lab = Lab::new().await;
    let scope = scope_of(&lab.bots[0], "tasks");
    lab.share(&scope, b"content").await;
    (lab, scope)
}

/// Nothing is read, accepted, handed out or permitted, whoever asks.
async fn assert_zero(lab: &Lab, scope: &Value) {
    for who in [&lab.web, &lab.phone] {
        lab.assert_unreadable(who, scope).await;
    }
    let bot = scope["bot"].as_str().unwrap();
    let old = json!("old-start-generation");
    let (st, _) = lab
        .submit_from(&lab.web, "op-zero-0000000001", bot, "task-1", old)
        .await;
    assert!(st >= 400);
    let (st, v) = {
        let body = json!({ "nodeId": NODE, "waitMs": 0 });
        lab.post(&lab.mac, "/manage/ops/claim", body).await
    };
    assert!(st >= 400 || v["op"].is_null(), "{v}");
}

/// After a reset an old login of the Mac cannot approve, a new one starts from nothing.
async fn assert_reset_then_new_login(lab: &mut Lab, scope: &Value) {
    if lab.closed().await != "manage_not_initialized" {
        lab.stop().await;
        lab.reset().unwrap();
        lab.start().await;
    }
    assert_eq!(lab.closed().await, AWAITING);
    assert_zero(lab, scope).await;
    lab.confirm().unwrap();
    assert_eq!(lab.closed().await, "");
    assert_zero(lab, scope).await;
    let (st, v) = lab.grant(scope, &[(&lab.web, &["read"])]).await;
    assert_eq!((st, code(&v)), (403, "manage_relogin_required"));
    // Refreshing is not logging in.
    let (st, v) = lab.refresh(&lab.mac).await;
    assert_eq!(st, 200, "{v}");
    lab.mac.token = v["accessToken"].as_str().unwrap().into();
    let (st, v) = lab.grant(scope, &[(&lab.web, &["read"])]).await;
    assert_eq!((st, code(&v)), (403, "manage_relogin_required"));
    lab.relogin_mac().await;
    lab.assert_unreadable(&lab.web, scope).await;
    lab.share(scope, b"rebuilt").await;
    lab.assert_readable(&lab.web, scope, b"rebuilt").await;
}

// --- normal restarts ------------------------------------------------------

#[tokio::test]
async fn hub_restart_keeps_the_gate_open() {
    let (mut lab, scope) = shared().await;
    lab.restart().await;
    assert_eq!(lab.closed().await, "");
    lab.assert_readable(&lab.web, &scope, b"content").await;
}

#[tokio::test]
async fn reboot_waits_for_the_operator() {
    let (mut lab, scope) = shared().await;
    let old_permit = std::fs::read(lab.dir("permit/permit.json")).unwrap();
    lab.reboot().await;
    assert_eq!(lab.closed().await, AWAITING);
    assert_zero(&lab, &scope).await;
    lab.chat_works(&lab.web).await;
    // The permit of the last boot is worth nothing.
    std::fs::create_dir(lab.dir("permit")).unwrap();
    std::fs::write(lab.dir("permit/permit.json"), old_permit).unwrap();
    assert_eq!(lab.closed().await, AWAITING);
    assert_zero(&lab, &scope).await;
    // Confirmed while the Hub runs.
    lab.confirm().unwrap();
    assert_eq!(lab.closed().await, "");
    lab.assert_readable(&lab.web, &scope, b"content").await;
    assert!(
        lab.confirm().is_err(),
        "a second confirmation in the same boot"
    );
    assert_eq!(lab.closed().await, "");
}

#[tokio::test]
async fn revoked_while_waiting_for_the_operator() {
    let (mut lab, scope) = shared().await;
    lab.reboot().await;
    let path = format!("/auth/devices/{}/revoke", lab.mac.device);
    let (st, v) = lab.post(&lab.web, &path, json!({})).await;
    assert_eq!(st, 200, "{v}");
    assert_eq!(lab.copy_files(), 0);
    lab.confirm().unwrap();
    assert_eq!(lab.closed().await, "");
    lab.assert_unreadable(&lab.web, &scope).await;
}

// --- rollbacks ------------------------------------------------------------

/// The user switches management off after the state was saved, then `dirs` go back.
async fn rollback(dirs: &[&str], reboot: bool) {
    let (mut lab, scope) = shared().await;
    lab.stop().await;
    lab.save(dirs, "old");
    lab.start().await;
    // The Mac is off from here on.
    let (st, v) = lab
        .post(&lab.web, "/manage/disable", json!({ "kind": "all" }))
        .await;
    assert_eq!(st, 200, "{v}");
    lab.stop().await;
    lab.put_back(dirs, "old");
    if reboot {
        lab.power_cycle();
    }
    // The service comes up by itself; old page, old socket and old Mac return together.
    lab.start().await;
    let mut socket = lab.socket(&lab.web).await;
    assert_zero(&lab, &scope).await;
    let closed = lab.closed().await;
    assert!(
        closed == LOCKED || (reboot && closed == AWAITING),
        "{dirs:?}: {closed}"
    );
    if closed == LOCKED {
        // It stays locked, also over restarts, and cannot be confirmed away.
        assert!(lab.confirm().is_err());
        lab.restart().await;
        assert_eq!(lab.closed().await, LOCKED);
        assert_zero(&lab, &scope).await;
    }
    lab.chat_works(&lab.web).await;
    assert_reset_then_new_login(&mut lab, &scope).await;
    socket.drain().await;
    assert_eq!(socket.count("manage.changed"), 0);
}

#[tokio::test]
async fn rollback_of_the_data_directory() {
    rollback(&["data"], false).await;
}
#[tokio::test]
async fn rollback_of_the_manage_directory() {
    rollback(&["manage"], false).await;
}
#[tokio::test]
async fn rollback_of_the_anchor_directory() {
    rollback(&["anchor"], false).await;
}
#[tokio::test]
async fn rollback_of_all_directories_in_the_same_boot() {
    rollback(&["data", "manage", "anchor"], false).await;
}
#[tokio::test]
async fn rollback_of_the_whole_machine() {
    rollback(&["data", "manage", "anchor"], true).await;
}
#[tokio::test]
async fn rollback_of_the_data_directory_and_reboot() {
    rollback(&["data"], true).await;
}

#[tokio::test]
async fn only_the_old_security_state_comes_back() {
    let (mut lab, scope) = shared().await;
    lab.stop().await;
    let old = std::fs::read(lab.dir("data/security-state.json")).unwrap();
    lab.start().await;
    let (st, _) = lab
        .post(&lab.web, "/manage/disable", json!({ "kind": "all" }))
        .await;
    assert_eq!(st, 200);
    lab.stop().await;
    std::fs::write(lab.dir("data/security-state.json"), old).unwrap();
    lab.start().await;
    assert_eq!(lab.closed().await, LOCKED);
    assert_zero(&lab, &scope).await;
}

/// Without a revocation in between nothing on disk differs in version. The boot id still decides.
#[tokio::test]
async fn copied_files_without_the_restore_script() {
    let (mut lab, scope) = shared().await;
    let dirs = ["data", "manage", "anchor"];
    lab.stop().await;
    lab.save(&dirs, "old");
    lab.power_cycle();
    lab.put_back(&dirs, "old");
    lab.start().await;
    assert_eq!(lab.closed().await, AWAITING);
    assert_zero(&lab, &scope).await;
    // The operator knows about the restore and resets.
    assert_reset_then_new_login(&mut lab, &scope).await;
}

/// A marker left by an interrupted restore keeps everything shut.
#[tokio::test]
async fn interrupted_restore_keeps_it_locked() {
    for dir in ["manage", "anchor"] {
        let (mut lab, scope) = shared().await;
        std::fs::write(lab.dir(dir).join("restore-pending"), b"").unwrap();
        assert_eq!(lab.closed().await, LOCKED);
        assert_zero(&lab, &scope).await;
        assert!(lab.confirm().is_err());
        lab.reboot().await;
        assert_eq!(lab.closed().await, LOCKED);
        assert!(lab.confirm().is_err());
        assert_reset_then_new_login(&mut lab, &scope).await;
    }
}

// --- watermark and permit -------------------------------------------------

#[tokio::test]
async fn hub_never_rebuilds_the_watermark() {
    for restart in [false, true] {
        let (mut lab, scope) = shared().await;
        std::fs::remove_file(lab.dir("run/watermark.json")).unwrap();
        if restart {
            lab.restart().await;
        }
        assert_eq!(lab.closed().await, LOCKED);
        assert_zero(&lab, &scope).await;
        assert!(
            lab.confirm().is_err(),
            "the permit of this boot is still there"
        );
        lab.restart().await;
        assert_eq!(lab.closed().await, LOCKED);
    }
}

#[tokio::test]
async fn permit_of_another_watermark() {
    let (mut lab, scope) = shared().await;
    let path = lab.dir("permit/permit.json");
    let mut permit: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    permit["watermarkId"] = json!("another");
    std::fs::write(&path, permit.to_string()).unwrap();
    assert_eq!(lab.closed().await, LOCKED);
    assert_zero(&lab, &scope).await;
    lab.restart().await;
    assert_eq!(lab.closed().await, LOCKED);
}

/// In the tests the Hub user owns the permit. Without that exception it must not be trusted.
#[tokio::test]
async fn permit_the_hub_could_have_written_itself() {
    use std::os::unix::fs::PermissionsExt;
    let (mut lab, scope) = shared().await;
    let permit = lab.dir("permit/permit.json");
    std::fs::set_permissions(&permit, std::fs::Permissions::from_mode(0o666)).unwrap();
    assert_eq!(lab.closed().await, AWAITING);
    lab.assert_unreadable(&lab.web, &scope).await;
    std::fs::set_permissions(&permit, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(lab.closed().await, "");

    // Neither the file nor its directory may be a link, even to exactly the right content.
    for name in ["permit/permit.json", "permit"] {
        let (path, moved) = (lab.dir(name), lab.dir("run").join("moved"));
        std::fs::rename(&path, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &path).unwrap();
        assert_eq!(lab.closed().await, AWAITING, "{name}");
        if name == "permit" {
            lab.restart().await;
            assert_eq!(lab.closed().await, AWAITING, "{name} after a restart");
        }
        std::fs::remove_file(&path).unwrap();
        std::fs::rename(&moved, &path).unwrap();
        assert_eq!(lab.closed().await, "", "{name}");
    }

    lab.stop().await;
    let mut cfg = lab.config();
    cfg.test.allow_self_owned_permit = false;
    let mut core = botark_hub::manage::ManageCore::open(cfg, &lab.master, HUB, true).unwrap();
    let closed = core.ensure_open(lab.fence()).unwrap_err();
    assert_eq!(closed.code.as_str(), AWAITING);
}

// --- half written changes -------------------------------------------------

/// Power cuts at every write of a grant and of an operation: never locked, never half there.
#[tokio::test]
async fn interrupted_writes_are_completed() {
    use botark_hub::manage::Stage::*;
    for (kind, stage) in [
        ("grants", Before),
        ("grants", Renamed),
        ("grants", Synced),
        ("anchor", Before),
        ("anchor", Synced),
        ("watermark", Before),
        ("watermark", Synced),
    ] {
        let mut lab = Lab::new().await;
        let scope = scope_of(&lab.bots[0], "tasks");
        lab.crash.at(kind, stage);
        let (st, _) = lab.grant(&scope, &[(&lab.web, &["read"])]).await;
        assert!(st >= 400 && lab.crash.happened(), "{kind} {stage:?}");
        lab.restart().await;
        assert_eq!(lab.closed().await, "", "{kind} {stage:?}");
        let (st, v) = lab.get(&lab.mac, "/manage/grants").await;
        assert_eq!(st, 200);
        let count = v["scopes"].as_array().unwrap().len();
        assert_eq!(
            count,
            usize::from((kind, stage) != ("grants", Before)),
            "{kind} {stage:?}"
        );
    }
    for (kind, stage) in [
        ("op", Before),
        ("op", Renamed),
        ("op", Synced),
        ("watermark", Before),
    ] {
        let (mut lab, _) = shared().await;
        lab.crash.at(kind, stage);
        let (st, _) = lab.submit(&lab.web, A, &lab.bots[0], "task-1").await;
        assert!(st >= 400 && lab.crash.happened(), "{kind} {stage:?}");
        lab.restart().await;
        assert_eq!(lab.closed().await, "", "{kind} {stage:?}");
        let stored = (kind, stage) != ("op", Before);
        let expected = if stored {
            "result_unknown"
        } else {
            "manage_op_not_found"
        };
        assert_eq!(lab.op_state(A).await, expected, "{kind} {stage:?}");
    }
}

// --- operations -----------------------------------------------------------

#[tokio::test]
async fn restart_makes_unfinished_operations_unknown() {
    let (mut lab, _) = shared().await;
    let bot = lab.bots[0].clone();
    let start = lab.status(&lab.web).await["startGeneration"].clone();
    for (op, task) in [(A, "task-a"), (B, "task-b"), (C, "task-c")] {
        assert_eq!(lab.submit(&lab.web, op, &bot, task).await.0, 200);
    }
    let claimed_a = lab.claim().await;
    let claimed_b = lab.claim().await;
    assert_eq!(
        (claimed_a["opId"].as_str(), claimed_b["opId"].as_str()),
        (Some(A), Some(B))
    );
    assert_eq!(lab.permit(&claimed_a).await.0, 200);
    lab.restart().await;
    for op in [A, B, C] {
        assert_eq!(lab.op_state(op).await, "result_unknown");
        let (st, v) = lab.op_verb(&lab.web, op, "forbid").await;
        assert_eq!((st, code(&v)), (409, "manage_cannot_prove_unsent"));
    }
    assert!(lab.claim().await.is_null());
    for claimed in [&claimed_a, &claimed_b] {
        let (st, v) = lab.permit(claimed).await;
        assert_eq!((st, code(&v)), (403, "manage_permit_denied"));
    }
    // The same target stays locked, whatever the new number is.
    for task in ["task-a", "task-b", "task-c"] {
        let (st, v) = lab.submit(&lab.web, "op-recovery-new-01", &bot, task).await;
        assert_eq!((st, code(&v)), (409, "manage_target_locked"));
    }
    // An old page asks for something nobody has a record of.
    let (st, v) = lab
        .submit_from(
            &lab.web,
            "op-recovery-old-01",
            &bot,
            "task-x",
            start.clone(),
        )
        .await;
    assert_eq!((st, code(&v)), (409, "manage_op_stale_start"));
    // With a record it still gets the answer: the late result of A settles it.
    assert_eq!(lab.complete(&claimed_a, "succeeded").await.0, 200);
    assert_eq!(lab.op_state(A).await, "succeeded");
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Old {
    Claimed,
    Pending,
    Deleted,
}

/// A goes from claimed to permitted, then B moves the global number on. Only A goes back.
async fn one_operation_rolled_back(old: Old, restart: bool, ask_a: bool) {
    let (mut lab, _) = shared().await;
    let bot = lab.bots[0].clone();
    let file = lab.dir("manage/ops").join(format!("{A}.json"));
    assert_eq!(lab.submit(&lab.web, A, &bot, "task-a").await.0, 200);
    let pending = std::fs::read(&file).unwrap();
    let a = lab.claim().await;
    let claimed = std::fs::read(&file).unwrap();
    assert_eq!(lab.permit(&a).await.0, 200);
    assert_eq!(lab.submit(&lab.web, B, &bot, "task-b").await.0, 200);
    let b = lab.claim().await;
    assert_eq!(b["opId"], B);

    let put_back = || match old {
        Old::Claimed => std::fs::write(&file, &claimed).unwrap(),
        Old::Pending => std::fs::write(&file, &pending).unwrap(),
        Old::Deleted => std::fs::remove_file(&file).unwrap(),
    };
    if restart {
        lab.stop().await;
        put_back();
        lab.start().await;
    } else {
        put_back();
    }
    // The next permit finds out, whoever asks for it.
    let (st, v) = lab.permit(if ask_a { &a } else { &b }).await;
    assert_eq!((st, code(&v)), (503, LOCKED), "{old:?} {restart} {ask_a}");
    assert_eq!(lab.closed().await, LOCKED);
    for claimed in [&a, &b] {
        assert!(lab.permit(claimed).await.0 >= 400);
    }
    let state = lab.op_state(A).await;
    assert!(
        !matches!(
            state.as_str(),
            "closed" | "expired" | "canceled" | "pending"
        ),
        "{state}"
    );
    let (st, _) = lab
        .submit_from(&lab.web, C, &bot, "task-a", json!("any"))
        .await;
    assert_eq!(st, 503);

    // The reset opens the gate again but not the target.
    lab.stop().await;
    assert_eq!(lab.reset().unwrap(), 2);
    lab.start().await;
    lab.confirm().unwrap();
    lab.relogin_mac().await;
    lab.share(&scope_of(&bot, "tasks"), b"rebuilt").await;
    lab.clock.fetch_add(RELEASE_AFTER_MS * 2, Ordering::SeqCst);
    for (op, task) in [(A, "task-a"), (B, "task-b")] {
        let (st, v) = lab.submit(&lab.web, C, &bot, task).await;
        assert_eq!((st, code(&v)), (409, "manage_target_locked"));
        assert_eq!(lab.op_state(op).await, "result_unknown");
        assert_eq!(
            lab.op_verb(&lab.web, op, "release").await.0,
            409,
            "not before the Mac looked"
        );
        assert_eq!(lab.op_verb(&lab.web, op, "forbid").await.0, 409);
    }
    // The Mac looks: A has the wanted value, B does not and may be released by the user.
    let look = |op: &str, reached: bool| {
        let path = format!("/manage/ops/{op}/reconcile");
        let body = json!({ "targetReached": reached });
        let lab = &lab;
        async move { lab.post(&lab.mac, &path, body).await }
    };
    assert_eq!(look(A, true).await.0, 200);
    assert_eq!(lab.op_state(A).await, "closed");
    assert_eq!(look(B, false).await.0, 200);
    assert_eq!(
        lab.op_verb(&lab.web, B, "release").await.0,
        409,
        "too early"
    );
    lab.clock
        .fetch_add(RELEASE_AFTER_MS + 1000, Ordering::SeqCst);
    assert_eq!(lab.op_verb(&lab.web, B, "release").await.0, 200);
    assert_eq!(lab.submit(&lab.web, C, &bot, "task-a").await.0, 200);
}

macro_rules! rolled_back {
    ($($name:ident: $old:ident $restart:literal;)*) => {
        $(#[tokio::test]
        async fn $name() {
            one_operation_rolled_back(Old::$old, $restart, true).await;
            one_operation_rolled_back(Old::$old, $restart, false).await;
        })*
    };
}

rolled_back! {
    a_back_to_claimed_while_running: Claimed false;
    a_back_to_claimed_and_restart: Claimed true;
    a_back_to_pending_while_running: Pending false;
    a_back_to_pending_and_restart: Pending true;
    a_deleted_while_running: Deleted false;
    a_deleted_and_restart: Deleted true;
}

/// Closing as "not sent" checks the files just like a permit does.
#[tokio::test]
async fn forbid_checks_the_files_too() {
    let (lab, _) = shared().await;
    let bot = lab.bots[0].clone();
    let file = lab.dir("manage/ops").join(format!("{A}.json"));
    assert_eq!(lab.submit(&lab.web, A, &bot, "task-a").await.0, 200);
    let a = lab.claim().await;
    let claimed = std::fs::read(&file).unwrap();
    assert_eq!(lab.permit(&a).await.0, 200);
    std::fs::write(&file, &claimed).unwrap();
    let (st, v) = lab.op_verb(&lab.web, A, "forbid").await;
    assert_eq!((st, code(&v)), (503, LOCKED));
}

#[tokio::test]
async fn permit_and_forbid_exclude_each_other() {
    let (lab, _) = shared().await;
    let bot = lab.bots[0].clone();
    // Forbidden first: a late request for a permit is refused for good.
    assert_eq!(lab.submit(&lab.web, A, &bot, "task-a").await.0, 200);
    let a = lab.claim().await;
    assert_eq!(lab.op_verb(&lab.web, A, "forbid").await.0, 200);
    assert_eq!(lab.op_state(A).await, "closed");
    assert!(lab.permit(&a).await.0 >= 400);
    // Permitted first: nobody may call it unsent, and there is no second permit.
    assert_eq!(lab.submit(&lab.web, B, &bot, "task-b").await.0, 200);
    let b = lab.claim().await;
    assert_eq!(lab.permit(&b).await.0, 200);
    let (st, v) = lab.op_verb(&lab.web, B, "forbid").await;
    assert_eq!((st, code(&v)), (409, "manage_cannot_prove_unsent"));
    assert!(lab.permit(&b).await.0 >= 400);
    // The Mac says nothing any more.
    lab.clock.fetch_add(61_000, Ordering::SeqCst);
    lab.hub().manage_tick();
    assert_eq!(lab.op_state(B).await, "result_unknown");
    let (st, _) = lab.op_verb(&lab.web, B, "forbid").await;
    assert_eq!(st, 409);
}

#[tokio::test]
async fn same_number_other_content_and_expiry() {
    let (lab, _) = shared().await;
    let bot = lab.bots[0].clone();
    let start = lab.status(&lab.web).await["startGeneration"].clone();
    let body = json!({
        "opId": A, "startGeneration": start, "createdAtMs": botark_hub::crypto::now_ms(),
        "scope": scope_of(&bot, "tasks"),
        "action": { "kind": "grok.task.complete", "taskId": "task-a", "seenState": "open" }
    });
    for _ in 0..2 {
        assert_eq!(lab.post(&lab.web, "/manage/ops", body.clone()).await.0, 200);
    }
    let mut other = body.clone();
    other["action"]["taskId"] = json!("task-b");
    let (st, v) = lab.post(&lab.web, "/manage/ops", other).await;
    assert_eq!((st, code(&v)), (409, "manage_op_conflict"));
    // Nobody fetched it for a minute while the Hub kept running: certainly not sent.
    lab.clock.fetch_add(61_000, Ordering::SeqCst);
    assert!(lab.claim().await.is_null());
    assert_eq!(lab.op_state(A).await, "expired");
    // Too old, or anything but the known actions.
    let mut old = body.clone();
    old["opId"] = json!(B);
    old["createdAtMs"] = json!(botark_hub::crypto::now_ms() - 11 * 60_000);
    assert_eq!(lab.post(&lab.web, "/manage/ops", old).await.0, 400);
    let mut unknown = body;
    unknown["opId"] = json!(B);
    unknown["action"]["method"] = json!("DeleteTask");
    let (st, v) = lab.post(&lab.web, "/manage/ops", unknown).await;
    assert_eq!((st, code(&v)), (400, "manage_invalid_request"));
}

/// Old finished records are deleted. A power cut at any step is continued, not seen as a loss.
#[tokio::test]
async fn interrupted_cleaning_is_continued() {
    use botark_hub::manage::Stage::*;
    for cut in [
        None,
        Some(("watermark", Before)),
        Some(("watermark", Synced)),
        Some(("op-remove", Before)),
        Some(("op-remove", Renamed)),
        Some(("op-remove", Synced)),
    ] {
        let (mut lab, _) = shared().await;
        let bot = lab.bots[0].clone();
        for (op, task) in [(A, "task-a"), (B, "task-b")] {
            assert_eq!(lab.submit(&lab.web, op, &bot, task).await.0, 200);
            assert_eq!(lab.op_verb(&lab.web, op, "forbid").await.0, 200);
        }
        assert_eq!(lab.submit(&lab.web, C, &bot, "task-c").await.0, 200);
        let c = lab.claim().await;
        assert_eq!(lab.permit(&c).await.0, 200);
        assert_eq!(lab.complete(&c, "result_unknown").await.0, 200);
        lab.clock.fetch_add(OP_KEEP_MS + 60_000, Ordering::SeqCst);
        if let Some((kind, stage)) = cut {
            lab.crash.at(kind, stage);
        }
        lab.hub().manage_tick();
        assert_eq!(lab.crash.happened(), cut.is_some(), "{cut:?}");
        lab.restart().await;
        lab.hub().manage_tick();
        assert_eq!(lab.closed().await, "", "{cut:?}");
        let left: Vec<_> = std::fs::read_dir(lab.dir("manage/ops"))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        // The unknown one is kept, however old it is.
        assert_eq!(left, [format!("{C}.json")], "{cut:?}");
    }
}

/// A record nobody can read any more locks everything, also after the reset.
#[tokio::test]
async fn damaged_record_locks_all_targets() {
    let (mut lab, _) = shared().await;
    let bot = lab.bots[0].clone();
    assert_eq!(lab.submit(&lab.web, A, &bot, "task-a").await.0, 200);
    lab.stop().await;
    std::fs::write(lab.dir("manage/ops").join(format!("{A}.json")), b"broken").unwrap();
    // A reboot takes away the index that still knows the target.
    lab.power_cycle();
    assert!(lab.confirm().is_err());
    assert_eq!(lab.reset().unwrap(), 1);
    lab.start().await;
    lab.confirm().unwrap();
    lab.relogin_mac().await;
    lab.share(&scope_of(&bot, "tasks"), b"rebuilt").await;
    let (st, v) = lab.submit(&lab.web, B, &bot, "task-z").await;
    assert_eq!((st, code(&v)), (409, "manage_target_locked"));
    // The operator checked the bots by hand. Reading works all the time, changing after that.
    lab.stop().await;
    lab.reset().unwrap();
    let release = botark_hub::manage::admin::release_damaged(lab.config(), &lab.master, HUB);
    assert_eq!(release, Ok(1));
    lab.start().await;
    lab.confirm().unwrap();
    lab.relogin_mac().await;
    lab.share(&scope_of(&bot, "tasks"), b"rebuilt").await;
    assert_eq!(lab.submit(&lab.web, B, &bot, "task-z").await.0, 200);
}

/// The reset itself is interrupted: locked until it has run to the end.
#[tokio::test]
async fn interrupted_reset_can_be_repeated() {
    use botark_hub::manage::Stage::*;
    for (kind, stage) in [
        ("marker", Synced),
        ("permit", Synced),
        ("op", Synced),
        ("copy-remove", Synced),
        ("grants", Synced),
        ("anchor", Synced),
        ("watermark", Synced),
    ] {
        let (mut lab, scope) = shared().await;
        assert_eq!(lab.submit(&lab.web, A, &lab.bots[0], "task-a").await.0, 200);
        lab.stop().await;
        lab.crash.at(kind, stage);
        assert!(lab.reset().is_err() && lab.crash.happened(), "{kind}");
        lab.crash.clear();
        lab.start().await;
        assert_eq!(lab.closed().await, LOCKED, "{kind}");
        assert_zero(&lab, &scope).await;
        assert!(lab.confirm().is_err());
        lab.stop().await;
        assert_eq!(lab.reset().unwrap(), 1, "{kind}");
        lab.start().await;
        lab.confirm().unwrap();
        assert_eq!(lab.closed().await, "", "{kind}");
        assert_zero(&lab, &scope).await;
    }
}

/// Going back to a Hub that does not know management, and forward again.
#[tokio::test]
async fn purge_before_a_downgrade() {
    let (mut lab, scope) = shared().await;
    lab.stop().await;
    botark_hub::manage::admin::purge(lab.config(), &lab.master, HUB).unwrap();
    for dir in ["manage", "anchor", "run"] {
        for entry in std::fs::read_dir(lab.dir(dir)).unwrap() {
            let name = entry.unwrap().file_name().into_string().unwrap();
            assert!(name.ends_with(".lock"), "{dir}/{name} is left");
        }
    }
    lab.start().await;
    assert_eq!(lab.closed().await, "manage_not_initialized");
    lab.stop().await;
    lab.reset().unwrap();
    lab.start().await;
    assert_reset_then_new_login(&mut lab, &scope).await;
}
