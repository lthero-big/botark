import { ipcMain, type BrowserWindow } from 'electron'
import {
  DESKTOP_PERMALINK_CHANNELS,
  type DesktopPermalinkForwardEvent,
  type DesktopPermalinkOpenResult
} from '@shared/desktopPermalink'
import {
  normalizeControlledOrigin,
  parseMessagePermalink
} from '@shared/hub/messagePermalink'
import { assertMainWindowMainFrameSender } from './ipcSecurityGuard'

export interface DesktopPermalinkHubProfileLike {
  readonly hubId?: string | null
  readonly endpointUrl: string
  readonly publicOrigin?: string | null
}

function collectAllowedProfileOrigins(profile: DesktopPermalinkHubProfileLike): ReadonlySet<string> {
  const origins = new Set<string>()
  if (profile.publicOrigin) {
    const normalized = normalizeControlledOrigin(profile.publicOrigin)
    if (normalized) origins.add(normalized)
  }
  if (profile.endpointUrl) {
    try {
      const normalized = normalizeControlledOrigin(new URL(profile.endpointUrl).origin)
      if (normalized) origins.add(normalized)
    } catch {
      /* ignore malformed stored profile url */
    }
  }
  return origins
}

/**
 * Validates an incoming desktop permalink (`https://.../c/.../m/...`, loopback `http://...`,
 * or `botark://c/.../m/...`) against configured Hub profiles.
 *
 * Fail-closed guarantees (RHEA-645 + RHEA-736):
 * - Rejects credentials, forbidden query params, fragments, secret tokens, traversal IDs.
 * - Rejects unconfigured origins or unconfigured `hubId` so deep links can never trigger
 *   requests or credential disclosure to arbitrary external hosts.
 */
export function validateDesktopPermalinkForConfiguredHubs(
  rawUrl: unknown,
  configuredProfiles: readonly DesktopPermalinkHubProfileLike[]
): DesktopPermalinkOpenResult {
  const parsed = parseMessagePermalink(rawUrl)
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.reasonCode,
      message: parsed.message
    }
  }

  const target = parsed.target
  const hasOrigin = Boolean(target.origin)
  const hasHubId = Boolean(target.hubId)

  const matchingProfiles = configuredProfiles.filter((profile) => {
    if (hasHubId && profile.hubId !== target.hubId) return false
    if (hasOrigin) {
      const origins = collectAllowedProfileOrigins(profile)
      if (!origins.has(target.origin!)) return false
    }
    return true
  })

  if (matchingProfiles.length === 0) {
    return {
      ok: false,
      code: 'UNCONFIGURED_HUB_ORIGIN',
      message: hasHubId
        ? `目标 Hub（${target.hubId}）未在桌面端配置，已拒绝深链转发。`
        : '目标消息链接的 Origin 未在桌面端已配置 Hub 白名单中，已拒绝转发。'
    }
  }

  const forwarded: DesktopPermalinkForwardEvent = {
    url: target.canonicalUrl ?? String(rawUrl).trim(),
    scheme: target.scheme,
    origin: target.origin,
    hubId: target.hubId,
    conversationId: target.conversationId,
    messageId: target.messageId,
    canonicalPath: target.canonicalPath
  }

  return { ok: true, forwarded }
}

/**
 * Extracts a candidate `botark://c/...` or `https://.../c/.../m/...` argument from OS argv.
 */
export function findDesktopPermalinkArg(argv: readonly string[]): string | null {
  if (!Array.isArray(argv)) return null
  for (const raw of argv) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (/^botark:\/\/c\//i.test(trimmed)) return trimmed
    if (/^https?:\/\/[^/\s]+\/c\/[^/\s]+\/m\/[^/\s]+/i.test(trimmed)) return trimmed
  }
  return null
}

export interface DesktopPermalinkQueue {
  readonly enqueue: (event: DesktopPermalinkForwardEvent) => void
  readonly rendererReady: () => void
  readonly rendererUnavailable: () => void
}

export function createDesktopPermalinkQueue(
  deliver: (event: DesktopPermalinkForwardEvent) => void
): DesktopPermalinkQueue {
  let ready = false
  const pending: DesktopPermalinkForwardEvent[] = []

  const flush = (): void => {
    if (!ready) return
    while (pending.length > 0) {
      const next = pending.shift()
      if (next) deliver(next)
    }
  }

  return {
    enqueue(event) {
      if (ready) {
        deliver(event)
      } else {
        if (pending.length >= 16) pending.shift()
        pending.push(event)
      }
    },
    rendererReady() {
      ready = true
      flush()
    },
    rendererUnavailable() {
      ready = false
    }
  }
}

export function registerDesktopPermalinkIpc(
  getMainWindow: () => BrowserWindow | null,
  getConfiguredProfiles: () => readonly DesktopPermalinkHubProfileLike[],
  queue: DesktopPermalinkQueue
): void {
  ipcMain.removeHandler(DESKTOP_PERMALINK_CHANNELS.open)
  ipcMain.handle(
    DESKTOP_PERMALINK_CHANNELS.open,
    (event, rawUrl: unknown): DesktopPermalinkOpenResult => {
      assertMainWindowMainFrameSender(event, getMainWindow, 'desktop permalink open')
      const validated = validateDesktopPermalinkForConfiguredHubs(rawUrl, getConfiguredProfiles())
      if (validated.ok) {
        queue.enqueue(validated.forwarded)
      }
      return validated
    }
  )

  ipcMain.removeAllListeners(DESKTOP_PERMALINK_CHANNELS.ready)
  ipcMain.on(DESKTOP_PERMALINK_CHANNELS.ready, (event) => {
    try {
      assertMainWindowMainFrameSender(event, getMainWindow, 'desktop permalink ready')
      queue.rendererReady()
    } catch {
      /* ignore unauthorized subframe ready signals */
    }
  })
}
