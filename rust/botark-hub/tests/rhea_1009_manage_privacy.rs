//! RHEA-1009: titles, prompts, memories and whatever a platform or client answers appear only in
//! the reply to a reader who may see them. Also: backup, restore and the operator commands.
#![cfg(target_os = "linux")]

mod manage_lab;

use botark_hub::crypto::{decrypt_at_rest, derive_tz2b_vault_key_base64url};
use botark_hub::manage::{ManageCode, AUDIT_FILES, AUDIT_FILE_LIMIT};
use botark_hub::storage::export_backend_to_ts_dir;
use manage_lab::*;
use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::{Arc, Mutex};

const MARKS: [&str; 7] = [
    "MARKtitle7731",
    "MARKprompt7732",
    "MARKmemory7733",
    "MARKerror7734",
    "MARKfield7735",
    "MARKbroken7736",
    "MARKresult7737",
];

#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn assert_clean(what: &str, bytes: &[u8]) {
    use base64::Engine;
    let text = String::from_utf8_lossy(bytes);
    for mark in MARKS {
        assert!(!text.contains(mark), "{mark} appears in {what}");
        // The middle of its base64 form, whatever the alignment.
        for skip in 0..3 {
            let part = &mark.as_bytes()[skip..];
            let part = &part[..part.len() / 3 * 3];
            let coded = base64::engine::general_purpose::STANDARD.encode(part);
            assert!(!text.contains(&coded), "{mark} appears encoded in {what}");
        }
    }
}

fn files_below(dir: &Path) -> Vec<PathBuf> {
    let mut all = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            all.extend(files_below(&path));
        } else {
            all.push(path);
        }
    }
    all
}

fn script(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/rust-hub-lab");
    dir.join(name).canonicalize().unwrap()
}

fn run(command: &mut Command) -> Output {
    let out = command.output().unwrap();
    println!("{}", String::from_utf8_lossy(&out.stdout));
    println!("{}", String::from_utf8_lossy(&out.stderr));
    out
}

fn backup(lab: &Lab) -> PathBuf {
    let to = lab.disk.join("backups");
    let out = run(Command::new("bash")
        .arg(script("backup.sh"))
        .arg(lab.dir("data"))
        .arg(&to));
    assert!(out.status.success());
    let mut archives = files_below(&to);
    archives.retain(|p| p.extension().is_some_and(|e| e == "gz"));
    archives.sort();
    archives.pop().unwrap()
}

