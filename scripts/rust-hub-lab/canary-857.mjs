// Linux, Node >=22. Only a fresh child and random loopback port. No inherited Hub environment.
// node canary-857.mjs /path/to/release/botark-hub /sys/fs/cgroup/<empty delegated scope>
// Quick functional check only: node canary-857.mjs /path/to/botark-hub --smoke
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID, createCipheriv } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  realpathSync,
  mkdirSync,
  statSync,
  watch,
  renameSync,
  rmdirSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const [binary, scope] = process.argv.slice(2);
const bin = realpathSync(binary);
const smoke = scope === "--smoke";
const cg = smoke ? null : realpathSync(scope);
const read = (path) => readFileSync(path, "utf8").trim();
function limits() {
  if (smoke) return;
  assert(cg.startsWith("/sys/fs/cgroup/"));
  for (const [file, value] of Object.entries({
    "memory.high": 192 << 20,
    "memory.max": 256 << 20,
    "memory.swap.max": 0,
    "pids.max": 64,
  })) {
    assert.equal(read(join(cg, file)), String(value));
  }
}
limits();
const root = mkdtempSync(join(tmpdir(), "r857-"));
const dir = join(root, "data");
const master = randomBytes(32);
const env = {
  PATH: "/usr/bin:/bin",
  BOTARK_HUB_MASTER_KEY: master.toString("base64url"),
  BOTARK_HUB_ID: "canary857",
  BOTARK_HUB_BOOTSTRAP_TOKEN: randomUUID(),
  BOTARK_SEED_USERNAME: "canary857",
  BOTARK_SEED_PASSWORD: "Lab!9" + randomUUID(),
};
const options = { cwd: root, env, stdio: "ignore" };
let child, api, auth;
const refreshEveryMs = smoke ? 4000 : 720000;
let tokenIssuedAt,
  nextRefreshAt,
  maxTokenAgeMs = 0;

