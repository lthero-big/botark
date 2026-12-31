import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MAX_SAFE_FILE_COUNT,
  SCHEDULE_LOOKBACK_MS,
  VALID_DESKTOP_PACKAGE_TARGETS,
  buildDesktopPackageMatrix,
  classifyChangedFiles,
  classifyEvent,
  formatGitHubOutputs,
  hasRecentCommitsWithin24h,
  resolveDesktopPackageTargets,
  resolveEventFromEnv
} from '../../scripts/ci-classify-changes.mjs'
import {
  extractHtmlIconHrefs,
  validateIcnsBuffer,
  validateIcoBuffer,
  validatePngBuffer,
  validateSvgContent,
  verifyBrandAssets
} from '../../scripts/verify-brand-assets.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

// ---------------------------------------------------------------------------
// CI change classifier tests
// ---------------------------------------------------------------------------

test('pure Web/UI renderer changes run web-preview only (skip Android & Desktop Package)', () => {
  const res = classifyEvent({
    eventName: 'pull_request',
    headRef: 'agent/de-neon/web-first-ui',
    files: [
      'src/renderer/src/components/chat/ChatArea.tsx',
      'src/renderer/src/store/botStore.ts',
      'vite.web.config.mts'
    ]
  })
  assert.equal(res.run_web, true)
  assert.equal(res.run_site, false)
  assert.equal(res.run_android, false)
  assert.equal(res.run_desktop_package, false)
  assert.equal(res.run_rust_hub, false)
  assert.equal(res.fail_closed, false)
})

test('pure Rust Hub path changes run rust-hub only (skip Web, Site, Android & 3-OS Desktop Package)', () => {
  for (const files of [
    ['rust/botark-hub/src/server.rs', 'rust/botark-hub/Cargo.lock'],
    ['tests/rust-hub-compat/verify-hub-parity.mjs'],
    ['scripts/rust-hub-lab/rollback-drill.sh']
  ]) {
    const res = classifyEvent({
      eventName: 'pull_request',
      headRef: 'feat/rhea-630-rust-hub',
      files
    })
    assert.equal(res.run_rust_hub, true, JSON.stringify(files))
    assert.equal(res.run_web, false, JSON.stringify(files))
    assert.equal(res.run_site, false, JSON.stringify(files))
    assert.equal(res.run_android, false, JSON.stringify(files))
    assert.equal(res.run_desktop_package, false, JSON.stringify(files))
    assert.equal(res.fail_closed, false, JSON.stringify(files))
  }
})

test('unrelated docs, brand icons, site, android, and non-Rust paths do NOT trigger rust-hub', () => {
  for (const files of [
    ['docs/README.md'],
    ['build/icon.png', 'build/icon.ico', 'build/icon.icns'],
    ['site/index.html'],
    ['android/BotArk/app/src/main/java/com/qybaihe/botark/MainActivity.kt'],
    ['src/main/grok/client.ts', 'tests/hub-security/access.test.mjs']
  ]) {
    const res = classifyEvent({
      eventName: 'pull_request',
      headRef: 'feat/non-rust',
      files
    })
    assert.equal(res.run_rust_hub, false, JSON.stringify(files))
  }
})

test('pure site changes run site build only (skip Android & Desktop Package)', () => {
  const res = classifyEvent({
    eventName: 'pull_request',
    headRef: 'feat/landing-copy',
    files: ['site/index.html', 'site/public/logo.png']
  })
  assert.equal(res.run_web, false)
  assert.equal(res.run_site, true)
  assert.equal(res.run_android, false)
  assert.equal(res.run_desktop_package, false)
})

test('pure build/icon.* changes do NOT trigger 3-OS Desktop Package or Android (covered by <3s asset check)', () => {
  const res = classifyEvent({
    eventName: 'pull_request',
    headRef: 'feat/brand-icons',
    files: ['build/icon.png', 'build/icon.ico', 'build/icon.icns']
  })
  assert.equal(res.run_web, false)
  assert.equal(res.run_site, false)
  assert.equal(res.run_android, false)
  assert.equal(res.run_desktop_package, false)
  assert.equal(res.fail_closed, false)
  assert.match(res.reason, /pure_brand_icons_asset_check_only/)
})

test('electron-builder.config.cjs change triggers 3-OS Desktop Package', () => {
  const res = classifyEvent({
    eventName: 'pull_request',
    headRef: 'feat/brand-icons-win-ico',
    files: ['build/icon.ico', 'electron-builder.config.cjs']
  })
  assert.equal(res.run_desktop_package, true)
  assert.equal(res.run_android, false)
  assert.equal(res.fail_closed, false)
})