#[tokio::test]
async fn content_stays_in_the_copies() {
    let log = Log::default();
    let sink = log.clone();
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_writer(move || sink.clone())
        .init();

    let mut lab = Lab::new().await;
    let bot = lab.bots[0].clone();
    let mut web = lab.socket(&lab.web).await;
    let mut mac = lab.socket(&lab.mac).await;
    let mut replies: Vec<Value> = Vec::new();

    // Some chat, so that every file of the chat storage exists.
    let body = json!({ "kind": "dm", "title": "Chat", "participants": [] });
    let (st, v) = lab.post(&lab.web, "/conversations", body).await;
    assert!(st < 300, "{v}");
    let chat = format!(
        "/conversations/{}",
        v["data"]["conversationId"].as_str().unwrap()
    );
    let body = json!({ "text": "ordinary chat" });
    let (st, v) = lab.post(&lab.web, &format!("{chat}/messages"), body).await;
    assert!(st < 300, "{v}");
    let body = json!({
        "providerId": "gemini", "secret": { "apiKey": "synthetic-key-1009" }
    });
    let (st, v) = lab.post(&lab.web, "/connectors", body).await;
    assert!(st < 300, "{v}");

    for (data_type, mark) in [
        ("sessions", MARKS[0]),
        ("tasks", MARKS[0]),
        ("automation_prompts", MARKS[1]),
        ("memories", MARKS[2]),
    ] {
        let scope = scope_of(&bot, data_type);
        let content = json!({ "text": mark }).to_string().into_bytes();
        let epoch = lab.share(&scope, &content).await;
        lab.assert_readable(&lab.web, &scope, &content).await;
        // Refused in every way that comes with content.
        let mut wrong = manifest(&scope, &epoch, 2, &content);
        wrong["sha256"] = json!(sha(b"other"));
        let (_, v) = lab.begin(&wrong).await;
        let upload = v["upload"]["uploadId"].as_str().unwrap().to_string();
        let other = format!("{{\"text\":\"{}\"}}", MARKS[3]);
        replies.push(lab.chunk(&upload, 0, other.as_bytes()).await.1);
        replies.push(lab.chunk(&upload, 0, &content).await.1);
        replies.push(lab.commit(&upload).await.1);
        replies.push(lab.read(&lab.admin, &scope).await.1);
    }

    // Bodies that do not fit, on every route that takes one.
    for (who, path) in [
        (&lab.mac, "/manage/grants"),
        (&lab.web, "/manage/disable"),
        (&lab.mac, "/manage/uploads"),
        (&lab.mac, "/manage/digests"),
        (&lab.web, "/manage/copies/read"),
        (&lab.web, "/manage/ops"),
        (&lab.mac, "/manage/ops/claim"),
        (&lab.web, "/manage/refresh"),
        (&lab.mac, "/manage/refresh/claim"),
        (&lab.mac, "/manage/refresh/failed"),
        (&lab.web, "/manage/withdraw"),
        (&lab.mac, "/manage/ops/op-unknown-00000001/permit"),
        (&lab.mac, "/manage/ops/op-unknown-00000001/complete"),
        (&lab.mac, "/manage/ops/op-unknown-00000001/reconcile"),
    ] {
        let mut unknown = json!({ "kind": MARKS[3], "scope": MARKS[3], "opId": MARKS[3] });
        unknown[MARKS[4]] = json!(MARKS[3]);
        let (st, v) = lab.post(who, path, unknown).await;
        assert!(st >= 400, "{path} {v}");
        replies.push(v);
        let broken = format!("{{\"kind\": \"{}\" oops", MARKS[5]);
        let (st, v) = lab.raw(who, path, broken.into_bytes()).await;
        assert!(st >= 400, "{path} {v}");
        replies.push(v);
    }

    // The Mac tries to pass on what the platform answered.
    let op = "op-privacy-0000001";
    let (st, v) = lab.submit(&lab.web, op, &bot, "task-1").await;
    assert_eq!(st, 200, "{v}");
    let claimed = lab.claim().await;
    assert_eq!(lab.permit(&claimed).await.0, 200);
    let body = json!({
        "nodeId": NODE, "leaseId": claimed["leaseId"], "epoch": claimed["epoch"],
        "outcome": "failed", "error": MARKS[6]
    });
    let (_, v) = lab
        .post(&lab.mac, &format!("/manage/ops/{op}/complete"), body)
        .await;
    replies.push(v);
    let (_, v) = lab.complete(&claimed, MARKS[6]).await;
    replies.push(v);
    lab.complete(&claimed, "failed").await;
    replies.push(lab.get(&lab.web, "/manage/ops").await.1);
    replies.push(lab.get(&lab.web, "/manage/copies").await.1);
    replies.push(lab.get(&lab.mac, "/manage/grants").await.1);
    replies.push(lab.status(&lab.web).await);
    // A failed read, a withdrawal, and what readers and a late upload are told afterwards.
    let tasks = scope_of(&bot, "tasks");
    let epoch = lab.allow(&tasks).await;
    let content = json!({ "text": MARKS[0] }).to_string().into_bytes();
    let late = lab.stage(&tasks, &epoch, 3, &content).await;
    let failed = json!({ "scope": tasks, "epoch": epoch, "failure": "read_failed" });
    assert_eq!(
        lab.post(&lab.mac, "/manage/refresh/failed", failed).await.0,
        200
    );
    replies.push(lab.get(&lab.web, "/manage/copies").await.1);
    for data_type in ["memories", "tasks"] {
        let body = json!({ "kind": "scope", "scope": scope_of(&bot, data_type) });
        assert_eq!(lab.post(&lab.web, "/manage/disable", body).await.0, 200);
    }
    let (st, v) = lab.commit(&late).await;
    assert!(st >= 400, "{v}");
    replies.push(v);
    let (st, v) = lab.read(&lab.web, &tasks).await;
    assert!(st >= 400, "{v}");
    replies.push(v);
    lab.chat_works(&lab.web).await;
    let export = lab
        .text(&lab.web, &format!("{chat}/export?format=md"))
        .await;
    assert!(export.contains("ordinary chat"), "{export}");
    assert_clean("the conversation export", export.as_bytes());

    for reply in &replies {
        assert_clean("a reply", reply.to_string().as_bytes());
    }
    assert!(web.wait_for("manage.changed").await, "{:?}", web.seen);
    for socket in [&mut web, &mut mac] {
        socket.drain().await;
        assert_clean("a WebSocket message", socket.seen.join("\n").as_bytes());
    }
    let audit = lab.hub().manage_inspect(|c| c.audit_text()).unwrap();
    assert!(audit.contains("manage_not_authorized"), "{audit}");
    assert_clean("the management audit", audit.as_bytes());

    drop((web, mac));
    lab.stop().await;
    let known = [
        "event-log.json",
        "content-slots.json",
        "security-state.json",
        "replay-state.json",
        "users-state.json",
        "connectors-vault.json",
    ];
    let vault_key = derive_tz2b_vault_key_base64url(&lab.master, HUB).unwrap();
    for name in known {
        let raw = std::fs::read_to_string(lab.dir("data").join(name)).expect(name);
        let key = if name.starts_with("connectors") {
            &vault_key
        } else {
            &lab.master
        };
        let plain = decrypt_at_rest(&raw, key).unwrap();
        assert_clean(name, plain.as_bytes());
        if name.starts_with("security") {
            assert!(plain.contains("manageFence"));
        }
    }
    // Whatever is encrypted is encrypted, names included.
    for dir in ["data", "manage", "anchor", "run", "permit"] {
        for file in files_below(&lab.dir(dir)) {
            assert_clean("a file name", file.to_string_lossy().as_bytes());
            assert_clean(&file.display().to_string(), &std::fs::read(&file).unwrap());
        }
    }

    // Backup and both export paths: nothing of management, not even encrypted.
    let archive = backup(&lab);
    let list = Command::new("tar")
        .arg("-tzf")
        .arg(&archive)
        .output()
        .unwrap();
    let list = String::from_utf8(list.stdout).unwrap();
    let unpacked = lab.disk.join("unpacked");
    std::fs::create_dir_all(&unpacked).unwrap();
    let tar = Command::new("tar")
        .arg("-xzf")
        .arg(&archive)
        .arg("-C")
        .arg(&unpacked)
        .status();
    assert!(tar.unwrap().success());
    let exported = lab.disk.join("exported");
    export_backend_to_ts_dir(&lab.files(), &exported, &lab.master, HUB).unwrap();
    assert!(list.contains("security-state.json"));
    for dir in [&unpacked, &exported] {
        for file in files_below(dir) {
            let name = file.file_name().unwrap().to_str().unwrap();
            assert!(known.contains(&name), "unexpected {}", file.display());
            assert_clean(name, &std::fs::read(&file).unwrap());
        }
    }

    let log = log.0.lock().unwrap();
    assert!(!log.is_empty(), "the log was not captured");
    assert_clean("the log", &log);
}

