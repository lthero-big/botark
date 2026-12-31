//! Operator commands. Only these create a watermark or a permit; the Hub never does.

use super::io;
use super::ops::{valid_op_id, OpRecord};
use super::state::{
    clear_tmp, Anchor, IndexEntry, Loaded, ManageCore, Permit, Table, Watermark, PERMIT_FILE,
    RESTORE_MARKER,
};
use super::types::ManageResult;
use super::ManageConfig;
use crate::crypto::random_hex;
use std::collections::BTreeMap;
use std::fs;

fn text(e: super::ManageError) -> String {
    e.code.as_str().to_string()
}

fn open(cfg: ManageConfig, key: &str, hub_id: &str, exclusive: bool) -> Result<ManageCore, String> {
    ManageCore::open(cfg, key, hub_id, exclusive).ok_or_else(|| {
        if exclusive {
            "Cannot open the management directories. Stop the Hub, and check that the runtime \
             directory exists, is tmpfs, and that no directory contains another."
        } else {
            "Cannot open the management directories. Check that the runtime directory exists, is \
             tmpfs, and that no directory contains another."
        }
        .to_string()
    })
}

/// Drops every grant and copy and starts a new recovery generation. Unfinished operations stay
/// as `result_unknown` with their target locked. `fence` is the counter in `security-state.json`.
///
/// Also the way to set management up for the first time. Safe to repeat after a crash.
pub fn reset(cfg: ManageConfig, key: &str, hub_id: &str, fence: u64) -> Result<usize, String> {
    let core = open(cfg, key, hub_id, true)?;
    reset_core(&core, fence).map_err(text)
}

fn reset_core(core: &ManageCore, fence: u64) -> ManageResult<usize> {
    let _guard = core.state_lock()?;
    let paths = &core.paths;
    // Until the last step the Hub sees the marker and stays locked.
    let marker = paths.anchor.join(RESTORE_MARKER);
    core.io.replace("marker", &marker, b"reset\n")?;
    if paths.permit.is_dir() {
        core.io.remove_all("permit", &paths.permit, [PERMIT_FILE])?;
    }

    let known = |loaded: Loaded<Table>| match loaded {
        Loaded::Value(t, _) => t.version,
        _ => 0,
    };
    let mut version = known(core.read(&paths.grants(), &["grants"])?);
    if let Loaded::Value(a, _) = core.read::<Anchor>(&paths.anchor_file(), &["anchor"])? {
        version = version.max(a.version);
    }
    let index = match core.read::<Watermark>(&paths.watermark(), &["watermark"])? {
        Loaded::Value(wm, _) => {
            version = version.max(wm.grants_version);
            wm.ops
        }
        _ => BTreeMap::new(),
    };

    // Unfinished according to the index or to the disk: either may be the older one.
    let mut keep: BTreeMap<String, OpRecord> = BTreeMap::new();
    let mut files = Vec::new();
    clear_tmp(&core.io, &paths.ops())?;
    for name in io::list(&paths.ops())? {
        files.push(name.clone());
        let id = name.strip_suffix(".json").filter(|id| valid_op_id(id));
        let entry = id.and_then(|id| index.get(id));
        let target = entry.and_then(|e| e.target.clone());
        let read = match id {
            Some(id) => core.read::<OpRecord>(&paths.op(id), &["op", id])?,
            None => Loaded::Unreadable,
        };
        let unfinished = entry.is_some_and(|e| !e.state.ended() && !e.cleaning);
        let id = id.map_or_else(|| random_hex(16), String::from);
        match read {
            Loaded::Value(rec, _) if unfinished || !rec.state.ended() => {
                keep.insert(id.clone(), OpRecord::quarantine(&id, target, Some(rec)));
            }
            Loaded::Value(..) => {}
            // Damaged, but the index knows it had ended: nothing to protect.
            _ if entry.is_some_and(|e| e.state.ended()) => {}
            _ => {
                keep.insert(id.clone(), OpRecord::quarantine(&id, target, None));
            }
        }
    }
    for (id, entry) in &index {
        if !entry.state.ended() && !entry.cleaning && !keep.contains_key(id) {
            let rec = OpRecord::quarantine(id, entry.target.clone(), None);
            keep.insert(id.clone(), rec);
        }
    }

    let generation = random_hex(16);
    let now = core.clock.wall();
    let mut kept_files = Vec::new();
    for (n, (id, rec)) in keep.iter().enumerate() {
        let mut rec = rec.clone();
        rec.seq = n as u64 + 1;
        rec.prev_digest = String::new();
        rec.recovery_generation = generation.clone();
        rec.updated_at_ms = now;
        core.write("op", &paths.op(id), &["op", id], &rec)?;
        kept_files.push(format!("{id}.json"));
    }
    let gone = files.iter().filter(|f| !kept_files.contains(f));
    core.io
        .remove_all("op-remove", &paths.ops(), gone.map(String::as_str))?;

    let copies = io::list(&paths.copies())?;
    core.io.remove_all(
        "copy-remove",
        &paths.copies(),
        copies.iter().map(String::as_str),
    )?;
    core.io
        .remove_all("copy-remove", &paths.manage, ["copies-index.json"])?;

    let table = Table::empty(version + 1, generation.clone(), now, fence);
    let digest = core.write("grants", &paths.grants(), &["grants"], &table)?;
    let anchor = Anchor {
        schema_version: 1,
        version: table.version,
        digest,
        recovery_generation: generation,
    };
    core.write("anchor", &paths.anchor_file(), &["anchor"], &anchor)?;
    core.io
        .remove_all("watermark", &paths.runtime, [super::state::WATERMARK_FILE])?;
    for dir in [&paths.manage, &paths.anchor] {
        core.io.remove_all("marker", dir, [RESTORE_MARKER])?;
    }
    Ok(keep.len())
}

