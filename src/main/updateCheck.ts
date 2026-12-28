/** Pure decision for the GitHub "latest release" check (testable without Electron). */

export const FORK_GITHUB_OWNER = 'lthero-big'
export const FORK_GITHUB_REPO = 'botark'
export const ISOLATED_TRIAL_UPDATE_MESSAGE =
  '当前为隔离试用包（lthero-big/botark），已默认关闭自动更新；如需升级请手动下载新版安装包'

export interface PackagedUpdatePolicy {
  schemaVersion?: number
  channel?: string
  autoUpdateEnabled?: boolean
  githubOwner?: string
  githubRepo?: string
}

export interface AutoUpdatePolicyResolution {
  autoUpdateEnabled: boolean
  isolatedTrial: boolean
  reason: 'env-disabled' | 'env-enabled' | 'isolated-trial-default-off' | 'default-enabled'
}

function parseAutoUpdateFlag(value: string | undefined): boolean | null {
  if (value == null) return null
  const normalized = value.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') return true
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') return false
  return null
}

/**
 * Determine whether automatic update checks/downloads/installs are enabled.
 * Isolated trial builds (`resources/update-policy.json` with `autoUpdateEnabled: false`
 * or `channel: 'isolated-trial'`) default to disabled unless explicitly opted back in
 * with `BOTARK_AUTO_UPDATE_ENABLED=1`.
 */
export function resolveAutoUpdatePolicy(
  env: Readonly<Record<string, string | undefined>>,
  packagedPolicy: PackagedUpdatePolicy | null
): AutoUpdatePolicyResolution {
  const isTrialPolicy = Boolean(
    packagedPolicy &&
    (packagedPolicy.autoUpdateEnabled === false || packagedPolicy.channel === 'isolated-trial')
  )
  const envOverride = parseAutoUpdateFlag(env['BOTARK_AUTO_UPDATE_ENABLED'])
  if (envOverride === false) {
    return { autoUpdateEnabled: false, isolatedTrial: isTrialPolicy, reason: 'env-disabled' }
  }
  if (envOverride === true) {
    return { autoUpdateEnabled: true, isolatedTrial: isTrialPolicy, reason: 'env-enabled' }
  }
  if (isTrialPolicy) {
    return { autoUpdateEnabled: false, isolatedTrial: true, reason: 'isolated-trial-default-off' }
  }
  return { autoUpdateEnabled: true, isolatedTrial: false, reason: 'default-enabled' }
}

export type LatestReleaseOutcome =
  | { type: 'not-available' }
  | { type: 'available'; version: string; releaseNotes?: string }
  | { type: 'error'; message: string }

interface ParsedSemver {
  core: [number, number, number]
  prerelease: Array<number | string>
}

function parseSemver(version: string): ParsedSemver | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(version.trim())
  if (!match) return null
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease }
}

/** Semver 2.0 precedence: a stable release outranks its own prereleases; build metadata is ignored. */
export function isNewerVersion(remote: string, current: string): boolean {
  const r = parseSemver(remote)
  const c = parseSemver(current)
  if (!r) return false
  if (!c) return true
  for (let i = 0; i < 3; i++) {
    if (r.core[i]! > c.core[i]!) return true
    if (r.core[i]! < c.core[i]!) return false
  }
  if (r.prerelease.length === 0 && c.prerelease.length === 0) return false
  if (r.prerelease.length === 0) return true
  if (c.prerelease.length === 0) return false
  const len = Math.max(r.prerelease.length, c.prerelease.length)
  for (let i = 0; i < len; i++) {
    const ri = r.prerelease[i]
    const ci = c.prerelease[i]
    if (ri === undefined) return false
    if (ci === undefined) return true
    if (ri === ci) continue
    if (typeof ri === 'number' && typeof ci === 'number') return ri > ci
    if (typeof ri === 'number') return false
    if (typeof ci === 'number') return true
    return ri > ci
  }
  return false
}

export function interpretLatestRelease(
  res: { status: number; ok: boolean },
  data: unknown,
  currentVersion: string,
  isNewer: (remote: string, current: string) => boolean
): LatestReleaseOutcome {
  // 404 on /releases/latest: nothing published yet, so genuinely up to date.
  if (res.status === 404) return { type: 'not-available' }
  if (!res.ok) {
    const why =
      res.status === 403 || res.status === 429 ? '，GitHub 限流了，稍后再试' : res.status >= 500 ? '，GitHub 暂时不可用' : ''
    return { type: 'error', message: `检查更新失败（HTTP ${res.status}${why}）` }
  }
  const malformed: LatestReleaseOutcome = { type: 'error', message: '检查更新失败（无法读取 GitHub 发布信息）' }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return malformed
  const { tag_name, name, body, draft, prerelease } = data as Record<string, unknown>
  if (
    (tag_name !== undefined && typeof tag_name !== 'string') ||
    (name != null && typeof name !== 'string') ||
    (body != null && typeof body !== 'string') ||
    (draft !== undefined && typeof draft !== 'boolean') ||
    (prerelease !== undefined && typeof prerelease !== 'boolean')
  ) return malformed
  const version = tag_name || name
  if (!version) return { type: 'error', message: '检查更新失败（发布信息里没有版本号）' }
  const parsed = parseSemver(version)
  if (!parsed) return malformed
  // Guard on the semver tag itself too: a release tagged -beta/-rc without the
  // GitHub "pre-release" checkbox must never be pushed to stable installs.
  if (draft || prerelease || parsed.prerelease.length > 0) return { type: 'not-available' }
  const remote = version.trim().replace(/^v/i, '')
  if (isNewer(remote, currentVersion)) {
    return { type: 'available', version: remote, releaseNotes: body ?? undefined }
  }
  return { type: 'not-available' }
}

export function checkFailedMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return /timeout|aborted/i.test(raw) ? '检查更新超时，请检查网络后重试' : `检查更新失败：${raw}`
}

/**
 * Whether `electron-updater` can replace the running packaged binary in place.
 * On Linux only AppImage builds (which set `APPIMAGE`) support self-update;
 * system packages such as `.deb` must fall back to opening the release page.
 */
export function canPlatformAutoInstall(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  macCodeSigned: boolean,
  autoUpdateEnabled = true
): boolean {
  if (!autoUpdateEnabled) return false
  if (platform === 'darwin') return macCodeSigned
  if (platform === 'linux') return Boolean(env['APPIMAGE']?.trim())
  return true
}