#[tokio::test]
async fn audit_merges_and_rotates() {
    let lab = Lab::new().await;
    let hub = lab.hub();
    let ctx = hub
        .authenticate_device_token(&lab.web.token, None)
        .unwrap()
        .1;
    let lines = |text: &str| text.lines().count();
    let refused = Err(ManageCode::NotAuthorized);
    hub.manage_inspect(|c| {
        let before = lines(&c.audit_text());
        for _ in 0..50 {
            c.note(&ctx, None, "copy.read", refused);
        }
        c.note(&ctx, None, "copy.read", Ok(()));
        let text = c.audit_text();
        // The first one at once, the other 49 as one line, then the success.
        assert_eq!(lines(&text), before + 3, "{text}");
        assert!(text.contains("\"count\":49"), "{text}");

        // Long names, so that a few hundred lines are enough.
        let bot = "b".repeat(4000);
        for _ in 0..400 {
            c.note(&ctx, Some(&bot), "copy.read", Ok(()));
        }
    });
    let files = files_below(&lab.dir("manage"));
    let sizes: Vec<u64> = files
        .iter()
        .filter(|f| f.to_string_lossy().contains("manage-audit."))
        .map(|f| f.metadata().unwrap().len())
        .collect();
    assert_eq!(sizes.len(), AUDIT_FILES);
    assert!(sizes.iter().all(|s| *s <= AUDIT_FILE_LIMIT), "{sizes:?}");
}

