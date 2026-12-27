import { isSupersededTurnError, statusAfterSendFailure } from '../sendFailure'
import { createId } from '@shared/id'
import type { MuseMainEvent, MuseSessionStatus } from '@shared/ipc'
import {
  resolveMuseSessionAccountStatus,
  type BotRunState,
  type ProviderGatewayState
} from '@shared/hub/localAccountStatus'
import {
  KNOWN_APPROVAL_DECISIONS,
  MuseApprovalSnapshots,
  type MuseApprovalStreamMetadata,
  buildMuseApprovalDecideParams,
  extractMuseApprovalRecord,
  isTerminalMuseApproval,
  mapMuseApproval
} from '@shared/museApprovals'
import { getBotHubBridge } from './electronBridge'
import {
  AdapterError,
  type AdapterEvent,
  type AdapterListener,
  type ApprovalDecision,
  type ConnectionStatus,
  type IncomingMessage,
  type MuseApproval,
  type MuseConnector,
  type OutgoingMessage,
  type PlatformAccount,
  type PlatformAdapter,
  type SendReceipt,
  type Unsubscribe,
  type MuseOptionWidget,
  type AgentActivity
} from '../types'

/**
 * Real Meta Muse adapter.
 *
 * Drives https://muse.ai inside an Electron WebContentsView (one persist
 * partition per account) and calls the page gateway `sendRequest` when the
 * hook finds it; otherwise falls back to DOM automation for chat.stream.
 *
 * In plain browser (`npm run dev:web`) there is no bridge — methods throw
 * `unsupported` so the UI can fall back to mock via BOTHUB_USE_MOCK_MUSE.
 */

function mapConnector(raw: unknown, index: number): MuseConnector {
  const r = (raw ?? {}) as Record<string, unknown>
  const state = typeof r['state'] === 'string' ? r['state'].toLowerCase() : ''
  const connected = Boolean(
    r['connected'] ??
      r['is_connected'] ??
      (r['status'] === 'connected' || state === 'connected' || state === 'active')
  )
  return {
    id: String(r['id'] ?? r['connector_id'] ?? `connector-${index}`),
    name: String(r['name'] ?? r['title'] ?? r['id'] ?? `Connector ${index + 1}`),
    connected,
    description: typeof r['description'] === 'string' ? r['description'] : undefined,
    raw
  }
}

const FILE_REF_BYTES = 0xa0_0000 // 10 MiB — official HatchAttachments non-image gate
const VIDEO_REF_BYTES = 0x3c0_0000 // 60 MiB video

function needsFileRef(mime: string, size: number): boolean {
  const m = mime.toLowerCase()
  if (m.startsWith('image/')) return false
  if (m.startsWith('video/')) return size >= VIDEO_REF_BYTES
  return size >= FILE_REF_BYTES
}

/** Map BotHub attachments → Muse chat.stream items (official HatchAttachments shapes). */
async function museChatItemsFromAttachments(
  muse: ReturnType<MuseAdapter['bridge']>,
  accountId: string,
  attachments: OutgoingMessage['attachments']
): Promise<Array<Record<string, unknown>>> {
  if (!attachments?.length) return []
  const items: Array<Record<string, unknown>> = []
  for (const a of attachments) {
    if (!a.dataBase64) continue
    const mime = a.mimeType || 'application/octet-stream'
    const filename = a.name || 'file'
    const size = typeof a.size === 'number' ? a.size : Math.floor((a.dataBase64.length * 3) / 4)
    if (mime.startsWith('image/')) {
      items.push({ type: 'image', mime_type: mime, data_base64: a.dataBase64, filename })
    } else if (needsFileRef(mime, size) && muse.uploadWorkspaceFile) {
      const uploaded = await muse.uploadWorkspaceFile(accountId, {
        filename,
        mimeType: mime,
        dataBase64: a.dataBase64
      })
      items.push({
        type: 'file_ref',
        mime_type: mime,
        path: uploaded.path,
        filename: uploaded.filename
      })
    } else {
      items.push({ type: 'file', mime_type: mime, data_base64: a.dataBase64, filename })
    }
  }
  return items
}

