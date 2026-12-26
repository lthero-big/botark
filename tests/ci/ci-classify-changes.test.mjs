import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MAX_SAFE_FILE_COUNT,
  SCHEDULE_LOOKBACK_MS,
  classifyChangedFiles,
  classifyEvent,
  formatGitHubOutputs,
  hasRecentCommitsWithin24h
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
  assert.equal(res.fail_closed, false)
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
  }
})

test('workflow_dispatch honors explicit boolean inputs', () => {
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
  assert.equal(res.fail_closed, false)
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

  const errored = classifyEvent({
    eventName: 'schedule',
    scheduleError: new Error('GitHub API 503'),
    nowMs
  })
  assert.equal(errored.should_run_schedule, true)
  assert.equal(errored.run_desktop_package, true)
  assert.equal(errored.run_android, true)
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
  assert.match(formatted, /^fail_closed=false$/m)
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
