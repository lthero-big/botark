#!/usr/bin/env node
/**
 * Strict macOS ARM64/x64 DMG verification & isolated launch smoke gate for BotArk.
 *
 * Verifies:
 * 1. DMG file exists, non-empty, prints size & SHA256 (`shasum -a 256` cross-checked with Node crypto).
 * 2. Mounts DMG read-only (`hdiutil attach -nobrowse -readonly`).
 * 3. Outputs `codesign -dv --verbose=4 "<mount>/BotArk.app"` and asserts `Identifier=<bundleId>`.
 * 4. Runs `codesign --verify --deep --strict --verbose=2 "<mount>/BotArk.app"` (must exit 0).
 * 5. Validates required nested components (`Electron Framework.framework`, `Squirrel.framework`,
 *    `Mantle.framework`, `ReactiveObjC.framework`, all `BotArk Helper*.app`, `Contents/Resources/app.asar`,
 *    `Contents/Resources/app-update.yml` pointing to `lthero-big/botark` with zero `qybaihe`, and optional
 *    `update-policy.json` isolated-trial guard).
 * 6. Copies `BotArk.app` via `ditto` into an isolated temp directory, re-verifies signature, launches
 *    with an isolated `--user-data-dir`, confirms main process stays alive without SIGKILL /
 *    `Code Signature Invalid` crash and initializes isolated userData, then terminates cleanly and
 *    detaches the DMG.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REQUIRED_FRAMEWORKS = [
  'Electron Framework.framework',
  'Squirrel.framework',
  'Mantle.framework',
  'ReactiveObjC.framework'
]

const REQUIRED_HELPER_APPS = [
  'BotArk Helper.app',
  'BotArk Helper (GPU).app',
  'BotArk Helper (Plugin).app',
  'BotArk Helper (Renderer).app'
]

export function parseVerifyArgs(argv) {
  const opts = {
    dmgPath: null,
    sha256Out: null,
    expectedBundleId: 'com.qybaihe.botark',
    expectedUpdateOwner: 'lthero-big',
    expectIsolatedTrial: false,
    launchMs: 5000,
    skipLaunch: false
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dmg' && argv[i + 1]) {
      opts.dmgPath = argv[++i]
    } else if (arg === '--sha256-out' && argv[i + 1]) {
      opts.sha256Out = argv[++i]
    } else if (arg === '--expected-bundle-id' && argv[i + 1]) {
      opts.expectedBundleId = argv[++i]
    } else if (arg === '--expected-update-owner' && argv[i + 1]) {
      opts.expectedUpdateOwner = argv[++i]
    } else if (arg === '--expect-isolated-trial') {
      opts.expectIsolatedTrial = true
    } else if (arg === '--launch-ms' && argv[i + 1]) {
      const parsed = Number(argv[++i])
      if (Number.isFinite(parsed) && parsed >= 500) opts.launchMs = parsed
    } else if (arg === '--skip-launch') {
      opts.skipLaunch = true
    } else if (!arg.startsWith('--') && !opts.dmgPath) {
      opts.dmgPath = arg
    }
  }
  return opts
}

export function validateCodesignDetails(output, expectedBundleId = 'com.qybaihe.botark') {
  const idMatch = /^Identifier=(.+)$/m.exec(output)
  const identifier = idMatch ? idMatch[1].trim() : null
  if (!identifier) {
    throw new Error('codesign -dv output did not contain an Identifier= line')
  }
  if (identifier !== expectedBundleId) {
    throw new Error(`Expected codesign Identifier=${expectedBundleId}, got Identifier=${identifier}`)
  }
  if (/^Info\.plist=not bound$/m.test(output)) {
    throw new Error('codesign -dv reports Info.plist=not bound (signature does not bind Info.plist)')
  }
  if (/^Sealed Resources=none$/m.test(output)) {
    throw new Error('codesign -dv reports Sealed Resources=none (resources are not sealed)')
  }
  return { identifier }
}

export function validateBundleContents(appPath, options = {}) {
  const expectedUpdateOwner = options.expectedUpdateOwner ?? 'lthero-big'
  const expectIsolatedTrial = Boolean(options.expectIsolatedTrial)

  const asarPath = join(appPath, 'Contents', 'Resources', 'app.asar')
  if (!existsSync(asarPath) || statSync(asarPath).size === 0) {
    throw new Error(`Missing or empty Contents/Resources/app.asar at ${asarPath}`)
  }

  const updateYamlPath = join(appPath, 'Contents', 'Resources', 'app-update.yml')
  if (!existsSync(updateYamlPath)) {
    throw new Error(`Missing Contents/Resources/app-update.yml at ${updateYamlPath}`)
  }
  const updateYaml = readFileSync(updateYamlPath, 'utf8')
  if (/\bqybaihe\b/i.test(updateYaml)) {
    throw new Error(`app-update.yml must not reference upstream 'qybaihe':\n${updateYaml}`)
  }
  const ownerRe = new RegExp(`^owner:\\s*['"]?${expectedUpdateOwner}['"]?\\s*$`, 'm')
  if (!ownerRe.test(updateYaml)) {
    throw new Error(`app-update.yml must declare owner '${expectedUpdateOwner}':\n${updateYaml}`)
  }

  let updatePolicy = null
  const policyPath = join(appPath, 'Contents', 'Resources', 'update-policy.json')
  if (expectIsolatedTrial) {
    if (!existsSync(policyPath)) {
      throw new Error(`Missing isolated-trial update-policy.json at ${policyPath}`)
    }
    updatePolicy = JSON.parse(readFileSync(policyPath, 'utf8'))
    if (updatePolicy.autoUpdateEnabled !== false) {
      throw new Error(`Expected update-policy.json autoUpdateEnabled === false, got ${JSON.stringify(updatePolicy)}`)
    }
    if (updatePolicy.githubOwner !== expectedUpdateOwner) {
      throw new Error(`Expected update-policy.json githubOwner === '${expectedUpdateOwner}', got ${JSON.stringify(updatePolicy)}`)
    }
  } else if (existsSync(policyPath)) {
    updatePolicy = JSON.parse(readFileSync(policyPath, 'utf8'))
  }

  const frameworksDir = join(appPath, 'Contents', 'Frameworks')
  const checkedNested = []
  for (const fw of REQUIRED_FRAMEWORKS) {
    const fwPath = join(frameworksDir, fw)
    if (!existsSync(fwPath)) {
      throw new Error(`Missing required framework: ${fwPath}`)
    }
    checkedNested.push(fwPath)
  }
  for (const helper of REQUIRED_HELPER_APPS) {
    const helperPath = join(frameworksDir, helper)
    if (!existsSync(helperPath)) {
      throw new Error(`Missing required Helper app: ${helperPath}`)
    }
    checkedNested.push(helperPath)
  }

  return {
    asarBytes: statSync(asarPath).size,
    updateYaml,
    updatePolicy,
    checkedNested
  }
}

function computeFileSha256(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

function runCommand(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options
  })
  return {
    status: typeof res.status === 'number' ? res.status : 1,
    stdout: res.stdout ? String(res.stdout) : '',
    stderr: res.stderr ? String(res.stderr) : res.error ? String(res.error.message || res.error) : ''
  }
}

async function runIsolatedLaunchSmoke(mountedAppPath, launchMs) {
  const tmpRunRoot = mkdtempSync(join(tmpdir(), 'botark-dmg-smoke-'))
  const copiedAppPath = join(tmpRunRoot, 'BotArk.app')
  const isolatedUserData = join(tmpRunRoot, 'user-data')
  let child = null

  try {
    const copyRes = runCommand('/usr/bin/ditto', [mountedAppPath, copiedAppPath])
    if (copyRes.status !== 0) {
      throw new Error(`ditto failed copying BotArk.app: ${copyRes.stderr || copyRes.stdout}`)
    }

    const copiedVerify = runCommand('/usr/bin/codesign', [
      '--verify',
      '--deep',
      '--strict',
      '--verbose=2',
      copiedAppPath
    ])
    if (copiedVerify.status !== 0) {
      throw new Error(
        `Copied BotArk.app failed codesign --verify --deep --strict:\n${copiedVerify.stderr || copiedVerify.stdout}`
      )
    }

    const executable = join(copiedAppPath, 'Contents', 'MacOS', 'BotArk')
    if (!existsSync(executable)) {
      throw new Error(`Missing executable inside copied app: ${executable}`)
    }

    let stdout = ''
    let stderr = ''
    let earlyExit = null
    let spawnError = null

    child = spawn(executable, [`--user-data-dir=${isolatedUserData}`], {
      env: {
        ...process.env,
        ELECTRON_ENABLE_LOGGING: '1',
        BOTARK_AUTO_UPDATE_ENABLED: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 32_768) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 32_768) stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      spawnError = err
    })
    child.on('exit', (code, signal) => {
      earlyExit = { code, signal }
    })

    const startedAt = Date.now()
    while (Date.now() - startedAt < launchMs) {
      if (spawnError || earlyExit) break
      await new Promise((r) => setTimeout(r, 200))
    }

    if (spawnError) {
      throw new Error(`Failed to spawn BotArk binary: ${spawnError.message}`)
    }
    if (earlyExit) {
      throw new Error(
        `BotArk exited prematurely during ${launchMs}ms launch smoke (code=${earlyExit.code}, signal=${earlyExit.signal}).\nstderr:\n${stderr}\nstdout:\n${stdout}`
      )
    }
    if (/Code Signature Invalid|EXC_CRASH/i.test(stderr)) {
      throw new Error(`Detected code signature crash marker in stderr:\n${stderr}`)
    }

    const userDataEntries = existsSync(isolatedUserData) ? readdirSync(isolatedUserData) : []
    if (userDataEntries.length === 0) {
      throw new Error(`Isolated --user-data-dir was not initialized by BotArk: ${isolatedUserData}`)
    }

    // Terminate cleanly.
    const exitedCleanly = new Promise((resolveExit) => {
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        resolveExit(true)
        return
      }
      child.once('exit', () => resolveExit(true))
      child.kill('SIGTERM')
      setTimeout(() => {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }
        resolveExit(true)
      }, 5000).unref()
    })
    await exitedCleanly

    return {
      pid: child.pid,
      survivedMs: Date.now() - startedAt,
      userDataEntriesCount: userDataEntries.length
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }
    rmSync(tmpRunRoot, { recursive: true, force: true })
  }
}

function findDefaultArm64Dmg() {
  const releaseDir = resolve('release')
  if (!existsSync(releaseDir)) return null
  const match = readdirSync(releaseDir)
    .filter((f) => f.endsWith('-arm64.dmg'))
    .sort()[0]
  return match ? join(releaseDir, match) : null
}

export async function verifyMacDmg(options) {
  if (process.platform !== 'darwin') {
    throw new Error(`verify-mac-dmg.mjs must run on macOS (current: ${process.platform})`)
  }
  const dmgPath = resolve(options.dmgPath || findDefaultArm64Dmg() || '')
  if (!dmgPath || !existsSync(dmgPath)) {
    throw new Error(`DMG not found: ${dmgPath || '(no *-arm64.dmg in release/)'}`)
  }

  const stat = statSync(dmgPath)
  if (stat.size <= 0) {
    throw new Error(`DMG is empty (0 bytes): ${dmgPath}`)
  }

  const sha256Node = computeFileSha256(dmgPath)
  const shasumRes = runCommand('/usr/bin/shasum', ['-a', '256', dmgPath])
  if (shasumRes.status !== 0) {
    throw new Error(`shasum -a 256 failed: ${shasumRes.stderr}`)
  }
  const sha256Cli = shasumRes.stdout.trim().split(/\s+/)[0]
  if (sha256Cli !== sha256Node) {
    throw new Error(`SHA256 mismatch between shasum (${sha256Cli}) and Node crypto (${sha256Node})`)
  }
  const sizeMiB = (stat.size / (1024 * 1024)).toFixed(2)
  console.log(`[verify-mac-dmg] DMG: ${basename(dmgPath)} (${stat.size} bytes / ${sizeMiB} MiB)`)
  console.log(`[verify-mac-dmg] SHA256: ${sha256Cli}`)

  if (options.sha256Out) {
    const outPath = resolve(options.sha256Out)
    writeFileSync(outPath, `${sha256Cli}  ${basename(dmgPath)}\n`, 'utf8')
  }

  const mountPoint = mkdtempSync(join(tmpdir(), 'botark-dmg-mnt-'))
  let attached = false
  try {
    const attachRes = runCommand('/usr/bin/hdiutil', [
      'attach',
      '-nobrowse',
      '-readonly',
      '-mountpoint',
      mountPoint,
      dmgPath
    ])
    if (attachRes.status !== 0) {
      throw new Error(`hdiutil attach failed:\n${attachRes.stderr || attachRes.stdout}`)
    }
    attached = true
    console.log(`[verify-mac-dmg] Mounted DMG at ${mountPoint}`)

    const appPath = join(mountPoint, 'BotArk.app')
    if (!existsSync(appPath)) {
      throw new Error(`Mounted DMG does not contain BotArk.app at ${appPath}`)
    }

    // 1. codesign -dv --verbose=4
    const dvRes = runCommand('/usr/bin/codesign', ['-dv', '--verbose=4', appPath])
    const dvText = `${dvRes.stdout}\n${dvRes.stderr}`.trim()
    console.log('=== codesign -dv --verbose=4 ===')
    console.log(dvText)
    if (dvRes.status !== 0) {
      throw new Error(`codesign -dv exited with ${dvRes.status}`)
    }
    const { identifier } = validateCodesignDetails(dvText, options.expectedBundleId)

    // 2. codesign --verify --deep --strict --verbose=2
    const verifyRes = runCommand('/usr/bin/codesign', [
      '--verify',
      '--deep',
      '--strict',
      '--verbose=2',
      appPath
    ])
    const verifyText = `${verifyRes.stdout}\n${verifyRes.stderr}`.trim()
    console.log('=== codesign --verify --deep --strict --verbose=2 ===')
    console.log(verifyText)
    if (verifyRes.status !== 0) {
      throw new Error(`codesign --verify --deep --strict failed (exit ${verifyRes.status}):\n${verifyText}`)
    }

    // 3. Nested component, app.asar, app-update.yml, update-policy.json validation
    const contents = validateBundleContents(appPath, {
      expectedUpdateOwner: options.expectedUpdateOwner,
      expectIsolatedTrial: options.expectIsolatedTrial
    })
    for (const nested of contents.checkedNested) {
      const nestedVerify = runCommand('/usr/bin/codesign', ['--verify', '--strict', nested])
      if (nestedVerify.status !== 0) {
        throw new Error(
          `Nested component failed codesign --verify --strict (${nested}):\n${nestedVerify.stderr || nestedVerify.stdout}`
        )
      }
    }
    console.log(
      `[verify-mac-dmg] Nested components verified (${contents.checkedNested.length} frameworks/helpers, app.asar=${contents.asarBytes} bytes)`
    )
    console.log('=== app-update.yml ===')
    console.log(contents.updateYaml.trim())
    if (contents.updatePolicy) {
      console.log('=== update-policy.json ===')
      console.log(JSON.stringify(contents.updatePolicy))
    }

    // 4. Isolated launch smoke test
    let smoke = null
    if (!options.skipLaunch) {
      smoke = await runIsolatedLaunchSmoke(appPath, options.launchMs)
      console.log(
        `[verify-mac-dmg] Isolated launch smoke PASSED (pid=${smoke.pid}, survived=${smoke.survivedMs}ms, userDataEntries=${smoke.userDataEntriesCount})`
      )
    } else {
      console.log('[verify-mac-dmg] Launch smoke skipped (--skip-launch)')
    }

    return {
      dmgPath,
      sizeBytes: stat.size,
      sha256: sha256Cli,
      identifier,
      nestedCount: contents.checkedNested.length,
      smoke
    }
  } finally {
    if (attached) {
      const detachRes = runCommand('/usr/bin/hdiutil', ['detach', mountPoint])
      if (detachRes.status !== 0) {
        runCommand('/usr/bin/hdiutil', ['detach', mountPoint, '-force'])
      }
      console.log(`[verify-mac-dmg] Detached DMG from ${mountPoint}`)
    }
    rmSync(mountPoint, { recursive: true, force: true })
  }
}

const isMain =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])

if (isMain) {
  const opts = parseVerifyArgs(process.argv.slice(2))
  verifyMacDmg(opts).catch((err) => {
    console.error(`[verify-mac-dmg] FAILED: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
