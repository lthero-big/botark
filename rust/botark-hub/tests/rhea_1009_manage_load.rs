//! RHEA-1009: chunked uploads, their limits, and what everything costs on disk (design 4.6).
//! Time is virtual, bytes are real. Set BOTARK_MANAGE_LOAD_REPORT to a file to get the table.
#![cfg(target_os = "linux")]

mod manage_lab;

use botark_hub::manage::*;
use botark_hub::models::RequestContext;
use manage_lab::*;
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::Ordering;

const TYPES: [(&str, usize); 6] = [
    ("sessions", 64 * 1024),
    ("tasks", 64 * 1024),
    ("automations", 64 * 1024),
    ("automation_prompts", 192 * 1024),
    ("memories", 512 * 1024),
    ("account", 8 * 1024),
];

fn content(size: usize, seed: u64) -> Vec<u8> {
    let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    std::iter::repeat_with(|| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x as u8
    })
    .take(size)
    .collect()
}

fn mac(lab: &Lab) -> RequestContext {
    lab.hub()
        .authenticate_device_token(&lab.mac.token, None)
        .unwrap()
        .1
}

// --- one upload -----------------------------------------------------------

#[tokio::test]
async fn incomplete_or_wrong_uploads_are_not_published() {
    let lab = Lab::new().await;
    let scope = scope_of(&lab.bots[0], "memories");
    let old = content(1000, 1);
    let epoch = lab.share(&scope, &old).await;
    let new = content(300_000, 2);
    let parts: Vec<&[u8]> = new.chunks(CHUNK_BYTES).collect();

    // A missing chunk.
    let (st, v) = lab.begin(&manifest(&scope, &epoch, 2, &new)).await;
    assert_eq!(st, 200, "{v}");
    let upload = v["upload"]["uploadId"].as_str().unwrap().to_string();
    assert_eq!(lab.chunk(&upload, 0, parts[0]).await.0, 200);
    let (st, v) = lab.commit(&upload).await;
    assert_eq!((st, code(&v)), (409, "manage_incomplete"));
    // A chunk that is not the announced one, or in the wrong place.
    let (st, v) = lab.chunk(&upload, 1, &content(CHUNK_BYTES, 9)).await;
    assert_eq!((st, code(&v)), (409, "manage_chunk_mismatch"));
    assert_eq!(lab.chunk(&upload, 2, parts[0]).await.0, 409);
    assert_eq!(lab.chunk(&upload, 9, parts[0]).await.0, 400);
    let (st, v) = lab.chunk(&upload, 1, &content(CHUNK_BYTES + 1, 9)).await;
    assert_eq!((st, code(&v)), (413, "manage_too_large"));
    lab.assert_readable(&lab.web, &scope, &old).await;

    // All chunks are right, the whole is not.
    let mut wrong = manifest(&scope, &epoch, 3, &new);
    wrong["sha256"] = json!(sha(b"something else"));
    let (st, v) = lab.begin(&wrong).await;
    assert_eq!(st, 200, "{v}");
    let upload = v["upload"]["uploadId"].as_str().unwrap().to_string();
    for (n, part) in parts.iter().enumerate() {
        assert_eq!(lab.chunk(&upload, n, part).await.0, 200);
    }
    let (st, v) = lab.commit(&upload).await;
    assert_eq!((st, code(&v)), (409, "manage_hash_mismatch"));
    assert_eq!(lab.commit(&upload).await.0, 404, "thrown away");
    lab.assert_readable(&lab.web, &scope, &old).await;
    assert_eq!(lab.copy_files(), 1, "only the old copy is on disk");

    // An older or equal snapshot, an old epoch, too much.
    lab.publish(&scope, &epoch, 5, &new).await;
    let (_, v) = lab.begin(&manifest(&scope, &epoch, 5, &old)).await;
    assert_eq!(code(&v), "manage_stale_snapshot");
    let (_, v) = lab.begin(&manifest(&scope, "00000000", 6, &old)).await;
    assert_eq!(code(&v), "manage_epoch_mismatch");
    let (st, v) = lab
        .begin(&manifest(&scope, &epoch, 6, &content(512 * 1024 + 1, 3)))
        .await;
    assert_eq!((st, code(&v)), (413, "manage_too_large"));
    lab.assert_readable(&lab.web, &scope, &new).await;
}

