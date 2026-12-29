import { describe, expect, it } from 'vitest'
import type { BotRouteTuple } from '@shared/hub/types'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import type { HubConversationPreview, HubConversationView } from '@/services/hubClient'
import type { Bot, BotAccount } from '@/types'
import {
  buildChatAreaRouteMappingSignature,
  resolveChatAreaHubBinding
} from './chatAreaHubBinding'

const HUB_ID = 'hub-prod-1'
const ACCOUNT_A = 'acct-alpha'
const ACCOUNT_B = 'acct-beta'
const DEVICE_ID = 'dev-mac-1'

function makeLocalBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot_grok_local',
    name: 'Grok',
    emoji: '',
    description: '',
    platformId: 'grok',
    groupId: 'g1',
    accountIds: ['local_acc_1'],
    activeAccountId: 'local_acc_1',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

function makeLocalAccount(overrides: Partial<BotAccount> = {}): BotAccount {
  return {
    id: 'local_acc_1',
    platformId: 'grok',
    status: 'online',
    handle: '@grok-user',
    displayName: 'Grok User',
    ...overrides
  }
}

function makePreview(overrides: Partial<HubConversationPreview> = {}): HubConversationPreview {
  return {
    conversationId: 'conv-dm-1',
    kind: 'dm',
    surface: 'inbox',
    title: 'Grok',
    lastVisibleSeq: 1,
    lastActivityAtMs: 1_700_000_000_000,
    unreadCount: 0,
    pinned: false,
    ...overrides
  }
}

function parseRouteKey(routeKey: string): BotRouteTuple {
  const [hubId, providerId, accountId, botId] = routeKey.split('::')
  return {
    hubId: hubId!,
    providerId: providerId as BotRouteTuple['providerId'],
    accountId: accountId!,
    botId: botId!
  }
}