type MuseClientEvent = MuseMainEvent & MuseApprovalStreamMetadata & { sendId?: string; sessionId?: string }

interface ApprovalState {
  ledger: MuseApprovalSnapshots
  version: number
  read?: Promise<MuseApproval[]>
}

interface PendingSend {
  id: string
  message: OutgoingMessage
  accepted: boolean
  delivered: boolean
  sessionId?: string
}

interface ApprovalPollState {
  timer?: ReturnType<typeof setTimeout>
  users: number
  failures: number
  stopped: boolean
}

export class MuseAdapter implements PlatformAdapter {
  readonly id = 'meta-muse' as const
  readonly name = 'Meta Muse'

  private readonly accounts = new Map<string, PlatformAccount>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  private readonly lastSessionStatuses = new Map<string, MuseSessionStatus>()
  private readonly activityBusy = new Map<string, boolean>()
  private readonly listeners = new Set<AdapterListener>()
  private readonly pendingApprovals = new Map<string, MuseApproval[]>()
  private readonly approvalStates = new Map<string, ApprovalState>()
  private readonly sends = new Map<string, PendingSend>()
  private readonly activeSends = new Map<string, PendingSend>()
  private readonly activeOptionTurns = new Map<string, { conversationId: string }>()
  private readonly approvalPolling = new Map<string, ApprovalPollState>()
  private readonly lastApprovalEventAt = new Map<string, number>()
  private readonly inFlightApprovalDecisions = new Map<string, Promise<void>>()
  private bridgeUnsub: Unsubscribe | null = null

  constructor() {
    this.bindBridgeEvents()
  }

  private bridge() {
    const b = getBotHubBridge()
    if (!b?.muse) throw new AdapterError('unsupported', 'Muse needs the Electron app (npm run dev).')
    return b.muse
  }

  private bindBridgeEvents(): void {
    const b = getBotHubBridge()
    if (!b?.muse || this.bridgeUnsub) return
    this.bridgeUnsub = b.muse.onEvent((event) => this.handleMainEvent(event))
  }

  private syncAccountStatusFromSession(
    accountId: string,
    overrideDetail?: string,
    opts?: { activeTurn?: boolean }
  ): void {
    const session = this.lastSessionStatuses.get(accountId)
    const pendingCount = this.pendingApprovals.get(accountId)?.length ?? 0
    const activeTurn =
      opts?.activeTurn !== undefined
        ? opts.activeTurn
        : this.activeSends.has(accountId) || this.activeOptionTurns.has(accountId)
    const activityBusy = this.activityBusy.get(accountId) === true
    if (session) {
      const resolved = resolveMuseSessionAccountStatus(session, {
        activeTurn,
        activityBusy,
        pendingApprovals: pendingCount
      })
      this.setStatus(
        accountId,
        resolved.status,
        overrideDetail ?? resolved.detail,
        { gatewayState: resolved.gatewayState, runState: resolved.runState }
      )
      return
    }
    const current = this.getStatus(accountId)
    if (current === 'offline' || current === 'error' || current === 'connecting') {
      return
    }
    const runState: BotRunState = pendingCount > 0 ? 'awaiting_approval' : activeTurn || activityBusy ? 'running' : 'idle'
    const nextStatus: ConnectionStatus = pendingCount > 0 ? 'attention' : activeTurn || activityBusy ? 'busy' : 'online'
    this.setStatus(accountId, nextStatus, overrideDetail, { gatewayState: 'ready', runState })
  }