/// The operator vouches that this boot did not follow a restore: builds the watermark from disk
/// and writes the permit for this boot. Refuses anything it cannot explain. `fence` is the counter
/// in `security-state.json`.
pub fn confirm_boot(cfg: ManageConfig, key: &str, hub_id: &str, fence: u64) -> Result<(), String> {
    if !running_as_root() && !cfg.test.allow_self_owned_permit {
        return Err("Run this command as root: the Hub must not be able to do it.".into());
    }
    let boot_id = super::state::current_boot_id(&cfg).ok_or("Cannot read the boot id")?;
    let core = open(cfg, key, hub_id, false)?;
    let _guard = core.state_lock().map_err(text)?;
    let paths = &core.paths;
    const RESET: &str = "Management state is missing or inconsistent. Run a recovery reset.";
    if core.restore_marked() {
        return Err("A restore is not finished. Run a recovery reset first.".into());
    }
    if core.stored_permit().is_some() {
        return Err(
            "This boot is already confirmed. If management is locked, run a recovery reset.".into(),
        );
    }
    let (table, digest) = match core.read::<Table>(&paths.grants(), &["grants"]) {
        Ok(Loaded::Value(t, d)) => (t, d),
        _ => return Err(RESET.into()),
    };
    match core.read::<Anchor>(&paths.anchor_file(), &["anchor"]) {
        Ok(Loaded::Value(a, _))
            if a.recovery_generation == table.recovery_generation
                && (a.digest == digest
                    || (table.version == a.version + 1 && table.prev_digest == a.digest)) => {}
        _ => return Err(RESET.into()),
    }
    if !table.fence_matches(fence) {
        return Err(RESET.into());
    }

    let mut wm = Watermark {
        schema_version: 1,
        id: random_hex(16),
        boot_id: boot_id.clone(),
        grants_version: table.version,
        grants_digest: digest,
        recovery_generation: table.recovery_generation.clone(),
        op_seq: 0,
        ops: BTreeMap::new(),
        locked: None,
    };
    let mut seen = std::collections::HashSet::new();
    clear_tmp(&core.io, &paths.ops()).map_err(text)?;
    for name in io::list(&paths.ops()).map_err(text)? {
        let id = name.strip_suffix(".json").filter(|id| valid_op_id(id));
        let Some(id) = id else {
            return Err(RESET.into());
        };
        let (rec, digest) = match core.read::<OpRecord>(&paths.op(id), &["op", id]) {
            Ok(Loaded::Value(rec, digest)) => (rec, digest),
            _ => return Err(RESET.into()),
        };
        if !seen.insert(rec.seq) {
            return Err(RESET.into());
        }
        wm.op_seq = wm.op_seq.max(rec.seq);
        wm.ops.insert(
            id.to_string(),
            IndexEntry {
                seq: rec.seq,
                digest,
                state: rec.state,
                ever_permitted: rec.ever_permitted,
                target: rec.target,
                cleaning: false,
            },
        );
    }
    // Left from an interrupted confirmation of this same boot. It may know more than the disk.
    match core.read::<Watermark>(&paths.watermark(), &["watermark"]) {
        Ok(Loaded::Missing) => {}
        Ok(Loaded::Value(old, _)) => {
            let same_ops = old.ops.len() == wm.ops.len()
                && old
                    .ops
                    .iter()
                    .all(|(id, e)| wm.ops.get(id).is_some_and(|n| n.digest == e.digest));
            if old.boot_id == boot_id
                && (old.locked.is_some() || old.grants_digest != wm.grants_digest || !same_ops)
            {
                return Err(RESET.into());
            }
        }
        _ => return Err(RESET.into()),
    }

    core.write("watermark", &paths.watermark(), &["watermark"], &wm)
        .map_err(text)?;
    let permit = Permit {
        schema_version: 1,
        hub_id: hub_id.to_string(),
        boot_id,
        watermark_id: wm.id,
        recovery_generation: wm.recovery_generation,
    };
    write_permit(&core, &permit).ok_or_else(|| "Cannot write the permit".to_string())
}

