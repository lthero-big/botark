import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  VERSION_ALIGNMENT_EXEMPTIONS,
  verifyVersionAlignment
} from '../../scripts/verify-version-alignment.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SCRIPT_PATH = join(REPO_ROOT, 'scripts/verify-version-alignment.mjs')

function writeFixtureFile(root, relPath, content) {
  const full = join(root, relPath)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
}

function createSyntheticRepo(version = '0.27.1', overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'botark-ver-align-'))
  const iosBuild = overrides.iosBuild ?? '25'

  const files = {
    'package.json': JSON.stringify({ name: 'botark', version }, null, 2),
    'package-lock.json': JSON.stringify(
      {
        name: 'botark',
        version,
        lockfileVersion: 3,
        packages: {
          '': { name: 'botark', version }
        }
      },
      null,
      2
    ),
    'android/BotArk/app/build.gradle.kts': [
      'val packageVersionName: String = "derived"',
      'val packageVersionCode: Int = 1',
      'android {',
      '  defaultConfig {',
      '    versionCode = packageVersionCode',
      '    versionName = packageVersionName',
      '  }',
      '}'
    ].join('\n'),
    'rust/botark-hub/Cargo.toml': [
      '[package]',
      'name = "botark-hub"',
      `version = "${version}"`,
      'edition = "2021"',
      '',
      '[dependencies]',
      'serde = "1"'
    ].join('\n'),
    'rust/botark-hub/Cargo.lock': [
      '[[package]]',
      'name = "other-crate"',
      'version = "1.0.0"',
      '',
      '[[package]]',
      'name = "botark-hub"',
      `version = "${version}"`,
      'dependencies = []'
    ].join('\n'),
    'rust/botark-hub/src/hub_state.rs': [
      'pub const DEFAULT_TENANT_ID: &str = "default";',
      `pub const DEFAULT_HUB_VERSION: &str = "${version}";`,
      'pub const DEFAULT_PROTOCOL_VERSION: &str = "hub-protocol/1.0";',
      'pub const DEFAULT_MIN_CLIENT_VERSION: &str = "0.27.0";'
    ].join('\n'),
    'ios/BotArk/project.yml': [
      'name: BotArk',
      'settings:',
      '  base:',
      `    MARKETING_VERSION: "${version}"`,
      `    CURRENT_PROJECT_VERSION: "${iosBuild}"`
    ].join('\n'),
    'ios/BotArk/BotArk.xcodeproj/project.pbxproj': [
      '/* Debug */',
      `        CURRENT_PROJECT_VERSION = ${iosBuild};`,
      `        MARKETING_VERSION = ${version};`,
      '/* Release */',
      `        CURRENT_PROJECT_VERSION = ${iosBuild};`,
      `        MARKETING_VERSION = ${version};`
    ].join('\n'),
    'ios/BotArk/Sources/Models/HubProtocolModels.swift': [
      'public enum HubProtocolConstants {',
      '    public static let protocolVersion = "hub-protocol/1.0"',
      `    public static let clientVersion = "${version}"`,
      '}'
    ].join('\n'),
    'src/renderer/src/services/hubClient.ts': [
      `export const WEB_HUB_CLIENT_VERSION = '${version}'`,
      'export const WEB_HUB_CAPABILITIES = [] as const'
    ].join('\n'),
    'src/renderer/src/components/hub-client/ServerConnectionPanel.tsx': [
      `void fetch(\`\${sameOriginUrl}/api/hub/v1/health?clientVersion=${version}\`, {`,
      "  method: 'GET'",
      '})'
    ].join('\n'),
    'src/renderer/src/services/desktopHubVaultBridge.test.ts': [
      `expect(pkg.version).toBe('${version}')`
    ].join('\n'),
    'src/main/hubPrototype/httpServer.ts': [
      "const DEFAULT_HUB_VERSION = '0.27.0'",
      "const DEFAULT_MIN_CLIENT_VERSION = '0.27.0'"
    ].join('\n')
  }

  for (const [rel, content] of Object.entries({ ...files, ...(overrides.files ?? {}) })) {
    if (content !== null) {
      writeFixtureFile(root, rel, content)
    }
  }
  return root
}