  private handleMainEvent(event: MuseClientEvent): void {
    switch (event.type) {
      case 'status': {
        const s = event.status
        this.lastSessionStatuses.set(s.accountId, s)
        this.syncAccountStatusFromSession(s.accountId)
        break
      }
      case 'login': {
        if (!event.signedIn) {
          this.clearApprovals(event.accountId)
          this.activityBusy.delete(event.accountId)
          const prev = this.lastSessionStatuses.get(event.accountId)
          if (prev) {
            this.lastSessionStatuses.set(event.accountId, {
              ...prev,
              signedIn: false,
              ready: false,
              phase: 'signed-out'
            })
          }
        }
        this.emit({
          type: 'login',
          accountId: event.accountId,
          signedIn: event.signedIn,
          handle: event.handle,
          displayName: event.displayName,
          windowClosed: event.windowClosed
        })
        if (!event.signedIn) {
          this.setStatus(event.accountId, 'offline', undefined, { gatewayState: 'offline', runState: 'idle' })
        } else {
          // NEVER mark green/online solely on login before gateway readiness is confirmed!
          const existing = this.lastSessionStatuses.get(event.accountId)
          if (existing?.ready && (!existing.phase || existing.phase === 'ready')) {
            this.syncAccountStatusFromSession(event.accountId)
          } else {
            this.setStatus(event.accountId, 'connecting', 'Connecting to Muse gateway…', {
              gatewayState: 'connecting',
              runState: 'idle'
            })
          }
        }
        break
      }
      case 'approvals':
        this.applyApprovals(event.accountId, this.approvalState(event.accountId), event.pending, event, true)
        break
      case 'sent': {
        const send = this.correlatedSend(event)
        if (send && !send.accepted) {
          send.accepted = true
          send.sessionId = event.sessionId ?? send.sessionId
          try {
            send.message.onAccepted?.(send.sessionId)
          } catch (error) {
            console.error('[muse adapter] acceptance callback failed', error)
          }
        }
        break
      }
      case 'stream': {
        const send = this.correlatedSend(event)
        if (event.sendId && !send) break
        if (send && event.sessionId) send.sessionId = event.sessionId
        const widgets = event.widgets as MuseOptionWidget[] | undefined
        const tools = event.tools as import('../types').MuseToolCall[] | undefined
        const media = event.media as import('../types').MuseMediaPart[] | undefined
        const richWidgets = (event as { richWidgets?: import('../types').MuseRichWidget[] }).richWidgets
        if (!event.done) {
          this.emit({
            type: 'typing',
            conversationId: event.conversationId ?? event.accountId,
            accountId: event.accountId,
            sessionId: event.sessionId ?? send?.sessionId,
            isTyping: true
          })
          if (event.text || widgets?.length || richWidgets?.length || tools?.length || media?.length) {
            this.emit({
              type: 'message_delta',
              messageId: event.messageId,
              conversationId: event.conversationId ?? event.accountId,
              accountId: event.accountId,
              sessionId: event.sessionId ?? send?.sessionId,
              text: event.text || '',
              widgets,
              richWidgets,
              tools,
              media
            })
          }
          this.setStatus(event.accountId, 'busy', undefined, {
            gatewayState: this.lastSessionStatuses.get(event.accountId)?.ready === false ? 'reconnecting' : 'ready',
            runState: 'running'
          })
        } else {
          const conversationId = event.conversationId ?? event.accountId
          this.emit({
            type: 'typing',
            conversationId,
            accountId: event.accountId,
            sessionId: event.sessionId ?? send?.sessionId,
            isTyping: false
          })
          if (event.text || widgets?.length || richWidgets?.length || tools?.length || media?.length) {
            if (send) send.delivered = true
            const message: IncomingMessage & {
              widgets?: MuseOptionWidget[]
              richWidgets?: import('../types').MuseRichWidget[]
              tools?: import('../types').MuseToolCall[]
              media?: import('../types').MuseMediaPart[]
            } = {
              id: event.messageId,
              conversationId,
              accountId: event.accountId,
              sessionId: event.sessionId ?? send?.sessionId,
              text: event.text || '',
              createdAt: Date.now(),
              ...(event.spontaneous && !send ? { spontaneous: true } : {}),
              widgets,
              richWidgets,
              tools,
              media
            }
            this.emit({ type: 'message', message })
          }
          if (!send && !this.activeSends.has(event.accountId) && !this.activeOptionTurns.has(event.accountId)) {
            this.activityBusy.set(event.accountId, false)
            this.syncAccountStatusFromSession(event.accountId)
          }
        }
        break
      }
      case 'activity': {
        const activity: AgentActivity = {
          code: event.activityCode,
          text: event.activityText ?? null,
          emoji: event.activityEmoji ?? null,
          agentId: event.agentId ?? null,
          subagents: event.subagents ?? 0,
          busy: event.busy,
          ctaLabel: event.ctaLabel
        }
        this.activityBusy.set(event.accountId, Boolean(event.busy))
        this.emit({ type: 'activity', accountId: event.accountId, sessionId: event.sessionId, activity })
        const needsApproval =
          activity.code === 'needs_approval' ||
          /approval|confirm|permission/i.test(activity.code) ||
          /approval|批准|审批/i.test(activity.text ?? '')
        if (needsApproval) {
          void this.listApprovals(event.accountId).catch(() => {})
          this.setStatus(event.accountId, 'attention', undefined, {
            gatewayState: this.lastSessionStatuses.get(event.accountId)?.ready === false ? 'reconnecting' : 'ready',
            runState: 'awaiting_approval'
          })
        } else {
          this.syncAccountStatusFromSession(event.accountId)
        }
        break
      }
    }
  }