test('pure android/ changes trigger Android build only (skip Desktop Package & Web)', () => {
  const res = classifyEvent({
    eventName: 'pull_request',
    headRef: 'agent/de/android-onboarding',
    files: [
      'android/BotArk/app/src/main/java/com/qybaihe/botark/MainActivity.kt',
      'android/BotArk/app/src/test/java/com/qybaihe/botark/OnboardingTest.kt'
    ]
  })
  assert.equal(res.run_android, true)
  assert.equal(res.run_web, false)
  assert.equal(res.run_site, false)
  assert.equal(res.run_desktop_package, false)
})

test('package.json triggers web, site, android (version derivation), and desktop package', () => {
  const res = classifyChangedFiles(['package.json'])
  assert.equal(res.run_web, true)
  assert.equal(res.run_site, true)
  assert.equal(res.run_android, true)
  assert.equal(res.run_desktop_package, true)
})

test('PR labels ci:package-desktop and ci:full force expected layers', () => {
  const desktopOnly = classifyEvent({
    eventName: 'pull_request',
    headRef: 'feat/small-ui',
    labels: ['ci:package-desktop'],
    files: ['src/renderer/src/App.tsx']
  })
  assert.equal(desktopOnly.run_web, true)
  assert.equal(desktopOnly.run_desktop_package, true)
  assert.equal(desktopOnly.run_android, false)

  const full = classifyEvent({
    eventName: 'pull_request',
    headRef: 'feat/small-ui',
    labels: ['ci:full'],
    files: ['docs/README.md']
  })
  assert.equal(full.run_web, true)
  assert.equal(full.run_site, true)
  assert.equal(full.run_android, true)
  assert.equal(full.run_desktop_package, true)
  assert.equal(full.run_rust_hub, true)

  const rustOnly = classifyEvent({
    eventName: 'pull_request',
    headRef: 'feat/small-doc',
    labels: ['ci:rust'],
    files: ['docs/README.md']
  })
  assert.equal(rustOnly.run_rust_hub, true)
  assert.equal(rustOnly.run_web, false)
  assert.equal(rustOnly.run_site, false)
  assert.equal(rustOnly.run_android, false)
  assert.equal(rustOnly.run_desktop_package, false)
})

test('integration/*, rc/*, and release/* branches force full cross-platform checks', () => {
  for (const branch of ['integration/rhea-644-batch', 'rc/v0.28.0-rc1', 'release/v0.28.0']) {
    const res = classifyEvent({
      eventName: 'pull_request',
      headRef: branch,
      files: ['docs/architecture/notes.md']
    })
    assert.equal(res.run_web, true, branch)
    assert.equal(res.run_site, true, branch)
    assert.equal(res.run_android, true, branch)
    assert.equal(res.run_desktop_package, true, branch)
    assert.equal(res.run_rust_hub, true, branch)
  }
})

test('workflow_dispatch honors explicit boolean inputs (run_rust_hub defaults to false)', () => {
  const res = classifyEvent({
    eventName: 'workflow_dispatch',
    dispatchInputs: {
      run_web_preview: 'false',
      run_android: 'true',
      run_desktop_package: 'true'
    }
  })
  assert.equal(res.run_web, false)
  assert.equal(res.run_site, false)
  assert.equal(res.run_android, true)
  assert.equal(res.run_desktop_package, true)
  assert.equal(res.run_rust_hub, false)
  assert.equal(res.fail_closed, false)

  const rustDispatch = classifyEvent({
    eventName: 'workflow_dispatch',
    dispatchInputs: {
      run_web_preview: 'false',
      run_rust_hub: 'true'
    }
  })
  assert.equal(rustDispatch.run_rust_hub, true)
  assert.equal(rustDispatch.run_web, false)
  assert.equal(rustDispatch.run_desktop_package, false)
})

