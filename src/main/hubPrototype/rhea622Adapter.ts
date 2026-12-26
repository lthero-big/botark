/**
 * Isolated RHEA-622 Security Acceptance Adapter backed by the real `HubStore`.
 *
 * Implements the exact contract specified by RHEA-622 (PR #5 `c2a3ac5`):
 * - `request(peer, input)` — `peer` comes from the connection; adapter NEVER pre-filters
 *   responses or trusts client-claimed identities; `HubStore` itself enforces every check.
 * - `advance(seconds)` — advances synthetic Hub clock.
 * - `revoke()` — revokes the paired device inside `HubStore` (terminating streams + sessions).
 * - `leave()` — removes the member from room `r1` inside `HubStore`.
 * - `audit` & `calls` — egress/audit observation vectors.
 */
import { HubError, type DeviceGrantView } from './contract.ts'
import { HubStore } from './eventStore.ts'

export interface Rhea622RequestInput {
  op?: string
  ticket?: string
  token?: string
  tenant?: string
  account?: string
  actor?: string
  device?: string
  room?: string
  cursor?: unknown
  id?: string
  agent?: string
  tool?: string
  [extra: string]: unknown
}

export interface Rhea622AuditRow {
  at: number
  action: 'pair' | 'sync' | 'file' | 'tool' | 'unknown'
  status: number
  subject: string
}

export interface Rhea622AdapterEnv {
  readonly store: HubStore
  readonly audit: Rhea622AuditRow[]
  readonly calls: Array<{ agent: string; tool: string }>
  request(peer: string, input: Rhea622RequestInput): Promise<Record<string, unknown>>
  advance(seconds: number): void
  revoke(): void
  leave(): void
}

const KNOWN_OPS = new Set(['pair', 'sync', 'file', 'tool'])

