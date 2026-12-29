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
const headers = () => ({
  "X-Hub-Timestamp": String(Date.now()),
  "X-Hub-Nonce": randomUUID(),
});
async function request(path, body, extra = headers(), expected = 200) {
  const res = await fetch(api + path, {
    method: body ? "POST" : "GET",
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
  auth = await request("/auth/login", {
    username: env.BOTARK_SEED_USERNAME,
    password: env.BOTARK_SEED_PASSWORD,
    deviceName: "Canary",
    platform: "mac",
  });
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
  let ws = await connect();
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
  const startMs = Date.now(),
    end = startMs + (smoke ? 6500 : 3600000);
  const times = [],
    baseline = sample();
  let heartbeat = 0,
    directory = 0,
    nextSample = 0,
    claims = 0,
    refresh = startMs + (smoke ? 1000 : 720000);
  console.log(
    JSON.stringify({
      smoke,
      sizes: sizes(),
      backupRestore: true,
      crashReplayRejected: true,
      baseline,
    }),
  );
  await Promise.all([
    (async () => {
      while (Date.now() < end) {
        const before = performance.now();
        await request("/health");
        times.push(performance.now() - before);
        if (Date.now() >= nextSample) {
          console.log(
            JSON.stringify({
              elapsed: Date.now() - startMs,
              ...sample(),
              writes,
              healthP99Ms: p99(times),
              claims,
            }),
          );
          nextSample = Date.now() + (smoke ? 2000 : 10000);
        }
        await sleep(Math.max(0, 1000 - (performance.now() - before)));
      }
    })(),
    (async () => {
      while (Date.now() < end) {
        const now = Date.now();
        assert.equal(ws.readyState, WebSocket.OPEN);
        if (now >= heartbeat) {
          ws.send(JSON.stringify({ type: "ping" }));
          await request("/nodes/status", node);
          await Promise.all(
            [
              "/nodes/status",
              "/auth/devices",
              "/directory/bots",
              "/conversations/previews",
            ].map((p) => request(p)),
          );
          heartbeat = now + (smoke ? 3000 : 30000);
        }
        if (now >= directory) {
          const bots = Array.from({ length: 9 }, (_, i) => ({
            providerId: "grok",
            botId: "lab-" + i,
            displayName: "Lab " + i + " " + now,
            executionNodeId: node.nodeId,
            locality: "desktop_local_node",
            visibilityScope: "owner_only",
            connectorState: "ready",
            acceptsDelegation: false,
          }));
          await request(
            "/directory/bots/batch",
            { bots, atomic: true },
            headers(),
            201,
          );
          directory = now + 120000;
        }
        await sleep(500);
      }
    })(),
    (async () => {
      while (Date.now() < end) {
        if (Date.now() >= refresh) {
          auth = await request("/auth/refresh", {
            deviceId: auth.device.deviceId,
            refreshToken: auth.refreshToken,
          });
          const old = ws;
          ws = await connect();
          old.close();
          refresh = Date.now() + 720000;
        }
        const data = await request(claim, {
          ...empty,
          waitMs: Math.min(smoke ? 2000 : 20000, Math.max(0, end - Date.now())),
        });
        assert.deepEqual(data.leases, []);
        claims++;
      }
    })(),
  ]);
  ws.close();
  watcher.close();
  const final = sample();
  console.log(
    JSON.stringify({
      smoke,
      elapsed: Date.now() - startMs,
      claims,
      healthSamples: times.length,
      healthP99Ms: p99(times),
      final,
      writes,
      writeCalls: final.writeCalls - baseline.writeCalls,
      diskBytes: final.diskBytes - baseline.diskBytes,
    }),
  );
} finally {
  await stop();
  rmSync(root, { recursive: true, force: true });
}