// --- scripts and operator commands ----------------------------------------

/// Environment file as used by the scripts, for the real binary.
fn env_file(lab: &Lab) -> PathBuf {
    let path = lab.disk.join("env");
    let dir = |n: &str| lab.dir(n).display().to_string();
    let text = format!(
        "BOTARK_HUB_MASTER_KEY={}\nBOTARK_HUB_ID={HUB}\nBOTARK_HUB_MANAGE_ENABLED=true\n\
         BOTARK_HUB_MANAGE_DIR={}\nBOTARK_HUB_MANAGE_ANCHOR_DIR={}\n\
         BOTARK_HUB_MANAGE_RUNTIME_DIR={}\nBOTARK_HUB_MANAGE_PERMIT_DIR={}\n",
        lab.master,
        dir("manage"),
        dir("anchor"),
        dir("run"),
        dir("permit")
    );
    std::fs::write(&path, text).unwrap();
    path
}

fn restore(lab: &Lab, archive: &Path, binary: &Path) -> Output {
    run(Command::new("bash")
        .arg(script("restore.sh"))
        .arg(archive)
        .arg(lab.dir("data"))
        .arg("--env-file")
        .arg(env_file(lab))
        .env("BOTARK_RUST_HUB_BIN", binary))
}

#[tokio::test]
async fn restore_script_always_resets() {
    let hub_binary = Path::new(env!("CARGO_BIN_EXE_botark-hub"));
    let mut lab = Lab::new().await;
    let scope = scope_of(&lab.bots[0], "tasks");
    lab.share(&scope, b"content").await;
    lab.stop().await;
    let archive = backup(&lab);
    let real = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();

    // Not possible: nothing is touched.
    let before = std::fs::read(lab.dir("data").join("security-state.json")).unwrap();
    assert!(!restore(&lab, &archive, Path::new("/nonexistent"))
        .status
        .success());
    assert!(!lab.dir("manage").join("restore-pending").exists());
    let after = std::fs::read(lab.dir("data").join("security-state.json")).unwrap();
    assert!(before == after);

    // The Hub is running: refused as well.
    lab.start().await;
    assert!(!restore(&lab, &archive, hub_binary).status.success());
    lab.assert_readable(&lab.web, &scope, b"content").await;
    lab.stop().await;

    // The reset fails after the data came back: an error, and management stays locked.
    let failed = restore(&lab, &archive, Path::new("/bin/false"));
    assert!(!failed.status.success());
    lab.start().await;
    assert_eq!(lab.closed().await, "manage_locked");
    lab.assert_unreadable(&lab.web, &scope).await;
    lab.chat_works(&lab.web).await;
    lab.stop().await;

    // The usual way. The operator command uses the real boot id.
    assert!(restore(&lab, &archive, hub_binary).status.success());
    assert!(!lab.dir("manage").join("restore-pending").exists());
    lab.boot = real.trim().into();
    lab.start().await;
    assert_eq!(lab.closed().await, "manage_awaiting_confirmation");
    lab.confirm().unwrap();
    assert_eq!(lab.closed().await, "");
    lab.assert_unreadable(&lab.web, &scope).await;
    assert_eq!(lab.copy_files(), 0);
}

/// The gate asks a person, so it refuses to run from a script.
#[tokio::test]
async fn operator_gate_cannot_be_automated() {
    for verb in ["confirm", "reset", "release-damaged", "purge"] {
        let mut gate = Command::new("bash");
        let out = run(gate
            .arg(script("manage-gate.sh"))
            .arg(verb)
            .stdin(std::process::Stdio::null()));
        assert!(!out.status.success());
        let text = String::from_utf8_lossy(&out.stderr).into_owned();
        assert!(text.contains("root") || text.contains("terminal"), "{text}");
    }
}
