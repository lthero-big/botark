import { testDoc, findAll } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { evaluateDelegationGuard } from '@shared/hub/delegationGuard'
import { canCollaborateBetweenAccounts } from '@shared/richMessage'
import { useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { filterAuthorizedRoomDirectory } from './roomRouting'
import {
  addMemberToRoom,
  addRoom,
  flushRoomPersistence,
  stopRoom,
  submitBrief,
  useRooms
} from './roomStore'
import { RoomView } from './RoomView'

vi.mock('@/components/ui/GrokBotMark', () => ({
  GrokBotMark: () => null
}))

let activeRoots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function makeGrokBot(id: string, accountId: string, agentId: string, name = '每日新闻推荐'): Bot {
  return {
    id,
    name,
    emoji: '📰',
    description: 'Daily digest',
    platformId: 'grok',
    groupId: 'grp_news',
    accountIds: [accountId],
    activeAccountId: accountId,
    selectedAgentId: agentId,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function makeGrokAccount(id: string, handle: string, displayName: string): BotAccount {
  return {
    id,
    platformId: 'grok',
    displayName,
    handle,
    status: 'online'
  }
}

describe('Stage 4C roomStore 4-tuple routing & AC-8A shared_workspace / isolated_account revocation', () => {
  const originalLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'zh' })
    useAccountIdentityStore.getState().resetAccountIdentities()
    useOutboxStore.setState({
      available: false,
      hydrated: true,
      queues: {},
      forceSendIds: new Set<string>(),
      error: null
    })
    useRooms.setState({
      rooms: [],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      externalAudiences: {}
    })
  })

  afterEach(() => {
    for (const entry of activeRoots) {
      act(() => {
        entry.root.unmount()
      })
      entry.container.parentNode?.removeChild(entry.container)
    }
    activeRoots = []
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    useAccountIdentityStore.getState().resetAccountIdentities()
    usePrefsStore.setState({ locale: originalLocale })
    vi.restoreAllMocks()
  })

  it('routes bidirectional @mentions and 4-tuple [HANDOFF] cleanly between duplicate-name Grok bots in shared_workspace with zero cross-account misrouting', async () => {
    const botA = makeGrokBot('bot_news_a', 'acc_grok_a', 'ag_news_a', '每日新闻推荐')
    const botB = makeGrokBot('bot_news_b', 'acc_grok_b', 'ag_news_b', '每日新闻推荐')

    // Distinct private 1:1 DM history that must NEVER bleed or migrate across accounts
    useBotStore.setState({
      bots: [botA, botB],
      accounts: {
        acc_grok_a: makeGrokAccount('acc_grok_a', '@work_a', 'Grok Work A'),
        acc_grok_b: makeGrokAccount('acc_grok_b', '@rd_b', 'Grok RD B')
      },
      messages: {
        bot_news_a: [{ id: 'dm_a1', botId: botA.id, accountId: 'acc_grok_a', role: 'bot', text: 'PRIVATE_DM_A_ONLY', createdAt: 1 }],
        bot_news_b: [{ id: 'dm_b1', botId: botB.id, accountId: 'acc_grok_b', role: 'bot', text: 'PRIVATE_DM_B_ONLY', createdAt: 1 }]
      },
      typing: {},
      activity: {}
    })

    // Configure both accounts into the same shared_workspace on Hub Alpha with clear aliases
    useAccountIdentityStore.getState().updateAccountIdentity('acc_grok_a', {
      alias: '工作号 A',
      hubId: 'hub-alpha',
      hubLabel: 'Hub Alpha',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-board'
    })
    useAccountIdentityStore.getState().updateAccountIdentity('acc_grok_b', {
      alias: '研发号 B',
      hubId: 'hub-alpha',
      hubLabel: 'Hub Alpha',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-board'
    })

    const sentTurns: Array<{ accountId: string; agentId?: string; text: string }> = []
    const listeners = new Set<(m: IncomingMessage) => void>()

    const mockAdapter = {
      id: 'grok',
      name: 'Grok',
      getStatus: () => 'online' as const,
      connect: async () => 'online' as const,
      disconnect: async () => undefined,
      listAccounts: async () => [],
      subscribe: () => () => undefined,
      onMessage: (cb: (m: IncomingMessage) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
      sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
        sentTurns.push({ accountId: msg.accountId, agentId: msg.agentId, text: msg.text })
        msg.onAccepted?.()
        const isA = msg.accountId === 'acc_grok_a'
        const turnCount = sentTurns.length
        // A hands off to B via @disambiguated name; B hands back to A via explicit 4-tuple routeKey; A finalizes
        const replyText =
          turnCount === 1 && isA
            ? '工作号 A 已汇总早报，请 @每日新闻推荐 · 研发号 B · Hub Alpha 核对研发线新闻。'
            : turnCount === 2 && !isA
              ? '[HANDOFF] ["hub-alpha::grok::acc_grok_a::bot_news_a"]\n研发号 B 补充完毕，请工作号 A 出终稿。'
              : '[FINAL]\n双账号早报已按四元组精准核验定稿。'
        for (const cb of [...listeners]) {
          cb({
            id: `reply_${turnCount}`,
            conversationId: msg.conversationId,
            accountId: msg.accountId,
            agentId: msg.agentId,
            sessionId: `grok-sess-${msg.accountId}`,
            text: replyText,
            createdAt: Date.now()
          })
        }
        return {
          messageId: `rcpt_${turnCount}`,
          acceptedAt: Date.now(),
          sessionId: `grok-sess-${msg.accountId}`
        }
      }
    } as unknown as PlatformAdapter
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(mockAdapter)

    const room = addRoom('双 Grok 新闻协作室', [botA.id, botB.id], 'auto', 6)
    expect(room.members).toHaveLength(2)
    expect(room.members[0]).toMatchObject({
      botId: 'bot_news_a',
      accountId: 'acc_grok_a',
      name: '每日新闻推荐 · 工作号 A · Hub Alpha',
      routeKey: 'hub-alpha::grok::acc_grok_a::bot_news_a',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-board'
    })
    expect(room.members[1]).toMatchObject({
      botId: 'bot_news_b',
      accountId: 'acc_grok_b',
      name: '每日新闻推荐 · 研发号 B · Hub Alpha',
      routeKey: 'hub-alpha::grok::acc_grok_b::bot_news_b',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-board'
    })

    // 1. Bare ambiguous "@每日新闻推荐" must NOT silently misroute to Account A
    await submitBrief(room.id, '@每日新闻推荐 请汇报今天的新闻')
    expect(sentTurns).toHaveLength(0)
    expect(useRooms.getState().errors[room.id]).toContain('存在重名成员')
    expect(useRooms.getState().errors[room.id]).toContain('@每日新闻推荐 · 工作号 A · Hub Alpha')
    expect(useRooms.getState().errors[room.id]).toContain('@每日新闻推荐 · 研发号 B · Hub Alpha')

    // 2. Exact disambiguated @mention routes A -> B -> A with exact (accountId, agentId) and 0 cross-account leak
    await submitBrief(room.id, '@每日新闻推荐 · 工作号 A · Hub Alpha 请汇总今日 AI 晨报')
    expect(sentTurns.map((t) => `${t.accountId}:${t.agentId}`)).toEqual([
      'acc_grok_a:ag_news_a',
      'acc_grok_b:ag_news_b',
      'acc_grok_a:ag_news_a'
    ])
    // Neither turn leaked private 1:1 DM history
    for (const turn of sentTurns) {
      expect(turn.text).not.toContain('PRIVATE_DM_A_ONLY')
      expect(turn.text).not.toContain('PRIVATE_DM_B_ONLY')
    }
    const afterShared = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(afterShared.finalId).toBeDefined()
    // PR #10 cursor continuity preserved on both accounts
    expect(afterShared.members.find((m) => m.botId === 'bot_news_a')?.cursor).toBeGreaterThan(0)
    expect(afterShared.members.find((m) => m.botId === 'bot_news_b')?.cursor).toBeGreaterThan(0)
  })

  it('immediately revokes cross-account directory, @mentions, and delegation when switching to isolated_account without touching private DM history', async () => {
    const botA = makeGrokBot('bot_news_a', 'acc_grok_a', 'ag_news_a', '每日新闻推荐')
    const botB = makeGrokBot('bot_news_b', 'acc_grok_b', 'ag_news_b', '每日新闻推荐')
    const botHubBeta = makeGrokBot('bot_news_c', 'acc_grok_c', 'ag_news_c', '每日新闻推荐')

    useBotStore.setState({
      bots: [botA, botB, botHubBeta],
      accounts: {
        acc_grok_a: makeGrokAccount('acc_grok_a', '@work_a', 'Grok Work A'),
        acc_grok_b: makeGrokAccount('acc_grok_b', '@rd_b', 'Grok RD B'),
        acc_grok_c: makeGrokAccount('acc_grok_c', '@beta_c', 'Grok Beta C')
      },
      messages: {
        bot_news_a: [{ id: 'dm_a', botId: botA.id, accountId: 'acc_grok_a', role: 'bot', text: 'DM_A_SECRET', createdAt: 1 }],
        bot_news_b: [{ id: 'dm_b', botId: botB.id, accountId: 'acc_grok_b', role: 'bot', text: 'DM_B_SECRET', createdAt: 1 }]
      },
      typing: {},
      activity: {}
    })

    useAccountIdentityStore.getState().updateAccountIdentity('acc_grok_a', {
      alias: '工作号 A',
      hubId: 'hub-alpha',
      hubLabel: 'Hub Alpha',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-board'
    })
    useAccountIdentityStore.getState().updateAccountIdentity('acc_grok_b', {
      alias: '研发号 B',
      hubId: 'hub-alpha',
      hubLabel: 'Hub Alpha',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-board'
    })
    useAccountIdentityStore.getState().updateAccountIdentity('acc_grok_c', {
      alias: '异地 Hub C',
      hubId: 'hub-beta',
      hubLabel: 'Hub Beta',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-board'
    })

    const sendSpy = vi.fn(async (msg: OutgoingMessage): Promise<SendReceipt> => {
      msg.onAccepted?.()
      return { messageId: 'r1', acceptedAt: Date.now(), sessionId: 's1' }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      id: 'grok',
      name: 'Grok',
      getStatus: () => 'online' as const,
      connect: async () => 'online' as const,
      subscribe: () => () => undefined,
      onMessage: () => () => undefined,
      sendMessage: sendSpy
    } as unknown as PlatformAdapter)

    const room = addRoom('隔离撤权验证室', [botA.id, botB.id], 'manual', 4)

    // Cross-Hub bot C cannot be added to Hub Alpha room
    const crossHubAdd = addMemberToRoom(room.id, botHubBeta.id)
    expect(crossHubAdd.ok).toBe(false)
    expect(crossHubAdd.error).toContain('跨 Hub')

    // Switch Account B to isolated_account -> instant revocation!
    useAccountIdentityStore.getState().setAccountCollaborationMode('acc_grok_b', 'isolated_account')

    const revokedRoom = useRooms.getState().rooms.find((r) => r.id === room.id)!
    const memberB = revokedRoom.members.find((m) => m.botId === 'bot_news_b')!
    expect(memberB.accessRevoked).toBe(true)
    expect(memberB.revokedReason).toBe('isolated_account_blocked')
    expect(memberB.cursor).toBe(0)
    expect(memberB.sessionId).toBeUndefined()

    // Directory exposure immediately blocks Account B from Account A's view
    const visibleToA = filterAuthorizedRoomDirectory(
      useBotStore.getState().bots,
      useAccountIdentityStore.getState().entries,
      'acc_grok_a'
    )
    expect(visibleToA.map((b) => b.id)).toEqual(['bot_news_a'])

    // Attempting to @mention revoked member B is blocked and NEVER sends to acc_grok_b
    await submitBrief(room.id, `@${memberB.name} 继续帮我查资料`)
    expect(sendSpy).not.toHaveBeenCalled()
    expect(useRooms.getState().errors[room.id]).toContain('已拦截跨账号委派')
    expect(useRooms.getState().errors[room.id]).toContain('isolated_account')

    // Creating a new room mixing Account A and isolated Account B is rejected
    expect(() => addRoom('禁止混编', [botA.id, botB.id], 'auto', 4)).toThrow(/isolated_account/)

    // Private 1:1 DM histories remain strictly untouched and unmigrated
    expect(useBotStore.getState().messages['bot_news_a']?.[0]?.text).toBe('DM_A_SECRET')
    expect(useBotStore.getState().messages['bot_news_b']?.[0]?.text).toBe('DM_B_SECRET')

    // RoomView renders the isolation revocation banner cleanly
    const container = testDoc.createElement('div')
    testDoc.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    act(() => {
      root.render(createElement(RoomView, { id: room.id }))
    })
    activeRoots.push({ root, container })
    expect(findAll(container, (n) => n.getAttribute('data-room-revoked-banner') !== null)).toHaveLength(1)
    expect(container.textContent).toContain('账号隔离撤权生效')
  })

  it('aligns collaboration boundary verdicts with shared delegationGuard & richMessage canCollaborateBetweenAccounts (PR #1 botDelegation convergence note)', () => {
    // PR #1 owns `src/shared/botDelegation/*` (untouched in Stage 4C for zero merge conflicts).
    // Verify the two merged guards (`richMessage/actionRouter` + `hub/delegationGuard`) already
    // enforce identical fail-closed semantics on cross-account / unauthorized delegation.
    const isolatedCheck = canCollaborateBetweenAccounts(
      { hubId: 'hub-alpha', accountId: 'acc_grok_a', workspaceMode: 'shared_workspace', workspaceId: 'ws-board' },
      { hubId: 'hub-alpha', accountId: 'acc_grok_b', workspaceMode: 'isolated_account' }
    )
    expect(isolatedCheck).toEqual({ allowed: false, reason: 'isolated_account_blocked' })

    const guardVerdict = evaluateDelegationGuard(
      {
        requestId: 'req_conv_1',
        correlationId: 'corr_conv_1',
        tenantId: 'hub-alpha',
        accountId: 'acc_grok_a',
        callerKind: 'bot',
        callerBotId: 'bot_news_a',
        targetBotId: 'bot_news_b',
        sourceConversationId: 'room_1',
        mode: 'sync',
        trace: [],
        createdAtMs: 1_700_000_000_000,
        context: {
          explicitInstruction: 'Compare AI headlines',
          userExplicitlyRequested: true,
          sensitivityLevel: 'normal'
        }
      },
      {
        // Isolated Account B is omitted from authorized directory -> fail-closed deny
        directory: []
      }
    )
    expect(guardVerdict.decision).toBe('deny')
    if (guardVerdict.decision === 'deny') {
      expect(guardVerdict.denyCode).toBe('target_not_found_or_unauthorized')
    }
  })
})