// Count from request start to conservatively include issuance latency and downtime.
function recordIssue(startedAt) {
  tokenIssuedAt = startedAt;
  nextRefreshAt = tokenIssuedAt + refreshEveryMs;
}
function checkTokenAge() {
  const tokenAgeMs = Math.ceil(performance.now() - tokenIssuedAt);
  maxTokenAgeMs = Math.max(maxTokenAgeMs, tokenAgeMs);
  assert(tokenAgeMs < 900_000, "tokenAgeMs=" + tokenAgeMs);
  return tokenAgeMs;
}
const headers = () => ({
  "X-Hub-Timestamp": String(Date.now()),
  "X-Hub-Nonce": randomUUID(),
});
async function request(
  path,
  body,
  extra = headers(),
  expected = 200,
  method = body ? "POST" : "GET",
) {
  if (auth) checkTokenAge();
  const res = await fetch(api + path, {
    method,
    redirect: "error",
    headers: {
      ...extra,
      "Content-Type": "application/json",
      ...(auth ? { Authorization: "Bearer " + auth.accessToken } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(path.endsWith("/claim") ? 28000 : 10000),
  });
  assert.equal(res.status, expected, path + " HTTP " + res.status);
  return res.json();
}
async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exit = once(child, "exit");
    child.kill("SIGKILL");
    await exit;
  }
}
async function start() {
  const srv = createServer().listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = String(srv.address().port);
  srv.close();
  await once(srv, "close");
  api = "http://127.0.0.1:" + port + "/api/hub/v1";
  const args = [
    bin,
    "serve",
    "--host",
    "127.0.0.1",
    "--port",
    port,
    "--data-dir",
    dir,
  ];
  if (cg) assert.equal(read(join(cg, "cgroup.procs")), "");
  child = cg
    ? spawn(
        "/bin/bash",
        ["-ec", 'echo $$ > "$0/cgroup.procs"; exec "$@"', cg, ...args],
        options,
      )
    : spawn(bin, args.slice(1), options);
  for (let n = 0; n < 600; n++) {
    assert(child.exitCode === null && child.signalCode === null, "Hub exited");
    try {
      await request("/health");
      return;
    } catch {
      await sleep(100);
    }
  }
  throw Error("Hub startup timeout");
}
// Build synthetic cold history offline, using the public v1 file format.
function seed(name, value) {
  const iv = randomBytes(12),
    aes = createCipheriv("aes-256-gcm", master, iv);
  const payload = Buffer.concat([
    iv,
    aes.update(JSON.stringify(value)),
    aes.final(),
    aes.getAuthTag(),
  ]).toString("base64");
  writeFileSync(
    join(dir, name + ".json"),
    JSON.stringify({
      format: "botark-hub-enc-v1",
      cipher: "AES-256-GCM",
      payload,
    }),
    { mode: 0o600 },
  );
}
function sample() {
  limits();
  const proc = "/proc/" + child.pid;
  const io = read(proc + "/io"),
    mem = read(proc + "/status");
  const field = (s, k) =>
    Number(s.match(new RegExp("^" + k + ":\\s+(\\d+)", "m"))[1]);
  return {
    threads: field(mem, "Threads"),
    rssKiB: field(mem, "VmRSS"),
    anonKiB: field(mem, "RssAnon"),
    writeCalls: field(io, "syscw"),
    logicalBytes: field(io, "wchar"),
    diskBytes: field(io, "write_bytes"),
  };
}
async function connect() {
  const { ticket } = await request("/ws/tickets", {}, headers(), 201);
  const ws = new WebSocket(api.replace("http:", "ws:") + "/ws", [
    "botark-hub-v1",
    "botark-ticket." + ticket,
  ]);
  const ready = await Promise.race([
    once(ws, "message"),
    sleep(8000, null, { ref: false }),
  ]);
  assert(ready && JSON.parse(ready[0].data).type === "ws.ready");
  return ws;
}
const node = {
  nodeId: "node857",
  displayName: "Canary",
  platform: "mac",
  status: "online",
  exposedBotKeys: [],
};
const claim = "/nodes/node857/collab-jobs/claim";
const empty = { waitMs: 0, exposedBotKeys: [] };
const p99 = (a) =>
  a.slice().sort((x, y) => x - y)[Math.ceil(a.length * 0.99) - 1];