  async listAccounts(): Promise<PlatformAccount[]> {
    return [...this.accounts.values()]
  }

  /** Register a BotHub-side account (after user starts login). */
  upsertAccount(account: PlatformAccount): void {
    this.accounts.set(account.id, account)
    if (!this.statuses.has(account.id)) this.statuses.set(account.id, 'offline')
  }

  async ensureSession(accountId: string, botId = 'muse'): Promise<void> {
    this.bindBridgeEvents()
    if (!this.accounts.has(accountId)) {
      this.upsertAccount({
        id: accountId,
        platformId: 'meta-muse',
        displayName: 'Muse account',
        handle: accountId
      })
    }
    const status = await this.bridge().ensure({ botId, accountId })
    this.lastSessionStatuses.set(accountId, status)
    this.syncAccountStatusFromSession(accountId)
  }

  async connect(accountId: string): Promise<ConnectionStatus> {
    await this.ensureSession(accountId)
    return this.getStatus(accountId)
  }

  async openLogin(accountId: string, botId = 'muse'): Promise<ConnectionStatus> {
    this.bindBridgeEvents()
    if (!this.accounts.has(accountId)) {
      this.upsertAccount({
        id: accountId,
        platformId: 'meta-muse',
        displayName: 'Muse account',
        handle: accountId
      })
    }
    const status = await this.bridge().openLogin({ botId, accountId })
    this.lastSessionStatuses.set(accountId, status)
    this.syncAccountStatusFromSession(
      accountId,
      status.signedIn ? undefined : status.phaseDetail || '在弹出的窗口里完成 Muse 登录'
    )
    return this.getStatus(accountId)
  }

  async cancelLogin(accountId: string): Promise<void> {
    await this.bridge().cancelLogin(accountId)
    this.accounts.delete(accountId)
    this.statuses.delete(accountId)
    this.lastSessionStatuses.delete(accountId)
    this.activityBusy.delete(accountId)
    this.clearApprovals(accountId)
  }

  async disconnect(accountId: string): Promise<void> {
    this.lastSessionStatuses.delete(accountId)
    this.activityBusy.delete(accountId)
    this.setStatus(accountId, 'offline', undefined, { gatewayState: 'offline', runState: 'idle' })
  }

  private correlatedSend(event: { accountId: string; conversationId?: string; sendId?: string }): PendingSend | undefined {
    const send = event.sendId && this.sends.get(event.sendId)
    if (!send || send.message.accountId !== event.accountId || send.message.conversationId !== event.conversationId) return
    return send
  }

