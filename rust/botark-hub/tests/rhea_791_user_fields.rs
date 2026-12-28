//! RHEA-791: rules that keep a user-chosen Bot name from being overwritten by automatic pushes.
//!
//! The module is included by path because it is not wired into `hub_state.rs` yet. When it is,
//! replace this with `use botark_hub::hub_state::user_fields::*`.

#[path = "../src/hub_state/user_fields.rs"]
mod user_fields;

use serde_json::json;
use user_fields::*;

const BOT: BotKey<'static> = BotKey {
    tenant_id: "tenant-1",
    account_id: "acct-1",
    route_key: "hub::grok::acct-1::bot-a",
};
const MAC: &str = "dev-mac";
const WEB: &str = "dev-web";

fn web_edit(previous_name: &str) -> UserNameEdit<'_> {
    UserNameEdit {
        editor_device_id: WEB,
        host_device_id: Some(MAC),
        previous_name,
    }
}

fn old_client(device_id: &str) -> DirectoryReader<'_> {
    DirectoryReader {
        tenant_id: BOT.tenant_id,
        account_id: BOT.account_id,
        device_id,
        supports_user_fields: false,
    }
}

fn new_client(device_id: &str) -> DirectoryReader<'_> {
    DirectoryReader {
        supports_user_fields: true,
        ..old_client(device_id)
    }
}

/// The directory entry plus the rules, driven the way the Hub handlers will drive them.
struct FakeHub {
    name: String,
    names: ProtectedBotNames,
    config_version: u64,
}

impl FakeHub {
    fn new(name: &str) -> Self {
        Self {
            name: name.to_string(),
            names: ProtectedBotNames::default(),
            config_version: 1,
        }
    }

    fn user_edit(&mut self, editor_device_id: &str, name: &str) {
        self.names.record_user_edit(
            BOT,
            UserNameEdit {
                editor_device_id,
                host_device_id: Some(MAC),
                previous_name: &self.name,
            },
        );
        self.name = name.trim().to_string();
        self.config_version += 1;
    }

    fn automatic(&mut self, device_id: &str, raw_name: &str) {
        if self.names.receive_automatic_name(BOT, device_id, raw_name) == AutomaticName::Apply {
            self.name = raw_name.trim().to_string();
            self.config_version += 1;
        }
    }

    fn read(&self, reader: DirectoryReader<'_>) -> &str {
        self.names.name_for_reader(BOT, &self.name, reader)
    }

    /// Old Mac loop: read, push when different, then read again at once. Returns pushes sent.
    fn run_old_mac(&mut self, local_name: &str) -> usize {
        for pushes in 0..20 {
            if self.read(old_client(MAC)) == local_name {
                return pushes;
            }
            self.automatic(MAC, local_name);
        }
        panic!("old Mac never stopped pushing {local_name:?}");
    }
}

#[test]
fn old_mac_keeps_syncing_names_until_a_user_edit() {
    let mut hub = FakeHub::new("A");
    assert_eq!(hub.run_old_mac("A2"), 1);
    assert_eq!(hub.name, "A2");
    assert!(hub.names.is_empty());
}

#[test]
fn old_mac_cannot_undo_a_web_rename_and_stops_pushing() {
    let mut hub = FakeHub::new("A");
    hub.user_edit(WEB, "B");
    let version = hub.config_version;
    for _cycle in 0..3 {
        assert_eq!(hub.run_old_mac("A"), 0);
        assert_eq!(hub.read(new_client(WEB)), "B");
    }
    assert_eq!(hub.config_version, version);
}

#[test]
fn a_different_local_name_is_learned_after_one_push() {
    let mut hub = FakeHub::new("A");
    hub.user_edit(WEB, "B");
    assert_eq!(hub.run_old_mac("Renamed on Mac"), 1);
    assert_eq!(hub.run_old_mac("Renamed on Mac"), 0);
    // Renaming the old Mac to the directory name must settle too.
    assert_eq!(hub.run_old_mac("B"), 1);
    assert_eq!(hub.run_old_mac("B"), 0);
    assert_eq!(hub.name, "B");
}

