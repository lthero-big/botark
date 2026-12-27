#!/usr/bin/env node
/**
 * Read-only cross-platform version alignment verifier for BotArk (RHEA-713 PR-A).
 *
 * Uses root `package.json` `"version"` as the single baseline and checks:
 *   1. `package-lock.json` (top-level `version` and `packages[""].version`)
 *   2. Android derivation via `scripts/android-version.mjs` and non-hardcoded
 *      `android/BotArk/app/build.gradle.kts`
 *   3. `rust/botark-hub/Cargo.toml` (`[package].version`) and
 *      `rust/botark-hub/Cargo.lock` (`[[package]] name = "botark-hub"`)
 *   4. `rust/botark-hub/src/hub_state.rs` (`DEFAULT_HUB_VERSION`, literal or
 *      `env!("CARGO_PKG_VERSION")`)
 *   5. `ios/BotArk/project.yml` and `ios/BotArk/BotArk.xcodeproj/project.pbxproj`
 *      (all `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION` entries aligned)
 *   6. `ios/BotArk/Sources/Models/HubProtocolModels.swift` (`clientVersion`,
 *      literal or `Bundle.main` dynamic lookup with optional aligned fallback)
 *   7. `src/renderer/src/services/hubClient.ts` (`WEB_HUB_CLIENT_VERSION`,
 *      literal or `__BOTARK_APP_VERSION__` dynamic expression)
 *   8. `src/renderer/src/components/hub-client/ServerConnectionPanel.tsx`
 *      (`/api/hub/v1/health?clientVersion=...`, literal or dynamic constant)
 *   9. `src/renderer/src/services/desktopHubVaultBridge.test.ts` (when an
 *      explicit `expect(pkg.version).toBe('<ver>')` gate assertion is present)
 *  10. Optional `--check-web-dist`: `dist/web/build-info.json` (`appVersion`)
 *
 * Explicit Exemptions (MUST NOT be flagged as drift):
 *   - `rust/botark-hub/src/hub_state.rs` `DEFAULT_MIN_CLIENT_VERSION`:
 *     backward-compatibility floor (intentionally stays at `0.27.0` during
 *     `0.27.1` isolated trial so existing `0.27.0` clients are not blocked).
 *   - `src/main/hubPrototype/httpServer.ts`:
 *     frozen legacy TS Hub (`18842`) historical rollback baseline.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { androidVersionFromPackageJson } from './android-version.mjs'

export const VERSION_ALIGNMENT_EXEMPTIONS = Object.freeze([
  {
    target: 'rust/botark-hub/src/hub_state.rs (DEFAULT_MIN_CLIENT_VERSION)',
    reason:
      'Backward-compatibility minimum client floor; intentionally retained at 0.27.0 during 0.27.1 isolated trial so existing 0.27.0 clients remain compatible.'
  },
  {
    target: 'src/main/hubPrototype/httpServer.ts',
    reason:
      'Frozen legacy TypeScript Hub (18842) historical rollback baseline; must not be modified by Rust-First release bumps.'
  }
])

function readUtf8(root, relPath) {
  const fullPath = join(root, relPath)
  if (!existsSync(fullPath)) {
    return { ok: false, error: `Missing required file: ${relPath}` }
  }
  try {
    return { ok: true, text: readFileSync(fullPath, 'utf8') }
  } catch (err) {
    return { ok: false, error: `Failed to read ${relPath}: ${err.message}` }
  }
}

export function extractCargoTomlPackageVersion(tomlText) {
  const lines = tomlText.split(/\r?\n/)
  let inPackage = false
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    if (/^\[.+\]$/.test(line)) {
      inPackage = line === '[package]'
      continue
    }
    if (inPackage) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(line)
      if (m) return m[1]
    }
  }
  return null
}

export function extractCargoLockPackageVersion(lockText, packageName = 'botark-hub') {
  const blocks = lockText.split(/^\[\[package\]\]\s*$/m)
  for (const block of blocks.slice(1)) {
    const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(block)
    if (nameMatch && nameMatch[1] === packageName) {
      const verMatch = /^\s*version\s*=\s*"([^"]+)"/m.exec(block)
      return verMatch ? verMatch[1] : null
    }
  }
  return null
}

export function parseRustHubVersion(hubStateText) {
  const match =
    /pub\s+const\s+DEFAULT_HUB_VERSION\s*:\s*&str\s*=\s*([^;]+);/.exec(hubStateText)
  if (!match) return { found: false }
  const expr = match[1].trim()
  if (/^env!\(\s*"CARGO_PKG_VERSION"\s*\)$/.test(expr)) {
    return { found: true, mode: 'dynamic', expression: expr }
  }
  const lit = /^"([^"]+)"$/.exec(expr)
  if (lit) {
    return { found: true, mode: 'literal', value: lit[1] }
  }
  return { found: true, mode: 'unknown', expression: expr }
}

export function parseIosProjectYmlVersions(ymlText) {
  const marketing = /^\s*MARKETING_VERSION\s*:\s*"?([^"\s#]+)"?/m.exec(ymlText)
  const build = /^\s*CURRENT_PROJECT_VERSION\s*:\s*"?([^"\s#]+)"?/m.exec(ymlText)
  return {
    marketingVersion: marketing ? marketing[1] : null,
    currentProjectVersion: build ? build[1] : null
  }
}

export function extractPbxprojSettings(pbxprojText, key) {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*"?([^"\\s;]+)"?\\s*;`, 'gm')
  const values = []
  let m
  while ((m = re.exec(pbxprojText)) !== null) {
    values.push(m[1])
  }
  return values
}

export function parseIosSwiftClientVersion(swiftText) {
  const match =
    /public\s+static\s+(?:let|var)\s+clientVersion(?:\s*:\s*String)?\s*=\s*([^\n]+)/.exec(
      swiftText
    )
  if (!match) return { found: false }
  const expr = match[1].trim()
  const lit = /^"([^"]+)"$/.exec(expr)
  if (lit) {
    return { found: true, mode: 'literal', value: lit[1] }
  }
  if (/Bundle\.main/.test(expr) && /CFBundleShortVersionString/.test(expr)) {
    const fallback = /\?\?\s*"(\d+\.\d+\.\d+[^"]*)"/.exec(expr)
    return {
      found: true,
      mode: 'dynamic',
      expression: expr,
      fallbackValue: fallback ? fallback[1] : null
    }
  }
  return { found: true, mode: 'unknown', expression: expr }
}

export function parseWebHubClientVersion(tsText) {
  const match = /export\s+const\s+WEB_HUB_CLIENT_VERSION(?:\s*:\s*string)?\s*=\s*([^\n;]+)/.exec(
    tsText
  )
  if (!match) return { found: false }
  const expr = match[1].trim()
  const lit = /^['"]([^'"]+)['"]$/.exec(expr)
  if (lit) {
    return { found: true, mode: 'literal', value: lit[1] }
  }
  if (/__BOTARK_APP_VERSION__/.test(expr)) {
    const fallback = /[:?]\s*['"](\d+\.\d+\.\d+[^'"]*)['"]/.exec(expr)
    return {
      found: true,
      mode: 'dynamic',
      expression: expr,
      fallbackValue: fallback ? fallback[1] : null
    }
  }
  return { found: true, mode: 'unknown', expression: expr }
}

export function parseServerConnectionPanelClientVersion(tsxText) {
  const match = /\/api\/hub\/v1\/health\?clientVersion=([^`'"&\s}]+|\$\{[^}]+\})/.exec(tsxText)
  if (!match) return { found: false }
  const raw = match[1].trim()
  if (/^\$\{/.test(raw)) {
    const allowedDynamic =
      /WEB_HUB_CLIENT_VERSION|__BOTARK_APP_VERSION__|CLIENT_VERSION|appVersion/.test(raw)
    return {
      found: true,
      mode: allowedDynamic ? 'dynamic' : 'unknown',
      expression: raw
    }
  }
  return { found: true, mode: 'literal', value: raw }
}

export function parseDesktopVersionGateTest(testText) {
  const match = /expect\(\s*pkg\.version\s*\)\.toBe\(\s*['"]([^'"]+)['"]\s*\)/.exec(testText)
  if (!match) return { found: false }
  return { found: true, value: match[1] }
}

/**
 * Verifies version alignment across all BotArk release surfaces in `rootDir`.
 *
 * @param {string} rootDir Repository root directory.
 * @param {{ checkWebDist?: boolean }} [options]
 */
