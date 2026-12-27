import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyApk } from "../../scripts/verify-android-apk.mjs";
import { androidVersionFromPackageJson } from "../../scripts/android-version.mjs";

const pin = "ab".repeat(32);
const defaults = androidVersionFromPackageJson(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const certs = `Signer #1 certificate DN: CN=Release
Signer #1 certificate SHA-256 digest: ${pin}`;
const manifest = `package: name='com.qybaihe.botark' versionCode='${defaults.versionCode}' versionName='${defaults.versionName}'`;
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "botark-apk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "test app.apk");
  writeFileSync(path, "abc");
  return {
    sidecar: path + ".sha256",
    check: (args = [], cert = certs, info = manifest) => verifyApk([path, ...args], (_, argv) => {
      if (argv[0] === "verify") {
        assert.deepEqual(argv, ["verify", "--print-certs", path]);
        return cert;
      }
      assert.deepEqual(argv, ["dump", "badging", path]);
      return info;
    }),
  };
}

test("package defaults, explicit versions, pinned certificate and standard SHA256 file", async t => {
  const { check, sidecar } = fixture(t);
  assert.equal((await check()).sameSignerMatch, null);
  const result = await check(["--version-name", "0.27.1", "--version-code", "27001",
    "--expected-cert-sha256", Array(32).fill("AB").join(":"), "--write-sha256"], certs,
    "package: name='com.qybaihe.botark' versionCode='27001' versionName='0.27.1'");
  assert.ok(result.ok && result.sameSignerMatch);
  assert.equal(result.fileSize, 3);
  assert.equal(result.certSha256, pin);
  assert.equal(result.apkSha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(readFileSync(sidecar, "utf8"), result.apkSha256 + "  test app.apk\n");
});

test("debug flags and debug certificates independently require opt-in", async t => {
  const { check } = fixture(t);
  for (const [cert, info] of [[certs, manifest + "\napplication-debuggable\n"],
    [certs.replace("Release", "Android Debug"), manifest]]) {
    assert.equal((await check([], cert, info)).ok, false);
    assert.ok((await check(["--allow-debug"], cert, info)).ok);
  }
});

test("debug override cannot bypass signer, package or version checks", async t => {
  const { check, sidecar } = fixture(t);
  const args = ["--allow-debug", "--write-sha256"];
  const mismatch = await check([...args, "--expected-cert-sha256", "0".repeat(64)]);
  assert.equal(mismatch.sameSignerMatch, false);
  assert.equal(mismatch.ok, false);
  assert.equal((await check(args, certs, manifest.replace("botark", "other"))).ok, false);
  for (const option of ["--version-name", "--version-code"]) {
    assert.equal((await check([...args, option, "999"])).ok, false);
  }
  assert.equal(existsSync(sidecar), false);
});

test("reject malformed or ambiguous evidence", async t => {
  const { check } = fixture(t);
  await assert.rejects(check(["--expected-cert-sha256", "bad"]), /fingerprint/);
  await assert.rejects(check([], certs + "\n" + certs.replaceAll("#1", "#2")), /ambiguous/);
  await assert.rejects(check([], ""), /signer/);
  await assert.rejects(check([], certs, ""), /package/);
  await assert.rejects(check(["--allow-debu"]), /Unknown option/);
});