try {
  mkdirSync(dir, { mode: 0o700 });
  seed("security-state", {
    schemaVersion: 1,
    cursorSecretBase64Url: randomBytes(32).toString("base64url"),
    auditLog: Array.from({ length: 4096 }, (_, i) => ({
      auditId: "audit_" + i,
      atMs: Date.now(),
      action: "node.status_updated",
      outcome: "allow",
      tenantId: "default",
      actorId: "synthetic",
      deviceId: "node857",
      reasonCode: "OK",
    })),
  });
  seed("event-log", {
    schemaVersion: 1,
    latestLogSeq: smoke ? 60 : 6000,
    minRetainedLogSeq: 0,
    conversations: [],
    events: Array.from({ length: smoke ? 60 : 6000 }, (_, i) => ({
      eventId: "evt_" + i,
      tenantId: "default",
      logSeq: i + 1,
      conversationId: "__hub__",
      conversationSeq: 0,
      type: "fixture",
      actorId: "synthetic",
      deviceId: "node857",
      occurredAtMs: Date.now(),
      payload: { synthetic: "x".repeat(360) },
    })),
  });
  await start();
  const loginStarted = performance.now();
  auth = await request("/auth/login", {
    username: env.BOTARK_SEED_USERNAME,
    password: env.BOTARK_SEED_PASSWORD,
    deviceName: "Canary",
    platform: "mac",
  });
  recordIssue(loginStarted);
  await request("/nodes/status", node);
  const replay = headers();
  await request(claim, empty, replay);
  await stop();
  const lab = fileURLToPath(new URL(".", import.meta.url));
  const backup = join(root, "backup");
  execFileSync("/bin/bash", [join(lab, "backup.sh"), dir, backup], options);
  const archive = join(
    backup,
    readdirSync(backup).find((n) => n.endsWith(".tar.gz")),
  );
  execFileSync(
    "/bin/bash",
    [join(lab, "restore.sh"), archive, join(root, "restored")],
    options,
  );
  await start();
  const rejection = await request(claim, empty, replay, 401);
  assert(JSON.stringify(rejection).includes("REPLAY_DETECTED"));
  const bots = Array.from({ length: 9 }, (_, i) => ({
    providerId: "grok",
    botId: "lab-" + i,
    displayName: "Lab " + i,
    executionNodeId: node.nodeId,
    locality: "desktop_local_node",
    visibilityScope: "owner_only",
    connectorState: "ready",
    acceptsDelegation: false,
  }));
  const registered = await request(
    "/directory/bots/batch",
    { bots, atomic: true },
    headers(),
    201,
  );
  const routes = registered.bots.map((b) => b.routeKey);
  assert.equal(routes.length, 9);
  node.directDmBotKeys = routes;
  await request("/nodes/status", node);

  const patch = (route, displayName, status = 200) =>
    request(
      "/directory/bots/" + encodeURIComponent(route),
      { displayName, userEdit: true },
      headers(),
      status,
      "PATCH",
    );
  const lookup = async () =>
    (await request("/directory/bots")).bots.find(
      (b) => b.routeKey === routes[0],
    );
  const before = await lookup();
  // Force the atomic rename to fail even as root, only in our own synthetic directory.
  const log = join(dir, "event-log.json");
  renameSync(log, log + ".saved");
  mkdirSync(log);
  try {
    await patch(routes[0], "Must rollback", 500);
    const after = await lookup();
    assert.equal(after.displayName, before.displayName);
    assert.equal(after.configVersion, before.configVersion);
  } finally {
    rmdirSync(log);
    renameSync(log + ".saved", log);
  }
  assert.equal(
    (await patch(routes[0], "Recovered")).bot.displayName,
    "Recovered",
  );
  console.log(
    JSON.stringify({
      rollback: true,
      backupRestore: true,
      crashReplayRejected: true,
    }),
  );

  const sizes = () =>
    Object.fromEntries(
      readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => [name, statSync(join(dir, name)).size]),
    );
  const writes = {};
  const watcher = watch(dir, (type, name) => {
    if (type === "rename" && name?.endsWith(".json")) {
      const row = (writes[name] ??= { renames: 0, bytes: 0 });
      row.renames++;
      row.bytes += statSync(join(dir, name)).size;
    }
  });
  watcher.unref();
  // Active time excludes controlled downtime. Budgets include startup headroom
  // for two measured phases, and up to one real DM transaction every 5 min.
  const duration = smoke ? 12000 : 3600000;
  const times = [];
  let claims = 0,
    bursts = 0,
    reads = 0,
    jobs = 0,
    refreshes = 0;
  const budget = {
    p99Ms: 250,
    anonKiB: 128 * 1024,
    growthKiB: 16 * 1024,
    threads: 32,
    peak: 192 << 20,
    // Smoke now rotates up to three times. Each extra rotation adds five writes.
    businessWrites: smoke ? 50 : 200,
    businessBytes: (smoke ? 32 : 640) * 2 ** 20,
  };
  function checkCgroup() {
    if (!cg) return null;
    limits();
    const events = Object.fromEntries(
      read(join(cg, "memory.events"))
        .split("\n")
        .map((line) => line.split(" ")),
    );
    const peak = Number(read(join(cg, "memory.peak")));
    assert(peak < budget.peak, "memory.peak=" + peak);
    for (const k of ["high", "max", "oom", "oom_kill"])
      assert.equal(Number(events[k]), 0, "memory.events." + k);
    assert(
      read(join(cg, "cgroup.procs")).split("\n").includes(String(child.pid)),
    );
    return { peak, events };
  }
  function checkWrites() {
    let count = 0,
      bytes = 0;
    for (const [name, row] of Object.entries(writes)) {
      if (name === "replay-state.json") continue;
      count += row.renames;
      bytes += row.bytes;
    }
    assert(count <= budget.businessWrites, "business writes=" + count);
    assert(bytes <= budget.businessBytes, "business bytes=" + bytes);
    return { count, bytes };
  }
  function replayStamp() {
    const s = statSync(join(dir, "replay-state.json"), { bigint: true });
    return `${s.ino}:${s.mtimeNs}`;
  }
  async function work() {
    const route = routes[jobs % routes.length];
    const label = "Canary " + jobs;
    assert.equal((await patch(route, label)).bot.displayName, label);
    const dm = await request(
      "/conversations/direct",
      { targetRouteKey: route },
      headers(),
      jobs < routes.length ? 201 : 200,
    );
    const cid = dm.conversation.conversationId;
    let settled = false;
    const stamp = replayStamp();
    const pending = request(claim, {
      directDmBotKeys: [route],
      waitMs: 20000,
    }).finally(() => {
      settled = true;
    });
    // Wait for the replay commit before posting the job, and require early delivery.
    pending.catch(() => {});
    for (let i = 0; i < 200 && replayStamp() === stamp; i++) await sleep(10);
    assert.notEqual(replayStamp(), stamp);
    await sleep(150);
    assert(!settled, "claim returned before enqueue");
    const start = performance.now();
    const msg = await request(
      "/conversations/" + cid + "/messages",
      { text: "Synthetic " + jobs },
      headers(),
      201,
    );
    const { leases } = await pending;
    const wakeMs = performance.now() - start;
    assert(wakeMs < 5000, "claim wake latency=" + wakeMs);
    assert.equal(leases.length, 1);
    const lease = leases[0];
    assert.equal(lease.jobId, msg.relayJobs[0].jobId);
    assert.equal(lease.conversationId, cid);
    assert.equal(lease.jobPurpose, "direct_dm");
    await request("/nodes/node857/collab-jobs/" + lease.leaseId + "/complete", {
      outcome: "completed",
      providerSessionId: "canary-" + cid,
      replyText: "Synthetic reply",
      acceptedAtMs: Date.now(),
    });
    jobs++;
    console.log(JSON.stringify({ jobs, wakeMs }));
  }
  const paths = [
    "/nodes/status",
    "/auth/devices",
    "/directory/bots",
    "/conversations/previews",
  ];
  async function phase(index, ms) {
    let ws = await connect();
    const baseline = sample(),
      start = performance.now(),
      end = start + ms;
    let heartbeat = 0,
      nextJob = 0,
      nextSample = 0;
    let rotating = false,
      reading = false;
    const anon = [];
    const beginReads = reads;
    console.log(
      JSON.stringify({
        index,
        smoke,
        budget,
        sizes: sizes(),
        baseline,
        cgroup: checkCgroup(),
      }),
    );
    await Promise.all([
      (async () => {
        while (performance.now() < end) {
          const t = performance.now();
          await request("/health");
          times.push(performance.now() - t);
          const m = sample();
          assert(m.threads <= budget.threads, "Threads=" + m.threads);
          assert(m.anonKiB <= budget.anonKiB, "RssAnon=" + m.anonKiB);
          if (t - start >= (smoke ? 0 : 180000)) anon.push(m.anonKiB);
          if (t >= nextSample) {
            console.log(
              JSON.stringify({
                index,
                elapsed: t - start,
                ...m,
                cgroup: checkCgroup(),
                writes,
                business: checkWrites(),
                healthP99Ms: p99(times),
                claims,
                reads,
                bursts,
              }),
            );
            nextSample = t + (smoke ? 2000 : 10000);
          }
          await sleep(
            Math.max(0, (smoke ? 250 : 1000) - (performance.now() - t)),
          );
        }
      })(),
      (async () => {
        while (performance.now() < end) {
          const now = performance.now();
          if (rotating) {
            await sleep(20);
            continue;
          }
          reading = true;
          assert.equal(ws.readyState, WebSocket.OPEN);
          if (now >= heartbeat) {
            ws.send(JSON.stringify({ type: "ping" }));
            await request("/nodes/status", node);
            await Promise.all(
              Array.from({ length: 13 }, (_, i) =>
                request(paths[i % paths.length]),
              ),
            );
            bursts++;
            reads += 13;
            heartbeat = now + (smoke ? 3000 : 30000);
          }
          await request(paths[reads % paths.length]);
          reads++;
          reading = false;
          await sleep(Math.max(0, 200 - (performance.now() - now)));
        }
      })(),
      (async () => {
        while (performance.now() < end) {
          const now = performance.now();
          if (now >= nextRefreshAt) {
            rotating = true;
            while (reading) await sleep(20);
            const old = ws;
            const startedAt = performance.now();
            auth = await request("/auth/refresh", {
              deviceId: auth.device.deviceId,
              refreshToken: auth.refreshToken,
            });
            const tokenAgeMs = checkTokenAge();
            recordIssue(startedAt);
            console.log(
              JSON.stringify({ index, tokenAgeMs, refresh: refreshes + 1 }),
            );
            ws = await connect();
            old.close();
            rotating = false;
            refreshes++;
          }
          if (now >= nextJob) {
            await work();
            nextJob = now + 300000;
          } else {
            const waitMs = Math.min(
              smoke ? 1000 : 20000,
              Math.max(
                0,
                Math.floor(Math.min(end, nextRefreshAt) - performance.now()),
              ),
            );
            const data = await request(claim, { ...empty, waitMs });
            assert.deepEqual(data.leases, []);
            claims++;
          }
        }
      })(),
    ]);
    ws.close();
    const window = smoke ? 3 : 60;
    assert(anon.length >= 2 * window, "insufficient memory samples");
    const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    const growthKiB = mean(anon.slice(-window)) - mean(anon.slice(0, window));
    const final = sample();
    console.log(
      JSON.stringify({
        index,
        growthKiB,
        final,
        cgroup: checkCgroup(),
        business: checkWrites(),
        writeCalls: final.writeCalls - baseline.writeCalls,
        diskBytes: final.diskBytes - baseline.diskBytes,
      }),
    );
    assert(growthKiB <= budget.growthKiB, "RssAnon trend=" + growthKiB);
    assert(
      reads - beginReads >= (ms / 60000) * 250,
      "insufficient GET density",
    );
  }
  await phase(1, (duration * 2) / 3);
  const late = headers();
  await request(claim, empty, late);
  await stop();
  await start();
  const blocked = await request(claim, empty, late, 401);
  assert.equal(blocked.code, "REPLAY_DETECTED");
  await request("/nodes/status", node);
  const beforePhase2 = refreshes;
  await phase(2, duration / 3);
  checkTokenAge();
  watcher.close();
  assert(refreshes > beforePhase2, "missing second-phase refresh");
  assert(jobs >= (smoke ? 2 : 10) && refreshes >= (smoke ? 1 : 4));
  assert(bursts >= 2 && claims >= 2);
  assert(
    writes["event-log.json"]?.renames >= jobs &&
      writes["replay-state.json"]?.renames >= claims,
  );
  const healthP99Ms = p99(times);
  assert(healthP99Ms <= budget.p99Ms, "healthP99Ms=" + healthP99Ms);
  console.log(
    JSON.stringify({
      smoke,
      activeMs: duration,
      lateReplayRejected: true,
      healthP99Ms,
      healthSamples: times.length,
      reads,
      bursts,
      claims,
      jobs,
      refreshes,
      maxTokenAgeMs,
      writes,
      business: checkWrites(),
      cgroup: checkCgroup(),
    }),
  );
} finally {
  await stop();
  rmSync(root, { recursive: true, force: true });
}