test('schedule runs full regression only when main had commits within 24h, skips when idle, fail-closes on error', () => {
  const nowMs = Date.parse('2026-12-26T20:00:00Z')
  const within24h = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString()
  const olderThan24h = new Date(nowMs - SCHEDULE_LOOKBACK_MS - 60_000).toISOString()

  assert.equal(hasRecentCommitsWithin24h([within24h], nowMs), true)
  assert.equal(hasRecentCommitsWithin24h([olderThan24h], nowMs), false)

  const active = classifyEvent({
    eventName: 'schedule',
    recentCommitTimestamps: [within24h],
    nowMs
  })
  assert.equal(active.should_run_schedule, true)
  assert.equal(active.run_desktop_package, true)
  assert.equal(active.run_android, true)
  assert.equal(active.run_web, true)
  assert.equal(active.run_rust_hub, true)
  assert.equal(active.fail_closed, false)

  const idle = classifyEvent({
    eventName: 'schedule',
    recentCommitTimestamps: [olderThan24h],
    nowMs
  })
  assert.equal(idle.should_run_schedule, false)
  assert.equal(idle.run_desktop_package, false)
  assert.equal(idle.run_android, false)
  assert.equal(idle.run_web, false)
  assert.equal(idle.run_rust_hub, false)

  const errored = classifyEvent({
    eventName: 'schedule',
    scheduleError: new Error('GitHub API 503'),
    nowMs
  })
  assert.equal(errored.should_run_schedule, true)
  assert.equal(errored.run_desktop_package, true)
  assert.equal(errored.run_android, true)
  assert.equal(errored.run_rust_hub, true)
  assert.equal(errored.fail_closed, true)
})

test('fail-closed fallback enables all layers on API error, 0 files, >=300 files, zero beforeSha, and unknown event', () => {
  const apiErr = classifyEvent({
    eventName: 'pull_request',
    diffError: new Error('rate limit')
  })
  assert.equal(apiErr.fail_closed, true)
  assert.equal(apiErr.run_desktop_package, true)
  assert.equal(apiErr.run_android, true)
  assert.equal(apiErr.run_web, true)
  assert.equal(apiErr.run_rust_hub, true)

  const zeroFiles = classifyEvent({ eventName: 'pull_request', files: [] })
  assert.equal(zeroFiles.fail_closed, true)
  assert.equal(zeroFiles.run_desktop_package, true)

  const tooManyFiles = classifyEvent({
    eventName: 'pull_request',
    files: Array.from({ length: MAX_SAFE_FILE_COUNT }, (_, i) => `docs/file-${i}.md`)
  })
  assert.equal(tooManyFiles.fail_closed, true)
  assert.equal(tooManyFiles.run_desktop_package, true)
  assert.equal(tooManyFiles.run_android, true)

  const zeroPushBefore = classifyEvent({
    eventName: 'push',
    beforeSha: '0000000000000000000000000000000000000000',
    files: ['docs/README.md']
  })
  assert.equal(zeroPushBefore.fail_closed, true)
  assert.equal(zeroPushBefore.run_desktop_package, true)

  const unknownEvent = classifyEvent({ eventName: 'repository_dispatch' })
  assert.equal(unknownEvent.fail_closed, true)
  assert.equal(unknownEvent.run_desktop_package, true)
})

test('formatGitHubOutputs emits clean single-line key=value pairs', () => {
  const formatted = formatGitHubOutputs(
    classifyChangedFiles(['src/renderer/src/App.tsx'])
  )
  assert.match(formatted, /^run_web=true$/m)
  assert.match(formatted, /^run_android=false$/m)
  assert.match(formatted, /^run_desktop_package=false$/m)
  assert.match(formatted, /^run_rust_hub=false$/m)
  assert.match(formatted, /^fail_closed=false$/m)
})