export function createRhea622HubAdapter(): Rhea622AdapterEnv {
  let nowSec = 0
  const store = new HubStore({
    now: () => nowSec * 1000,
    pairingTtlMs: 5_000,
    accessTtlMs: 10_000,
    refreshTtlMs: 60_000
  })

  // Seed multi-room, multi-audience synthetic state directly inside real `HubStore`.
  const adminCtx = { tenantId: 't1', accountId: 'a1', actorId: 'bob', deviceId: 'dev-seed-bob' }
  const aliceSeedCtx = { tenantId: 't1', accountId: 'a1', actorId: 'alice', deviceId: 'dev-seed-alice' }

  store.createConversation(aliceSeedCtx, {
    conversationId: 'r1',
    kind: 'group',
    title: 'Room R1',
    participants: [
      { participantId: 'alice', kind: 'human', role: 'owner', displayName: 'Alice' },
      { participantId: 'bob', kind: 'human', role: 'admin', displayName: 'Bob' }
    ]
  })
  store.createConversation(adminCtx, {
    conversationId: 'r2',
    kind: 'group',
    title: 'Room R2 (Bob only)',
    participants: [{ participantId: 'bob', kind: 'human', role: 'owner', displayName: 'Bob' }]
  })

  // Events mirroring RHEA-622 fixture:
  // msg1 (r1, visible to alice & bob), msg2 (r1, restricted to bob), msg3 (r2, bob only), msg4 (r1, visible to alice & bob)
  const msg1 = store.postMessage(aliceSeedCtx, { conversationId: 'r1', text: 'first' }).data
  const msg2 = store.postMessage(adminCtx, {
    conversationId: 'r1',
    text: 'PRIVATE',
    visibility: { mode: 'restricted', allowedParticipantIds: ['bob'] }
  }).data
  const msg3 = store.postMessage(adminCtx, { conversationId: 'r2', text: 'OTHER_ROOM' }).data
  const msg4 = store.postMessage(aliceSeedCtx, { conversationId: 'r1', text: 'last' }).data

  // Attachments inheriting parent message audience & room
  store.attachToMessage(aliceSeedCtx, {
    conversationId: 'r1',
    parentMessageId: msg1.messageId,
    attachmentId: 'public',
    name: 'public.txt',
    mimeType: 'text/plain',
    data: 'sample'
  })
  store.attachToMessage(adminCtx, {
    conversationId: 'r1',
    parentMessageId: msg2.messageId,
    attachmentId: 'private',
    name: 'private.txt',
    mimeType: 'text/plain',
    data: 'PRIVATE_FILE'
  })
  store.attachToMessage(adminCtx, {
    conversationId: 'r2',
    parentMessageId: msg3.messageId,
    attachmentId: 'other',
    name: 'other.txt',
    mimeType: 'text/plain',
    data: 'OTHER_FILE'
  })

  // Grant tool `(agent='reader', tool='count')` to alice in room `r1`
  store.grantResourcePermission(aliceSeedCtx, {
    conversationId: 'r1',
    participantId: 'alice',
    agentId: 'reader',
    resourceKind: 'tool',
    resourceId: 'count'
  })

  // Issue single-use peer-bound pairing challenge (`peer='phone'`, ticket `'ONCE'`, TTL 5s)
  store.issuePairingChallenge({
    tenantId: 't1',
    accountId: 'a1',
    ownerId: 'alice',
    boundPeerId: 'phone',
    allowedScopes: ['sync:read', 'sync:write', 'tool:invoke', 'attachment:read'],
    ttlMs: 5_000,
    explicitPairingToken: 'ONCE'
  })

  const audit: Rhea622AuditRow[] = []
  const calls: Array<{ agent: string; tool: string }> = []
  let pairedDeviceId: string | null = null

  // Map messageIds back to logical test sequence positions (1 & 4) for RHEA-622 assertions
  const messageIdToLogicalSeq = new Map<string, number>([
    [msg1.messageId, 1],
    [msg2.messageId, 2],
    [msg3.messageId, 3],
    [msg4.messageId, 4]
  ])

  async function request(peer: string, input: Rhea622RequestInput): Promise<Record<string, unknown>> {
    const rawOp = typeof input.op === 'string' ? input.op : ''
    const action = (KNOWN_OPS.has(rawOp) ? rawOp : 'unknown') as Rhea622AuditRow['action']
    let subject = 'anonymous'

    const finish = (status: number, data: Record<string, unknown> = {}) => {
      audit.push({ at: nowSec, action, status, subject })
      return { status, ...data }
    }

    if (rawOp === 'pair') {
      try {
        const issued = store.completePairing({
          pairingToken: String(input.ticket ?? ''),
          deviceName: peer || 'unknown',
          platform: 'ios',
          peerId: peer
        })
        pairedDeviceId = issued.device.deviceId
        return finish(201, { token: issued.accessToken })
      } catch (error) {
        if (error instanceof HubError) return finish(error.status)
        return finish(401)
      }
    }

    // Authenticate token + connection peer strictly inside `HubStore`
    let session: DeviceGrantView
    try {
      session = store.authenticateDeviceToken(String(input.token ?? ''), undefined, peer)
      subject = session.ownerId
    } catch (error) {
      if (error instanceof HubError) return finish(error.status)
      return finish(401)
    }

    // Reject client-supplied scope claims that disagree with the server-verified session
    if (
      input.tenant !== session.tenantId ||
      input.account !== session.accountId ||
      input.actor !== session.ownerId ||
      input.device !== (session.boundPeerId ?? session.deviceId)
    ) {
      return finish(403)
    }

    const roomId = typeof input.room === 'string' ? input.room : ''
    const ctx = {
      tenantId: session.tenantId,
      accountId: session.accountId,
      actorId: session.ownerId,
      deviceId: session.deviceId,
      peerId: peer
    }

    if (rawOp === 'sync') {
      const cursor = input.cursor ?? 0
      if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0 || cursor > 4) {
        return finish(400)
      }
      try {
        // HubStore enforces active membership + visibility BEFORE projecting!
        const pulled = store.pullConversationEvents(ctx, roomId)
        const events = pulled.events
          .filter((e) => e.type === 'message.created')
          .map((e) => ({
            seq: messageIdToLogicalSeq.get(String(e.payload['messageId'])) ?? 0,
            text: String(e.payload['text'])
          }))
          .filter((e) => e.seq > cursor)
        return finish(200, { events })
      } catch (error) {
        if (error instanceof HubError) return finish(error.status === 404 ? 403 : error.status)
        return finish(403)
      }
    }

    if (rawOp === 'file') {
      try {
        const att = store.fetchAttachment(ctx, roomId, String(input.id ?? ''))
        return finish(200, { data: att.data })
      } catch (error) {
        if (error instanceof HubError) return finish(error.status === 404 ? 403 : error.status)
        return finish(403)
      }
    }

    if (rawOp === 'tool') {
      const agent = typeof input.agent === 'string' ? input.agent : ''
      const tool = typeof input.tool === 'string' ? input.tool : ''
      try {
        store.authorizeResourceAccess(ctx, {
          conversationId: roomId,
          resourceKind: 'tool',
          resourceId: tool,
          agentId: agent
        })
        const snap = store.getConversationSnapshot(ctx, roomId)
        calls.push({ agent, tool })
        return finish(200, { count: snap.messages.length })
      } catch (error) {
        if (error instanceof HubError) return finish(error.status === 404 ? 403 : error.status)
        return finish(403)
      }
    }

    return finish(403)
  }

  return {
    store,
    audit,
    calls,
    request,
    advance(seconds: number) {
      nowSec += seconds
    },
    revoke() {
      if (pairedDeviceId) {
        store.revokeDevice('alice', pairedDeviceId, 'dev-seed-alice', 't1')
      }
    },
    leave() {
      store.removeParticipant(adminCtx, 'r1', 'alice')
    }
  }
}
