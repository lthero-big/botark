/**
 * Reusable fault-injection PlatformAdapter harness for RHEA-617.
 *
 * Allows tests to deterministically script per-turn delivery faults without
 * touching any real provider network, cookies, or Electron runtime:
 * - stateful / stateless / rotated session IDs
 * - offline / busy connection status transitions
 * - delayed streaming & AbortSignal cancellation
 * - timeout (never resolves until aborted/timed out)
 * - AdapterError('no-reply') after platform acceptance
 * - duplicate incoming message emissions & out-of-order timestamps/bubbles
 */

import {
  AdapterError,
  type AdapterListener,
  type ConnectionStatus,
  type IncomingMessage,
  type OutgoingMessage,
  type PlatformAdapter,
  type PlatformId,
  type SendReceipt
} from '@adapters/types'

export type FaultAction =
  | {
      kind: 'ok'
      replyText: string
      sessionId?: string
      delayMs?: number
      /** Emit the same incoming message N times to test duplicate incoming dedupe. */
      duplicateEmitCount?: number
      /** Emit multiple chunks in reverse createdAt order to test ordering handling. */
      outOfOrderChunks?: readonly { id: string; text: string; createdAt: number }[]
    }
  | {
      kind: 'no_reply_after_accept'
      delayMs?: number
      message?: string
    }
  | {
      kind: 'hang_until_abort'
      acceptBeforeHang?: boolean
      partialDeltaText?: string
    }
  | {
      kind: 'reject_before_accept'
      code: 'network' | 'timeout' | 'not-connected'
      message: string
    }

export interface RecordedSend {
  readonly callIndex: number
  readonly accountId: string
  readonly conversationId: string
  readonly sessionId?: string
  readonly text: string
  readonly aborted: boolean
  readonly accepted: boolean
  readonly startedAt: number
  readonly endedAt?: number
}

export class FaultInjectionAdapter implements PlatformAdapter {
  readonly id: PlatformId
  readonly name: string

  private readonly listeners = new Set<AdapterListener>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  private readonly scriptQueue: FaultAction[]
  private readonly defaultAction: (msg: OutgoingMessage, callIndex: number) => FaultAction
  readonly sends: RecordedSend[] = []
  abortCount = 0

  constructor(opts: {
    id: PlatformId
    name: string
    initialStatuses?: Readonly<Record<string, ConnectionStatus>>
    script?: readonly FaultAction[]
    defaultAction?: (msg: OutgoingMessage, callIndex: number) => FaultAction
  }) {
    this.id = opts.id
    this.name = opts.name
    this.scriptQueue = [...(opts.script ?? [])]
    this.defaultAction =
      opts.defaultAction ??
      ((msg, idx) => ({
        kind: 'ok',
        replyText: `[FINAL] Default synthetic reply #${idx}`,
        sessionId: msg.sessionId ?? `${opts.id}-sess-1`
      }))
    for (const [acc, status] of Object.entries(opts.initialStatuses ?? {})) {
      this.statuses.set(acc, status)
    }
  }

  setStatus(accountId: string, status: ConnectionStatus): void {
    this.statuses.set(accountId, status)
    for (const listener of [...this.listeners]) {
      listener({ type: 'status', accountId, status })
    }
  }

  pushAction(action: FaultAction): void {
    this.scriptQueue.push(action)
  }

  emitIncoming(message: IncomingMessage): void {
    for (const listener of [...this.listeners]) {
      listener({ type: 'message', message })
    }
  }

  async listAccounts() {
    return []
  }

  async connect(accountId: string): Promise<ConnectionStatus> {
    const next = this.statuses.get(accountId) ?? 'online'
    this.setStatus(accountId, next)
    return next
  }

  async disconnect(accountId: string): Promise<void> {
    this.setStatus(accountId, 'offline')
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'online'
  }

  subscribe(listener: AdapterListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  onMessage(listener: (message: IncomingMessage) => void): () => void {
    const wrapped: AdapterListener = (ev) => {
      if (ev.type === 'message') listener(ev.message)
    }
    this.listeners.add(wrapped)
    return () => {
      this.listeners.delete(wrapped)
    }
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    const callIndex = this.sends.length + 1
    const startedAt = Date.now()
    const record: {
      callIndex: number
      accountId: string
      conversationId: string
      sessionId?: string
      text: string
      aborted: boolean
      accepted: boolean
      startedAt: number
      endedAt?: number
    } = {
      callIndex,
      accountId: message.accountId,
      conversationId: message.conversationId,
      sessionId: message.sessionId,
      text: message.text,
      aborted: false,
      accepted: false,
      startedAt
    }
    this.sends.push(record)

    const action = this.scriptQueue.shift() ?? this.defaultAction(message, callIndex)

    if (action.kind === 'reject_before_accept') {
      record.endedAt = Date.now()
      throw new AdapterError(action.code, action.message)
    }

    if (action.kind === 'no_reply_after_accept') {
      if (action.delayMs) await delay(action.delayMs, message.signal)
      record.accepted = true
      message.onAccepted?.(message.sessionId)
      record.endedAt = Date.now()
      throw new AdapterError('no-reply', action.message ?? 'Platform accepted message without reply')
    }

    if (action.kind === 'hang_until_abort') {
      if (action.acceptBeforeHang) {
        record.accepted = true
        message.onAccepted?.(message.sessionId)
      }
      if (action.partialDeltaText) {
        for (const listener of [...this.listeners]) {
          listener({
            type: 'message_delta',
            sessionId: message.sessionId,
            messageId: `${this.id}-delta-${callIndex}`,
            conversationId: message.conversationId,
            accountId: message.accountId,
            text: action.partialDeltaText
          })
        }
      }
      return new Promise<SendReceipt>((_resolve, reject) => {
        const onAbort = () => {
          this.abortCount++
          record.aborted = true
          record.endedAt = Date.now()
          reject(message.signal?.reason ?? new Error('Aborted'))
        }
        if (message.signal?.aborted) {
          onAbort()
          return
        }
        message.signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    // kind === 'ok'
    if (action.delayMs) {
      try {
        await delay(action.delayMs, message.signal)
      } catch (err) {
        this.abortCount++
        record.aborted = true
        record.endedAt = Date.now()
        throw err
      }
    }

    record.accepted = true
    message.onAccepted?.(action.sessionId)

    if (action.outOfOrderChunks?.length) {
      for (const chunk of action.outOfOrderChunks) {
        this.emitIncoming({
          id: chunk.id,
          sessionId: action.sessionId,
          conversationId: message.conversationId,
          accountId: message.accountId,
          text: chunk.text,
          createdAt: chunk.createdAt
        })
      }
    } else {
      const emitCount = Math.max(1, action.duplicateEmitCount ?? 1)
      const incomingId = `${this.id}-in-${callIndex}`
      for (let i = 0; i < emitCount; i++) {
        this.emitIncoming({
          id: incomingId,
          sessionId: action.sessionId,
          conversationId: message.conversationId,
          accountId: message.accountId,
          text: action.replyText,
          createdAt: Date.now()
        })
      }
    }

    record.endedAt = Date.now()
    return {
      messageId: `${this.id}-sent-${callIndex}`,
      acceptedAt: record.endedAt,
      ...(action.sessionId !== undefined ? { sessionId: action.sessionId } : {})
    }
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