#[test]
fn surrounding_whitespace_does_not_cause_repeated_pushes() {
    let mut hub = FakeHub::new("A");
    hub.user_edit(WEB, "B");
    assert_eq!(hub.run_old_mac("  A "), 1);
    assert_eq!(hub.read(old_client(MAC)), "  A ");
    assert_eq!(hub.run_old_mac("  A "), 0);
    assert_eq!(hub.name, "B");
}

#[test]
fn repeated_web_renames_do_not_disturb_the_old_mac() {
    let mut hub = FakeHub::new("A");
    for name in ["B", "C", "D"] {
        hub.user_edit(WEB, name);
        assert_eq!(hub.run_old_mac("A"), 0);
        assert_eq!(hub.name, name);
    }
}

#[test]
fn upgraded_mac_reads_the_real_name_and_cannot_overwrite_it_automatically() {
    let mut hub = FakeHub::new("A");
    hub.user_edit(WEB, "B");
    hub.run_old_mac("A");
    assert_eq!(hub.read(new_client(MAC)), "B");
    // Reconcile or republish after the upgrade, still holding the old local name.
    hub.automatic(MAC, "A");
    assert_eq!(hub.name, "B");
    // An explicit edit on that Mac does change it.
    hub.user_edit(MAC, "C");
    assert_eq!(hub.read(new_client(WEB)), "C");
}

#[test]
fn an_edit_on_the_host_forgets_what_it_reported_before() {
    let mut hub = FakeHub::new("A");
    hub.user_edit(WEB, "B");
    hub.run_old_mac("A");
    hub.user_edit(MAC, "C");
    // Even if that Mac is downgraded, it now has "C" locally and sees "C".
    assert_eq!(hub.read(old_client(MAC)), "C");
    assert!(hub.names.is_protected(BOT));
}

#[test]
fn an_unknown_host_is_learned_from_its_first_push() {
    let mut names = ProtectedBotNames::default();
    names.record_user_edit(
        BOT,
        UserNameEdit {
            host_device_id: None,
            ..web_edit("A")
        },
    );
    assert_eq!(names.name_for_reader(BOT, "B", old_client(MAC)), "B");
    assert_eq!(
        names.receive_automatic_name(BOT, MAC, "A"),
        AutomaticName::Ignore {
            record_changed: true
        }
    );
    assert_eq!(names.name_for_reader(BOT, "B", old_client(MAC)), "A");
}

#[test]
fn an_identical_push_needs_no_write() {
    let mut names = ProtectedBotNames::default();
    names.record_user_edit(BOT, web_edit("A"));
    assert_eq!(
        names.receive_automatic_name(BOT, MAC, "A"),
        AutomaticName::Ignore {
            record_changed: false
        }
    );
}

#[test]
fn the_reported_name_is_visible_only_to_the_device_that_sent_it() {
    let mut names = ProtectedBotNames::default();
    names.record_user_edit(BOT, web_edit("A"));
    let mac = old_client(MAC);
    assert_eq!(names.name_for_reader(BOT, "B", mac), "A");

    let others = [
        old_client("dev-other"),
        new_client(MAC),
        DirectoryReader {
            account_id: "acct-2",
            ..mac
        },
        DirectoryReader {
            tenant_id: "tenant-2",
            ..mac
        },
    ];
    for reader in others {
        assert_eq!(names.name_for_reader(BOT, "B", reader), "B", "{reader:?}");
    }
}

#[test]
fn protection_covers_one_bot_only() {
    let mut names = ProtectedBotNames::default();
    names.record_user_edit(BOT, web_edit("A"));
    let others = [
        BotKey {
            tenant_id: "tenant-2",
            ..BOT
        },
        BotKey {
            account_id: "acct-2",
            ..BOT
        },
        BotKey {
            route_key: "hub::grok::acct-1::bot-b",
            ..BOT
        },
    ];
    for bot in others {
        assert!(!names.is_protected(bot), "{bot:?}");
        assert_eq!(
            names.receive_automatic_name(bot, MAC, "X"),
            AutomaticName::Apply
        );
    }
}