  private pollApprovals(accountId: string): () => void {
    let poll = this.approvalPolling.get(accountId)
    if (!poll) {
      const active: ApprovalPollState = { users: 0, failures: 0, stopped: false }
      this.approvalPolling.set(accountId, active)
      const tick = async () => {
        if (active.stopped || active.users === 0) return
        let delayMs = 3000
        try {
          await this.readApprovalsOrThrow(accountId)
          active.failures = 0
          // Live stream approval events already keep the ledger fresh; poll gently in that case.
          if (Date.now() - (this.lastApprovalEventAt.get(accountId) ?? 0) < 15_000) delayMs = 12_000
        } catch {
          if (this.getStatus(accountId) === 'offline') return
          delayMs = Math.min(30_000, 3000 * Math.pow(2, Math.min(active.failures++, 4)))
        }
        if (!active.stopped && active.users > 0) {
          active.timer = setTimeout(() => void tick(), delayMs)
        }
      }
      active.timer = setTimeout(() => void tick(), 3000)
      poll = active
    }
    const active = poll
    active.users++
    return () => {
      if (--active.users === 0) {
        active.stopped = true
        clearTimeout(active.timer)
        this.approvalPolling.delete(accountId)
      }
    }
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    message.signal?.throwIfAborted()
    const { accountId, conversationId } = message
    const status = this.getStatus(accountId)
    if (status === 'offline' || status === 'error') {
      throw new AdapterError('not-connected', 'Sign in to muse.ai first (open the web session).')
    }
    this.bindBridgeEvents()
    const muse = this.bridge()
    const id = createId('mm_out')
    const send: PendingSend = { id, message, accepted: false, delivered: false, sessionId: message.sessionId }
    this.sends.set(id, send)
    this.activeSends.set(accountId, send)
    this.setStatus(accountId, 'busy')
    const stopPoll = this.pollApprovals(accountId)
    const typing = (isTyping: boolean) => this.emit({ type: 'typing', conversationId, accountId, sessionId: send.sessionId, isTyping })
    const isCurrent = () => this.activeSends.get(accountId) === send
    let dispatched = false
    const requestStop = () => {
      if (!dispatched) return
      const request = { accountId, method: 'chat.stop_turn', sendId: id }
      void muse.rpc(request).catch(() => undefined)
    }
    message.signal?.addEventListener('abort', requestStop, { once: true })
    typing(true)
    try {
      const attachments = await museChatItemsFromAttachments(muse, accountId, message.attachments)
      message.signal?.throwIfAborted()
      if (!isCurrent()) throw new Error('Muse turn superseded')
      const request = {
        accountId, method: 'chat.stream', conversationId, sendId: id,
        params: {
          ...(message.sessionId !== undefined ? { session_id: message.sessionId } : {}),
          items: [...(message.text.trim() ? [{ type: 'text', text: message.text }] : []), ...attachments]
        }
      }
      dispatched = true
      const result = await muse.rpc(request).catch((error) => {
        if (error instanceof Error && /Muse turn timed out/.test(error.message)) throw new AdapterError('timeout', error.message)
        throw error
      })
      message.signal?.throwIfAborted()
      const resultObj = result && typeof result === 'object' ? result as Record<string, unknown> : null
      const receipt: SendReceipt = {
        messageId: id,
        acceptedAt: Date.now(),
        sessionId: typeof resultObj?.['session_id'] === 'string' ? resultObj['session_id'] : send.sessionId
      }
      send.sessionId = receipt.sessionId
      if (!send.delivered) {
        const text = extractText(result)
        if (!text) throw new AdapterError('no-reply', 'Muse 已收到消息，但等待超时仍没有回复')
        this.emit({
          type: 'message',
          message: {
            id: typeof resultObj?.['assistant_message_id'] === 'string' ? resultObj['assistant_message_id'] : createId('mm_in'),
            conversationId, accountId, sessionId: receipt.sessionId, text, createdAt: Date.now(), replyTo: receipt.messageId
          }
        })
      }
      if (isCurrent()) {
        this.syncAccountStatusFromSession(accountId, undefined, { activeTurn: false })
      }
      return receipt
    } catch (error) {
      if (isCurrent()) {
        const pending = this.pendingApprovals.get(accountId) ?? []
        if (pending.length) {
          this.syncAccountStatusFromSession(accountId, undefined, { activeTurn: false })
        } else {
          const next = statusAfterSendFailure(error)
          if (next === 'error') {
            this.setStatus(accountId, 'error', error instanceof Error ? error.message : String(error), {
              gatewayState: 'error',
              runState: 'idle'
            })
          } else {
            this.syncAccountStatusFromSession(accountId, undefined, { activeTurn: false })
          }
        }
        if (!message.signal?.aborted) void this.listApprovals(accountId).catch(() => undefined)
      }
      throw error
    } finally {
      stopPoll()
      this.sends.delete(id)
      message.signal?.removeEventListener('abort', requestStop)
      if (isCurrent()) {
        this.activeSends.delete(accountId)
        typing(false)
      } else if (this.activeSends.get(accountId)?.message.conversationId !== conversationId) {
        typing(false)
      }
    }
  }

