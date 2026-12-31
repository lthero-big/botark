import { Agent } from 'node:https'
import { randomUUID } from 'node:crypto'
import { checkServerIdentity } from 'node:tls'
import { normalizeCertFingerprintSha256 } from '@shared/desktopServerBridge'
import WebSocket from 'ws'
import type { DesktopSocketCommand, DesktopSocketEvent, DesktopServerNamespaceRef } from '@shared/desktopServerBridge'
import type { DesktopServerProfileStore } from './serverProfileStore'
import type { DesktopHubProxyService } from './hubProxyService'

const outbound = new Set(['subscribe', 'config.sync', 'client.capabilities', 'message.send', 'ping'])
const inbound = new Set(['config.synced', 'subscribed', 'event', 'ack', 'session.revoked', 'error',
  'manage.changed', 'manage.revoked'])
const nonDestructiveRevocationReasons = new Set([
  'membership_revoked',
  'room_membership_revoked',
  'account_isolated'
])
const accountRevocationReasons = new Set([
  'user_disabled',
  'device_revoked',
  'force_logout',
  'account_pending',
  'token_revoked'
])
const accountRevocationErrorCodes = new Set(['USER_DISABLED', 'DEVICE_REVOKED'])

function classifySessionRevokedCloseCode(frame: Record<string, unknown>): 4401 | 4403 {
  const reason = typeof frame.reason === 'string' ? frame.reason.trim().toLowerCase() : ''
  const code = typeof frame.code === 'string' ? frame.code.trim().toLowerCase() : ''
  if (
    (reason && nonDestructiveRevocationReasons.has(reason)) ||
    (code && nonDestructiveRevocationReasons.has(code))
  ) {
    return 4403
  }
  if (
    (!reason && !code) ||
    (reason && accountRevocationReasons.has(reason)) ||
    (code && accountRevocationReasons.has(code))
  ) {
    return 4401
  }
  return 4403
}

function isAccountRevocationErrorFrame(frame: Record<string, unknown>): boolean {
  const code = typeof frame.code === 'string' ? frame.code.trim().toUpperCase() : ''
  return accountRevocationErrorCodes.has(code)
}
const path = '/api/hub/v1/ws'
const inactive = { ok: false, statusCode: 409, errorCode: 'SCOPE_NOT_ACTIVE', errorMessage: 'Inactive Hub scope' } as const
const unauthenticated = { ok: false, statusCode: 401, errorCode: 'session_not_authenticated', errorMessage: 'Desktop session unavailable' } as const

export function socketTlsOptions(pin?: string) {
  const expected = pin === undefined ? undefined : normalizeCertFingerprintSha256(pin)
  if (expected === null) throw new Error('Invalid certificate fingerprint')
  return {
    minVersion: 'TLSv1.3' as const,
    rejectUnauthorized: true,
    checkServerIdentity: ((host, cert) => {
      const error = checkServerIdentity(host, cert)
      if (error) return error
      if (expected && normalizeCertFingerprintSha256(cert.fingerprint256 ?? '') !== expected) {
        return new Error('Certificate mismatch')
      }
      return undefined
    }) satisfies typeof checkServerIdentity
  }
}

const failure = { ok: false, statusCode: 503, errorCode: 'NETWORK_ERROR', errorMessage: 'Realtime unavailable' } as const

// One foreground connection. Neither the destination nor the protocol ticket comes from IPC.
export class NativeHubSocket {
  private generation = 0
  private scope?: DesktopServerNamespaceRef
  private pending?: { id: string; open: (command: DesktopSocketCommand) => void }
  private live?: { id: string; ready: boolean; socket: WebSocket; stop: (code: number) => void }

  private identity?: { deviceId: string; sessionId?: string }

  sessionRefreshed(session: DesktopServerNamespaceRef & { deviceId?: string; sessionId?: string }): void {
    if (!this.identity || session.deviceId !== this.identity.deviceId || session.sessionId !== this.identity.sessionId) {
      this.reset(session)
    }
  }

  private stillValid?: () => boolean

  async revalidate(store: Pick<DesktopServerProfileStore, 'getSessionStatus'>): Promise<void> {
    if (this.stillValid && !this.stillValid()) return this.reset()
    if (!this.scope || !this.identity) return
    const generation = this.generation
    const session = await store.getSessionStatus(this.scope).catch(() => null)
    if (generation !== this.generation) return
    if (!session?.hasSession) return this.reset()
    this.sessionRefreshed(session)
  }

  reset(scope: Partial<DesktopServerNamespaceRef> = {}, code = 1006): void {
    if (scope.hubId && scope.hubId !== this.scope?.hubId) return
    if (scope.accountId && scope.accountId !== this.scope?.accountId) return
    this.generation++
    this.identity = undefined
    this.stillValid = undefined
    this.pending = undefined
    this.live?.stop(code)
    this.scope = undefined
  }