#[test]
fn bot_names_are_not_custom_dm_titles() {
    let mut names = ProtectedBotNames::default();
    names.record_user_edit(BOT, web_edit("A"));
    assert!(names.is_default_dm_title(BOT, "B", MAC, "B"));
    assert!(names.is_default_dm_title(BOT, "B", MAC, " A "));
    assert!(!names.is_default_dm_title(BOT, "B", MAC, "Project notes"));
    // "A" is a real choice on a device that already sees "B".
    assert!(!names.is_default_dm_title(BOT, "B", WEB, "A"));
    // Unprotected Bots: only the current name counts.
    let none = ProtectedBotNames::default();
    assert!(none.is_default_dm_title(BOT, "A", MAC, "A"));
    assert!(!none.is_default_dm_title(BOT, "A", MAC, "B"));
}

#[test]
fn revoking_a_device_forgets_its_names_but_keeps_protection() {
    let mut names = ProtectedBotNames::default();
    names.record_user_edit(BOT, web_edit("A"));
    assert!(!names.forget_device(BOT.tenant_id, WEB));
    assert!(!names.forget_device("tenant-2", MAC));
    assert!(names.forget_device(BOT.tenant_id, MAC));
    assert!(names.is_protected(BOT));
    assert_eq!(names.name_for_reader(BOT, "B", old_client(MAC)), "B");
}

#[test]
fn only_a_literal_true_is_a_user_edit() {
    assert!(is_user_edit(
        &json!({ "displayName": "B", "userEdit": true })
    ));
    for body in [
        json!({ "displayName": "B" }),
        json!({ "userEdit": false }),
        json!({ "userEdit": "true" }),
        json!({ "userEdit": 1 }),
        json!({ "userEdit": null }),
    ] {
        assert!(!is_user_edit(&body), "{body}");
    }
}

#[test]
fn capability_must_match_exactly() {
    let caps = |list: &[&str]| list.iter().map(|c| c.to_string()).collect::<Vec<_>>();
    assert_eq!(BOT_USER_FIELDS_CAPABILITY, "bot-user-fields-v1");
    assert!(supports_user_fields(&caps(&[
        "export-v1",
        "bot-user-fields-v1"
    ])));
    assert!(!supports_user_fields(&caps(&[
        "export-v1",
        "bot-user-fields-v10"
    ])));
    assert!(!supports_user_fields(&[]));
}

/// Mirrors how the event log will hold the list, and how an older Hub reads it.
#[test]
fn storage_survives_restart_upgrade_and_rollback() {
    #[derive(serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Snapshot {
        config_seq: u64,
        #[serde(default, skip_serializing_if = "ProtectedBotNames::is_empty")]
        protected_bot_names: ProtectedBotNames,
    }
    #[derive(serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct OldSnapshot {
        config_seq: u64,
    }

    // Data written by an older Hub loads, and stays byte-identical until a name is protected.
    let mut snapshot: Snapshot = serde_json::from_value(json!({ "configSeq": 7 })).unwrap();
    assert_eq!(
        serde_json::to_value(&snapshot).unwrap(),
        json!({ "configSeq": 7 })
    );

    snapshot
        .protected_bot_names
        .record_user_edit(BOT, web_edit("A"));
    let stored = serde_json::to_value(&snapshot).unwrap();
    assert_eq!(
        stored["protectedBotNames"],
        json!([{
            "tenantId": BOT.tenant_id,
            "accountId": BOT.account_id,
            "routeKey": BOT.route_key,
            "deviceName": { "deviceId": MAC, "name": "A" }
        }])
    );
    let restarted: Snapshot = serde_json::from_value(stored.clone()).unwrap();
    assert_eq!(restarted.protected_bot_names, snapshot.protected_bot_names);

    // Rollback: the older Hub still loads, and drops only the protection when it saves.
    let old: OldSnapshot = serde_json::from_value(stored).unwrap();
    assert_eq!(
        serde_json::to_value(&old).unwrap(),
        json!({ "configSeq": 7 })
    );
}