  async selectOptionWidget(args: {
    accountId: string
    conversationId: string
    hostMessageId: string
    widget: MuseOptionWidget
    selectedText: string
    optionIndex: number
  }): Promise<void> {
    this.bindBridgeEvents()
    const turn = { conversationId: args.conversationId }
    this.activeOptionTurns.set(args.accountId, turn)
    const ownsTurn = () =>
      this.activeOptionTurns.get(args.accountId) === turn && !this.activeSends.has(args.accountId)
    const stopTyping = () => {
      const nextConversation = this.activeSends.get(args.accountId)?.message.conversationId ??
        this.activeOptionTurns.get(args.accountId)?.conversationId
      if (ownsTurn() || nextConversation !== args.conversationId) {
        this.emit({
          type: 'typing',
          conversationId: args.conversationId,
          accountId: args.accountId,
          isTyping: false
        })
      }
    }
    this.setStatus(args.accountId, 'busy')
    this.emit({
      type: 'typing',
      conversationId: args.conversationId,
      accountId: args.accountId,
      isTyping: true
    })
    // Optimistic local user bubble is handled by the store; persist + stream here.
    try {
      await this.bridge().selectOption({
        accountId: args.accountId,
        conversationId: args.conversationId,
        hostMessageId: args.hostMessageId,
        selectedText: args.selectedText,
        optionIndex: args.optionIndex,
        widget: args.widget
      })
      if (ownsTurn()) {
        this.syncAccountStatusFromSession(args.accountId, undefined, { activeTurn: false })
      }
    } catch (error) {
      stopTyping()
      if (ownsTurn()) {
        const pending = this.pendingApprovals.get(args.accountId) ?? []
        if (pending.length || isSupersededTurnError(error)) {
          this.syncAccountStatusFromSession(args.accountId, undefined, { activeTurn: false })
        } else {
          const next = statusAfterSendFailure(error)
          if (next === 'error') {
            this.setStatus(args.accountId, 'error', error instanceof Error ? error.message : String(error), {
              gatewayState: 'error',
              runState: 'idle'
            })
          } else {
            this.syncAccountStatusFromSession(args.accountId, undefined, { activeTurn: false })
          }
        }
      }
      throw error
    } finally {
      if (this.activeOptionTurns.get(args.accountId) === turn) this.activeOptionTurns.delete(args.accountId)
    }
  }

  private approvalState(accountId: string): ApprovalState {
    let state = this.approvalStates.get(accountId)
    if (!state) {
      state = { ledger: new MuseApprovalSnapshots(), version: 0 }
      this.approvalStates.set(accountId, state)
    }
    return state
  }