export function verifyVersionAlignment(rootDir, options = {}) {
  const root = resolve(rootDir)
  const checkWebDist = Boolean(options.checkWebDist)
  const checks = []
  const errors = []

  const addCheck = (file, field, ok, details) => {
    const entry = { file, field, ok, ...details }
    checks.push(entry)
    if (!ok) {
      errors.push(
        `[${file} :: ${field}] expected ${details.expected ?? 'valid'}, got ${details.actual ?? details.error}`
      )
    }
  }

  // 1. Baseline: package.json + Android semver derivation
  const pkgRead = readUtf8(root, 'package.json')
  if (!pkgRead.ok) {
    addCheck('package.json', 'version', false, { error: pkgRead.error })
    return {
      ok: false,
      root,
      baselineVersion: null,
      androidVersion: null,
      checks,
      errors,
      exemptions: VERSION_ALIGNMENT_EXEMPTIONS
    }
  }

  let baselineVersion = null
  let androidVersion = null
  try {
    androidVersion = androidVersionFromPackageJson(pkgRead.text)
    baselineVersion = androidVersion.versionName
    addCheck('package.json', 'version', true, {
      expected: baselineVersion,
      actual: baselineVersion,
      mode: 'baseline'
    })
    addCheck('scripts/android-version.mjs', 'derived', true, {
      expected: `${baselineVersion} (versionCode=${androidVersion.versionCode})`,
      actual: `${androidVersion.versionName} (versionCode=${androidVersion.versionCode})`,
      mode: 'derived'
    })
  } catch (err) {
    addCheck('package.json', 'version', false, { error: err.message })
    return {
      ok: false,
      root,
      baselineVersion: null,
      androidVersion: null,
      checks,
      errors,
      exemptions: VERSION_ALIGNMENT_EXEMPTIONS
    }
  }

  // 2. package-lock.json
  const lockRead = readUtf8(root, 'package-lock.json')
  if (!lockRead.ok) {
    addCheck('package-lock.json', 'version', false, { error: lockRead.error })
  } else {
    try {
      const lock = JSON.parse(lockRead.text)
      addCheck('package-lock.json', 'version', lock.version === baselineVersion, {
        expected: baselineVersion,
        actual: String(lock.version ?? '<missing>')
      })
      const rootPkgVer = lock.packages?.['']?.version
      addCheck('package-lock.json', 'packages[""].version', rootPkgVer === baselineVersion, {
        expected: baselineVersion,
        actual: String(rootPkgVer ?? '<missing>')
      })
    } catch (err) {
      addCheck('package-lock.json', 'json', false, { error: `Invalid JSON: ${err.message}` })
    }
  }

  // 3. Android build.gradle.kts must derive from package.json (no hardcoded literal)
  const gradleRead = readUtf8(root, 'android/BotArk/app/build.gradle.kts')
  if (!gradleRead.ok) {
    addCheck('android/BotArk/app/build.gradle.kts', 'derivation', false, {
      error: gradleRead.error
    })
  } else {
    const hardcodesCode = /versionCode\s*=\s*\d+/.test(gradleRead.text)
    const hardcodesName = /versionName\s*=\s*"/.test(gradleRead.text)
    const ok = !hardcodesCode && !hardcodesName
    addCheck('android/BotArk/app/build.gradle.kts', 'no-hardcoded-version', ok, {
      expected: 'derived from package.json (no literal versionCode/versionName)',
      actual: ok
        ? 'derived dynamically from package.json'
        : `hardcoded literal detected (versionCode=${hardcodesCode}, versionName=${hardcodesName})`
    })
  }

  // 4. rust/botark-hub/Cargo.toml
  const cargoTomlRead = readUtf8(root, 'rust/botark-hub/Cargo.toml')
  if (!cargoTomlRead.ok) {
    addCheck('rust/botark-hub/Cargo.toml', 'package.version', false, {
      error: cargoTomlRead.error
    })
  } else {
    const cargoVer = extractCargoTomlPackageVersion(cargoTomlRead.text)
    addCheck('rust/botark-hub/Cargo.toml', 'package.version', cargoVer === baselineVersion, {
      expected: baselineVersion,
      actual: cargoVer ?? '<missing>'
    })
  }

  // 5. rust/botark-hub/Cargo.lock
  const cargoLockRead = readUtf8(root, 'rust/botark-hub/Cargo.lock')
  if (!cargoLockRead.ok) {
    addCheck('rust/botark-hub/Cargo.lock', 'botark-hub.version', false, {
      error: cargoLockRead.error
    })
  } else {
    const lockVer = extractCargoLockPackageVersion(cargoLockRead.text, 'botark-hub')
    addCheck('rust/botark-hub/Cargo.lock', 'botark-hub.version', lockVer === baselineVersion, {
      expected: baselineVersion,
      actual: lockVer ?? '<missing>'
    })
  }

  // 6. rust/botark-hub/src/hub_state.rs (DEFAULT_HUB_VERSION; DEFAULT_MIN_CLIENT_VERSION exempted)
  const hubStateRead = readUtf8(root, 'rust/botark-hub/src/hub_state.rs')
  if (!hubStateRead.ok) {
    addCheck('rust/botark-hub/src/hub_state.rs', 'DEFAULT_HUB_VERSION', false, {
      error: hubStateRead.error
    })
  } else {
    const parsed = parseRustHubVersion(hubStateRead.text)
    if (!parsed.found) {
      addCheck('rust/botark-hub/src/hub_state.rs', 'DEFAULT_HUB_VERSION', false, {
        expected: `${baselineVersion} or env!("CARGO_PKG_VERSION")`,
        actual: '<missing>'
      })
    } else if (parsed.mode === 'dynamic') {
      addCheck('rust/botark-hub/src/hub_state.rs', 'DEFAULT_HUB_VERSION', true, {
        expected: `${baselineVersion} or env!("CARGO_PKG_VERSION")`,
        actual: parsed.expression,
        mode: 'dynamic'
      })
    } else if (parsed.mode === 'literal') {
      addCheck(
        'rust/botark-hub/src/hub_state.rs',
        'DEFAULT_HUB_VERSION',
        parsed.value === baselineVersion,
        {
          expected: baselineVersion,
          actual: parsed.value,
          mode: 'literal'
        }
      )
    } else {
      addCheck('rust/botark-hub/src/hub_state.rs', 'DEFAULT_HUB_VERSION', false, {
        expected: `${baselineVersion} or env!("CARGO_PKG_VERSION")`,
        actual: parsed.expression
      })
    }
  }

  // 7. ios/BotArk/project.yml & ios/BotArk/BotArk.xcodeproj/project.pbxproj
  const iosYmlRead = readUtf8(root, 'ios/BotArk/project.yml')
  let expectedIosBuild = null
  if (!iosYmlRead.ok) {
    addCheck('ios/BotArk/project.yml', 'MARKETING_VERSION', false, { error: iosYmlRead.error })
  } else {
    const ymlVers = parseIosProjectYmlVersions(iosYmlRead.text)
    addCheck(
      'ios/BotArk/project.yml',
      'MARKETING_VERSION',
      ymlVers.marketingVersion === baselineVersion,
      {
        expected: baselineVersion,
        actual: ymlVers.marketingVersion ?? '<missing>'
      }
    )
    const validBuildNum =
      typeof ymlVers.currentProjectVersion === 'string' &&
      /^[1-9]\d*$/.test(ymlVers.currentProjectVersion)
    expectedIosBuild = validBuildNum ? ymlVers.currentProjectVersion : null
    addCheck('ios/BotArk/project.yml', 'CURRENT_PROJECT_VERSION', validBuildNum, {
      expected: 'positive integer',
      actual: ymlVers.currentProjectVersion ?? '<missing>'
    })
  }

  const pbxRead = readUtf8(root, 'ios/BotArk/BotArk.xcodeproj/project.pbxproj')
  if (!pbxRead.ok) {
    addCheck('ios/BotArk/BotArk.xcodeproj/project.pbxproj', 'MARKETING_VERSION', false, {
      error: pbxRead.error
    })
  } else {
    const pbxMarketing = extractPbxprojSettings(pbxRead.text, 'MARKETING_VERSION')
    const marketingOk =
      pbxMarketing.length > 0 && pbxMarketing.every((v) => v === baselineVersion)
    addCheck('ios/BotArk/BotArk.xcodeproj/project.pbxproj', 'MARKETING_VERSION', marketingOk, {
      expected: `all entries == ${baselineVersion}`,
      actual: pbxMarketing.length > 0 ? pbxMarketing.join(', ') : '<missing>'
    })

    const pbxBuild = extractPbxprojSettings(pbxRead.text, 'CURRENT_PROJECT_VERSION')
    const buildOk =
      expectedIosBuild !== null &&
      pbxBuild.length > 0 &&
      pbxBuild.every((v) => v === expectedIosBuild)
    addCheck(
      'ios/BotArk/BotArk.xcodeproj/project.pbxproj',
      'CURRENT_PROJECT_VERSION',
      buildOk,
      {
        expected:
          expectedIosBuild !== null
            ? `all entries == ${expectedIosBuild} (from project.yml)`
            : 'valid project.yml CURRENT_PROJECT_VERSION',
        actual: pbxBuild.length > 0 ? pbxBuild.join(', ') : '<missing>'
      }
    )
  }

  // 8. ios/BotArk/Sources/Models/HubProtocolModels.swift
  const swiftRead = readUtf8(root, 'ios/BotArk/Sources/Models/HubProtocolModels.swift')
  if (!swiftRead.ok) {
    addCheck('ios/BotArk/Sources/Models/HubProtocolModels.swift', 'clientVersion', false, {
      error: swiftRead.error
    })
  } else {
    const parsed = parseIosSwiftClientVersion(swiftRead.text)
    if (!parsed.found) {
      addCheck('ios/BotArk/Sources/Models/HubProtocolModels.swift', 'clientVersion', false, {
        expected: `${baselineVersion} or Bundle.main CFBundleShortVersionString`,
        actual: '<missing>'
      })
    } else if (parsed.mode === 'dynamic') {
      const fallbackOk = !parsed.fallbackValue || parsed.fallbackValue === baselineVersion
      addCheck('ios/BotArk/Sources/Models/HubProtocolModels.swift', 'clientVersion', fallbackOk, {
        expected: parsed.fallbackValue
          ? `Bundle.main dynamic with fallback ${baselineVersion}`
          : 'Bundle.main CFBundleShortVersionString',
        actual: parsed.expression,
        mode: 'dynamic'
      })
    } else if (parsed.mode === 'literal') {
      addCheck(
        'ios/BotArk/Sources/Models/HubProtocolModels.swift',
        'clientVersion',
        parsed.value === baselineVersion,
        {
          expected: baselineVersion,
          actual: parsed.value,
          mode: 'literal'
        }
      )
    } else {
      addCheck('ios/BotArk/Sources/Models/HubProtocolModels.swift', 'clientVersion', false, {
        expected: `${baselineVersion} or Bundle.main CFBundleShortVersionString`,
        actual: parsed.expression
      })
    }
  }

  // 9. src/renderer/src/services/hubClient.ts
  const hubClientRead = readUtf8(root, 'src/renderer/src/services/hubClient.ts')
  if (!hubClientRead.ok) {
    addCheck('src/renderer/src/services/hubClient.ts', 'WEB_HUB_CLIENT_VERSION', false, {
      error: hubClientRead.error
    })
  } else {
    const parsed = parseWebHubClientVersion(hubClientRead.text)
    if (!parsed.found) {
      addCheck('src/renderer/src/services/hubClient.ts', 'WEB_HUB_CLIENT_VERSION', false, {
        expected: `${baselineVersion} or __BOTARK_APP_VERSION__`,
        actual: '<missing>'
      })
    } else if (parsed.mode === 'dynamic') {
      const fallbackOk = !parsed.fallbackValue || parsed.fallbackValue === baselineVersion
      addCheck('src/renderer/src/services/hubClient.ts', 'WEB_HUB_CLIENT_VERSION', fallbackOk, {
        expected: parsed.fallbackValue
          ? `__BOTARK_APP_VERSION__ with fallback ${baselineVersion}`
          : '__BOTARK_APP_VERSION__',
        actual: parsed.expression,
        mode: 'dynamic'
      })
    } else if (parsed.mode === 'literal') {
      addCheck(
        'src/renderer/src/services/hubClient.ts',
        'WEB_HUB_CLIENT_VERSION',
        parsed.value === baselineVersion,
        {
          expected: baselineVersion,
          actual: parsed.value,
          mode: 'literal'
        }
      )
    } else {
      addCheck('src/renderer/src/services/hubClient.ts', 'WEB_HUB_CLIENT_VERSION', false, {
        expected: `${baselineVersion} or __BOTARK_APP_VERSION__`,
        actual: parsed.expression
      })
    }
  }

  // 10. src/renderer/src/components/hub-client/ServerConnectionPanel.tsx
  const panelRead = readUtf8(
    root,
    'src/renderer/src/components/hub-client/ServerConnectionPanel.tsx'
  )
  if (!panelRead.ok) {
    addCheck(
      'src/renderer/src/components/hub-client/ServerConnectionPanel.tsx',
      'health?clientVersion',
      false,
      { error: panelRead.error }
    )
  } else {
    const parsed = parseServerConnectionPanelClientVersion(panelRead.text)
    if (!parsed.found) {
      addCheck(
        'src/renderer/src/components/hub-client/ServerConnectionPanel.tsx',
        'health?clientVersion',
        false,
        {
          expected: `${baselineVersion} or dynamic WEB_HUB_CLIENT_VERSION/__BOTARK_APP_VERSION__`,
          actual: '<missing>'
        }
      )
    } else if (parsed.mode === 'dynamic') {
      addCheck(
        'src/renderer/src/components/hub-client/ServerConnectionPanel.tsx',
        'health?clientVersion',
        true,
        {
          expected: `${baselineVersion} or dynamic WEB_HUB_CLIENT_VERSION/__BOTARK_APP_VERSION__`,
          actual: parsed.expression,
          mode: 'dynamic'
        }
      )
    } else if (parsed.mode === 'literal') {
      addCheck(
        'src/renderer/src/components/hub-client/ServerConnectionPanel.tsx',
        'health?clientVersion',
        parsed.value === baselineVersion,
        {
          expected: baselineVersion,
          actual: parsed.value,
          mode: 'literal'
        }
      )
    } else {
      addCheck(
        'src/renderer/src/components/hub-client/ServerConnectionPanel.tsx',
        'health?clientVersion',
        false,
        {
          expected: `${baselineVersion} or dynamic WEB_HUB_CLIENT_VERSION/__BOTARK_APP_VERSION__`,
          actual: parsed.expression
        }
      )
    }
  }

  // 11. Desktop Phase-1 version gate test assertion (if explicit literal gate exists)
  const gateTestPath = 'src/renderer/src/services/desktopHubVaultBridge.test.ts'
  if (existsSync(join(root, gateTestPath))) {
    const gateRead = readUtf8(root, gateTestPath)
    if (gateRead.ok) {
      const parsed = parseDesktopVersionGateTest(gateRead.text)
      if (parsed.found) {
        addCheck(gateTestPath, 'expect(pkg.version).toBe', parsed.value === baselineVersion, {
          expected: baselineVersion,
          actual: parsed.value,
          mode: 'literal-gate'
        })
      } else {
        addCheck(gateTestPath, 'expect(pkg.version).toBe', true, {
          expected: `${baselineVersion} or non-hardcoded gate`,
          actual: 'no hardcoded version literal',
          mode: 'dynamic-or-absent'
        })
      }
    }
  }

  // 12. Optional dist/web/build-info.json check (post-build verification)
  if (checkWebDist) {
    const webDistRead = readUtf8(root, 'dist/web/build-info.json')
    if (!webDistRead.ok) {
      addCheck('dist/web/build-info.json', 'appVersion', false, { error: webDistRead.error })
    } else {
      try {
        const bi = JSON.parse(webDistRead.text)
        addCheck('dist/web/build-info.json', 'appVersion', bi.appVersion === baselineVersion, {
          expected: baselineVersion,
          actual: String(bi.appVersion ?? '<missing>')
        })
        const hasCommit = typeof bi.buildCommit === 'string' && bi.buildCommit.trim().length > 0
        addCheck('dist/web/build-info.json', 'buildCommit', hasCommit, {
          expected: 'non-empty git short SHA',
          actual: String(bi.buildCommit ?? '<missing>')
        })
      } catch (err) {
        addCheck('dist/web/build-info.json', 'json', false, {
          error: `Invalid JSON: ${err.message}`
        })
      }
    }
  }

  return {
    ok: errors.length === 0,
    root,
    baselineVersion,
    androidVersion,
    checks,
    errors,
    exemptions: VERSION_ALIGNMENT_EXEMPTIONS
  }
}