#[tokio::test]
async fn revoked_in_the_middle_of_an_upload() {
    let lab = Lab::new().await;
    let scope = scope_of(&lab.bots[0], "memories");
    let epoch = lab.share(&scope, b"old").await;
    let new = content(300_000, 2);
    // Asked for by the web page, which loses its right before the last step.
    let mut request = manifest(&scope, &epoch, 2, &new);
    request["requestedBy"] = json!(lab.web.device);
    let (st, v) = lab.begin(&request).await;
    assert_eq!(st, 200, "{v}");
    let upload = v["upload"]["uploadId"].as_str().unwrap().to_string();
    for (n, part) in new.chunks(CHUNK_BYTES).enumerate() {
        assert_eq!(lab.chunk(&upload, n, part).await.0, 200);
    }
    assert_eq!(lab.grant(&scope, &[(&lab.phone, &["read"])]).await.0, 200);
    let (st, v) = lab.commit(&upload).await;
    assert_eq!((st, code(&v)), (403, "manage_not_authorized"));
    lab.assert_readable(&lab.phone, &scope, b"old").await;
    assert_eq!(lab.copy_files(), 1);

    // The whole type is switched off: what was staged is deleted at once.
    let upload = lab.stage(&scope, &epoch, 3, &new).await;
    assert_eq!(lab.copy_files(), 4);
    let body = json!({ "kind": "scope", "scope": scope });
    assert_eq!(lab.post(&lab.web, "/manage/disable", body).await.0, 200);
    assert_eq!(lab.copy_files(), 0);
    assert!(lab.commit(&upload).await.0 >= 400);
    assert_eq!(lab.copy_files(), 0);
    // On again means a new epoch: the old upload does not fit any more.
    let again = lab.allow(&scope).await;
    assert_ne!(again, epoch);
    assert!(lab.begin(&manifest(&scope, &epoch, 4, &new)).await.0 >= 400);
    let (_, v) = lab.read(&lab.web, &scope).await;
    assert_eq!(code(&v), "manage_copy_not_found");
}

#[tokio::test]
async fn staging_is_dropped_after_a_while_and_copies_expire() {
    let lab = Lab::new().await;
    let scope = scope_of(&lab.bots[0], "memories");
    let epoch = lab.share(&scope, b"old").await;
    lab.stage(&scope, &epoch, 2, &content(200_000, 1)).await;
    assert_eq!(lab.copy_files(), 3);
    lab.clock
        .fetch_add(STAGING_IDLE_MS + 1000, Ordering::SeqCst);
    lab.hub().manage_tick();
    assert_eq!(lab.copy_files(), 1);
    lab.clock.fetch_add(COPY_TTL_MS, Ordering::SeqCst);
    let (_, v) = lab.read(&lab.web, &scope).await;
    assert_eq!(code(&v), "manage_copy_not_found");
    lab.hub().manage_tick();
    assert_eq!(lab.copy_files(), 0);
}

