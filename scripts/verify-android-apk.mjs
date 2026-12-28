#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { androidVersionFromPackageJson } from "./android-version.mjs";

function run(tool, args) {
  try {
    return execFileSync(tool, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    throw new Error(`${tool} failed. Check SDK tools and APK validity`);
  }
}

function single(text, pattern, field) {
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 1) throw new Error(`Missing or ambiguous ${field}`);
  return matches[0][1].trim();
}

function fingerprint(value) {
  if (!/^(?:[\da-f]{64}|(?:[\da-f]{2}:){31}[\da-f]{2})$/i.test(value)) {
    throw new Error("Invalid SHA-256 fingerprint");
  }
  return value.replaceAll(":", "").toLowerCase();
}

export async function verifyApk(args, execute = run) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    "version-name": { type: "string" },
    "version-code": { type: "string" },
    "expected-cert-sha256": { type: "string" },
    "allow-debug": { type: "boolean" },
    "write-sha256": { type: "boolean" },
  } });
  if (positionals.length !== 1) throw new Error("Expected one APK path");
  const path = resolve(positionals[0]);
  if (/[\r\n\\]/.test(basename(path))) throw new Error("Unsafe checksum filename");
  const defaults = androidVersionFromPackageJson(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const expected = values["expected-cert-sha256"];
  const pin = expected === undefined ? null : fingerprint(expected);
  const before = await stat(path);
  if (!before.isFile() || !before.size || before.size > 512 * 1024 * 1024) throw new Error("Invalid APK size");

  const certs = execute(process.env.APKSIGNER || "apksigner", ["verify", "--print-certs", path]);
  const certSubject = single(certs, /^Signer #\d+ certificate DN: (.+)$/gm, "signer DN");
  if (!certSubject) throw new Error("Empty signer DN");
  const certSha256 = fingerprint(single(certs, /^Signer #\d+ certificate SHA-256 digest: (.+)$/gm, "signer digest"));
  const manifest = execute(process.env.AAPT || "aapt", ["dump", "badging", path]);
  const pkg = single(manifest, /^package: (.+)$/gm, "package");
  const packageName = single(pkg, /(?:^| )name='([^']+)'/g, "package name");
  const versionName = single(pkg, /(?:^| )versionName='([^']+)'/g, "version name");
  const versionCode = Number(single(pkg, /(?:^| )versionCode='(\d+)'/g, "version code"));
  const debuggable = /^application-debuggable\b/m.test(manifest);
  const debugSigner = /Android\s*Debug/i.test(certSubject);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const apkSha256 = hash.digest("hex");
  const after = await stat(path);
  if (["dev", "ino", "size", "ctimeMs"].some(key => before[key] !== after[key])) {
    throw new Error("APK changed during verification");
  }

  const sameSignerMatch = pin === null ? null : pin === certSha256;
  const errors = [];
  if (packageName !== "com.qybaihe.botark") errors.push("Wrong applicationId");
  if (versionName !== (values["version-name"] ?? defaults.versionName)) errors.push("Unexpected versionName");
  if (String(versionCode) !== (values["version-code"] ?? String(defaults.versionCode))) errors.push("Unexpected versionCode");
  if (sameSignerMatch === false) errors.push("Signing certificate mismatch");
  if ((debuggable || debugSigner) && !values["allow-debug"]) errors.push("Debug APK rejected");
  const ok = errors.length === 0;
  if (ok && values["write-sha256"]) {
    await writeFile(path + ".sha256", `${apkSha256}  ${basename(path)}\n`, { flag: "wx" });
  }
  return { ok, errors, packageName, versionName, versionCode, debuggable, debugSigner, certSubject,
    certSha256, fileSize: before.size, apkSha256, sameSignerMatch };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const report = await verifyApk(process.argv.slice(2));
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ ok: false, errors: [error.message] }));
    process.exitCode = 1;
  }
}