fn running_as_root() -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        return fs::metadata("/proc/self").is_ok_and(|m| m.uid() == 0);
    }
    #[cfg(not(unix))]
    false
}

/// Readable by the Hub user, writable by nobody but the operator.
fn write_permit(core: &ManageCore, permit: &Permit) -> Option<()> {
    let dir = &core.paths.permit;
    if fs::symlink_metadata(dir).is_err() {
        fs::create_dir(dir).ok()?;
    }
    let bytes = serde_json::to_vec(permit).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        // Somebody else's directory, or a link to one, is not made trustworthy by using it.
        let found = fs::symlink_metadata(dir).ok()?;
        if !found.is_dir() || found.uid() != fs::metadata("/proc/self").ok()?.uid() {
            return None;
        }
        let mode = |m| fs::Permissions::from_mode(m);
        fs::set_permissions(dir, mode(0o755)).ok()?;
        core.io
            .replace("permit", &dir.join(PERMIT_FILE), &bytes)
            .ok()?;
        fs::set_permissions(dir.join(PERMIT_FILE), mode(0o644)).ok()?;
    }
    #[cfg(not(unix))]
    let _ = bytes;
    Some(())
}

/// Unlocks a damaged operation whose target nobody can name. Everything is locked until then.
pub fn release_damaged(cfg: ManageConfig, key: &str, hub_id: &str) -> Result<usize, String> {
    let core = open(cfg, key, hub_id, true)?;
    let _guard = core.state_lock().map_err(text)?;
    let paths = &core.paths;
    if core.stored_permit().is_some() || paths.watermark().exists() {
        return Err("Run a recovery reset first, then this, then confirm the boot.".into());
    }
    let mut names = Vec::new();
    for name in io::list(&paths.ops()).map_err(text)? {
        let Some(id) = name.strip_suffix(".json").filter(|id| valid_op_id(id)) else {
            continue;
        };
        let read = core.read::<OpRecord>(&paths.op(id), &["op", id]);
        if matches!(read, Ok(Loaded::Value(rec, _)) if rec.target.is_none()) {
            names.push(name.clone());
        }
    }
    core.io
        .remove_all("op-remove", &paths.ops(), names.iter().map(String::as_str))
        .map_err(text)?;
    Ok(names.len())
}

/// Removes all management state, for going back to a Hub version that does not know it.
pub fn purge(cfg: ManageConfig, key: &str, hub_id: &str) -> Result<(), String> {
    let core = open(cfg, key, hub_id, true)?;
    let _guard = core.state_lock().map_err(text)?;
    let paths = &core.paths;
    let failed = |_| "Cannot remove the management state".to_string();
    if paths.permit.is_dir() {
        core.io
            .remove_all("permit", &paths.permit, [PERMIT_FILE])
            .map_err(text)?;
    }
    for dir in [paths.copies(), paths.ops(), paths.audit()] {
        fs::remove_dir_all(&dir).map_err(failed)?;
    }
    let files = |dir, names: &[&'static str]| {
        core.io
            .remove_all("purge", dir, names.iter().copied())
            .map_err(text)
    };
    files(
        &paths.manage,
        &["grants.json", "copies-index.json", RESTORE_MARKER],
    )?;
    files(&paths.runtime, &[super::state::WATERMARK_FILE])?;
    files(&paths.anchor, &["anchor.json", RESTORE_MARKER])
}