#[tokio::test]
async fn digests_tell_what_to_upload() {
    let lab = Lab::new().await;
    let scope = scope_of(&lab.bots[0], "memories");
    let epoch = lab.share(&scope, b"old").await;
    let ask = |sha256: String, epoch: String| {
        let (lab, scope) = (&lab, &scope);
        async move {
            let item = json!({ "scope": scope, "epoch": epoch, "sha256": sha256 });
            let body = json!({ "items": [item] });
            let (st, v) = lab.post(&lab.mac, "/manage/digests", body).await;
            assert_eq!(st, 200, "{v}");
            v["results"][0].as_str().unwrap().to_string()
        }
    };
    assert_eq!(ask(sha(b"old"), epoch.clone()).await, "current");
    assert_eq!(ask(sha(b"new"), epoch.clone()).await, "needed");
    assert_eq!(ask(sha(b"old"), "00000000".into()).await, "disabled");
    // Lost files have to be sent again although the digest is the same.
    for file in std::fs::read_dir(lab.dir("manage/copies")).unwrap() {
        std::fs::remove_file(file.unwrap().path()).unwrap();
    }
    lab.assert_unreadable(&lab.web, &scope).await;
    assert_eq!(ask(sha(b"old"), epoch.clone()).await, "needed");
    lab.publish(&scope, &epoch, 2, b"old").await;
    lab.assert_readable(&lab.web, &scope, b"old").await;
}

// --- fairness -------------------------------------------------------------

struct Uploader {
    request: BeginUpload,
    content: Vec<u8>,
    upload: Option<String>,
}

impl Uploader {
    /// One attempt to get on. True when the copy is published.
    fn step(&mut self, lab: &Lab, ctx: &RequestContext) -> bool {
        let hub = lab.hub();
        let busy = |e: botark_hub::error::HubError| {
            let expected = ["manage_rate_limited", "manage_staging_full"];
            assert!(expected.contains(&e.code.as_str()), "{e}");
        };
        // Like a Mac that knows nothing but its own manifest: begin tells what is missing.
        let status = match hub.manage_begin_upload(ctx, self.request.clone()) {
            Ok(status) => status,
            Err(e) => {
                busy(e);
                return false;
            }
        };
        if let Some(known) = self.upload.replace(status.upload_id.clone()) {
            assert_eq!(
                known, status.upload_id,
                "a reconnect continues the same upload"
            );
        }
        if let Some(n) = status.missing.first() {
            let part = self.content.chunks(CHUNK_BYTES).nth(*n).unwrap();
            match hub.manage_put_chunk(ctx, &status.upload_id, *n, part) {
                Ok(status) if status.missing.is_empty() => {}
                Ok(_) => return false,
                Err(e) => {
                    busy(e);
                    return false;
                }
            }
        }
        hub.manage_commit_upload(ctx, &status.upload_id).unwrap();
        true
    }
}

/// The largest copy gets through although there is no quota left, 119 others are ahead of it and
/// keep coming back, and its connection breaks once.
#[tokio::test]
async fn full_memory_copy_is_finally_visible() {
    let lab = Lab::with_bots(20).await;
    let ctx = mac(&lab);
    let mut others = Vec::new();
    let mut big = None;
    for (n, bot) in lab.bots.iter().enumerate() {
        for (data_type, max) in TYPES {
            let scope = scope_of(bot, data_type);
            let epoch = lab.allow(&scope).await;
            let is_big = n == 0 && data_type == "memories";
            let size = if is_big { max } else { max.min(30 * 1024) };
            let content = content(size, others.len() as u64 + 1);
            let request = serde_json::from_value(manifest(&scope, &epoch, 1, &content)).unwrap();
            let uploader = Uploader {
                request,
                content,
                upload: None,
            };
            if is_big {
                big = Some((uploader, scope));
            } else {
                others.push(uploader);
            }
        }
    }
    let (mut big, scope) = big.unwrap();
    assert_eq!(others.len(), 119);
    // Use up the quota.
    let mut published = 0;
    while lab.hub().manage_inspect(|c| c.upload_quota()).unwrap() > 0 {
        if others[published].step(&lab, &ctx) {
            others[published].request.snapshot_seq += 1;
            others[published].upload = None;
            published += 1;
        }
    }
    let started = lab.clock.load(Ordering::SeqCst);
    let mut attempts_of_big = 0;
    loop {
        for other in &mut others {
            if other.step(&lab, &ctx) {
                // There is always a newer version of everything else.
                other.request.snapshot_seq += 1;
                other.upload = None;
            }
        }
        attempts_of_big += 1;
        if attempts_of_big == 12 {
            // Off the network for a while, others go on.
            lab.clock.fetch_add(20_000, Ordering::SeqCst);
            continue;
        }
        if big.step(&lab, &ctx) {
            break;
        }
        lab.clock.fetch_add(10_000, Ordering::SeqCst);
        let minutes = (lab.clock.load(Ordering::SeqCst) - started) / 60_000;
        assert!(minutes < 40, "still not visible after {minutes} minutes");
    }
    lab.assert_readable(&lab.web, &scope, &big.content).await;
}

