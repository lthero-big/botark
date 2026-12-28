#!/usr/bin/env node
/**
 * Fail-closed CI change classifier and 24-hour schedule gate for BotArk.
 *
 * Designed for RHEA-644 Stage B layered CI:
 *   - Pure Web/UI changes -> web-preview only (skip Android & 3-OS Desktop Package).
 *   - Pure `build/icon.*` changes (without packaging config changes) -> handled by
 *     `<3s` `verify-brand-assets.mjs` in Core Verify; do NOT trigger 3-OS Desktop Package.
 *   - `electron-builder.config.cjs`, `electron.vite.config.ts`, `src/preload/`, `resources/`,
 *     `package.json`, `package-lock.json`, `.github/workflows/ci.yml`, `scripts/ci-classify-changes.mjs`
 *     -> trigger 3-OS Desktop Package.
 *   - `android/` or `scripts/android-version.mjs` or `package.json` -> trigger Android build.
 *   - Labels (`ci:package-desktop`, `ci:android`, `ci:web`, `ci:full`) and branches
 *     (`integration/*`, `rc/*`, `release/*`) force the corresponding layers.
 *   - `workflow_dispatch` honors explicit boolean inputs.
 *   - `schedule` runs full regression ONLY if `main` has >=1 commit within the last 24h
 *     (fail-closed to full run if the commit check errors).
 *   - Fail-closed fallback: API error, 0 changed files, >=300 files (API truncation risk),
 *     zero `beforeSha` on push, or unknown event ALWAYS enables all layers.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MAX_SAFE_FILE_COUNT = 300
export const SCHEDULE_LOOKBACK_MS = 24 * 60 * 60 * 1000

const DESKTOP_MATRIX_ENTRIES = {
  macosAll: {
    os: 'macos-latest',
    target: '--mac',
    arch_mode: 'all',
    update_file: 'latest-mac.yml'
  },
  macosArm64: {
    os: 'macos-latest',
    target: '--mac --arm64',
    arch_mode: 'arm64',
    update_file: 'latest-mac.yml'
  },
  windowsX64: {
    os: 'windows-latest',
    target: '--win',
    arch_mode: 'x64',
    update_file: 'latest.yml'
  },
  linuxX64: {
    os: 'ubuntu-latest',
    target: '--linux',
    arch_mode: 'x64',
    update_file: 'latest-linux.yml'
  }
}

export const VALID_DESKTOP_PACKAGE_TARGETS = [
  'all',
  'macos-arm64-dmg',
  'macos-arm64-and-windows',
  'macos-and-windows',
  'macos-all',
  'windows-x64',
  'linux-x64'
]

export function resolveDesktopPackageTargets(rawTarget) {
  const normalized = String(rawTarget || '').trim()
  if (VALID_DESKTOP_PACKAGE_TARGETS.includes(normalized)) {
    return normalized
  }
  return 'all'
}

export function buildDesktopPackageMatrix(target = 'all') {
  switch (resolveDesktopPackageTargets(target)) {
    case 'macos-arm64-dmg':
      return [DESKTOP_MATRIX_ENTRIES.macosArm64]
    case 'macos-arm64-and-windows':
      return [DESKTOP_MATRIX_ENTRIES.macosArm64, DESKTOP_MATRIX_ENTRIES.windowsX64]
    case 'macos-and-windows':
      return [DESKTOP_MATRIX_ENTRIES.macosAll, DESKTOP_MATRIX_ENTRIES.windowsX64]
    case 'macos-all':
      return [DESKTOP_MATRIX_ENTRIES.macosAll]
    case 'windows-x64':
      return [DESKTOP_MATRIX_ENTRIES.windowsX64]
    case 'linux-x64':
      return [DESKTOP_MATRIX_ENTRIES.linuxX64]
    case 'all':
    default:
      return [
        DESKTOP_MATRIX_ENTRIES.macosAll,
        DESKTOP_MATRIX_ENTRIES.windowsX64,
        DESKTOP_MATRIX_ENTRIES.linuxX64
      ]
  }
}

const FULL_BRANCH_RE = /^(integration|rc|release)\//
const PURE_BUILD_ICON_RE = /^build\/icon\.[^/]+$/
const WORKFLOW_SELF_RE = /^(\.github\/workflows\/ci\.yml|scripts\/ci-classify-changes\.mjs)$/

const WEB_PATH_RE =
  /^(src\/renderer\/|src\/shared\/|src\/main\/hubPrototype\/|scripts\/hub-lab\/|scripts\/start-isolated-web-preview\.|vite\.web\.config\.mts$|vite\.shared\.mts$|tsconfig\.web\.json$|package\.json$|package-lock\.json$)/

const SITE_PATH_RE =
  /^(site\/|vite\.site\.config\.mts$|vite\.shared\.mts$|src\/renderer\/src\/components\/ui\/(GrokBotMark\.tsx|grokMotionEngine\.)|package\.json$|package-lock\.json$)/

const ANDROID_PATH_RE = /^(android\/|scripts\/android-version\.mjs$|package\.json$)/

const DESKTOP_PACKAGE_PATH_RE =
  /^(electron-builder\.config\.cjs$|electron\.vite\.config\.ts$|tsconfig\.node\.json$|src\/main\/(index|updater|updateCheck|appIcon|portableDataDir|webContentsViewManager|settingsMenu)\.ts$|src\/preload\/|resources\/|scripts\/(mac-adhoc-sign|verify-mac-dmg)\.mjs$|package\.json$|package-lock\.json$|\.github\/workflows\/ci\.yml$|scripts\/ci-classify-changes\.mjs$)/

const RUST_HUB_PATH_RE = /^(rust\/|tests\/rust-hub-compat\/|scripts\/rust-hub-lab\/)/

function makeFullResult(reason, extra = {}) {
  const desktopTargets = 'all'
  return {
    run_web: true,
    run_site: true,
    run_android: true,
    run_desktop_package: true,
    run_rust_hub: true,
    desktop_package_targets: desktopTargets,
    desktop_matrix_json: JSON.stringify(buildDesktopPackageMatrix(desktopTargets)),
    should_run_schedule: extra.should_run_schedule ?? false,
    fail_closed: extra.fail_closed ?? false,
    reason
  }
}

export function hasRecentCommitsWithin24h(commitTimestamps, nowMs = Date.now()) {
  if (!Array.isArray(commitTimestamps) || commitTimestamps.length === 0) {
    return false
  }
  const cutoffMs = nowMs - SCHEDULE_LOOKBACK_MS
  return commitTimestamps.some((ts) => {
    const parsed = typeof ts === 'number' ? ts : Date.parse(String(ts))
    return Number.isFinite(parsed) && parsed >= cutoffMs && parsed <= nowMs + 60_000
  })
}

export function classifyChangedFiles(files, options = {}) {
  const { labels = [], headRef = '', diffError = null } = options

  if (diffError) {
    return makeFullResult('diff_api_error_fail_closed', { fail_closed: true })
  }
  if (!Array.isArray(files) || files.length === 0) {
    return makeFullResult('empty_file_list_fail_closed', { fail_closed: true })
  }
  if (files.length >= MAX_SAFE_FILE_COUNT) {
    return makeFullResult(`file_limit_${MAX_SAFE_FILE_COUNT}_fail_closed`, { fail_closed: true })
  }

  const normalizedFiles = files
    .map((f) => String(f).trim().replace(/^\/+/, ''))
    .filter(Boolean)
  if (normalizedFiles.length === 0) {
    return makeFullResult('empty_file_list_fail_closed', { fail_closed: true })
  }

  const labelSet = new Set(Array.isArray(labels) ? labels.map(String) : [])
  const forceFull = labelSet.has('ci:full') || FULL_BRANCH_RE.test(String(headRef || ''))
  if (forceFull) {
    const trigger = labelSet.has('ci:full') ? 'label:ci:full' : `branch:${headRef}`
    return makeFullResult(`forced_full(${trigger})`)
  }

  const forceDesktop = labelSet.has('ci:package-desktop')
  const forceAndroid = labelSet.has('ci:android')
  const forceWeb = labelSet.has('ci:web')
  const forceRustHub = labelSet.has('ci:rust')

  const matchAny = (re) => normalizedFiles.some((f) => re.test(f))

  if (matchAny(WORKFLOW_SELF_RE)) {
    return makeFullResult(`workflow_changed_full_verify(files=${normalizedFiles.length})`)
  }

  const runWeb = forceWeb || matchAny(WEB_PATH_RE)
  const runSite = forceWeb || matchAny(SITE_PATH_RE)
  const runAndroid = forceAndroid || matchAny(ANDROID_PATH_RE)
  // Pure `build/icon.*` files do NOT match DESKTOP_PACKAGE_PATH_RE; they are verified
  // in <3s by `scripts/verify-brand-assets.mjs` inside Core Verify.
  const runDesktopPackage =
    forceDesktop ||
    normalizedFiles.some((f) => !PURE_BUILD_ICON_RE.test(f) && DESKTOP_PACKAGE_PATH_RE.test(f))
  const runRustHub = forceRustHub || matchAny(RUST_HUB_PATH_RE)

  const onlyBuildIcons = normalizedFiles.every((f) => PURE_BUILD_ICON_RE.test(f))
  const reason = onlyBuildIcons
    ? `pure_brand_icons_asset_check_only(files=${normalizedFiles.length})`
    : `files=${normalizedFiles.length},web=${runWeb},site=${runSite},android=${runAndroid},desktop=${runDesktopPackage},rustHub=${runRustHub}`

  return {
    run_web: runWeb,
    run_site: runSite,
    run_android: runAndroid,
    run_desktop_package: runDesktopPackage,
    run_rust_hub: runRustHub,
    desktop_package_targets: 'all',
    desktop_matrix_json: JSON.stringify(buildDesktopPackageMatrix('all')),
    should_run_schedule: false,
    fail_closed: false,
    reason
  }
}

export function classifyEvent(context) {
  const {
    eventName,
    files = null,
    diffError = null,
    labels = [],
    headRef = '',
    beforeSha = '',
    dispatchInputs = {},
    recentCommitTimestamps = null,
    scheduleError = null,
    nowMs = Date.now()
  } = context || {}

  if (eventName === 'workflow_dispatch') {
    const toBool = (v, fallback) => {
      if (typeof v === 'boolean') return v
      if (v === 'true') return true
      if (v === 'false') return false
      return fallback
    }
    const runWeb = toBool(dispatchInputs.run_web_preview, true)
    const runAndroid = toBool(dispatchInputs.run_android, false)
    const runDesktop = toBool(dispatchInputs.run_desktop_package, false)
    const runRustHub = toBool(dispatchInputs.run_rust_hub, false)
    const desktopTargets = resolveDesktopPackageTargets(dispatchInputs.desktop_package_targets)
    return {
      run_web: runWeb,
      run_site: runWeb,
      run_android: runAndroid,
      run_desktop_package: runDesktop,
      run_rust_hub: runRustHub,
      desktop_package_targets: desktopTargets,
      desktop_matrix_json: JSON.stringify(buildDesktopPackageMatrix(desktopTargets)),
      should_run_schedule: false,
      fail_closed: false,
      reason: `workflow_dispatch(web=${runWeb},android=${runAndroid},desktop=${runDesktop},desktopTargets=${desktopTargets},rustHub=${runRustHub})`
    }
  }

  if (eventName === 'schedule') {
    if (scheduleError) {
      return makeFullResult('schedule_api_error_fail_closed', {
        should_run_schedule: true,
        fail_closed: true
      })
    }
    if (!Array.isArray(recentCommitTimestamps)) {
      return makeFullResult('schedule_missing_timestamps_fail_closed', {
        should_run_schedule: true,
        fail_closed: true
      })
    }
    if (hasRecentCommitsWithin24h(recentCommitTimestamps, nowMs)) {
      return makeFullResult('schedule_recent_commits_24h', {
        should_run_schedule: true,
        fail_closed: false
      })
    }
    return {
      run_web: false,
      run_site: false,
      run_android: false,
      run_desktop_package: false,
      run_rust_hub: false,
      desktop_package_targets: 'all',
      desktop_matrix_json: JSON.stringify(buildDesktopPackageMatrix('all')),
      should_run_schedule: false,
      fail_closed: false,
      reason: 'schedule_no_commits_24h'
    }
  }

  if (eventName === 'push') {
    if (!beforeSha || /^0+$/.test(String(beforeSha))) {
      return makeFullResult('zero_before_sha_fail_closed', { fail_closed: true })
    }
    return classifyChangedFiles(files, { labels, headRef, diffError })
  }

  if (eventName === 'pull_request' || eventName === 'pull_request_target') {
    return classifyChangedFiles(files, { labels, headRef, diffError })
  }

  return makeFullResult(`unknown_event_${String(eventName || 'empty')}_fail_closed`, {
    fail_closed: true
  })
}

export function formatGitHubOutputs(result) {
  const desktopTargets = resolveDesktopPackageTargets(result.desktop_package_targets)
  const matrixJson = result.desktop_matrix_json || JSON.stringify(buildDesktopPackageMatrix(desktopTargets))
  return [
    `run_web=${Boolean(result.run_web)}`,
    `run_site=${Boolean(result.run_site)}`,
    `run_android=${Boolean(result.run_android)}`,
    `run_desktop_package=${Boolean(result.run_desktop_package)}`,
    `run_rust_hub=${Boolean(result.run_rust_hub)}`,
    `desktop_package_targets=${desktopTargets}`,
    `desktop_matrix_json=${String(matrixJson).replace(/[\r\n]+/g, '')}`,
    `should_run_schedule=${Boolean(result.should_run_schedule)}`,
    `fail_closed=${Boolean(result.fail_closed)}`,
    `reason=${String(result.reason).replace(/[\r\n]+/g, ' ')}`
  ].join('\n')
}

function queryGitHub(args) {
  const gh = process.env.MULTICA_GH_PATH || 'gh'
  return execFileSync(gh, args, { encoding: 'utf8' })
}

export function resolveEventFromEnv(env = process.env, options = {}) {
  const runGh = options.queryGitHub || queryGitHub
  const eventName = env.EVENT_NAME || env.GITHUB_EVENT_NAME || ''
  const repo = env.GITHUB_REPOSITORY || ''
  const headRef = env.HEAD_REF || env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || ''
  const beforeSha = env.BEFORE_SHA || ''
  const headSha = env.HEAD_SHA || env.GITHUB_SHA || ''
  const prNumber = env.PR_NUMBER || ''
  let labels = []
  let labelsError = null
  if (env.LABELS_JSON && env.LABELS_JSON.trim() !== '' && env.LABELS_JSON.trim() !== 'null') {
    try {
      const parsed = JSON.parse(env.LABELS_JSON)
      if (!Array.isArray(parsed)) {
        throw new Error('LABELS_JSON is not an array')
      }
      labels = parsed
    } catch (err) {
      labelsError = err
    }
  }

  if (eventName === 'workflow_dispatch') {
    return classifyEvent({
      eventName,
      dispatchInputs: {
        run_web_preview: env.INPUT_WEB,
        run_android: env.INPUT_ANDROID,
        run_desktop_package: env.INPUT_DESKTOP,
        desktop_package_targets: env.INPUT_DESKTOP_TARGETS,
        run_rust_hub: env.INPUT_RUST_HUB
      }
    })
  }

  if (eventName === 'schedule') {
    try {
      if (!repo) {
        throw new Error('Missing GITHUB_REPOSITORY')
      }
      const sinceIso = new Date(Date.now() - SCHEDULE_LOOKBACK_MS).toISOString()
      const raw = runGh([
        'api',
        `repos/${repo}/commits?sha=main&since=${encodeURIComponent(sinceIso)}&per_page=1`,
        '--jq',
        '[.[].commit.committer.date]'
      ])
      const timestamps = JSON.parse(raw || '[]')
      return classifyEvent({ eventName, recentCommitTimestamps: timestamps })
    } catch (err) {
      console.error('[ci-classify] schedule commit check failed, falling back to fail-closed:', err.message)
      return classifyEvent({ eventName, scheduleError: err })
    }
  }

  if (eventName === 'pull_request' || eventName === 'pull_request_target') {
    if (labelsError) {
      console.error('[ci-classify] LABELS_JSON parse failed, falling back to fail-closed:', labelsError.message)
      return classifyEvent({ eventName, diffError: labelsError, labels: [], headRef })
    }
    try {
      if (!repo || !prNumber) {
        throw new Error('Missing GITHUB_REPOSITORY or PR_NUMBER')
      }
      const raw = runGh([
        'api',
        '--paginate',
        `repos/${repo}/pulls/${prNumber}/files?per_page=100`,
        '--jq',
        '.[].filename'
      ])
      const files = raw.split('\n').map((s) => s.trim()).filter(Boolean)
      return classifyEvent({ eventName, files, labels, headRef })
    } catch (err) {
      console.error('[ci-classify] PR file diff failed, falling back to fail-closed:', err.message)
      return classifyEvent({ eventName, diffError: err, labels, headRef })
    }
  }

  if (eventName === 'push') {
    if (!beforeSha || /^0+$/.test(beforeSha)) {
      return classifyEvent({ eventName, beforeSha, headRef })
    }
    try {
      if (!repo || !headSha) {
        throw new Error('Missing GITHUB_REPOSITORY or HEAD_SHA')
      }
      const raw = runGh([
        'api',
        `repos/${repo}/compare/${beforeSha}...${headSha}`,
        '--jq',
        '.files[].filename'
      ])
      const files = raw.split('\n').map((s) => s.trim()).filter(Boolean)
      return classifyEvent({ eventName, files, beforeSha, headRef })
    } catch (err) {
      console.error('[ci-classify] push compare failed, falling back to fail-closed:', err.message)
      return classifyEvent({ eventName, beforeSha, diffError: err, headRef })
    }
  }

  return classifyEvent({ eventName })
}

const isMain =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])

if (isMain) {
  const result = resolveEventFromEnv(process.env)
  const outputText = formatGitHubOutputs(result)
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${outputText}\n`)
  }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(outputText)
  }
}
