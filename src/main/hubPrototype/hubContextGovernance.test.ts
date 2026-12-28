import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { stripAccumulatedQuotedText } from '../../shared/hub/contextCompiler.ts'
import { getDefaultPlatformCapabilities } from '../../shared/hub/types.ts'
import type { RequestContext } from './contract.ts'
import { HubStore } from './eventStore.ts'
import { StandaloneHubServer } from './httpServer.ts'
import { generateMasterKeyBase64Url } from './security.ts'
import { CloudConnectorVault } from './cloudConnectorVault.ts'
import {
  CloudConnectorGatewayServer,
  CloudConnectorRuntime
} from './cloudConnectorRuntime.ts'
import { HubContextGovernanceEngine } from './hubContextGovernance.ts'

describe('RHEA-668 Batch C — Zero-Accumulation Quotes, Per-Bot Incremental Cursor, Traceable RoomMemory, Message-ID Dedup & Offline Replay', () => {
  let tmpDir: string
  let masterKey: string
  let store: HubStore
  let governance: HubContextGovernanceEngine

  const hubId = 'hub-rhea668-ctx'
  const tenantId = 'tenant-ctx'
  const ownerCtx: RequestContext = {
    tenantId,
    accountId: 'acct-owner',
    actorId: 'usr-owner',
    deviceId: 'dev-mac-1'
  }
  const botDotKey = `${hubId}::dot::acct-owner::dot-1`
  const botMuseKey = `${hubId}::meta-muse::acct-owner::muse-1`
  const botGeminiKey = `${hubId}::gemini::acct-owner::gemini-1`

  let groupConvId = ''
  let dmConvId = ''

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botark-rhea668-ctx-'))
    masterKey = generateMasterKeyBase64Url()
    store = new HubStore({ hubId, dirPath: tmpDir, encryptionKeyBase64Url: masterKey })
    governance = new HubContextGovernanceEngine({ store })

    groupConvId = store.createConversation(ownerCtx, {
      kind: 'group',
      title: 'Architecture Boardroom',
      participants: [
        { participantId: 'usr-owner', kind: 'human', role: 'owner', displayName: 'Lthero' },
        {
          participantId: botDotKey,
          kind: 'bot',
          role: 'bot',
          displayName: 'Dot',
          platformId: 'dot',
          accountId: 'acct-owner'
        },
        {
          participantId: botMuseKey,
          kind: 'bot',
          role: 'bot',
          displayName: 'Muse',
          platformId: 'meta-muse',
          accountId: 'acct-owner'
        },
        {
          participantId: botGeminiKey,
          kind: 'bot',
          role: 'bot',
          displayName: 'Gemini',
          platformId: 'gemini',
          accountId: 'acct-owner'
        }
      ]
    }).data.conversationId

    dmConvId = store.createConversation(ownerCtx, {
      kind: 'dm',
      title: 'Gemini DM',
      participants: [
        { participantId: 'usr-owner', kind: 'human', role: 'owner', displayName: 'Lthero' },
        {
          participantId: botGeminiKey,
          kind: 'bot',
          role: 'bot',
          displayName: 'Gemini',
          platformId: 'gemini',
          accountId: 'acct-owner'
        }
      ]
    }).data.conversationId
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('eliminates quadratic context accumulation across 10 rounds of mutual quote-replies (0 duplicate bytes on stateful delta turns)', () => {
    // Unit verification of quote stripper
    const nested = '> > Old round 1 quote\n> Round 2 quote\n[Quoted #2] repeated\nFresh round 3 insight.'
    expect(stripAccumulatedQuotedText(nested, true)).toBe('Fresh round 3 insight.')

    // Seed binding human constraints first
    const c1 = store.postMessage(ownerCtx, {
      conversationId: groupConvId,
      text: '[CONSTRAINT] Cookies must stay local on Mac mini and never upload to Hub.'
    }).data
    const c2 = store.postMessage(ownerCtx, {
      conversationId: groupConvId,
      text: '[DECISION] Use per-bot monotonic cursor with traceable RoomMemory.'
    }).data

    let prevMsgId = c2.messageId
    let rollingNestedQuote = `> ${c2.text}`
    const turnByteSizes: number[] = []
    let totalDeltaDuplicateBytes = 0

    for (let round = 1; round <= 10; round += 1) {
      // Simulate naive client/bot quoting the entire previous reply chain on every round!
      const freshBody = `Round ${round} incremental proposal: shard sync cursor at step #${round}.`
      const posted = store.postMessage(ownerCtx, {
        conversationId: groupConvId,
        text: `${rollingNestedQuote}\n${freshBody}`,
        replyToMessageId: prevMsgId
      }).data
      rollingNestedQuote = `> ${rollingNestedQuote}\n> ${freshBody}`
      prevMsgId = posted.messageId

      const compiled = governance.compileTurnForBot(ownerCtx, {
        conversationId: groupConvId,
        botRouteKey: botMuseKey,
        botDisplayName: 'Muse',
        providerId: 'meta-muse',
        providerSessionId: 'sess_muse_live_1',
        adapterCapabilities: getDefaultPlatformCapabilities('meta-muse')
      })

      governance.commitBotTurnSuccess(ownerCtx, compiled, { providerSessionId: 'sess_muse_live_1' })

      if (round >= 2) {
        expect(compiled.report.modeUsed).toBe('stateful_delta')
        expect(compiled.report.duplicateBytes).toBe(0)
        totalDeltaDuplicateBytes += compiled.report.duplicateBytes
        turnByteSizes.push(compiled.report.totalBytes)
        // Must contain fresh body, NEVER the quadratic re-quoted older rounds!
        expect(compiled.report.compiledPrompt).toContain(freshBody)
        expect(compiled.report.compiledPrompt).not.toContain(`Round ${round - 1} incremental proposal`)
      }
      expect(compiled.report.preservedConstraintIds).toContain(c1.messageId)
      expect(compiled.report.preservedConstraintIds).toContain(c2.messageId)
    }

    expect(totalDeltaDuplicateBytes).toBe(0)
    // Last turn stays bounded & flat (no quadratic blowup across 10 mutual-quote rounds!)
    const firstDeltaBytes = turnByteSizes[0]!
    const lastDeltaBytes = turnByteSizes[turnByteSizes.length - 1]!
    expect(lastDeltaBytes).toBeLessThan(firstDeltaBytes * 1.5)
  })

  it('maintains independent persisted per-Bot cursors across restart and holds cursor on failed turns with structured recovery state', () => {
    const m1 = store.postMessage(ownerCtx, { conversationId: groupConvId, text: 'Msg 1: Kickoff' }).data
    const m2 = store.postMessage(ownerCtx, { conversationId: groupConvId, text: 'Msg 2: Spec draft' }).data

    // Dot advances through m2.seq
    const dotTurn1 = governance.compileTurnForBot(ownerCtx, {
      conversationId: groupConvId,
      botRouteKey: botDotKey,
      botDisplayName: 'Dot',
      providerId: 'dot',
      providerSessionId: 'sess_dot_1'
    })
    const dotCursor1 = governance.commitBotTurnSuccess(ownerCtx, dotTurn1, {
      providerSessionId: 'sess_dot_1'
    })
    expect(dotCursor1.lastProcessedSeq).toBe(m2.seq)

    // Add m3 & m4; Muse fails on turn -> Muse cursor MUST NOT advance!
    const m3 = store.postMessage(ownerCtx, { conversationId: groupConvId, text: 'Msg 3: Security checklist' }).data
    const m4 = store.postMessage(ownerCtx, { conversationId: groupConvId, text: 'Msg 4: Final review' }).data

    const museFailTurn = governance.compileTurnForBot(ownerCtx, {
      conversationId: groupConvId,
      botRouteKey: botMuseKey,
      botDisplayName: 'Muse',
      providerId: 'meta-muse',
      providerSessionId: 'sess_muse_1'
    })
    const recovery = governance.recordBotTurnFailure(
      ownerCtx,
      museFailTurn,
      'UPSTREAM_TIMEOUT',
      'Muse execution timed out'
    )
    expect(recovery.retryable).toBe(true)
    expect(recovery.recoveryAction).toBe('retry_turn')
    expect(recovery.pendingFromSeq).toBe(1)
    expect(store.getBotConversationCursor(ownerCtx, groupConvId, botMuseKey)).toBeNull()

    // Reload HubStore from encrypted 0600 files -> Dot's cursor survives restart at m2.seq!
    const reloadedStore = new HubStore({ hubId, dirPath: tmpDir, encryptionKeyBase64Url: masterKey })
    const reloadedGov = new HubContextGovernanceEngine({ store: reloadedStore })
    const dotReloadedCursor = reloadedStore.getBotConversationCursor(ownerCtx, groupConvId, botDotKey)
    expect(dotReloadedCursor?.lastProcessedSeq).toBe(m2.seq)

    // Dot's next turn receives ONLY m3 & m4 (delta!), while Muse's retry receives m1..m4!
    const dotTurn2 = reloadedGov.compileTurnForBot(ownerCtx, {
      conversationId: groupConvId,
      botRouteKey: botDotKey,
      botDisplayName: 'Dot',
      providerId: 'dot',
      providerSessionId: 'sess_dot_1'
    })
    expect(dotTurn2.report.modeUsed).toBe('stateful_delta')
    expect(dotTurn2.report.includedDetails.map((d) => d.seq)).toEqual([m3.seq, m4.seq])

    const museRetryTurn = reloadedGov.compileTurnForBot(ownerCtx, {
      conversationId: groupConvId,
      botRouteKey: botMuseKey,
      botDisplayName: 'Muse',
      providerId: 'meta-muse',
      providerSessionId: 'sess_muse_1'
    })
    expect(museRetryTurn.report.includedDetails.map((d) => d.seq)).toEqual([m1.seq, m2.seq, m3.seq, m4.seq])
  })

  it('maintains traceable RoomMemory with human verification/correction, edit/retraction invalidation, and strict ACL isolation', () => {
    const constraintMsg = store.postMessage(ownerCtx, {
      conversationId: groupConvId,
      text: '[CONSTRAINT] Never bypass OAuth or upload desktop cookies. See `src/main/hubPrototype/hubContextGovernance.ts`.'
    }).data
    const restrictedMsg = store.postMessage(ownerCtx, {
      conversationId: groupConvId,
      text: '[DECISION] RESTRICTED_DOT_ONLY_SECRET_DECISION_999',
      visibility: { mode: 'restricted', allowedParticipantIds: ['usr-owner', botDotKey] }
    }).data
    const tempMsg = store.postMessage(ownerCtx, {
      conversationId: groupConvId,
      text: '[DECISION] Temporary decision that will be retracted shortly.'
    }).data

    const mem1 = governance.syncRoomMemory(ownerCtx, groupConvId)
    const constraintEntry = mem1.entries.find((e) => e.sourceMessageIds.includes(constraintMsg.messageId))!
    expect(constraintEntry).toBeDefined()
    expect(constraintEntry.kind).toBe('constraint')
    expect(constraintEntry.source).toBe('human')
    expect(mem1.artifactRefs.some((a) => a.ref === 'src/main/hubPrototype/hubContextGovernance.ts')).toBe(true)

    // Human verifies & annotates RoomMemory entry without losing provenance
    const memCorrected = governance.correctRoomMemory(ownerCtx, groupConvId, {
      entryId: constraintEntry.id,
      humanVerified: true,
      correctionNote: 'Applies to all 14 platform adapters including Mac mini nodes.',
      humanNotes: 'Project brief: keep Hub zero-DB and Rust-compatible.'
    })
    const verifiedEntry = memCorrected.entries.find((e) => e.id === constraintEntry.id)!
    expect(verifiedEntry.humanVerified).toBe(true)
    expect(verifiedEntry.humanCorrectionNote).toContain('Mac mini')
    expect(verifiedEntry.sourceMessageIds).toEqual([constraintMsg.messageId])

    // ACL isolation: Gemini MUST NOT see Dot-only restricted decision in RoomMemory or compiled prompt!
    const geminiCompiled = governance.compileTurnForBot(ownerCtx, {
      conversationId: groupConvId,
      botRouteKey: botGeminiKey,
      botDisplayName: 'Gemini',
      providerId: 'gemini'
    })
    expect(geminiCompiled.report.compiledPrompt).toContain('Never bypass OAuth')
    expect(geminiCompiled.report.compiledPrompt).toContain('Applies to all 14 platform adapters')
    expect(geminiCompiled.report.compiledPrompt).not.toContain('RESTRICTED_DOT_ONLY_SECRET_DECISION_999')

    // Dot CAN see the Dot-allowlisted decision
    const dotCompiled = governance.compileTurnForBot(ownerCtx, {
      conversationId: groupConvId,
      botRouteKey: botDotKey,
      botDisplayName: 'Dot',
      providerId: 'dot'
    })
    expect(dotCompiled.report.compiledPrompt).toContain('RESTRICTED_DOT_ONLY_SECRET_DECISION_999')
    expect(restrictedMsg.messageId).toBeTruthy()

    // Retracting `tempMsg` MUST scrub it from RoomMemory immediately!
    store.deleteMessage(ownerCtx, {
      conversationId: groupConvId,
      messageId: tempMsg.messageId,
      reason: 'superseded'
    })
    const memAfterRetract = governance.syncRoomMemory(ownerCtx, groupConvId)
    expect(
      memAfterRetract.entries.some((e) => e.sourceMessageIds.includes(tempMsg.messageId))
    ).toBe(false)
    expect(JSON.stringify(memAfterRetract)).not.toContain('Temporary decision that will be retracted')
  })

  it('enforces message-ID idempotent deduplication, offline queue replay, conflict handling & HTTP endpoints in DM and Group chats', async () => {
    // 1. Direct message-ID idempotency on DM
    const first = store.postMessage(ownerCtx, {
      conversationId: dmConvId,
      messageId: 'msg_client_dm_001',
      idempotencyKey: 'idem_dm_001',
      text: 'Hello Gemini offline-safe message'
    })
    expect(first.deduplicated).toBe(false)
    expect(first.data.messageId).toBe('msg_client_dm_001')

    const retrySameId = store.postMessage(ownerCtx, {
      conversationId: dmConvId,
      messageId: 'msg_client_dm_001',
      text: 'Hello Gemini offline-safe message'
    })
    expect(retrySameId.deduplicated).toBe(true)
    expect(retrySameId.data.seq).toBe(first.data.seq)

    // Conflicting text with same messageId MUST throw 409 IDEMPOTENCY_CONFLICT
    expect(() =>
      store.postMessage(ownerCtx, {
        conversationId: dmConvId,
        messageId: 'msg_client_dm_001',
        text: 'Tampered payload reusing existing messageId'
      })
    ).toThrow(/already committed with different content/)

    // 2. Offline queue replay (duplicate create + new create + valid edit + stale-version conflict + tombstoned reject)
    const msgToRetract = store.postMessage(ownerCtx, {
      conversationId: dmConvId,
      messageId: 'msg_client_dm_002',
      text: 'Will be retracted before offline edit arrives'
    }).data
    store.deleteMessage(ownerCtx, {
      conversationId: dmConvId,
      messageId: msgToRetract.messageId,
      reason: 'user deleted on phone'
    })

    const replay = store.replayOfflineQueue(ownerCtx, dmConvId, [
      {
        kind: 'create',
        mutationId: 'mut-dup',
        messageId: 'msg_client_dm_001',
        idempotencyKey: 'idem_dm_001',
        text: 'Hello Gemini offline-safe message'
      },
      {
        kind: 'create',
        mutationId: 'mut-new',
        messageId: 'msg_client_dm_003',
        idempotencyKey: 'idem_dm_003',
        text: '[CONSTRAINT] Always keep offline queue ordered.'
      },
      {
        kind: 'edit',
        mutationId: 'mut-edit-ok',
        idempotencyKey: 'idem_edit_003',
        messageId: 'msg_client_dm_003',
        baseVersion: 1,
        nextText: '[CONSTRAINT] Always keep offline queue ordered and deduplicated.'
      },
      {
        kind: 'edit',
        mutationId: 'mut-edit-stale',
        idempotencyKey: 'idem_edit_stale',
        messageId: 'msg_client_dm_003',
        baseVersion: 1,
        nextText: 'Stale baseVersion edit'
      },
      {
        kind: 'edit',
        mutationId: 'mut-edit-tombstoned',
        idempotencyKey: 'idem_edit_tomb',
        messageId: 'msg_client_dm_002',
        baseVersion: 1,
        nextText: 'Edit after deletion'
      }
    ])

    expect(replay.outcomes.map((o) => [o.mutationId, o.status])).toEqual([
      ['mut-dup', 'deduplicated'],
      ['mut-new', 'applied'],
      ['mut-edit-ok', 'applied'],
      ['mut-edit-stale', 'conflict_version_mismatch'],
      ['mut-edit-tombstoned', 'rejected_tombstoned']
    ])
    expect(replay.resumeCursor).toBeTruthy()

    // 3. HTTP endpoints verification: /context-preview, /memory (GET/PATCH), /offline-replay
    const vault = new CloudConnectorVault({
      hubId,
      dirPath: tmpDir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })
    const runtime = new CloudConnectorRuntime({ store, vault })
    const upstream = new StandaloneHubServer({
      store,
      bootstrapToken: 'bootstrap-ctx-secret',
      requireReplayHeaders: false
    })
    const gateway = new CloudConnectorGatewayServer({
      store,
      runtime,
      upstreamHub: upstream,
      requireReplayHeaders: false
    })
    const info = await gateway.start()
    try {
      const reg = store.registerDevice({
        tenantId,
        accountId: 'acct-owner',
        ownerId: 'usr-owner',
        deviceName: 'WebClient',
        platform: 'web',
        scopes: ['sync:read', 'sync:write']
      })
      const headers = {
        Authorization: `Bearer ${reg.accessToken}`,
        'Content-Type': 'application/json'
      }

      const memGet = await fetch(`${info.baseUrl}/api/hub/v1/conversations/${dmConvId}/memory`, { headers })
      expect(memGet.status).toBe(200)
      const memJson = (await memGet.json()) as { ok: boolean; memory: { entries: Array<{ id: string }> } }
      expect(memJson.ok).toBe(true)
      expect(memJson.memory.entries.length).toBeGreaterThan(0)

      const memPatch = await fetch(`${info.baseUrl}/api/hub/v1/conversations/${dmConvId}/memory`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          entryId: memJson.memory.entries[0]!.id,
          humanVerified: true,
          correctionNote: 'Verified via HTTP API'
        })
      })
      expect(memPatch.status).toBe(200)

      const previewRes = await fetch(
        `${info.baseUrl}/api/hub/v1/conversations/${dmConvId}/context-preview?botKey=${encodeURIComponent(botGeminiKey)}&providerId=gemini`,
        { headers }
      )
      expect(previewRes.status).toBe(200)
      const previewJson = (await previewRes.json()) as { ok: boolean; report: { compiledPrompt: string } }
      expect(previewJson.ok).toBe(true)
      expect(previewJson.report.compiledPrompt).toContain('Verified via HTTP API')

      const replayRes = await fetch(`${info.baseUrl}/api/hub/v1/conversations/${dmConvId}/offline-replay`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          items: [
            {
              kind: 'create',
              mutationId: 'http-mut-1',
              messageId: 'msg_client_dm_003',
              idempotencyKey: 'idem_dm_003',
              text: '[CONSTRAINT] Always keep offline queue ordered.'
            }
          ]
        })
      })
      expect(replayRes.status).toBe(200)
      const replayJson = (await replayRes.json()) as { outcomes: Array<{ status: string }> }
      expect(replayJson.outcomes[0]?.status).toBe('deduplicated')
    } finally {
      await gateway.stop()
    }
  })
})