// --- what it costs --------------------------------------------------------

/// Bytes per kind of file, and the largest amount within one virtual minute.
#[derive(Default)]
struct Meter {
    last: BTreeMap<String, (u64, u64)>,
    minute: BTreeMap<String, u64>,
    since: i64,
    total: BTreeMap<String, (u64, u64)>,
    peak: BTreeMap<String, u64>,
    /// Times of the writes whose nonce would still be in the file, and the size of one entry.
    nonces: VecDeque<i64>,
    nonce_bytes: u64,
}

const REPLAY: &str = "replay-state.json";
/// How long a nonce is kept.
const NONCE_MS: i64 = 120_000;

/// Size on disk of one nonce, measured on the current file.
fn nonce_bytes(lab: &Lab) -> u64 {
    let raw = std::fs::read_to_string(lab.dir("data").join(REPLAY)).unwrap();
    let plain = botark_hub::crypto::decrypt_at_rest(&raw, &lab.master).unwrap();
    let state: Value = serde_json::from_str(&plain).unwrap();
    (raw.len() / state["seenNonces"].as_array().unwrap().len().max(1)) as u64
}

impl Meter {
    fn read(lab: &Lab) -> BTreeMap<String, (u64, u64)> {
        let mut all = lab.written.lock().unwrap().clone();
        let stats = lab
            .hub()
            .manage_inspect(|c| c.io_stats())
            .unwrap_or_default();
        for (kind, amount) in stats.writes {
            all.insert(format!("manage: {kind}"), amount);
        }
        all
    }
    fn start(lab: &Lab) -> Self {
        let since = lab.clock.load(Ordering::SeqCst);
        Self {
            last: Self::read(lab),
            since,
            nonce_bytes: nonce_bytes(lab),
            ..Self::default()
        }
    }
    /// Call after every step.
    fn step(&mut self, lab: &Lab) {
        let now = Self::read(lab);
        let clock = lab.clock.load(Ordering::SeqCst);
        if clock - self.since >= 60_000 {
            self.minute.clear();
            self.since = clock;
        }
        let mut sum = 0;
        for (kind, (count, bytes)) in &now {
            let before = self.last.get(kind).copied().unwrap_or_default();
            let mut added = bytes - before.1;
            if kind == REPLAY {
                // Nonces expire by the real clock, but hours pass here in a minute. Count the
                // real writes, and calculate their size from the virtual clock.
                added = 0;
                while self.nonces.front().is_some_and(|at| clock - at > NONCE_MS) {
                    self.nonces.pop_front();
                }
                for _ in before.0..*count {
                    self.nonces.push_back(clock);
                    added += self.nonces.len() as u64 * self.nonce_bytes;
                }
            }
            let total = self.total.entry(kind.clone()).or_default();
            *total = (total.0 + count - before.0, total.1 + added);
            let minute = self.minute.entry(kind.clone()).or_default();
            *minute += added;
            let peak = self.peak.entry(kind.clone()).or_default();
            *peak = (*peak).max(*minute);
            if kind != "manage: watermark" {
                sum += *minute;
            }
        }
        let peak = self.peak.entry("ALL FILES ON DISK".into()).or_default();
        *peak = (*peak).max(sum);
        self.last = now;
    }
    fn copies_peak(&self) -> u64 {
        let of = |k: &str| self.peak.get(k).copied().unwrap_or(0);
        of("manage: chunk") + of("manage: copies-index")
    }
    fn table(&self, name: &str, minutes: f64, rss: (u64, u64), out: &mut String) {
        use std::fmt::Write;
        let kb = |b: u64| b as f64 / 1024.0;
        writeln!(out, "\n### {name}\n").unwrap();
        writeln!(
            out,
            "{minutes:.0} virtual minutes, RSS {} → {} KB\n",
            rss.0, rss.1
        )
        .unwrap();
        writeln!(
            out,
            "| File | Writes | KB in total | KB per minute | Peak minute KB |"
        )
        .unwrap();
        writeln!(out, "|---|---|---|---|---|").unwrap();
        let mut all = (0, 0);
        for (kind, (count, bytes)) in self.total.iter().filter(|(_, t)| t.0 > 0) {
            let memory = kind == "manage: watermark";
            let remark = match kind.as_str() {
                "manage: watermark" => " (tmpfs, not on disk)",
                REPLAY => " (size calculated)",
                _ => "",
            };
            if !memory {
                all = (all.0 + count, all.1 + bytes);
            }
            writeln!(
                out,
                "| {kind}{remark} | {count} | {:.1} | {:.1} | {:.1} |",
                kb(*bytes),
                kb(*bytes) / minutes,
                kb(self.peak[kind])
            )
            .unwrap();
        }
        let peak = self.peak.get("ALL FILES ON DISK").copied().unwrap_or(0);
        let (n, b) = all;
        let rate = kb(b) / minutes;
        writeln!(
            out,
            "| **All on disk** | {n} | {:.1} | {rate:.1} | {:.1} |",
            kb(b),
            kb(peak)
        )
        .unwrap();
    }
}