function parseCliArgs(argv) {
  let root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  let json = false
  let checkWebDist = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      json = true
    } else if (arg === '--check-web-dist') {
      checkWebDist = true
    } else if (arg === '--root') {
      const next = argv[i + 1]
      if (!next) {
        throw new Error('--root requires a directory argument')
      }
      root = resolve(next)
      i += 1
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return { root, json, checkWebDist }
}

const isMain =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])

if (isMain) {
  let opts
  try {
    opts = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`[verify-version-alignment] ${err.message}`)
    process.exit(2)
  }

  const result = verifyVersionAlignment(opts.root, { checkWebDist: opts.checkWebDist })
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.ok) {
    console.log(
      `Version alignment passed (baseline=${result.baselineVersion}, androidCode=${result.androidVersion.versionCode}, checks=${result.checks.length}):`
    )
    for (const c of result.checks) {
      const modeTag = c.mode ? ` [${c.mode}]` : ''
      console.log(`  - ${c.file} (${c.field}): ${c.actual}${modeTag}`)
    }
  } else {
    console.error(
      `Version alignment FAILED (baseline=${result.baselineVersion ?? '<unknown>'}, errors=${result.errors.length}):`
    )
    for (const err of result.errors) {
      console.error(`  x ${err}`)
    }
  }
  process.exit(result.ok ? 0 : 1)
}
