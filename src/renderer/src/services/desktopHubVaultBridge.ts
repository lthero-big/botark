import {
  SERVER_NOT_REMOVED,
  type DesktopServerAbortScopeInput,
  type DesktopServerEndedLogin,
  type DesktopServerProfilesBridge,
  type DesktopServerSessionStatusView
} from '@shared/desktopServerBridge'
import { WITHDRAWAL_NOT_SAVED } from '@shared/manageSync'

export interface DesktopBridgeSessionLike {
  readonly accountId: string
  readonly deviceId: string
  readonly deviceKeyFingerprint: string
  readonly sessionId: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly accessExpiresAtMs: number
  readonly refreshExpiresAtMs: number
  readonly scopes: readonly string[]
}

export interface DesktopBridgeProfileLike<TAccount extends DesktopBridgeSessionLike = DesktopBridgeSessionLike> {
  readonly hubId: string | null
  readonly displayName: string
  readonly endpointUrl: string
  readonly accounts: readonly TAccount[]
}

/**
 * In-memory sentinel placed in `PairedAccountSession.accessToken` / `refreshToken`
 * ONLY after credentials have been verified encrypted inside Electron main-process
 * `safeStorage`. Never persisted as a raw secret and never accepted as a real Bearer
 * token outside the controlled main-process proxy.
 */
export const DESKTOP_VAULT_TOKEN_SENTINEL = '__botark_desktop_safe_storage__' as const

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

const verifiedVaultScopes = new Set<string>()
const endpointToHubId = new Map<string, string>()
const activeAccountByHubId = new Map<string, string>()

function makeScopeKey(hubId: string, accountId: string): string {
  return `${hubId.trim()}::${accountId.trim()}`
}