fn rss_kb() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = status.lines().find(|l| l.starts_with("VmRSS:")).unwrap();
    line.split_whitespace().nth(1).unwrap().parse().unwrap()
}

/// Uploads one copy, waiting in virtual time whenever it is told to.
async fn upload_all(lab: &Lab, meter: &mut Meter, scope: &Value, epoch: &str, seq: u64, c: &[u8]) {
    let request = manifest(scope, epoch, seq, c);
    let mut commit = false;
    loop {
        let (st, v) = lab.begin(&request).await;
        let (mut st, mut v) = (st, v);
        if st == 200 {
            let id = v["upload"]["uploadId"].as_str().unwrap().to_string();
            match v["upload"]["missing"][0].as_u64() {
                Some(n) => {
                    let part = c.chunks(CHUNK_BYTES).nth(n as usize).unwrap();
                    (st, v) = lab.chunk(&id, n as usize, part).await;
                }
                None => {
                    (st, v) = lab.commit(&id).await;
                    commit = true;
                }
            }
        }
        if st == 429 {
            assert!(code(&v).starts_with("manage_"), "{v}");
            let wait = v["error"]["details"]["retryAfterMs"].as_i64().unwrap();
            // In small steps, so that every minute is counted as one.
            let mut left = wait;
            while left > 0 {
                lab.clock.fetch_add(left.min(10_000), Ordering::SeqCst);
                left -= 10_000;
                meter.step(lab);
            }
            continue;
        }
        assert_eq!(st, 200, "{v}");
        meter.step(lab);
        if commit {
            return;
        }
    }
}