describe('resolveChatAreaHubBinding (RHEA-862)', () => {
  it('fails closed when activeConversationId is null even when previews[0] is non-empty (no previews[0] fallback)', async () => {
    const bot = makeLocalBot()
    const mapping = await buildLocalRouteMapping(HUB_ID, ACCOUNT_A, DEVICE_ID, [bot], {
      local_acc_1: makeLocalAccount()
    })
    const routeKey = mapping.localBotIdToRouteKey.get(bot.id)!
    const route = parseRouteKey(routeKey)

    const result = resolveChatAreaHubBinding({
      bot,
      hubId: HUB_ID,
      hubAccountId: ACCOUNT_A,
      mappedBotRouteKey: routeKey,
      hubScoped: {
        hubId: HUB_ID,
        accountId: ACCOUNT_A,
        activeConversationId: null,
        previews: [
          makePreview({
            conversationId: 'conv-unrelated-first',
            kind: 'dm',
            primaryBotRoute: route
          })
        ],
        conversationsById: {}
      }
    })

    expect(result.sourceConversationId).toBeNull()
    expect(result.currentBotRouteKey).toBe(routeKey)
  })

  it('rejects group and delegation conversations even if activeConversationId is set and primaryBotRoute matches', async () => {
    const bot = makeLocalBot()
    const mapping = await buildLocalRouteMapping(HUB_ID, ACCOUNT_A, DEVICE_ID, [bot], {
      local_acc_1: makeLocalAccount()
    })
    const routeKey = mapping.localBotIdToRouteKey.get(bot.id)!
    const route = parseRouteKey(routeKey)

    for (const badPreview of [
      makePreview({ conversationId: 'conv-group', kind: 'group', primaryBotRoute: route }),
      makePreview({ conversationId: 'conv-deleg', kind: 'delegation', primaryBotRoute: route }),
      makePreview({
        conversationId: 'conv-internal',
        kind: 'dm',
        surface: 'internal_collab',
        primaryBotRoute: route
      })
    ]) {
      const result = resolveChatAreaHubBinding({
        bot,
        hubId: HUB_ID,
        hubAccountId: ACCOUNT_A,
        mappedBotRouteKey: routeKey,
        hubScoped: {
          hubId: HUB_ID,
          accountId: ACCOUNT_A,
          activeConversationId: badPreview.conversationId,
          previews: [badPreview],
          conversationsById: {}
        }
      })
      expect(result.sourceConversationId).toBeNull()
    }
  })

  it('rejects activeConversationId pointing to another bot DM, a cross-account DM, or a duplicate-name bot with a different route', async () => {
    const grokBot = makeLocalBot({ id: 'bot_grok_1', name: 'Grok', platformId: 'grok' })
    const sameNameGrok2 = makeLocalBot({
      id: 'bot_grok_2',
      name: 'Grok',
      platformId: 'grok',
      activeAccountId: 'local_acc_2'
    })
    const geminiBot = makeLocalBot({ id: 'bot_gemini', name: 'Gemini', platformId: 'gemini' })
    const accounts: Record<string, BotAccount> = {
      local_acc_1: makeLocalAccount({ id: 'local_acc_1', platformId: 'grok' }),
      local_acc_2: makeLocalAccount({ id: 'local_acc_2', platformId: 'grok' })
    }

    const mappingA = await buildLocalRouteMapping(
      HUB_ID,
      ACCOUNT_A,
      DEVICE_ID,
      [grokBot, sameNameGrok2, geminiBot],
      accounts
    )
    const mappingB = await buildLocalRouteMapping(HUB_ID, ACCOUNT_B, DEVICE_ID, [grokBot], accounts)

    const grokKeyA = mappingA.localBotIdToRouteKey.get(grokBot.id)!
    const duplicateNameKeyA = mappingA.localBotIdToRouteKey.get(sameNameGrok2.id)!
    const geminiKeyA = mappingA.localBotIdToRouteKey.get(geminiBot.id)!
    const crossAccountKeyB = mappingB.localBotIdToRouteKey.get(grokBot.id)!

    const mismatchedPreviews: HubConversationPreview[] = [
      // Another bot's DM (Gemini)
      makePreview({
        conversationId: 'conv-gemini-dm',
        title: 'Gemini',
        primaryBotRoute: parseRouteKey(geminiKeyA)
      }),
      // Duplicate displayName ("Grok") on a different local route
      makePreview({
        conversationId: 'conv-dup-name-grok',
        title: 'Grok',
        primaryBotRoute: parseRouteKey(duplicateNameKeyA)
      }),
      // Cross-account DM for the same displayName and provider
      makePreview({
        conversationId: 'conv-cross-account',
        title: 'Grok',
        primaryBotRoute: parseRouteKey(crossAccountKeyB)
      }),
      // Preview missing primaryBotRoute entirely (must NEVER match by title/displayName)
      makePreview({
        conversationId: 'conv-title-only',
        title: 'Grok',
        primaryBotRoute: undefined
      }),
      // Cross-Hub DM
      makePreview({
        conversationId: 'conv-cross-hub',
        title: 'Grok',
        primaryBotRoute: { ...parseRouteKey(grokKeyA), hubId: 'hub-other' }
      })
    ]

    for (const preview of mismatchedPreviews) {
      const result = resolveChatAreaHubBinding({
        bot: grokBot,
        hubId: HUB_ID,
        hubAccountId: ACCOUNT_A,
        mappedBotRouteKey: grokKeyA,
        hubScoped: {
          hubId: HUB_ID,
          accountId: ACCOUNT_A,
          activeConversationId: preview.conversationId,
          previews: mismatchedPreviews,
          conversationsById: {}
        }
      })
      expect(result.sourceConversationId).toBeNull()
    }
  })

  it('returns activeConversationId and canonical currentBotRouteKey when activeConversationId exactly matches current bot 1:1 DM', async () => {
    const bot = makeLocalBot()
    const mapping = await buildLocalRouteMapping(HUB_ID, ACCOUNT_A, DEVICE_ID, [bot], {
      local_acc_1: makeLocalAccount()
    })
    const routeKey = mapping.localBotIdToRouteKey.get(bot.id)!
    const route = parseRouteKey(routeKey)

    const loadedConv: HubConversationView = {
      tenantId: 'tenant-1',
      accountId: ACCOUNT_A,
      conversationId: 'conv-grok-dm',
      kind: 'dm',
      surface: 'inbox',
      title: 'Grok',
      primaryBotRoute: route,
      createdBy: 'owner-1',
      createdAtMs: 1,
      updatedAtMs: 1,
      latestSeq: 2,
      participants: [
        {
          participantId: 'p-human',
          kind: 'human',
          role: 'owner',
          displayName: 'User',
          joinedAtMs: 1
        },
        {
          participantId: 'p-bot',
          kind: 'bot',
          role: 'bot',
          displayName: 'Grok',
          route,
          joinedAtMs: 1
        }
      ]
    }

    const result = resolveChatAreaHubBinding({
      bot,
      hubId: HUB_ID,
      hubAccountId: ACCOUNT_A,
      mappedBotRouteKey: routeKey,
      hubScoped: {
        hubId: HUB_ID,
        accountId: ACCOUNT_A,
        activeConversationId: 'conv-grok-dm',
        previews: [
          makePreview({
            conversationId: 'conv-unrelated',
            title: 'Other',
            primaryBotRoute: { ...route, botId: 'desktop-other' }
          }),
          makePreview({
            conversationId: 'conv-grok-dm',
            title: 'Renamed Grok',
            primaryBotRoute: route
          })
        ],
        conversationsById: { 'conv-grok-dm': loadedConv }
      }
    })

    expect(result).toEqual({
      sourceConversationId: 'conv-grok-dm',
      currentBotRouteKey: routeKey
    })
    expect(result.currentBotRouteKey).not.toBe(
      `${HUB_ID}::${bot.platformId}::${bot.activeAccountId}::${bot.id}`
    )
  })

  it('fails closed if loaded conversation metadata contradicts preview (e.g., group kind, extra bot participant, or wrong account)', async () => {
    const bot = makeLocalBot()
    const mapping = await buildLocalRouteMapping(HUB_ID, ACCOUNT_A, DEVICE_ID, [bot], {
      local_acc_1: makeLocalAccount()
    })
    const routeKey = mapping.localBotIdToRouteKey.get(bot.id)!
    const route = parseRouteKey(routeKey)
    const preview = makePreview({ conversationId: 'conv-grok-dm', primaryBotRoute: route })

    const contradictoryConvs: HubConversationView[] = [
      {
        tenantId: 't1',
        accountId: ACCOUNT_A,
        conversationId: 'conv-grok-dm',
        kind: 'group',
        title: 'Grok',
        primaryBotRoute: route,
        createdBy: 'owner',
        createdAtMs: 1,
        updatedAtMs: 1,
        latestSeq: 1,
        participants: []
      },
      {
        tenantId: 't1',
        accountId: ACCOUNT_B,
        conversationId: 'conv-grok-dm',
        kind: 'dm',
        title: 'Grok',
        primaryBotRoute: route,
        createdBy: 'owner',
        createdAtMs: 1,
        updatedAtMs: 1,
        latestSeq: 1,
        participants: []
      },
      {
        tenantId: 't1',
        accountId: ACCOUNT_A,
        conversationId: 'conv-grok-dm',
        kind: 'dm',
        title: 'Grok',
        primaryBotRoute: route,
        createdBy: 'owner',
        createdAtMs: 1,
        updatedAtMs: 1,
        latestSeq: 1,
        participants: [
          {
            participantId: 'p-bot-1',
            kind: 'bot',
            role: 'bot',
            displayName: 'Grok',
            route,
            joinedAtMs: 1
          },
          {
            participantId: 'p-bot-2',
            kind: 'bot',
            role: 'bot',
            displayName: 'Gemini',
            route: { ...route, providerId: 'gemini', botId: 'cloud-gemini' },
            joinedAtMs: 1
          }
        ]
      }
    ]

    for (const conv of contradictoryConvs) {
      const result = resolveChatAreaHubBinding({
        bot,
        hubId: HUB_ID,
        hubAccountId: ACCOUNT_A,
        mappedBotRouteKey: routeKey,
        hubScoped: {
          hubId: HUB_ID,
          accountId: ACCOUNT_A,
          activeConversationId: 'conv-grok-dm',
          previews: [preview],
          conversationsById: { 'conv-grok-dm': conv }
        }
      })
      expect(result.sourceConversationId).toBeNull()
    }
  })

  it('rejects missing/stale mappedBotRouteKey and builds null signature for incomplete inputs', () => {
    const bot = makeLocalBot()
    expect(
      buildChatAreaRouteMappingSignature({
        hubId: null,
        hubAccountId: ACCOUNT_A,
        hubDeviceId: DEVICE_ID,
        botId: bot.id,
        botPlatformId: bot.platformId,
        botActiveAccountId: bot.activeAccountId
      })
    ).toBeNull()

    expect(
      buildChatAreaRouteMappingSignature({
        hubId: HUB_ID,
        hubAccountId: ACCOUNT_A,
        hubDeviceId: DEVICE_ID,
        botId: bot.id,
        botPlatformId: bot.platformId,
        botActiveAccountId: ''
      })
    ).not.toBeNull()

    const unmapped = resolveChatAreaHubBinding({
      bot,
      hubId: HUB_ID,
      hubAccountId: ACCOUNT_A,
      mappedBotRouteKey: null,
      hubScoped: {
        hubId: HUB_ID,
        accountId: ACCOUNT_A,
        activeConversationId: 'conv-grok-dm',
        previews: [
          makePreview({
            conversationId: 'conv-grok-dm',
            primaryBotRoute: {
              hubId: HUB_ID,
              providerId: 'grok',
              accountId: ACCOUNT_A,
              botId: 'desktop-0001'
            }
          })
        ],
        conversationsById: {}
      }
    })
    expect(unmapped).toEqual({ sourceConversationId: null, currentBotRouteKey: null })
  })
})