function normalizeOrigin(endpointUrl: string): string | null {
  try {
    const parsed = new URL(endpointUrl.trim())
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}`
  } catch {
    return null
  }
}

export function isLoopbackEndpoint(endpointUrl: string): boolean {
  try {
    const parsed = new URL(endpointUrl.trim())
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

export function getDesktopServerProfilesBridge(): DesktopServerProfilesBridge | undefined {
  const w = (globalThis as {
    window?: {
      electron?: { serverProfiles?: DesktopServerProfilesBridge }
      api?: { serverProfiles?: DesktopServerProfilesBridge }
    }
  }).window
  if (!w) return undefined
  return w.electron?.serverProfiles ?? w.api?.serverProfiles
}

export function isDesktopVaultTokenSentinel(value: string | undefined | null): boolean {
  return value === DESKTOP_VAULT_TOKEN_SENTINEL
}

export function isScopeVerifiedInDesktopVault(hubId: string, accountId: string): boolean {
  return verifiedVaultScopes.has(makeScopeKey(hubId, accountId))
}

export function markScopeVerifiedInDesktopVault(hubId: string, accountId: string): void {
  if (!hubId.trim() || !accountId.trim()) return
  verifiedVaultScopes.add(makeScopeKey(hubId, accountId))
}

export function registerDesktopProxyEndpoint(
  hubId: string,
  endpointUrl: string,
  accountId?: string
): void {
  const origin = normalizeOrigin(endpointUrl)
  if (!origin || !hubId.trim()) return
  const cleanHubId = hubId.trim()
  for (const [existingOrigin, mappedHubId] of Array.from(endpointToHubId.entries())) {
    if (mappedHubId === cleanHubId && existingOrigin !== origin) {
      endpointToHubId.delete(existingOrigin)
    }
  }
  endpointToHubId.set(origin, cleanHubId)
  if (accountId?.trim()) {
    activeAccountByHubId.set(cleanHubId, accountId.trim())
  }
}

export function resolveDesktopProxyHubId(rawUrl: string): string | null {
  const origin = normalizeOrigin(rawUrl)
  if (!origin) return null
  return endpointToHubId.get(origin) ?? null
}

export function resolveDesktopActiveAccountId(hubId: string): string | null {
  return activeAccountByHubId.get(hubId.trim()) ?? null
}

export function resetDesktopVaultBridgeStateForTest(): void {
  verifiedVaultScopes.clear()
  endpointToHubId.clear()
  activeAccountByHubId.clear()
  latestSelection = undefined
}

/**
 * Strips sensitive tokens before writing `botark.hub.client.v1` to `localStorage`
 * in Electron desktop mode:
 * - Any session using `DESKTOP_VAULT_TOKEN_SENTINEL` or verified in `safeStorage`
 *   is written with empty `accessToken`/`refreshToken` (zero plaintext on disk).
 * - Unmigrated legacy plaintext sessions are intentionally NOT wiped until
 *   `migrateAndHydrateDesktopVaultSessions` verifies encrypted persistence, so
 *   a `safeStorage` failure never destroys the user's login.
 */
export function stripTokensForDesktopLocalStorage<
  TAccount extends DesktopBridgeSessionLike,
  TProfile extends DesktopBridgeProfileLike<TAccount>
>(profiles: readonly TProfile[]): TProfile[] {
  if (!getDesktopServerProfilesBridge()) {
    return [...profiles]
  }
  return profiles.map((profile) => {
    const hubId = profile.hubId?.trim() || ''
    return {
      ...profile,
      accounts: profile.accounts.map((account) => {
        const verified =
          isDesktopVaultTokenSentinel(account.accessToken) ||
          isDesktopVaultTokenSentinel(account.refreshToken) ||
          (Boolean(hubId) && verifiedVaultScopes.has(makeScopeKey(hubId, account.accountId)))
        if (!verified) {
          return account
        }
        return {
          ...account,
          accessToken: '',
          refreshToken: ''
        }
      })
    }
  })
}

export async function syncDesktopProfileToMain(
  profile: Pick<DesktopBridgeProfileLike, 'hubId' | 'displayName' | 'endpointUrl'> & {
    readonly activeAccountId?: string
    readonly deviceId?: string
  },
  bridgeOverride?: DesktopServerProfilesBridge
): Promise<{ ok: boolean; error?: string }> {
  const bridge = bridgeOverride ?? getDesktopServerProfilesBridge()
  if (!bridge) return { ok: true }
  const hubId = profile.hubId?.trim()
  if (!hubId) return { ok: true }

  try {
    const res = await bridge.upsert({
      hubId,
      displayName: profile.displayName,
      endpointUrl: profile.endpointUrl,
      kind: 'standalone_hub',
      allowIsolatedLoopback: isLoopbackEndpoint(profile.endpointUrl),
      ...(profile.activeAccountId ? { activeAccountId: profile.activeAccountId } : {}),
      ...(profile.deviceId ? { deviceId: profile.deviceId } : {})
    })
    if (res.ok) {
      registerDesktopProxyEndpoint(hubId, profile.endpointUrl, profile.activeAccountId)
      return { ok: true }
    }
    return { ok: false, error: res.message ?? res.code }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function saveDesktopSessionToVault(
  profile: Pick<DesktopBridgeProfileLike, 'hubId' | 'displayName' | 'endpointUrl'>,
  session: DesktopBridgeSessionLike,
  bridgeOverride?: DesktopServerProfilesBridge
): Promise<{ ok: true; status: DesktopServerSessionStatusView } | { ok: false; error: string }> {
  const bridge = bridgeOverride ?? getDesktopServerProfilesBridge()
  if (!bridge) {
    return { ok: false, error: 'Desktop safeStorage bridge unavailable.' }
  }
  const hubId = profile.hubId?.trim()
  if (!hubId) {
    return { ok: false, error: 'Hub profile is missing hubId.' }
  }

  try {
    const health = await bridge.getStorageHealth()
    if (!health.available) {
      return { ok: false, error: health.reason ?? 'OS keychain encryption (safeStorage) is unavailable.' }
    }

    const synced = await syncDesktopProfileToMain(
      {
        hubId,
        displayName: profile.displayName,
        endpointUrl: profile.endpointUrl,
        activeAccountId: session.accountId,
        deviceId: session.deviceId
      },
      bridge
    )
    if (!synced.ok) {
      return { ok: false, error: synced.error ?? 'Failed to register desktop Hub profile.' }
    }

    await bridge.saveSession({
      hubId,
      accountId: session.accountId,
      deviceId: session.deviceId,
      deviceKeyFingerprint: session.deviceKeyFingerprint,
      sessionId: session.sessionId,
      accessToken: session.accessToken,
      ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
      accessExpiresAtMs: session.accessExpiresAtMs,
      refreshExpiresAtMs: session.refreshExpiresAtMs,
      scopes: [...session.scopes]
    })

    // Strict verification before clearing any legacy plaintext token:
    const verified = await bridge.getSessionStatus({ hubId, accountId: session.accountId })
    if (!verified.hasSession || verified.deviceId !== session.deviceId) {
      return { ok: false, error: 'Encrypted session verification failed after safeStorage write.' }
    }

    verifiedVaultScopes.add(makeScopeKey(hubId, session.accountId))
    return { ok: true, status: verified }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export interface DesktopVaultMigrationSummary<
  TProfile extends DesktopBridgeProfileLike = DesktopBridgeProfileLike
> {
  readonly ok: boolean
  readonly storageAvailable: boolean
  readonly migratedScopes: readonly string[]
  readonly hydratedScopes: readonly string[]
  readonly failedScopes: readonly string[]
  readonly updatedProfiles: TProfile[]
  readonly error?: string
}

/**
 * Controlled legacy `localStorage` → `safeStorage` migration & restart hydration:
 * 1. Checks `safeStorage` health first (fail-closed if unavailable; preserves legacy login).
 * 2. Migrates any plaintext legacy session via `saveSession` + `getSessionStatus` verification.
 * 3. Only swaps an account to `DESKTOP_VAULT_TOKEN_SENTINEL` AFTER encrypted verification succeeds.
 * 4. Hydrates already-migrated sessions (`accessToken === ''`) when `getSessionStatus` confirms
 *    an active encrypted record in main-process `safeStorage`.
 */
export async function migrateAndHydrateDesktopVaultSessions<
  TAccount extends DesktopBridgeSessionLike,
  TProfile extends DesktopBridgeProfileLike<TAccount>
>(
  profiles: readonly TProfile[],
  bridgeOverride?: DesktopServerProfilesBridge
): Promise<DesktopVaultMigrationSummary<TProfile>> {
  const bridge = bridgeOverride ?? getDesktopServerProfilesBridge()
  if (!bridge) {
    return {
      ok: true,
      storageAvailable: false,
      migratedScopes: [],
      hydratedScopes: [],
      failedScopes: [],
      updatedProfiles: [...profiles]
    }
  }

  let health: { available: boolean; reason?: string }
  try {
    health = await bridge.getStorageHealth()
  } catch (error) {
    return {
      ok: false,
      storageAvailable: false,
      migratedScopes: [],
      hydratedScopes: [],
      failedScopes: profiles.flatMap((p) =>
        p.hubId ? p.accounts.map((a) => makeScopeKey(p.hubId!, a.accountId)) : []
      ),
      updatedProfiles: [...profiles],
      error: error instanceof Error ? error.message : String(error)
    }
  }

  if (!health.available) {
    return {
      ok: false,
      storageAvailable: false,
      migratedScopes: [],
      hydratedScopes: [],
      failedScopes: profiles.flatMap((p) =>
        p.hubId ? p.accounts.map((a) => makeScopeKey(p.hubId!, a.accountId)) : []
      ),
      updatedProfiles: [...profiles],
      error: health.reason ?? 'OS keychain encryption (safeStorage) is unavailable.'
    }
  }

  const migratedScopes: string[] = []
  const hydratedScopes: string[] = []
  const failedScopes: string[] = []
  const updatedProfiles: TProfile[] = []
  let firstError: string | undefined

  for (const profile of profiles) {
    const hubId = profile.hubId?.trim()
    if (!hubId) {
      updatedProfiles.push(profile)
      continue
    }

    await syncDesktopProfileToMain(profile, bridge)
    const nextAccounts: TAccount[] = []

    for (const account of profile.accounts) {
      const scopeKey = makeScopeKey(hubId, account.accountId)
      const hasLegacyPlaintext =
        Boolean(account.accessToken.trim()) && !isDesktopVaultTokenSentinel(account.accessToken)

      if (hasLegacyPlaintext) {
        const saved = await saveDesktopSessionToVault(profile, account, bridge)
        if (saved.ok) {
          migratedScopes.push(scopeKey)
          nextAccounts.push({
            ...account,
            accessToken: DESKTOP_VAULT_TOKEN_SENTINEL,
            refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL
          })
        } else {
          failedScopes.push(scopeKey)
          if (!firstError) firstError = saved.error
          // Fail-closed safety: keep existing legacy credentials intact so login is never lost.
          nextAccounts.push(account)
        }
        continue
      }

      // Already migrated or sentinel — verify main-process safeStorage still holds this session.
      try {
        const status = await bridge.getSessionStatus({ hubId, accountId: account.accountId })
        if (status.hasSession) {
          verifiedVaultScopes.add(scopeKey)
          hydratedScopes.push(scopeKey)
          nextAccounts.push({
            ...account,
            deviceId: status.deviceId ?? account.deviceId,
            deviceKeyFingerprint: status.deviceKeyFingerprint ?? account.deviceKeyFingerprint,
            sessionId: status.sessionId ?? account.sessionId,
            accessExpiresAtMs: status.accessExpiresAtMs ?? account.accessExpiresAtMs,
            refreshExpiresAtMs: status.refreshExpiresAtMs ?? account.refreshExpiresAtMs,
            scopes: status.scopes.length > 0 ? status.scopes : account.scopes,
            accessToken: DESKTOP_VAULT_TOKEN_SENTINEL,
            refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL
          })
        } else {
          verifiedVaultScopes.delete(scopeKey)
          nextAccounts.push(account)
        }
      } catch (error) {
        failedScopes.push(scopeKey)
        if (!firstError) firstError = error instanceof Error ? error.message : String(error)
        nextAccounts.push(account)
      }
    }

    updatedProfiles.push({
      ...profile,
      accounts: nextAccounts
    })
  }

  return {
    ok: failedScopes.length === 0,
    storageAvailable: true,
    migratedScopes,
    hydratedScopes,
    failedScopes,
    updatedProfiles,
    ...(firstError ? { error: firstError } : {})
  }
}

export function abortDesktopHubScope(
  input: DesktopServerAbortScopeInput = {},
  bridgeOverride?: DesktopServerProfilesBridge
): void {
  const bridge = bridgeOverride ?? getDesktopServerProfilesBridge()
  if (!bridge) return
  void bridge.abortScope(input).catch(() => undefined)
}

type PersistedSelection = { readonly hubId: string | null; readonly accountId: string | null }
let latestSelection: Promise<PersistedSelection | null> | undefined

export async function waitForDesktopSelection(expected?: {
  readonly hubId: string
  readonly accountId: string
}): Promise<boolean> {
  // A second hydration can supersede the write without changing the requested scope.
  while (latestSelection) {
    const pending = latestSelection
    const active = await pending
    if (pending !== latestSelection) continue
    return !!active && (!expected ||
      (active.hubId === expected.hubId && active.accountId === expected.accountId))
  }
  return !expected
}

export function setDesktopActiveSelection(
  input: { readonly hubId: string | null; readonly accountId?: string | null },
  bridgeOverride?: DesktopServerProfilesBridge
): Promise<boolean> {
  if (input.hubId?.trim() && input.accountId?.trim()) {
    activeAccountByHubId.set(input.hubId.trim(), input.accountId.trim())
  }
  const bridge = bridgeOverride ?? getDesktopServerProfilesBridge()
  if (!bridge) return Promise.resolve(true)
  // Main serializes writes. A superseded acknowledgement cannot authorize an older connection.
  const pending = bridge.setActive(input).then(result =>
    result.ok && result.active.hubId === input.hubId &&
    (input.accountId == null || result.active.accountId === input.accountId)
      ? result.active : null
  ).catch(() => null)
  latestSelection = pending
  return pending.then(active => latestSelection === pending && !!active)
}

/** The main process could not delete a login from the disk. */
export const LOGIN_NOT_DELETED = '没有完成：这台电脑删除不了本机保存的登录信息，账号仍然保留。请检查磁盘空间后重试。'

/** The same, after the Hub has ended the login. */
export const ENDED_LOGIN_NOT_DELETED =
  '服务器上已经退出，但这台电脑删除不了本机保存的登录信息，账号暂时保留。请检查磁盘空间后再退出一次。'

const whyKept = (error: unknown): string =>
  [WITHDRAWAL_NOT_SAVED, SERVER_NOT_REMOVED].find((known) => error instanceof Error && error.message.includes(known)) ??
  LOGIN_NOT_DELETED

/**
 * Undefined once the login is gone, also if there was none. Otherwise it is still there, nothing
 * was changed here, and the text says why.
 */
export async function clearDesktopSessionFromMain(
  ref: { readonly hubId: string; readonly accountId: string },
  bridgeOverride?: DesktopServerProfilesBridge
): Promise<string | undefined> {
  const hubId = ref.hubId.trim()
  const accountId = ref.accountId.trim()
  const bridge = bridgeOverride ?? getDesktopServerProfilesBridge()
  try {
    await bridge?.clearSession({ hubId, accountId })
  } catch (error) {
    return whyKept(error)
  }
  verifiedVaultScopes.delete(makeScopeKey(hubId, accountId))
  if (activeAccountByHubId.get(hubId) === accountId) activeAccountByHubId.delete(hubId)
  return undefined
}

/**
 * Deletes exactly this login, which the Hub has ended. True as well if the account has logged in
 * again since; that login stays as it is. False if the ended one may still be stored.
 */
export async function deleteEndedLoginFromMain(login: DesktopServerEndedLogin): Promise<boolean> {
  const { hubId, accountId } = login
  try {
    const result = await getDesktopServerProfilesBridge()?.deleteEndedLogin(login)
    if (result?.replaced) return true
  } catch {
    return false
  }
  verifiedVaultScopes.delete(makeScopeKey(hubId, accountId))
  if (activeAccountByHubId.get(hubId) === accountId) activeAccountByHubId.delete(hubId)
  return true
}

/**
 * Like `clearDesktopSessionFromMain`, for a server with all its logins. `SERVER_NOT_REMOVED` means
 * that the logins are gone and only the server is still there.
 */
export async function removeDesktopProfileFromMain(
  hubId: string,
  bridgeOverride?: DesktopServerProfilesBridge
): Promise<string | undefined> {
  const cleanHubId = hubId.trim()
  const bridge = bridgeOverride ?? getDesktopServerProfilesBridge()
  let kept: string | undefined
  try {
    // `ok: false` means that the main process does not know this server.
    await bridge?.remove(cleanHubId)
  } catch (error) {
    kept = whyKept(error)
    if (kept !== SERVER_NOT_REMOVED) return kept
  }
  const prefix = `${cleanHubId}::`
  for (const key of Array.from(verifiedVaultScopes)) {
    if (key.startsWith(prefix)) verifiedVaultScopes.delete(key)
  }
  activeAccountByHubId.delete(cleanHubId)
  if (kept) return kept
  for (const [origin, mappedHubId] of Array.from(endpointToHubId.entries())) {
    if (mappedHubId === cleanHubId) endpointToHubId.delete(origin)
  }
  return undefined
}