function withSyntheticRepo(version, overrides, fn) {
  const root = createSyntheticRepo(version, overrides)
  try {
    return fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 1. Live repository 0.27.0 baseline checks
// ---------------------------------------------------------------------------

test('current repository 0.27.0 baseline passes version alignment verification', () => {
  const res = verifyVersionAlignment(REPO_ROOT)
  assert.equal(res.ok, true, `Expected live repo to pass, got errors: ${res.errors.join('; ')}`)
  assert.equal(res.baselineVersion, '0.27.0')
  assert.deepEqual(res.androidVersion, { versionName: '0.27.0', versionCode: 27000 })
  assert.equal(res.errors.length, 0)
  assert.ok(
    res.exemptions.some((e) => e.target.includes('httpServer.ts')),
    'must document legacy TS Hub exemption'
  )
  assert.ok(
    res.exemptions.some((e) => e.target.includes('DEFAULT_MIN_CLIENT_VERSION')),
    'must document DEFAULT_MIN_CLIENT_VERSION compatibility floor exemption'
  )
  assert.equal(VERSION_ALIGNMENT_EXEMPTIONS.length, 2)
})

test('CLI exits 0 and emits structured JSON on current repository baseline', () => {
  const proc = spawnSync(process.execPath, [SCRIPT_PATH, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8'
  })
  assert.equal(proc.status, 0, proc.stderr)
  const parsed = JSON.parse(proc.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.baselineVersion, '0.27.0')
  assert.equal(parsed.androidVersion.versionCode, 27000)
})

// ---------------------------------------------------------------------------
// 2. Aligned synthetic 0.27.1 + exemptions (minClientVersion & frozen TS Hub)
// ---------------------------------------------------------------------------

test('aligned synthetic 0.27.1 repo passes while keeping 0.27.0 compatibility floor and frozen TS Hub', () => {
  withSyntheticRepo('0.27.1', {}, (root) => {
    const res = verifyVersionAlignment(root)
    assert.equal(res.ok, true, res.errors.join('; '))
    assert.equal(res.baselineVersion, '0.27.1')
    assert.deepEqual(res.androidVersion, { versionName: '0.27.1', versionCode: 27001 })
  })
})

// ---------------------------------------------------------------------------
// 3. Synthetic negative drift tests (every target surface must fail precisely)
// ---------------------------------------------------------------------------

const driftCases = [
  {
    name: 'package-lock.json top-level version drift',
    files: {
      'package-lock.json': JSON.stringify({
        name: 'botark',
        version: '0.27.0',
        packages: { '': { name: 'botark', version: '0.27.1' } }
      })
    },
    expectErrorPattern: /package-lock\.json :: version.*expected 0\.27\.1, got 0\.27\.0/
  },
  {
    name: 'package-lock.json root package entry drift',
    files: {
      'package-lock.json': JSON.stringify({
        name: 'botark',
        version: '0.27.1',
        packages: { '': { name: 'botark', version: '0.27.0' } }
      })
    },
    expectErrorPattern: /package-lock\.json :: packages\[""\]\.version.*expected 0\.27\.1, got 0\.27\.0/
  },
  {
    name: 'android build.gradle.kts hardcoded version literal',
    files: {
      'android/BotArk/app/build.gradle.kts': 'android { defaultConfig { versionCode = 27001\n versionName = "0.27.1" } }'
    },
    expectErrorPattern: /android\/BotArk\/app\/build\.gradle\.kts :: no-hardcoded-version/
  },
  {
    name: 'rust/botark-hub/Cargo.toml version drift',
    files: {
      'rust/botark-hub/Cargo.toml': '[package]\nname = "botark-hub"\nversion = "0.27.0"\n'
    },
    expectErrorPattern: /rust\/botark-hub\/Cargo\.toml :: package\.version.*expected 0\.27\.1, got 0\.27\.0/
  },
  {
    name: 'rust/botark-hub/Cargo.lock botark-hub version drift',
    files: {
      'rust/botark-hub/Cargo.lock': '[[package]]\nname = "botark-hub"\nversion = "0.27.0"\n'
    },
    expectErrorPattern: /rust\/botark-hub\/Cargo\.lock :: botark-hub\.version.*expected 0\.27\.1, got 0\.27\.0/
  },
  {
    name: 'rust/botark-hub/src/hub_state.rs DEFAULT_HUB_VERSION drift',
    files: {
      'rust/botark-hub/src/hub_state.rs':
        'pub const DEFAULT_HUB_VERSION: &str = "0.27.0";\npub const DEFAULT_MIN_CLIENT_VERSION: &str = "0.27.0";\n'
    },
    expectErrorPattern: /rust\/botark-hub\/src\/hub_state\.rs :: DEFAULT_HUB_VERSION.*expected 0\.27\.1, got 0\.27\.0/
  },
  {
    name: 'ios/BotArk/project.yml MARKETING_VERSION drift',
    files: {
      'ios/BotArk/project.yml':
        'name: BotArk\nsettings:\n  base:\n    MARKETING_VERSION: "0.27.0"\n    CURRENT_PROJECT_VERSION: "25"\n'
    },
    expectErrorPattern: /ios\/BotArk\/project\.yml :: MARKETING_VERSION.*expected 0\.27\.1, got 0\.27\.0/
  },
  {
    name: 'ios/BotArk/BotArk.xcodeproj/project.pbxproj Release MARKETING_VERSION drift',
    files: {
      'ios/BotArk/BotArk.xcodeproj/project.pbxproj': [
        'CURRENT_PROJECT_VERSION = 25;',
        'MARKETING_VERSION = 0.27.1;',
        'CURRENT_PROJECT_VERSION = 25;',
        'MARKETING_VERSION = 0.27.0;'
      ].join('\n')
    },
    expectErrorPattern: /project\.pbxproj :: MARKETING_VERSION.*0\.27\.1, 0\.27\.0/
  },
  {
    name: 'ios/BotArk/BotArk.xcodeproj/project.pbxproj CURRENT_PROJECT_VERSION drift vs project.yml',
    files: {
      'ios/BotArk/BotArk.xcodeproj/project.pbxproj': [
        'CURRENT_PROJECT_VERSION = 24;',
        'MARKETING_VERSION = 0.27.1;',
        'CURRENT_PROJECT_VERSION = 25;',
        'MARKETING_VERSION = 0.27.1;'
      ].join('\n')
    },
    expectErrorPattern: /project\.pbxproj :: CURRENT_PROJECT_VERSION.*24, 25/
  },
  {
    name: 'ios/BotArk/Sources/Models/HubProtocolModels.swift clientVersion drift',
    files: {
      'ios/BotArk/Sources/Models/HubProtocolModels.swift':
        'public enum HubProtocolConstants {\n    public static let clientVersion = "0.27.0"\n}\n'
    },
    expectErrorPattern: /HubProtocolModels\.swift :: clientVersion.*expected 0\.27\.1, got 0\.27\.0/
  },
  {
    name: 'src/renderer/src/services/hubClient.ts WEB_HUB_CLIENT_VERSION drift',
    files: {
      'src/renderer/src/services/hubClient.ts': "export const WEB_HUB_CLIENT_VERSION = '0.27.0'\n"
    },
    expectErrorPattern: /hubClient\.ts :: WEB_HUB_CLIENT_VERSION.*expected 0\.27\.1, got 0\.27\.0/
  },
  {
    name: 'src/renderer/src/components/hub-client/ServerConnectionPanel.tsx clientVersion query drift',
    files: {
      'src/renderer/src/components/hub-client/ServerConnectionPanel.tsx':
        'void fetch(`${sameOriginUrl}/api/hub/v1/health?clientVersion=0.27.0`)\n'
    },
    expectErrorPattern: /ServerConnectionPanel\.tsx :: health\?clientVersion.*expected 0\.27\.1, got 0\.27\.0/
  },
  {
    name: 'src/renderer/src/services/desktopHubVaultBridge.test.ts stale Phase-1 version gate drift',
    files: {
      'src/renderer/src/services/desktopHubVaultBridge.test.ts':
        "expect(pkg.version).toBe('0.27.0')\n"
    },
    expectErrorPattern: /desktopHubVaultBridge\.test\.ts :: expect\(pkg\.version\)\.toBe.*expected 0\.27\.1, got 0\.27\.0/
  }
]

for (const tc of driftCases) {
  test(`detects drift: ${tc.name}`, () => {
    withSyntheticRepo('0.27.1', { files: tc.files }, (root) => {
      const res = verifyVersionAlignment(root)
      assert.equal(res.ok, false, `Expected failure for ${tc.name}`)
      assert.ok(
        res.errors.some((e) => tc.expectErrorPattern.test(e)),
        `Expected error matching ${tc.expectErrorPattern}, got: ${res.errors.join(' | ')}`
      )
    })
  })
}

test('CLI exits non-zero (1) on drifted synthetic fixture and reports mismatch', () => {
  withSyntheticRepo(
    '0.27.1',
    {
      files: {
        'rust/botark-hub/Cargo.toml': '[package]\nname = "botark-hub"\nversion = "0.27.0"\n'
      }
    },
    (root) => {
      const proc = spawnSync(process.execPath, [SCRIPT_PATH, '--root', root], {
        cwd: REPO_ROOT,
        encoding: 'utf8'
      })
      assert.equal(proc.status, 1)
      assert.match(proc.stderr, /rust\/botark-hub\/Cargo\.toml :: package\.version/)
    }
  )
})

// ---------------------------------------------------------------------------
// 4. Dynamic single-source expressions compatibility + optional web dist check
// ---------------------------------------------------------------------------

test('accepts dynamic single-source version expressions across Rust, iOS, and Web', () => {
  withSyntheticRepo(
    '0.27.1',
    {
      files: {
        'rust/botark-hub/src/hub_state.rs': [
          'pub const DEFAULT_HUB_VERSION: &str = env!("CARGO_PKG_VERSION");',
          'pub const DEFAULT_MIN_CLIENT_VERSION: &str = "0.27.0";'
        ].join('\n'),
        'ios/BotArk/Sources/Models/HubProtocolModels.swift': [
          'public enum HubProtocolConstants {',
          '    public static let clientVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.27.1"',
          '}'
        ].join('\n'),
        'src/renderer/src/services/hubClient.ts': [
          "export const WEB_HUB_CLIENT_VERSION = typeof __BOTARK_APP_VERSION__ === 'string' && __BOTARK_APP_VERSION__ ? __BOTARK_APP_VERSION__ : '0.27.1'"
        ].join('\n'),
        'src/renderer/src/components/hub-client/ServerConnectionPanel.tsx': [
          'void fetch(`${sameOriginUrl}/api/hub/v1/health?clientVersion=${encodeURIComponent(WEB_HUB_CLIENT_VERSION)}`)'
        ].join('\n'),
        'src/renderer/src/services/desktopHubVaultBridge.test.ts': [
          'expect(pkg.version).toMatch(/^0\\.27\\.\\d+$/)'
        ].join('\n')
      }
    },
    (root) => {
      const res = verifyVersionAlignment(root)
      assert.equal(res.ok, true, res.errors.join('; '))
      const modes = Object.fromEntries(res.checks.map((c) => [`${c.file}::${c.field}`, c.mode]))
      assert.equal(modes['rust/botark-hub/src/hub_state.rs::DEFAULT_HUB_VERSION'], 'dynamic')
      assert.equal(modes['ios/BotArk/Sources/Models/HubProtocolModels.swift::clientVersion'], 'dynamic')
      assert.equal(modes['src/renderer/src/services/hubClient.ts::WEB_HUB_CLIENT_VERSION'], 'dynamic')
      assert.equal(
        modes['src/renderer/src/components/hub-client/ServerConnectionPanel.tsx::health?clientVersion'],
        'dynamic'
      )
    }
  )
})

test('rejects stale fallback literal inside dynamic Swift/Web expressions', () => {
  withSyntheticRepo(
    '0.27.1',
    {
      files: {
        'ios/BotArk/Sources/Models/HubProtocolModels.swift':
          'public static let clientVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.27.0"\n',
        'src/renderer/src/services/hubClient.ts':
          "export const WEB_HUB_CLIENT_VERSION = typeof __BOTARK_APP_VERSION__ === 'string' ? __BOTARK_APP_VERSION__ : '0.27.0'\n"
      }
    },
    (root) => {
      const res = verifyVersionAlignment(root)
      assert.equal(res.ok, false)
      assert.ok(res.errors.some((e) => e.includes('HubProtocolModels.swift')))
      assert.ok(res.errors.some((e) => e.includes('hubClient.ts')))
    }
  )
})

test('--check-web-dist validates dist/web/build-info.json appVersion alignment', () => {
  withSyntheticRepo(
    '0.27.1',
    {
      files: {
        'dist/web/build-info.json': JSON.stringify({
          appVersion: '0.27.1',
          buildCommit: 'abc1234',
          builtAt: '2026-12-27T12:00:00Z'
        })
      }
    },
    (root) => {
      assert.equal(verifyVersionAlignment(root, { checkWebDist: true }).ok, true)

      writeFixtureFile(
        root,
        'dist/web/build-info.json',
        JSON.stringify({ appVersion: '0.27.0', buildCommit: 'abc1234' })
      )
      const drifted = verifyVersionAlignment(root, { checkWebDist: true })
      assert.equal(drifted.ok, false)
      assert.ok(drifted.errors.some((e) => e.includes('dist/web/build-info.json :: appVersion')))
    }
  )
})