  private clearApprovals(accountId: string): void {
    this.pendingApprovals.delete(accountId)
    this.approvalStates.delete(accountId)
    for (const key of this.inFlightApprovalDecisions.keys()) {
      if (key.startsWith(`${accountId}:`)) this.inFlightApprovalDecisions.delete(key)
    }
  }

  private applyApprovals(
    accountId: string,
    state: ApprovalState,
    raw: unknown,
    metadata: MuseApprovalStreamMetadata,
    fromStream = false
  ): MuseApproval[] {
    if (this.approvalStates.get(accountId) !== state ||
        (metadata.approvalVersion !== undefined && metadata.approvalVersion <= state.version)) {
      return this.pendingApprovals.get(accountId) ?? []
    }
    if (fromStream) this.lastApprovalEventAt.set(accountId, Date.now())
    if (metadata.approvalVersion !== undefined) state.version = metadata.approvalVersion
    const pending = state.ledger.apply(raw, metadata.terminalApprovalIds).map(mapMuseApproval)
    this.pendingApprovals.set(accountId, pending)
    this.emit({ type: 'approvals', accountId, pending })
    const status = this.getStatus(accountId)
    if (pending.length > 0) {
      this.setStatus(accountId, 'attention', undefined, {
        gatewayState: this.lastSessionStatuses.get(accountId)?.ready === false ? 'reconnecting' : 'ready',
        runState: 'awaiting_approval'
      })
    } else if (status === 'attention' || status === 'error') {
      this.syncAccountStatusFromSession(accountId)
    }
    return pending
  }

  private async readApprovalsOrThrow(accountId: string): Promise<MuseApproval[]> {
    if (this.getStatus(accountId) === 'offline') throw new AdapterError('not-connected', 'Muse is offline')
    const state = this.approvalState(accountId)
    const versionAtStart = state.version
    const raw = await this.bridge().rpc({ accountId, method: 'egress.approvals', params: {} })
    const metadata = raw && typeof raw === 'object' ? raw as MuseApprovalStreamMetadata : {}
    if (metadata.approvalVersion === undefined && state.version !== versionAtStart) return this.pendingApprovals.get(accountId) ?? []
    return this.applyApprovals(accountId, state, raw, metadata)
  }

  async listApprovals(accountId: string): Promise<MuseApproval[]> {
    if (this.getStatus(accountId) === 'offline') return []
    const state = this.approvalState(accountId)
    if (state.read) return state.read
    const read = this.readApprovalsOrThrow(accountId)
      .catch(() => this.pendingApprovals.get(accountId) ?? [])
      .finally(() => {
        if (state.read === read) state.read = undefined
      })
    state.read = read
    return read
  }

  async decideApproval(
    accountId: string,
    approvalId: string,
    decision: ApprovalDecision | string,
    opts?: { scope?: string; opensUrl?: string }
  ): Promise<void> {
    const key = `${accountId}:${approvalId}`
    const existing = this.inFlightApprovalDecisions.get(key)
    if (existing) return existing
    const run = this.performDecideApproval(accountId, approvalId, decision, opts).finally(() => {
      if (this.inFlightApprovalDecisions.get(key) === run) this.inFlightApprovalDecisions.delete(key)
    })
    this.inFlightApprovalDecisions.set(key, run)
    return run
  }

