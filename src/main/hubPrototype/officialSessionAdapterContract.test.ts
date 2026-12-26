import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HUB_PLATFORM_IDS, type HubPlatformId } from '../../shared/hub/types.ts'
import type { RequestContext } from './contract.ts'
import { HubStore } from './eventStore.ts'
import { StandaloneHubServer } from './httpServer.ts'
import { generateMasterKeyBase64Url } from './security.ts'
import { CloudConnectorVault } from './cloudConnectorVault.ts'
import {
  CloudConnectorGatewayServer,
  CloudConnectorRuntime
} from './cloudConnectorRuntime.ts'
import {
  assertNoLocalCredentialUpload,
  CODEX_APP_SERVER_DOCS_URL,
  CODEX_WINDOWS_WSL_REFRESH_ISSUE_URL,
  CodexAppServerBidirectionalSimulator,
  HONEST_SIMULATION_NOTICE,
  OFFICIAL_SESSION_ADAPTER_CONTRACTS,
  OfficialSessionBidirectionalSimulator
} from './officialSessionAdapterContract.ts'

describe('RHEA-668 Batch C — All 14 Official Session Bidirectional Adapter Contracts & Codex App-Server Acceptance', () => {
  let tmpDir: string
  let masterKey: string
  let store: HubStore
  let simulator: OfficialSessionBidirectionalSimulator

  const hubId = 'hub-rhea668-adapters'
  const tenantId = 'tenant-adapters'
  const ownerCtx: RequestContext = {
    tenantId,
    accountId: 'acct-owner',
    actorId: 'usr-owner',
    deviceId: 'dev-mac-mini-1'
  }

  let dmConvId = ''

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botark-rhea668-adapters-'))
    masterKey = generateMasterKeyBase64Url()
    store = new HubStore({ hubId, dirPath: tmpDir, encryptionKeyBase64Url: masterKey })
    simulator = new OfficialSessionBidirectionalSimulator({ store })

    dmConvId = store.createConversation(ownerCtx, {
      kind: 'dm',
      title: 'Official Adapter Contract Test DM',
      participants: [
        { participantId: 'usr-owner', kind: 'human', role: 'owner', displayName: 'Lthero' },
        {
          participantId: `${hubId}::dot::acct-owner::sim-adapter-bot`,
          kind: 'bot',
          role: 'bot',
          displayName: 'Simulated Adapter Target',
          platformId: 'dot',
          accountId: 'acct-owner'
        }
      ]
    }).data.conversationId
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('declares all 14 authorized adapters with honest pending-authorization markers, zero cookie upload, and Mac mini resident node support', () => {
    expect(OFFICIAL_SESSION_ADAPTER_CONTRACTS).toHaveLength(14)
    expect(OFFICIAL_SESSION_ADAPTER_CONTRACTS.map((c) => c.platformId)).toEqual([...HUB_PLATFORM_IDS])

    for (const contract of OFFICIAL_SESSION_ADAPTER_CONTRACTS) {
      expect(contract.simulatedOnly).toBe(true)
      expect(contract.realLoginStatus).toBe('pending_user_authorization')
      expect(contract.allowsCloudCookieUpload).toBe(false)
      expect(contract.supportsMacMiniResidentNode).toBe(true)
      expect(contract.honestNotice).toBe(HONEST_SIMULATION_NOTICE)
    }

    // Hard fail-closed local cookie / partition / OSID upload guard
    expect(() =>
      assertNoLocalCredentialUpload({ cookies: '__Secure-1PSID=fake_cookie; OSID=fake_osid' })
    ).toThrow(/Blocked upload of forbidden local credential field/)
    expect(() =>
      assertNoLocalCredentialUpload({ text: 'Here is persist:gemini-web partition dump' })
    ).toThrow(/Blocked upload of local cookies/)
  })

  it.each(HUB_PLATFORM_IDS)(
    'verifies bidirectional outbound -> inbound contract simulation, idempotency & locality boundary for adapter "%s"',
    (platformId: HubPlatformId) => {
      const contract = OFFICIAL_SESSION_ADAPTER_CONTRACTS.find((c) => c.platformId === platformId)!

      // When Mac mini resident desktop node is OFFLINE, desktop_local_node adapters MUST fail honestly with 503 EXECUTION_NODE_OFFLINE
      if (contract.executionLocality === 'desktop_local_node') {
        expect(() =>
          simulator.sendToOfficialSession(ownerCtx, {
            platformId,
            conversationId: dmConvId,
            conversationKind: 'dm',
            text: `Offline probe for ${platformId}`,
            clientMessageId: `msg_off_${platformId}`,
            idempotencyKey: `idem_off_${platformId}`
          })
        ).toThrow(/online local desktop \/ Mac mini execution node/)
      }

      // Bring Mac mini resident desktop execution node online (local cookies stay on Mac mini!)
      store.reportExecutionNodeStatus(ownerCtx, {
        nodeId: 'mac-mini-resident-01',
        displayName: 'Lthero Mac mini (Resident Node)',
        platform: 'mac',
        status: 'online',
        exposedBotKeys: []
      })

      // 1. Outbound send + idempotent retry
      const out1 = simulator.sendToOfficialSession(ownerCtx, {
        platformId,
        conversationId: dmConvId,
        conversationKind: 'dm',
        text: `[HANDOFF] ["other"]\nHello official ${platformId} session`,
        clientMessageId: `msg_out_${platformId}`,
        idempotencyKey: `idem_out_${platformId}`,
        simulateSessionRotation: contract.capabilities.canRotateSession
      })
      expect(out1.ok).toBe(true)
      expect(out1.simulatedOnly).toBe(true)
      expect(out1.realLoginStatus).toBe('pending_user_authorization')
      expect(out1.deduplicated).toBe(false)
      expect(out1.returnedStableSessionId).toBe(contract.capabilities.returnsStableSessionId)
      if (contract.executionLocality === 'desktop_local_node') {
        expect(out1.executedOnNodeId).toBe('mac-mini-resident-01')
        expect(out1.cookieLocality).toBe('local_desktop_only')
      }
      if (platformId === 'hark') {
        expect(out1.roomFrameDegraded).toBe(true)
        expect(out1.effectiveTextSent).not.toContain('[HANDOFF]')
      }
      if (contract.capabilities.canRotateSession) {
        expect(out1.sessionRotated).toBe(true)
      }

      // Exact idempotent outbound retry
      const outDup = simulator.sendToOfficialSession(ownerCtx, {
        platformId,
        conversationId: dmConvId,
        conversationKind: 'dm',
        text: `[HANDOFF] ["other"]\nHello official ${platformId} session`,
        clientMessageId: `msg_out_${platformId}`,
        idempotencyKey: `idem_out_${platformId}`
      })
      expect(outDup.deduplicated).toBe(true)
      expect(outDup.officialMessageId).toBe(out1.officialMessageId)

      // 2. Inbound official reply linked via replyToOfficialMessageId + reconnect dedup
      const sessionId = out1.officialSessionId ?? `sim_${platformId}_ephemeral`
      const in1 = simulator.ingestOfficialInboundEvent(ownerCtx, {
        platformId,
        conversationId: dmConvId,
        officialSessionId: sessionId,
        officialMessageId: `off_reply_${platformId}_1`,
        text: `Simulated official reply from ${platformId}`,
        replyToOfficialMessageId: out1.officialMessageId,
        cursorSeq: 1
      })
      expect(in1.deduplicated).toBe(false)
      expect(in1.mappedReplyToHubMessageId).toBe(out1.hubMessageId)
      expect(in1.inboundCursor).toBe(1)

      const inDup = simulator.ingestOfficialInboundEvent(ownerCtx, {
        platformId,
        conversationId: dmConvId,
        officialSessionId: sessionId,
        officialMessageId: `off_reply_${platformId}_1`,
        text: `Simulated official reply from ${platformId}`,
        replyToOfficialMessageId: out1.officialMessageId,
        cursorSeq: 1
      })
      expect(inDup.deduplicated).toBe(true)
      expect(inDup.hubMessageId).toBe(in1.hubMessageId)

      // 3. Zero local cookie upload negative test on every adapter
      expect(() =>
        simulator.sendToOfficialSession(ownerCtx, {
          platformId,
          conversationId: dmConvId,
          conversationKind: 'dm',
          text: 'Attempted cookie exfil',
          clientMessageId: `msg_cookie_${platformId}`,
          idempotencyKey: `idem_cookie_${platformId}`,
          extraPayload: { cookie: 'OSID=stolen_cookie_123' }
        })
      ).toThrow(/Blocked upload of forbidden local credential field/)
    }
  )

  it('enforces strict platform-specific honesty rules (gemini-web image-only, ds-bot relay local-only, today/orca no group or isolated delegation)', () => {
    store.reportExecutionNodeStatus(ownerCtx, {
      nodeId: 'mac-mini-resident-01',
      displayName: 'Mac mini',
      platform: 'mac',
      status: 'online',
      exposedBotKeys: []
    })

    // gemini-web rejects non-image attachments cleanly (never falls back to gemini API)
    expect(() =>
      simulator.sendToOfficialSession(ownerCtx, {
        platformId: 'gemini-web',
        conversationId: dmConvId,
        conversationKind: 'dm',
        text: 'Send PDF',
        clientMessageId: 'msg_gw_pdf',
        idempotencyKey: 'idem_gw_pdf',
        attachments: [{ kind: 'file', name: 'spec.pdf', mimeType: 'application/pdf' }]
      })
    ).toThrow(/only supports image attachments/)

    // today & orca reject group chat & isolated delegation
    for (const p of ['today', 'orca'] as const) {
      expect(() =>
        simulator.sendToOfficialSession(ownerCtx, {
          platformId: p,
          conversationId: dmConvId,
          conversationKind: 'group',
          text: 'Group attempt',
          clientMessageId: `msg_grp_${p}`,
          idempotencyKey: `idem_grp_${p}`
        })
      ).toThrow(/does not support multi-bot group chats/)

      expect(() =>
        simulator.sendToOfficialSession(ownerCtx, {
          platformId: p,
          conversationId: dmConvId,
          conversationKind: 'delegation',
          text: 'Delegation attempt',
          clientMessageId: `msg_del_${p}`,
          idempotencyKey: `idem_del_${p}`
        })
      ).toThrow(/lacks isolated delegation/)
    }

    // ds-bot relay mode requires online desktop execution node (offline -> 503)
    store.reportExecutionNodeStatus(ownerCtx, {
      nodeId: 'mac-mini-resident-01',
      displayName: 'Mac mini',
      platform: 'mac',
      status: 'offline',
      exposedBotKeys: [],
      offlineReason: 'Mac mini asleep'
    })
    expect(() =>
      simulator.sendToOfficialSession(ownerCtx, {
        platformId: 'ds-bot',
        conversationId: dmConvId,
        conversationKind: 'dm',
        transportMode: 'relay',
        text: 'Relay test while offline',
        clientMessageId: 'msg_ds_relay',
        idempotencyKey: 'idem_ds_relay'
      })
    ).toThrow(/online local desktop \/ Mac mini execution node/)
  })

  it('Codex App-Server 6-dimension acceptance: persistence, Windows/WSL #21743 vs Mac live-refresh boundary, reopen refresh, reverse events, reconnect dedup, and reconcile-before-retry', () => {
    const threadId = 'thr_blank_sim_codex_001'

    // Profile A: Windows/WSL lag simulation (openai/codex#21743: persisted OK, open Desktop does NOT live-refresh; MUST NOT extrapolate to Mac!)
    const winWslSim = new CodexAppServerBidirectionalSimulator({
      store,
      hostProfile: 'windows_wsl_lag_simulated'
    })
    winWslSim.seedBlankTestThread(threadId)

    // 1 + 2: Same thread/turn/item ID persistence & Windows/WSL open-Desktop live-refresh lag
    const writeWin = winWslSim.sendTurnWithUnknownOutcomeRecovery({
      threadId,
      text: 'Test turn #1 on existing thread',
      clientMutationId: 'cmut_001',
      unknownWriteMode: 'normal'
    })
    expect(writeWin.simulatedOnly).toBe(true)
    expect(writeWin.realAuthorizedBlankMacThreadVerified).toBe(false)
    expect(writeWin.docsRef).toBe(CODEX_APP_SERVER_DOCS_URL)
    expect(writeWin.windowsWslIssueRef).toBe(CODEX_WINDOWS_WSL_REFRESH_ISSUE_URL)
    expect(writeWin.platformInferenceGuard).toContain('不得由此推断 macOS')
    expect(writeWin.persisted).toBe(true)
    expect(writeWin.liveRefreshedOnOpenDesktop).toBe(false) // Reproduces Windows/WSL #21743 lag honestly

    // 3: Refresh after reopen (`thread/read` + `thread/resume`) sees exact same turnId & itemId!
    const reopened = winWslSim.reopenDesktopAndRefresh(threadId, writeWin.turnId, writeWin.itemId)
    expect(reopened.readViaThreadRead).toBe(true)
    expect(reopened.resumedViaThreadResume).toBe(true)
    expect(reopened.visibleAfterReopen).toBe(true)
    expect(reopened.visibleTurnIds).toContain(writeWin.turnId)
    expect(reopened.visibleItemIds).toContain(writeWin.itemId)

    // Profile B: mac_simulated — explicitly distinct from Windows/WSL (never inferred from #21743, still marked simulatedOnly & unverified on real Mac!)
    const macSim = new CodexAppServerBidirectionalSimulator({
      store,
      hostProfile: 'mac_simulated'
    })
    macSim.seedBlankTestThread(threadId)
    const writeMac = macSim.sendTurnWithUnknownOutcomeRecovery({
      threadId,
      text: 'Mac simulated turn #1',
      clientMutationId: 'cmut_mac_001',
      unknownWriteMode: 'normal'
    })
    expect(writeMac.persisted).toBe(true)
    expect(writeMac.liveRefreshedOnOpenDesktop).toBe(true)
    expect(writeMac.realAuthorizedBlankMacThreadVerified).toBe(false)

    // 4 + 5: Reverse server-initiated events (`turn/started`, `item/started`, `item/agentMessage/delta`, `item/completed`, `turn/completed`) + reconnect deduplication
    const reverseFrames = [
      { method: 'turn/started' as const, threadId, turnId: 'turn_rev_101' },
      { method: 'item/started' as const, threadId, turnId: 'turn_rev_101', itemId: 'item_rev_201' },
      {
        method: 'item/agentMessage/delta' as const,
        threadId,
        turnId: 'turn_rev_101',
        itemId: 'item_rev_201',
        delta: 'Codex reverse '
      },
      {
        method: 'item/agentMessage/delta' as const,
        threadId,
        turnId: 'turn_rev_101',
        itemId: 'item_rev_201',
        delta: 'stream reply.'
      },
      {
        method: 'item/completed' as const,
        threadId,
        turnId: 'turn_rev_101',
        itemId: 'item_rev_201',
        text: 'Codex reverse stream reply.'
      },
      { method: 'turn/completed' as const, threadId, turnId: 'turn_rev_101', status: 'completed' as const }
    ]

    const revFirst = winWslSim.ingestReverseAppServerEvents(ownerCtx, dmConvId, reverseFrames)
    expect(revFirst.appliedFrames).toBe(6)
    expect(revFirst.deduplicatedFrames).toBe(0)
    expect(revFirst.finalText).toBe('Codex reverse stream reply.')
    expect(revFirst.hubMessageId).toBeTruthy()

    const msgCountBeforeReconnect = store.getConversationSnapshot(ownerCtx, dmConvId).messages.length

    // Reconnect & replay exact same reverse events -> 100% deduplicated, ZERO duplicate Hub messages!
    const revReplay = winWslSim.ingestReverseAppServerEvents(ownerCtx, dmConvId, reverseFrames)
    expect(revReplay.appliedFrames).toBe(0)
    expect(revReplay.deduplicatedFrames).toBe(6)
    expect(revReplay.hubMessageId).toBe(revFirst.hubMessageId)
    expect(store.getConversationSnapshot(ownerCtx, dmConvId).messages.length).toBe(msgCountBeforeReconnect)

    // 6A: Unknown write outcome where server ALREADY persisted (`drop_after_persist`) -> MUST reconcile via `thread/read` first & NOT retry `turn/start`!
    const rpcBeforeDropAfter = winWslSim.rpcLog.length
    const dropAfter = winWslSim.sendTurnWithUnknownOutcomeRecovery({
      threadId,
      text: 'Unknown outcome — actually persisted',
      clientMutationId: 'cmut_unknown_persisted',
      unknownWriteMode: 'drop_after_persist'
    })
    expect(dropAfter.reconciledViaThreadRead).toBe(true)
    expect(dropAfter.retriedTurnStart).toBe(false)
    expect(dropAfter.persisted).toBe(true)
    expect(dropAfter.totalPersistedTurnsForMutation).toBe(1) // ZERO duplicate turns!
    const rpcSliceA = winWslSim.rpcLog.slice(rpcBeforeDropAfter).map((r) => r.method)
    expect(rpcSliceA).toEqual(['thread/resume', 'turn/start', 'thread/read'])

    // 6B: Unknown write outcome where server NEVER persisted (`drop_before_persist`) -> reconcile via `thread/read`, see absent, safely retry `turn/start` ONCE!
    const rpcBeforeDropBefore = winWslSim.rpcLog.length
    const dropBefore = winWslSim.sendTurnWithUnknownOutcomeRecovery({
      threadId,
      text: 'Unknown outcome — never persisted',
      clientMutationId: 'cmut_unknown_absent',
      unknownWriteMode: 'drop_before_persist'
    })
    expect(dropBefore.reconciledViaThreadRead).toBe(true)
    expect(dropBefore.retriedTurnStart).toBe(true)
    expect(dropBefore.persisted).toBe(true)
    expect(dropBefore.totalPersistedTurnsForMutation).toBe(1) // Exactly 1 turn after safe retry!
    const rpcSliceB = winWslSim.rpcLog.slice(rpcBeforeDropBefore).map((r) => r.method)
    expect(rpcSliceB).toEqual(['thread/resume', 'turn/start', 'thread/read', 'turn/start'])

    // Zero cookie upload enforcement on Codex App-Server path too
    expect(() =>
      winWslSim.sendTurnWithUnknownOutcomeRecovery({
        threadId,
        text: 'Cookie leak test',
        clientMutationId: 'cmut_cookie',
        extraPayload: { cookies: '__Secure-1PSID=forbidden' }
      })
    ).toThrow(/Blocked upload of forbidden local credential field/)
  })

  it('exposes honest 14-adapter bidirectional contract catalog over HTTP GET /api/hub/v1/adapters/bidirectional-contracts', async () => {
    const vault = new CloudConnectorVault({
      hubId,
      dirPath: tmpDir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })
    const runtime = new CloudConnectorRuntime({ store, vault })
    const upstream = new StandaloneHubServer({
      store,
      bootstrapToken: 'bootstrap-adapters-secret',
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
        scopes: ['sync:read']
      })
      const res = await fetch(`${info.baseUrl}/api/hub/v1/adapters/bidirectional-contracts`, {
        headers: { Authorization: `Bearer ${reg.accessToken}` }
      })
      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        ok: boolean
        simulatedOnly: boolean
        realLoginStatus: string
        codexAppServerReference: {
          docsUrl: string
          windowsWslIssueUrl: string
          realAuthorizedBlankMacThreadVerified: boolean
        }
        contracts: Array<{ platformId: string }>
      }
      expect(json.ok).toBe(true)
      expect(json.simulatedOnly).toBe(true)
      expect(json.realLoginStatus).toBe('pending_user_authorization')
      expect(json.contracts).toHaveLength(14)
      expect(json.codexAppServerReference.docsUrl).toBe(CODEX_APP_SERVER_DOCS_URL)
      expect(json.codexAppServerReference.windowsWslIssueUrl).toBe(CODEX_WINDOWS_WSL_REFRESH_ISSUE_URL)
      expect(json.codexAppServerReference.realAuthorizedBlankMacThreadVerified).toBe(false)
    } finally {
      await gateway.stop()
    }
  })
})