/// CI runs it in a process of its own, otherwise the memory figures mean nothing.
#[tokio::test]
#[ignore = "slow, run alone"]
async fn load_report() {
    let mut out = String::from("## Management load report (RHEA-1009)\n");
    out +=
        "\nIsolated CI runner, synthetic data, debug build. Client and Hub share one process, so \
            RSS includes both. Time is virtual. All sizes are measured except for \
            `replay-state.json`: its nonces expire by the real clock, so the writes are counted \
            and their size is calculated from the size of one nonce and the virtual minute.\n";
    let mut lab = Lab::with_bots(20).await;

    // 0. The same chat with management off and on: nothing more may be written.
    let mut writes = Vec::new();
    for (enabled, name) in [
        (false, "Baseline: 50 chat messages, management off"),
        (true, "The same 50 chat messages, management on"),
    ] {
        lab.enabled = enabled;
        lab.restart().await;
        let (from, rss, mut meter) = (
            lab.clock.load(Ordering::SeqCst),
            rss_kb(),
            Meter::start(&lab),
        );
        let body = json!({ "kind": "dm", "title": "Chat", "participants": [] });
        let (st, v) = lab.post(&lab.web, "/conversations", body).await;
        assert!(st < 300, "{v}");
        let chat = v["data"]["conversationId"].as_str().unwrap().to_string();
        for n in 0..50 {
            let body = json!({ "text": format!("ordinary chat {n}") });
            let path = format!("/conversations/{chat}/messages");
            let (st, v) = lab.post(&lab.web, &path, body).await;
            assert!(st < 300, "{v}");
            lab.clock.fetch_add(6_100, Ordering::SeqCst);
            meter.step(&lab);
        }
        lab.login("web").await;
        meter.step(&lab);
        let minutes = (lab.clock.load(Ordering::SeqCst) - from) as f64 / 60_000.0;
        meter.table(name, minutes, (rss, rss_kb()), &mut out);
        let counts = meter.total.into_iter().filter(|(_, t)| t.0 > 0);
        writes.push(counts.map(|(k, t)| (k, t.0)).collect::<Vec<_>>());
    }
    assert_eq!(writes[0], writes[1]);
    let mut epochs = Vec::new();
    for bot in &lab.bots {
        for (data_type, max) in TYPES {
            let scope = scope_of(bot, data_type);
            let epoch = lab.allow(&scope).await;
            epochs.push((scope, epoch, max));
        }
    }
    let minutes = |from: i64| (lab.clock.load(Ordering::SeqCst) - from) as f64 / 60_000.0;
    let now = || lab.clock.load(Ordering::SeqCst);

    // 1. Everything at its limit.
    let (from, rss, mut meter) = (now(), rss_kb(), Meter::start(&lab));
    for (n, (scope, epoch, max)) in epochs.iter().enumerate() {
        upload_all(&lab, &mut meter, scope, epoch, 1, &content(*max, n as u64)).await;
    }
    meter.table(
        "120 copies at their limit",
        minutes(from),
        (rss, rss_kb()),
        &mut out,
    );
    // One full bucket plus one minute of refill.
    let limit = (BUCKET_CAPACITY + BUCKET_PER_MINUTE) as u64 + 256 * 1024;
    assert!(
        meter.copies_peak() <= limit,
        "peak {} > {limit}",
        meter.copies_peak()
    );
    let copied = meter.total["manage: chunk"].1 + meter.total["manage: copies-index"].1;
    let allowed = BUCKET_CAPACITY as f64 + (minutes(from) + 1.0) * BUCKET_PER_MINUTE as f64;
    assert!(copied as f64 <= allowed, "{copied} > {allowed}");

    // 2. Nothing changes for an hour. One request per half hour and node.
    lab.clock.fetch_add(10 * 60_000, Ordering::SeqCst);
    let (from, rss, mut meter) = (now(), rss_kb(), Meter::start(&lab));
    let digests: Vec<Value> = epochs
        .iter()
        .enumerate()
        .map(|(n, (scope, epoch, max))| {
            json!({ "scope": scope, "epoch": epoch, "sha256": sha(&content(*max, n as u64)) })
        })
        .collect();
    for minute in 0..60 {
        if minute % 30 == 0 {
            let body = json!({ "items": digests });
            let (st, v) = lab.post(&lab.mac, "/manage/digests", body).await;
            assert_eq!(st, 200, "{v}");
            let results = v["results"].as_array().unwrap();
            assert!(results.iter().all(|r| r == "current"));
        }
        lab.clock.fetch_add(60_000, Ordering::SeqCst);
        lab.hub().manage_tick();
        meter.step(&lab);
    }
    meter.table(
        "Idle, 120 copies, no change",
        minutes(from),
        (rss, rss_kb()),
        &mut out,
    );
    let index = meter.total["manage: copies-index"];
    assert!(
        index.0 <= 6,
        "the index was written {} times in an hour",
        index.0
    );

    // 3. A usual reconnect: about 30 KB for each bot.
    let (from, rss, mut meter) = (now(), rss_kb(), Meter::start(&lab));
    for (n, (scope, epoch, _)) in epochs.iter().enumerate() {
        upload_all(
            &lab,
            &mut meter,
            scope,
            epoch,
            2,
            &content(5 * 1024, 1000 + n as u64),
        )
        .await;
    }
    lab.clock.fetch_add(60_000, Ordering::SeqCst);
    meter.table(
        "Reconnect, 120 changed copies",
        minutes(from),
        (rss, rss_kb()),
        &mut out,
    );

    // 4. Ten changes a minute, from submitting to the result.
    let (from, rss, mut meter) = (now(), rss_kb(), Meter::start(&lab));
    for n in 0..50 {
        let op = format!("op-load-0000000{n:03}");
        let (st, v) = lab
            .submit(&lab.web, &op, &lab.bots[0], &format!("task-{n}"))
            .await;
        assert_eq!(st, 200, "{v}");
        let claimed = lab.claim().await;
        assert_eq!(lab.permit(&claimed).await.0, 200);
        assert_eq!(lab.complete(&claimed, "succeeded").await.0, 200);
        lab.clock.fetch_add(6_100, Ordering::SeqCst);
        meter.step(&lab);
    }
    meter.table(
        "Ten changes per minute",
        minutes(from),
        (rss, rss_kb()),
        &mut out,
    );

    // 5. Several open pages read everything.
    let (from, rss, mut meter) = (now(), rss_kb(), Meter::start(&lab));
    let mut sockets = Vec::new();
    for who in [&lab.web, &lab.phone, &lab.web, &lab.phone] {
        sockets.push(lab.socket(who).await);
    }
    for (scope, _, _) in &epochs {
        assert_eq!(lab.read(&lab.web, scope).await.0, 200);
        assert_eq!(lab.read(&lab.phone, scope).await.0, 200);
    }
    lab.clock.fetch_add(60_000, Ordering::SeqCst);
    meter.step(&lab);
    meter.table(
        "Four pages, 240 reads",
        minutes(from),
        (rss, rss_kb()),
        &mut out,
    );
    assert!(meter.total.get("manage: chunk").is_none_or(|t| t.0 == 0));

    // 6. Refusals: by management, and by the login. The latter rewrite the security state with or
    // without management, so they are listed on their own.
    let (from, rss, mut meter) = (now(), rss_kb(), Meter::start(&lab));
    for _ in 0..200 {
        assert!(lab.read(&lab.admin, &epochs[0].0).await.0 >= 400);
    }
    lab.clock.fetch_add(60_000, Ordering::SeqCst);
    lab.hub().manage_tick();
    meter.step(&lab);
    meter.table(
        "200 refused management requests",
        minutes(from),
        (rss, rss_kb()),
        &mut out,
    );
    assert!(
        meter.total["manage: audit"].0 <= 3,
        "equal refusals are merged"
    );
    assert!(meter
        .total
        .get("security-state.json")
        .is_none_or(|t| t.0 == 0));

    let stranger = Login {
        token: "hubat_unknown".into(),
        ..lab.web.clone()
    };
    let (from, rss, mut meter) = (now(), rss_kb(), Meter::start(&lab));
    for _ in 0..200 {
        assert_eq!(lab.get(&stranger, "/directory/bots").await.0, 401);
    }
    lab.clock.fetch_add(60_000, Ordering::SeqCst);
    meter.step(&lab);
    let name = "200 failed logins of existing code (not caused by management)";
    meter.table(name, minutes(from), (rss, rss_kb()), &mut out);

    println!("{out}");
    if let Ok(path) = std::env::var("BOTARK_MANAGE_LOAD_REPORT") {
        std::fs::write(path, out).unwrap();
    }
}