  async prepare(
    ref: DesktopServerNamespaceRef,
    store: Pick<DesktopServerProfileStore, 'getActiveSelection' | 'getProfile' | 'getSessionStatus'>,
    proxy: Pick<DesktopHubProxyService, 'issueWsTicket' | 'handleDesktopRevocation'>,
    emit: (event: DesktopSocketEvent) => void
  ) {
    const current = () => {
      const active = store.getActiveSelection()
      return !!ref.hubId && !!ref.accountId && active.hubId === ref.hubId && active.accountId === ref.accountId
    }
    if (!current()) return inactive
    this.reset()
    this.scope = ref
    const generation = this.generation
    const profile = store.getProfile(ref.hubId)
    if (!profile) return inactive
    const valid = () => {
      if (generation !== this.generation || !current()) return false
      const now = store.getProfile(ref.hubId)
      return !!now && now.endpointUrl === profile.endpointUrl &&
        now.trustedCertPinSha256 === profile.trustedCertPinSha256 && now.kind === profile.kind &&
        now.allowIsolatedLoopback === profile.allowIsolatedLoopback &&
        now.legacyLanOptInConfirmed === profile.legacyLanOptInConfirmed
    }
    this.stillValid = valid
    const session = await store.getSessionStatus(ref)
    if (!valid()) return inactive
    if (!session.hasSession || !session.deviceId) return unauthenticated
    this.identity = { deviceId: session.deviceId, sessionId: session.sessionId }
    const result = await proxy.issueWsTicket(ref)
    if (!valid()) return inactive
    if (!result.ok) return { ...result, errorMessage: 'Hub ticket request failed' }
    const origin = new URL(profile.endpointUrl)
    origin.protocol = ['https:', 'wss:'].includes(origin.protocol) ? 'wss:' : 'ws:'
    if (origin.origin !== result.wsOrigin || result.wsPath !== path ||
        !/^[A-Za-z0-9_-]{1,2048}$/.test(result.ticket)) return failure
    if (profile.trustedCertPinSha256 !== undefined && !normalizeCertFingerprintSha256(profile.trustedCertPinSha256)) {
      return { ok: false as const, statusCode: 403, errorCode: 'INVALID_CERT_PIN', errorMessage: 'Invalid certificate fingerprint' }
    }
    const id = randomUUID()
    const open = (command: DesktopSocketCommand) => {
      if (!valid() || Date.now() >= result.expiresAtMs) throw new Error('Expired')
      const url = new URL(path, result.wsOrigin)
      for (const key of ['conversationId', 'afterCursor'] as const) {
        const value = command[key]
        if (value === undefined) continue
        if (typeof value !== 'string' || value.length > 2048) throw new Error('Invalid subscription')
        url.searchParams.set(key, value)
      }
      const agent = origin.protocol === 'wss:' ? new Agent(socketTlsOptions(profile.trustedCertPinSha256)) : undefined
      const socket = new WebSocket(url, ['botark-hub-v1', 'botark-ticket.' + result.ticket], {
        followRedirects: false, rejectUnauthorized: true, perMessageDeflate: false,
        handshakeTimeout: 10000, maxPayload: 8 * 1024 * 1024,
        agent
      })
      let awaitingPong = false
      const timer = setInterval(() => {
        if (!valid() || !this.live?.ready || socket.readyState !== WebSocket.OPEN || awaitingPong) return stop(1006)
        awaitingPong = true
        socket.send('{"type":"ping"}')
      }, 15000)
      const stop = (code: number) => {
        if (this.live?.id !== id) return
        this.live = undefined
        clearInterval(timer)
        socket.terminate()
        agent?.destroy()
        // A remote close can arrive without a session.revoked frame or a live renderer.
        if (code === 4401 && session.sessionId && generation === this.generation) {
          void proxy.handleDesktopRevocation(ref, session.sessionId, code).catch(() => undefined)
        }
        emit({ id, code })
      }
      this.live = { id, ready: false, socket, stop }
      socket.on('error', () => stop(1006))
      socket.on('close', code => stop(code))
      socket.on('message', (raw, binary) => {
        if (this.live?.id !== id) return
        if (binary || socket.protocol !== 'botark-hub-v1') return stop(1006)
        try {
          const data = raw.toString()
          const parsed = JSON.parse(data)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return stop(1006)
          const frame = parsed as Record<string, unknown>
          if (!this.live.ready) {
            if (!valid() || frame.type !== 'ws.ready' || frame.hubId !== ref.hubId ||
                frame.accountId !== ref.accountId || frame.deviceId !== session.deviceId) return stop(1006)
            this.live.ready = true
          } else if (frame.hubId !== undefined && frame.hubId !== ref.hubId) {
            return stop(1006)
          } else if (frame.type === 'pong') {
            awaitingPong = false
            return
          } else if (typeof frame.type !== 'string' || !inbound.has(frame.type)) return
          emit({ id, data })
          if (frame.type === 'session.revoked') {
            stop(classifySessionRevokedCloseCode(frame))
          } else if (frame.type === 'error' && isAccountRevocationErrorFrame(frame)) {
            stop(4401)
          }
        } catch {
          stop(1006)
        }
      })
    }
    this.pending = { id, open }
    return { ok: true as const, id }
  }

  command(input: DesktopSocketCommand): boolean {
    if (!input || typeof input.id !== 'string') return false
    if (input.action === 'open' && this.pending?.id === input.id) {
      const pending = this.pending
      this.pending = undefined
      try {
        pending.open(input)
        return true
      } catch {
        return false
      }
    }
    if (this.live?.id !== input.id) return false
    if (input.action === 'close') {
      this.reset()
      return true
    }
    const { socket } = this.live
    if (input.action !== 'send' || !this.live.ready || socket.readyState !== WebSocket.OPEN ||
        typeof input.data !== 'string' || input.data.length > 1024 * 1024) return false
    try {
      if (!outbound.has(JSON.parse(input.data).type)) return false
      socket.send(input.data)
      return true
    } catch {
      return false
    }
  }
}
