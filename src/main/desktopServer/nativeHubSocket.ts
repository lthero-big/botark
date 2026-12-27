import { Agent } from 'node:https'
import { randomUUID } from 'node:crypto'
import { checkServerIdentity } from 'node:tls'
import WebSocket from 'ws'
import type { DesktopSocketCommand, DesktopSocketEvent, DesktopServerNamespaceRef } from '@shared/desktopServerBridge'
import type { DesktopServerProfileStore } from './serverProfileStore'
import type { DesktopHubProxyService } from './hubProxyService'

const outbound = new Set(['subscribe', 'config.sync', 'client.capabilities', 'message.send', 'ping'])
const inbound = new Set(['config.synced', 'subscribed', 'event', 'ack', 'session.revoked'])
const path = '/api/hub/v1/ws'
const failure = { ok: false, statusCode: 503, errorCode: 'NETWORK_ERROR', errorMessage: 'Realtime unavailable' } as const

// One foreground connection. Neither the destination nor the protocol ticket comes from IPC.
export class NativeHubSocket {
  private generation = 0
  private scope?: DesktopServerNamespaceRef
  private pending?: { id: string; open: (command: DesktopSocketCommand) => void }
  private live?: { id: string; ready: boolean; socket: WebSocket; stop: (code: number) => void }

  private stillValid?: () => boolean

  revalidate(): void {
    if (this.stillValid && !this.stillValid()) this.reset()
  }

  reset(scope: Partial<DesktopServerNamespaceRef> = {}): void {
    if (scope.hubId && scope.hubId !== this.scope?.hubId) return
    if (scope.accountId && scope.accountId !== this.scope?.accountId) return
    this.generation++
    this.stillValid = undefined
    this.pending = undefined
    this.live?.stop(1006)
    this.scope = undefined
  }

  async prepare(
    ref: DesktopServerNamespaceRef,
    store: Pick<DesktopServerProfileStore, 'getActiveSelection' | 'getProfile' | 'getSessionStatus'>,
    proxy: Pick<DesktopHubProxyService, 'issueWsTicket'>,
    emit: (event: DesktopSocketEvent) => void
  ) {
    const current = () => {
      const active = store.getActiveSelection()
      return !!ref.hubId && !!ref.accountId && active.hubId === ref.hubId && active.accountId === ref.accountId
    }
    if (!current()) return failure
    this.reset()
    this.scope = ref
    const generation = this.generation
    const profile = store.getProfile(ref.hubId)
    if (!profile) return failure
    const valid = () => {
      if (generation !== this.generation || !current()) return false
      const now = store.getProfile(ref.hubId)
      return now?.endpointUrl === profile.endpointUrl && now?.trustedCertPinSha256 === profile.trustedCertPinSha256
    }
    this.stillValid = valid
    const session = await store.getSessionStatus(ref)
    if (!valid() || !session.hasSession || !session.deviceId) return failure
    const result = await proxy.issueWsTicket(ref)
    if (!valid()) return failure
    if (!result.ok) return { ...result, errorMessage: 'Hub ticket request failed' }
    const origin = new URL(profile.endpointUrl)
    origin.protocol = ['https:', 'wss:'].includes(origin.protocol) ? 'wss:' : 'ws:'
    if (origin.origin !== result.wsOrigin || result.wsPath !== path ||
        !/^[A-Za-z0-9_-]{1,2048}$/.test(result.ticket)) return failure
    const pin = profile.trustedCertPinSha256?.replace(/:/g, '').toLowerCase()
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
      const socket = new WebSocket(url, ['botark-hub-v1', 'botark-ticket.' + result.ticket], {
        followRedirects: false, rejectUnauthorized: true, perMessageDeflate: false,
        handshakeTimeout: 10000, maxPayload: 8 * 1024 * 1024,
        agent: origin.protocol === 'wss:' ? new Agent({ checkServerIdentity(host, cert) {
          return checkServerIdentity(host, cert) ||
            (pin && cert.fingerprint256?.replace(/:/g, '').toLowerCase() !== pin
              ? new Error('Certificate mismatch') : undefined)
        } }) : undefined
      })
      let awaitingPong = false
      const timer = setInterval(() => {
        if (!valid() || !this.live?.ready || awaitingPong) return stop(1006)
        awaitingPong = true
        socket.send('{"type":"ping"}')
      }, 15000)
      const stop = (code: number) => {
        if (this.live?.id !== id) return
        this.live = undefined
        clearInterval(timer)
        socket.terminate()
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
          const frame = JSON.parse(data)
          if (!this.live.ready) {
            if (!valid() || frame.type !== 'ws.ready' || frame.hubId !== ref.hubId ||
                frame.accountId !== ref.accountId || frame.deviceId !== session.deviceId) return stop(1006)
            this.live.ready = true
          } else if (frame.hubId !== undefined && frame.hubId !== ref.hubId) {
            return stop(1006)
          } else if (frame.type === 'pong') {
            awaitingPong = false
            return
          } else if (!inbound.has(frame.type)) return
          emit({ id, data })
          if (frame.type === 'session.revoked') stop(4401)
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