  private async performDecideApproval(
    accountId: string,
    approvalId: string,
    decision: ApprovalDecision | string,
    opts?: { scope?: string; opensUrl?: string }
  ): Promise<void> {
    const state = this.approvalState(accountId)
    if (state.ledger.isResolved(approvalId)) return
    let approval = (this.pendingApprovals.get(accountId) ?? []).find((a) => a.id === approvalId)
    if (!approval) {
      try {
        const detail = await this.bridge().rpc({
          accountId,
          method: 'egress.approval',
          params: { approval_id: approvalId }
        })
        const record = extractMuseApprovalRecord(detail)
        if (record && isTerminalMuseApproval(record)) {
          state.ledger.resolve(approvalId)
          this.applyApprovals(accountId, state, state.ledger.pending, {})
          return
        }
        if (record) approval = mapMuseApproval(record)
      } catch {
        /* fallback to default scope resolution */
      }
    }

    if (this.approvalStates.get(accountId) !== state || state.ledger.isResolved(approvalId)) return

    const matchedOption = approval?.decisionOptionDetails?.find(
      (o) => o.kind === decision && (!opts?.scope || o.scope === opts.scope)
    )
    const opensUrl = opts?.opensUrl ?? matchedOption?.opensUrl
    if (opensUrl) {
      await this.bridge().openHttps?.(opensUrl)
      if (!KNOWN_APPROVAL_DECISIONS.has(decision as ApprovalDecision)) {
        await this.listApprovals(accountId)
        return
      }
    }

    const params = buildMuseApprovalDecideParams(approval, approvalId, decision, opts?.scope)
    const result = await this.bridge().rpc({ accountId, method: 'egress.approval.decide', params })
    const verdict = result as { ok?: boolean; success?: boolean } | undefined
    if (verdict?.ok === false || verdict?.success === false) throw new Error('Muse rejected the approval decision')
    if (this.approvalStates.get(accountId) === state) {
      state.read = undefined
      state.ledger.resolve(approvalId)
      this.applyApprovals(accountId, state, state.ledger.pending, {})
      await this.listApprovals(accountId)
    }
  }

  async listConnectors(accountId: string): Promise<MuseConnector[]> {
    const status = this.getStatus(accountId)
    if (status === 'offline' || status === 'error') return []
    let raw: unknown
    try {
      raw = await this.bridge().rpc({ accountId, method: 'connectors.list', params: {} })
    } catch (error) {
      console.warn('[muse] listConnectors', error)
      return []
    }
    if (Array.isArray(raw)) return raw.map(mapConnector)
    if (raw && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>
      const list = (obj['connectors'] as unknown[]) || (obj['items'] as unknown[]) || []
      if (Array.isArray(list)) return list.map(mapConnector)
    }
    return []
  }

  subscribe(listener: AdapterListener): Unsubscribe {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  onMessage(listener: (message: IncomingMessage) => void): Unsubscribe {
    return this.subscribe((event) => {
      if (event.type === 'message') listener(event.message)
    })
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'offline'
  }

  private setStatus(
    accountId: string,
    status: ConnectionStatus,
    detail?: string,
    meta?: { gatewayState?: ProviderGatewayState; runState?: BotRunState }
  ): void {
    if (this.statuses.get(accountId) === status && detail === undefined && !meta) return
    this.statuses.set(accountId, status)
    this.emit({
      type: 'status',
      accountId,
      status,
      detail,
      ...(meta?.gatewayState ? { gatewayState: meta.gatewayState } : {}),
      ...(meta?.runState ? { runState: meta.runState } : {})
    })
  }

  private emit(event: AdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[muse adapter] listener failed', error)
      }
    }
  }
}

function extractText(result: unknown): string {
  if (result == null) return ''
  if (typeof result === 'string') return result
  if (typeof result !== 'object') return String(result)
  const r = result as Record<string, unknown>
  for (const key of ['text', 'display_text', 'message', 'content', 'reply']) {
    if (typeof r[key] === 'string' && (r[key] as string).trim()) return r[key] as string
  }
  if (r['ok'] === true && r['mode'] === 'dom') {
    if (typeof r['reply'] === 'string' && (r['reply'] as string).trim()) return r['reply'] as string
    return 'Message submitted in the muse.ai page (DOM fallback). Watch the web session for the streaming reply.'
  }
  // Ack-only shape means the session manager could not collect an assistant reply yet.
  if (typeof r['message_id'] === 'string' && typeof r['session_id'] === 'string') {
    return ''
  }
  return ''
}

export function createMuseAdapter(): MuseAdapter {
  return new MuseAdapter()
}