test('workflow/classifier changes trigger full cross-platform verification, while Hub adapter changes skip Desktop Package', () => {
  for (const wfFile of ['.github/workflows/ci.yml', 'scripts/ci-classify-changes.mjs']) {
    const res = classifyEvent({
      eventName: 'pull_request',
      headRef: 'agent/de-neon/stage-b-pr2',
      files: [wfFile]
    })
    assert.equal(res.run_web, true, wfFile)
    assert.equal(res.run_site, true, wfFile)
    assert.equal(res.run_android, true, wfFile)
    assert.equal(res.run_desktop_package, true, wfFile)
    assert.equal(res.run_rust_hub, true, wfFile)
    assert.equal(res.should_run_schedule, false, wfFile)
    assert.equal(res.fail_closed, false, wfFile)
    assert.match(res.reason, /workflow_changed_full_verify/)
  }

  const electronMainEntry = classifyEvent({
    eventName: 'pull_request',
    headRef: 'fix/updater-manifest',
    files: ['src/main/updater.ts']
  })
  assert.equal(electronMainEntry.run_desktop_package, true)
  assert.equal(electronMainEntry.run_android, false)
  assert.equal(electronMainEntry.desktop_package_targets, 'all')
  assert.equal(JSON.parse(electronMainEntry.desktop_matrix_json).length, 3)

  for (const pkgFile of [
    'src/main/updateCheck.ts',
    'scripts/mac-adhoc-sign.mjs',
    'scripts/verify-mac-dmg.mjs'
  ]) {
    const pkgRes = classifyEvent({
      eventName: 'pull_request',
      headRef: 'fix/mac-dmg-signing',
      files: [pkgFile]
    })
    assert.equal(pkgRes.run_desktop_package, true, pkgFile)
    assert.equal(pkgRes.desktop_package_targets, 'all', pkgFile)
  }

  const hubBackendOnly = classifyEvent({
    eventName: 'pull_request',
    headRef: 'feat/hub-security',
    files: ['src/main/grok/client.ts', 'tests/hub-security/access.test.mjs']
  })
  assert.equal(hubBackendOnly.run_desktop_package, false)
  assert.equal(hubBackendOnly.run_android, false)
  assert.equal(hubBackendOnly.run_web, false)

  const webPreviewHarness = classifyEvent({
    eventName: 'pull_request',
    headRef: 'feat/web-preview',
    files: ['vite.web.config.mts']
  })
  assert.equal(webPreviewHarness.run_web, true)
  assert.equal(webPreviewHarness.run_desktop_package, false)
  assert.equal(webPreviewHarness.run_android, false)

  const sharedWsTransport = classifyEvent({
    eventName: 'pull_request',
    headRef: 'chore/rfc6455-transport',
    files: ['tests/rust-hub-compat/lib/rfc6455Client.mjs']
  })
  assert.equal(sharedWsTransport.run_rust_hub, true)
  assert.equal(sharedWsTransport.run_android, true)
  assert.equal(sharedWsTransport.run_desktop_package, false)
})

test('resolveEventFromEnv handles PR, push GITHUB_REF_NAME, schedule, and malformed LABELS_JSON fail-closed', () => {
  const prRes = resolveEventFromEnv(
    {
      EVENT_NAME: 'pull_request',
      GITHUB_REPOSITORY: 'lthero-big/botark',
      PR_NUMBER: '25',
      HEAD_REF: 'feat/ui-polish',
      LABELS_JSON: '[]'
    },
    { queryGitHub: () => 'src/renderer/src/App.tsx\n' }
  )
  assert.equal(prRes.run_web, true)
  assert.equal(prRes.run_desktop_package, false)
  assert.equal(prRes.fail_closed, false)

  const badLabels = resolveEventFromEnv(
    {
      EVENT_NAME: 'pull_request',
      GITHUB_REPOSITORY: 'lthero-big/botark',
      PR_NUMBER: '25',
      HEAD_REF: 'feat/ui-polish',
      LABELS_JSON: '[not-valid-json'
    },
    { queryGitHub: () => 'src/renderer/src/App.tsx\n' }
  )
  assert.equal(badLabels.fail_closed, true)
  assert.equal(badLabels.run_desktop_package, true)
  assert.equal(badLabels.run_android, true)

  const pushIntegration = resolveEventFromEnv(
    {
      EVENT_NAME: 'push',
      GITHUB_REPOSITORY: 'lthero-big/botark',
      GITHUB_REF_NAME: 'integration/batch-5',
      BEFORE_SHA: '1111111111111111111111111111111111111111',
      HEAD_SHA: '2222222222222222222222222222222222222222'
    },
    { queryGitHub: () => 'docs/README.md\n' }
  )
  assert.equal(pushIntegration.run_web, true)
  assert.equal(pushIntegration.run_android, true)
  assert.equal(pushIntegration.run_desktop_package, true)

  const idleSchedule = resolveEventFromEnv(
    {
      EVENT_NAME: 'schedule',
      GITHUB_REPOSITORY: 'lthero-big/botark'
    },
    { queryGitHub: () => '[]' }
  )
  assert.equal(idleSchedule.should_run_schedule, false)
  assert.equal(idleSchedule.run_desktop_package, false)
  assert.equal(idleSchedule.fail_closed, false)

  const missingRepoSchedule = resolveEventFromEnv(
    { EVENT_NAME: 'schedule' },
    { queryGitHub: () => '[]' }
  )
  assert.equal(missingRepoSchedule.should_run_schedule, true)
  assert.equal(missingRepoSchedule.run_desktop_package, true)
  assert.equal(missingRepoSchedule.run_rust_hub, true)
  assert.equal(missingRepoSchedule.fail_closed, true)

  const rustDispatchEnv = resolveEventFromEnv({
    EVENT_NAME: 'workflow_dispatch',
    INPUT_WEB: 'false',
    INPUT_ANDROID: 'false',
    INPUT_DESKTOP: 'false',
    INPUT_RUST_HUB: 'true'
  })
  assert.equal(rustDispatchEnv.run_rust_hub, true)
  assert.equal(rustDispatchEnv.run_web, false)
  assert.equal(rustDispatchEnv.run_desktop_package, false)

  // workflow_dispatch optional desktop_package_targets filter (with fail-closed default to 'all')
  const macArm64Dispatch = resolveEventFromEnv({
    EVENT_NAME: 'workflow_dispatch',
    INPUT_WEB: 'false',
    INPUT_ANDROID: 'false',
    INPUT_DESKTOP: 'true',
    INPUT_DESKTOP_TARGETS: 'macos-arm64-dmg',
    INPUT_RUST_HUB: 'false'
  })
  assert.equal(macArm64Dispatch.run_desktop_package, true)
  assert.equal(macArm64Dispatch.desktop_package_targets, 'macos-arm64-dmg')
  assert.deepEqual(JSON.parse(macArm64Dispatch.desktop_matrix_json), [
    { os: 'macos-latest', target: '--mac --arm64', arch_mode: 'arm64', update_file: 'latest-mac.yml' }
  ])

  const macArm64AndWin = resolveEventFromEnv({
    EVENT_NAME: 'workflow_dispatch',
    INPUT_WEB: 'false',
    INPUT_ANDROID: 'true',
    INPUT_DESKTOP: 'true',
    INPUT_DESKTOP_TARGETS: 'macos-arm64-and-windows',
    INPUT_RUST_HUB: 'false'
  })
  assert.equal(macArm64AndWin.desktop_package_targets, 'macos-arm64-and-windows')
  assert.deepEqual(
    JSON.parse(macArm64AndWin.desktop_matrix_json).map((e) => `${e.os}:${e.arch_mode}`),
    ['macos-latest:arm64', 'windows-latest:x64']
  )

  // Unknown target fails closed to full 3-OS matrix
  assert.equal(resolveDesktopPackageTargets('invalid-target'), 'all')
  assert.equal(buildDesktopPackageMatrix('invalid-target').length, 3)
  assert.ok(VALID_DESKTOP_PACKAGE_TARGETS.includes('macos-arm64-dmg'))
  const formattedDispatch = formatGitHubOutputs(macArm64Dispatch)
  assert.match(formattedDispatch, /^desktop_package_targets=macos-arm64-dmg$/m)
  assert.match(formattedDispatch, /^desktop_matrix_json=\[\{"os":"macos-latest"/m)
})

test('ci.yml structure removes transition verify bridge, wires changes + schedule + rust-hub, and keeps required check names', () => {
  const ciYaml = readFileSync(resolve(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')

  // Transition bridge job removed
  assert.doesNotMatch(ciYaml, /^  verify:/m)
  assert.doesNotMatch(ciYaml, /name:\s*Typecheck, test & bundle/)

  // Required check job names exact match
  assert.match(ciYaml, /name:\s*Core Verify \(Typecheck, Unit, Security & Assets\)/)
  assert.match(ciYaml, /name:\s*CI Gate/)
  assert.match(ciYaml, /name:\s*Web-First Preview & Site Check/)
  assert.match(ciYaml, /name:\s*Android build & unit tests/)
  assert.match(ciYaml, /name:\s*Rust Hub Verify \(Cargo & Dual-Stack Parity\)/)

  // Rust Hub path-triggered job wiring
  assert.match(ciYaml, /run_rust_hub:\s*\$\{\{\s*steps\.classify\.outputs\.run_rust_hub\s*\}\}/)
  assert.match(ciYaml, /INPUT_RUST_HUB:\s*\$\{\{\s*inputs\.run_rust_hub\s*\}\}/)
  assert.match(ciYaml, /if:\s*\$\{\{\s*success\(\) && needs\.changes\.outputs\.run_rust_hub == 'true'\s*\}\}/)
  assert.match(ciYaml, /cargo test --locked/)
  assert.match(ciYaml, /cargo build --locked --bin botark-hub/)
  assert.match(ciYaml, /tests\/rust-hub-compat\/run-rust-parity\.mjs --bin-path rust\/botark-hub\/target\/debug\/botark-hub/)
  assert.match(ciYaml, /needs:\s*\[changes, core-verify, web-preview, android, package, rust-hub, manage-view\]/)

  // Triggers, permissions, concurrency
  assert.match(ciYaml, /pull-requests:\s*read/)
  assert.match(ciYaml, /contents:\s*read/)
  assert.match(ciYaml, /types:\s*\[opened, synchronize, reopened, labeled, unlabeled\]/)
  assert.match(ciYaml, /schedule:\n(?:[ \t]*#.*\n)*[ \t]*- cron:/)
  assert.match(ciYaml, /node scripts\/ci-classify-changes\.mjs/)
  assert.match(ciYaml, /botark-android-debug-test-only/)
  assert.match(ciYaml, /app-debug\.apk\.sha256/)
  assert.match(ciYaml, /cancel-in-progress:\s*\$\{\{\s*github\.ref != 'refs\/heads\/main'\s*\}\}/)

  // Per-architecture/per-format split desktop artifacts (legacy monolithic botark-${{ matrix.os }} removed)
  assert.doesNotMatch(ciYaml, /name:\s*botark-\$\{\{\s*matrix\.os\s*\}\}/)
  for (const artifactName of [
    'botark-macos-arm64-dmg',
    'botark-macos-x64-dmg',
    'botark-macos-arm64-zip',
    'botark-macos-x64-zip',
    'botark-macos-update-metadata',
    'botark-windows-x64-setup',
    'botark-windows-x64-portable',
    'botark-windows-update-metadata',
    'botark-linux-x64-appimage',
    'botark-linux-x64-deb',
    'botark-linux-update-metadata'
  ]) {
    assert.match(ciYaml, new RegExp(`name:\\s*${artifactName}`), `Missing split artifact ${artifactName}`)
  }
  assert.match(ciYaml, /node scripts\/verify-mac-dmg\.mjs --dmg/)
  assert.match(ciYaml, /INPUT_DESKTOP_TARGETS:\s*\$\{\{\s*inputs\.desktop_package_targets\s*\}\}/)
  assert.match(ciYaml, /fromJSON\(needs\.changes\.outputs\.desktop_matrix_json\)/)

  // Core verify must have NO conditional `if:` skip
  const coreBlockMatch = ciYaml.match(/^  core-verify:\n([\s\S]*?)(?=^  [a-z-]+:|\Z)/m)
  assert.ok(coreBlockMatch, 'core-verify job block missing')
  assert.doesNotMatch(coreBlockMatch[1], /^    if:/m)
})

test('ci.yml CI Gate bash script enforces strict Fail-Closed matrix without false greens', { skip: process.platform === 'win32' }, () => {
  const ciYaml = readFileSync(resolve(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')
  const gateIdx = ciYaml.indexOf('  ci-gate:')
  assert.ok(gateIdx >= 0, 'ci-gate job not found')
  const gateSection = ciYaml.slice(gateIdx)
  const runIdx = gateSection.indexOf('        run: |\n')
  assert.ok(runIdx >= 0, 'ci-gate run block not found')
  const script = gateSection
    .slice(runIdx + '        run: |\n'.length)
    .split('\n')
    .map((line) => (line.startsWith('          ') ? line.slice(10) : line))
    .join('\n')

  const baseGreen = {
    RES_CHANGES: 'success',
    RES_CORE: 'success',
    RES_WEB: 'success',
    RES_ANDROID: 'success',
    RES_PACKAGE: 'success',
    RES_RUST_HUB: 'success',
    RES_MANAGE_VIEW: 'success',
    RUN_WEB: 'true',
    RUN_SITE: 'true',
    RUN_ANDROID: 'true',
    RUN_DESKTOP: 'true',
    RUN_RUST_HUB: 'true',
    SHOULD_RUN_SCHEDULE: 'false',
    FAIL_CLOSED: 'false',
    REASON: 'test'
  }

  const runGate = (overrides) => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-ci-gate-'))
    const summaryPath = join(dir, 'summary.md')
    try {
      const res = spawnSync('bash', ['-c', script], {
        env: {
          PATH: process.env.PATH,
          GITHUB_STEP_SUMMARY: summaryPath,
          ...baseGreen,
          ...overrides
        },
        encoding: 'utf8'
      })
      return res
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Valid pass cases
  assert.equal(runGate({}).status, 0, 'full green must pass')
  assert.equal(
    runGate({
      RUN_WEB: 'true',
      RUN_SITE: 'false',
      RUN_ANDROID: 'false',
      RUN_DESKTOP: 'false',
      RUN_RUST_HUB: 'false',
      RES_WEB: 'success',
      RES_ANDROID: 'skipped',
      RES_PACKAGE: 'skipped',
      RES_RUST_HUB: 'skipped',
      RES_MANAGE_VIEW: 'skipped'
    }).status,
    0,
    'web-only PR with android, package & rust-hub skipped must pass'
  )
  assert.equal(
    runGate({
      RUN_WEB: 'false',
      RUN_SITE: 'false',
      RUN_ANDROID: 'false',
      RUN_DESKTOP: 'false',
      RUN_RUST_HUB: 'true',
      RES_WEB: 'skipped',
      RES_ANDROID: 'skipped',
      RES_PACKAGE: 'skipped',
      RES_RUST_HUB: 'success',
      RES_MANAGE_VIEW: 'success'
    }).status,
    0,
    'pure Rust PR with web/android/package skipped and rust-hub succeeded must pass'
  )
  assert.equal(
    runGate({
      RUN_WEB: 'false',
      RUN_SITE: 'false',
      RUN_ANDROID: 'false',
      RUN_DESKTOP: 'false',
      RUN_RUST_HUB: 'false',
      RES_WEB: 'skipped',
      RES_ANDROID: 'skipped',
      RES_PACKAGE: 'skipped',
      RES_RUST_HUB: 'skipped',
      RES_MANAGE_VIEW: 'skipped',
      REASON: 'pure_brand_icons_asset_check_only(files=3)'
    }).status,
    0,
    'pure brand icon / idle schedule with all conditional jobs skipped must pass'
  )
  assert.equal(
    runGate({ FAIL_CLOSED: 'true' }).status,
    0,
    'fail_closed=true with all layers enabled and succeeded must pass'
  )

  // Fail-closed rejection cases (MUST exit non-zero)
  const mustFailCases = [
    ['changes failure', { RES_CHANGES: 'failure', RES_WEB: 'skipped', RES_ANDROID: 'skipped', RES_PACKAGE: 'skipped', RES_RUST_HUB: 'skipped', RES_MANAGE_VIEW: 'skipped' }],
    ['changes cancelled', { RES_CHANGES: 'cancelled' }],
    ['core-verify failure', { RES_CORE: 'failure' }],
    ['core-verify cancelled', { RES_CORE: 'cancelled' }],
    ['core-verify skipped', { RES_CORE: 'skipped' }],
    ['triggered web-preview skipped (false green attempt)', { RUN_WEB: 'true', RUN_SITE: 'false', RES_WEB: 'skipped' }],
    ['triggered site-only web-preview skipped', { RUN_WEB: 'false', RUN_SITE: 'true', RES_WEB: 'skipped' }],
    ['triggered web-preview failure', { RUN_WEB: 'true', RES_WEB: 'failure' }],
    ['triggered android skipped', { RUN_ANDROID: 'true', RES_ANDROID: 'skipped' }],
    ['triggered android cancelled', { RUN_ANDROID: 'true', RES_ANDROID: 'cancelled' }],
    ['triggered package failure (e.g. 1 of 3 OS failed)', { RUN_DESKTOP: 'true', RES_PACKAGE: 'failure' }],
    ['triggered package skipped', { RUN_DESKTOP: 'true', RES_PACKAGE: 'skipped' }],
    ['triggered rust-hub skipped (false green attempt)', { RUN_RUST_HUB: 'true', RES_RUST_HUB: 'skipped' }],
    ['triggered browser run failure', { RUN_RUST_HUB: 'true', RES_MANAGE_VIEW: 'failure' }],
    ['triggered rust-hub failure', { RUN_RUST_HUB: 'true', RES_RUST_HUB: 'failure' }],
    ['triggered rust-hub cancelled', { RUN_RUST_HUB: 'true', RES_RUST_HUB: 'cancelled' }],
    ['non-triggered rust-hub failed abnormally', { RUN_RUST_HUB: 'false', RES_RUST_HUB: 'failure' }],
    ['non-triggered android failed abnormally', { RUN_ANDROID: 'false', RES_ANDROID: 'failure' }],
    ['non-triggered package cancelled abnormally', { RUN_DESKTOP: 'false', RES_PACKAGE: 'cancelled' }],
    ['empty RUN_DESKTOP output must not fall through to skipped', { RUN_DESKTOP: '', RES_PACKAGE: 'skipped' }],
    ['empty RUN_RUST_HUB output must not fall through to skipped', { RUN_RUST_HUB: '', RES_RUST_HUB: 'skipped' }],
    ['malformed RUN_ANDROID output', { RUN_ANDROID: 'yes', RES_ANDROID: 'skipped' }],
    ['malformed RUN_RUST_HUB output', { RUN_RUST_HUB: 'yes', RES_RUST_HUB: 'skipped' }],
    ['fail_closed=true with desktop disabled violates invariant', { FAIL_CLOSED: 'true', RUN_DESKTOP: 'false', RES_PACKAGE: 'skipped' }],
    ['fail_closed=true with rust-hub disabled violates invariant', { FAIL_CLOSED: 'true', RUN_RUST_HUB: 'false', RES_RUST_HUB: 'skipped' }],
    ['should_run_schedule=true with android disabled violates invariant', { SHOULD_RUN_SCHEDULE: 'true', RUN_ANDROID: 'false', RES_ANDROID: 'skipped' }],
    ['should_run_schedule=true with rust-hub disabled violates invariant', { SHOULD_RUN_SCHEDULE: 'true', RUN_RUST_HUB: 'false', RES_RUST_HUB: 'skipped' }]
  ]

  for (const [label, overrides] of mustFailCases) {
    const res = runGate(overrides)
    assert.notEqual(res.status, 0, `Expected non-zero exit for: ${label}`)
  }
})

// ---------------------------------------------------------------------------
// Brand asset verifier tests
// ---------------------------------------------------------------------------

test('verifyBrandAssets passes against current repository assets in <3s', () => {
  const started = performance.now()
  const res = verifyBrandAssets(REPO_ROOT)
  const elapsedMs = performance.now() - started
  assert.equal(res.ok, true, `Expected pass, errors: ${res.errors.join('; ')}`)
  assert.ok(res.checked.length >= 4)
  assert.ok(elapsedMs < 3000, `Asset verification took ${elapsedMs}ms (budget <3000ms)`)
})

test('PNG, ICNS, ICO, and SVG validators reject corrupt payloads and accept valid headers', () => {
  // Valid minimal PNG header (512x512)
  const validPng = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(validPng, 0)
  validPng.write('IHDR', 12, 'ascii')
  validPng.writeUInt32BE(512, 16)
  validPng.writeUInt32BE(512, 20)
  assert.equal(validatePngBuffer(validPng, { minWidth: 512, minHeight: 512, requireSquare: true }).ok, true)
  assert.equal(validatePngBuffer(Buffer.from('not-a-png')).ok, false)

  // Valid minimal ICNS header
  const validIcns = Buffer.alloc(16)
  validIcns.write('icns', 0, 'ascii')
  validIcns.writeUInt32BE(16, 4)
  assert.equal(validateIcnsBuffer(validIcns).ok, true)
  validIcns.writeUInt32BE(999, 4)
  assert.equal(validateIcnsBuffer(validIcns).ok, false)

  // Valid minimal ICO header (1 image, 4 bytes payload starting at offset 22)
  const validIco = Buffer.alloc(26)
  validIco.writeUInt16LE(0, 0) // reserved
  validIco.writeUInt16LE(1, 2) // icon type
  validIco.writeUInt16LE(1, 4) // count
  validIco.writeUInt32LE(4, 6 + 8) // bytesInRes
  validIco.writeUInt32LE(22, 6 + 12) // imageOffset
  assert.equal(validateIcoBuffer(validIco).ok, true)
  validIco.writeUInt32LE(999, 6 + 8) // out-of-bounds
  assert.equal(validateIcoBuffer(validIco).ok, false)

  // SVG checks
  assert.equal(validateSvgContent('<svg viewBox="0 0 16 16"></svg>').ok, true)
  assert.equal(validateSvgContent('<svg><script>alert(1)</script></svg>').ok, false)
  assert.equal(validateSvgContent('<div>nope</div>').ok, false)

  // HTML icon link extraction ignores external URLs
  const hrefs = extractHtmlIconHrefs(`
    <link rel="icon" type="image/svg+xml" href="./favicon.svg" />
    <link rel="apple-touch-icon" href="./logo.png" />
    <link rel="icon" href="https://example.com/icon.png" />
    <link rel="stylesheet" href="./style.css" />
  `)
  assert.deepEqual(hrefs, ['./favicon.svg', './logo.png'])
})
