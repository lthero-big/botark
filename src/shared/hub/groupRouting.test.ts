import { describe, expect, it } from 'vitest'
import { formatBotRouteKey, type BotRouteTuple } from './types.ts'
import {
  clampGroupMaxTurns,
  resolveAutonomousGroupRelay,
  resolveGroupTurnTargets,
  type GroupRoutingBotParticipant
} from './groupRouting.ts'

const hubId = 'hub-group-test'
const alphaRoute: BotRouteTuple = {
  hubId,
  providerId: 'gemini',
  accountId: 'acc-1',
  botId: 'gemini-alpha'
}
const betaRoute: BotRouteTuple = {
  hubId,
  providerId: 'gemini',
  accountId: 'acc-1',
  botId: 'gemini-beta'
}
const qwenRoute: BotRouteTuple = {
  hubId,
  providerId: 'qwen',
  accountId: 'acc-2',
  botId: 'qwen-partner'
}

const participants: GroupRoutingBotParticipant[] = [
  { route: alphaRoute, displayName: 'Gemini Alpha', accountAlias: '主账号' },
  { route: betaRoute, displayName: 'Gemini Beta', accountAlias: '主账号' },
  { route: qwenRoute, displayName: 'Qwen Partner', accountAlias: '协作号' }
]

describe('RHEA-674 Defect 2 — Group Chat Routing & Autonomous Relay Guardrails', () => {
  it('G1 & G3: routes natural-language multi-bot targeting without literal @', () => {
    const g1 = resolveGroupTurnTargets({
      text: '请 Gemini Alpha 和 Gemini Beta 分别回答 23 * 29 等于多少',
      participants,
      mode: 'auto'
    })
    expect(g1.matchedBy).toBe('natural_language')
    expect(g1.targetRoutes.map(formatBotRouteKey)).toEqual([
      formatBotRouteKey(alphaRoute),
      formatBotRouteKey(betaRoute)
    ])

    // Short unique distinguishing suffixes without @ ("Alpha 和 Beta")
    const shortSuffix = resolveGroupTurnTargets({
      text: '让 Alpha 和 Beta 对比一下这两种同步方案',
      participants,
      mode: 'manual'
    })
    expect(shortSuffix.matchedBy).toBe('natural_language')
    expect(shortSuffix.targetRoutes.map(formatBotRouteKey)).toEqual([
      formatBotRouteKey(alphaRoute),
      formatBotRouteKey(betaRoute)
    ])
  })

  it('G2: handles structured @ chips and inline @BotName mentions cleanly', () => {
    const byChip = resolveGroupTurnTargets({
      text: '请评估这个 PR',
      participants,
      explicitMentions: [betaRoute],
      mode: 'manual'
    })
    expect(byChip.matchedBy).toBe('chip')
    expect(byChip.targetRoutes).toEqual([betaRoute])

    const byInlineAt = resolveGroupTurnTargets({
      text: '@Gemini Alpha @Qwen Partner 请各自给出核心结论',
      participants,
      mode: 'manual'
    })
    expect(byInlineAt.matchedBy).toBe('explicit_at')
    expect(byInlineAt.targetRoutes.map(formatBotRouteKey)).toEqual([
      formatBotRouteKey(alphaRoute),
      formatBotRouteKey(qwenRoute)
    ])
  })

  it('enforces duplicate-name disambiguation across accounts', () => {
    const dupParticipants: GroupRoutingBotParticipant[] = [
      { route: alphaRoute, displayName: 'Gemini', accountAlias: 'Work' },
      {
        route: { hubId, providerId: 'gemini', accountId: 'acc-2', botId: 'gemini-personal' },
        displayName: 'Gemini',
        accountAlias: 'Personal'
      }
    ]
    const ambiguous = resolveGroupTurnTargets({
      text: '请 @Gemini 回答这个问题',
      participants: dupParticipants,
      mode: 'manual'
    })
    expect(ambiguous.targetRoutes).toEqual([])
    expect(ambiguous.ambiguousNames).toContain('Gemini')

    const disambiguated = resolveGroupTurnTargets({
      text: '请 Personal 的 @Gemini 回答这个问题',
      participants: dupParticipants,
      mode: 'manual'
    })
    expect(disambiguated.targetRoutes).toHaveLength(1)
    expect(disambiguated.targetRoutes[0]!.accountId).toBe('acc-2')
  })

  it('enforces manual mode, [FINAL] stop, maxTurns ceiling, dedup, and anti-self-loop on autonomous relay', () => {
    expect(clampGroupMaxTurns(0)).toBe(1)
    expect(clampGroupMaxTurns(99)).toBe(24)

    // Manual mode never auto-relays
    const manualRes = resolveAutonomousGroupRelay({
      replyText: '@Gemini Beta 请补充你的意见',
      senderRoute: alphaRoute,
      participants,
      mode: 'manual',
      maxTurns: 8,
      turnsUsed: 1
    })
    expect(manualRes.shouldRelay).toBe(false)
    expect(manualRes.reason).toBe('manual_mode')

    // Auto mode relays to explicitly @mentioned peer
    const autoRes = resolveAutonomousGroupRelay({
      replyText: '我已完成初稿，@Gemini Beta 请复核边界条件',
      senderRoute: alphaRoute,
      participants,
      mode: 'auto',
      maxTurns: 4,
      turnsUsed: 1
    })
    expect(autoRes.shouldRelay).toBe(true)
    expect(autoRes.targetRoutes).toEqual([betaRoute])

    // [FINAL] halts relay immediately even if @mention appears
    const finalRes = resolveAutonomousGroupRelay({
      replyText: '[FINAL] 综合 @Gemini Beta 的意见，最终定稿如下。',
      senderRoute: alphaRoute,
      participants,
      mode: 'auto',
      maxTurns: 4,
      turnsUsed: 1
    })
    expect(finalRes.shouldRelay).toBe(false)
    expect(finalRes.reason).toBe('final_marker')

    // Self-mention NEVER loops back to sender
    const selfLoop = resolveAutonomousGroupRelay({
      replyText: '@Gemini Alpha 我自己再想想',
      senderRoute: alphaRoute,
      participants,
      mode: 'auto',
      maxTurns: 4,
      turnsUsed: 1
    })
    expect(selfLoop.shouldRelay).toBe(false)
    expect(selfLoop.reason).toBe('deduped_or_self_only')

    // maxTurns ceiling hard-stops unbounded chatter
    const capped = resolveAutonomousGroupRelay({
      replyText: '@Gemini Beta 继续讨论',
      senderRoute: alphaRoute,
      participants,
      mode: 'auto',
      maxTurns: 3,
      turnsUsed: 3
    })
    expect(capped.shouldRelay).toBe(false)
    expect(capped.reason).toBe('max_turns_reached')

    // Per-round dedup skips already triggered peer
    const deduped = resolveAutonomousGroupRelay({
      replyText: '@Gemini Beta 请再看看',
      senderRoute: alphaRoute,
      participants,
      mode: 'auto',
      maxTurns: 6,
      turnsUsed: 2,
      alreadyTriggeredRouteKeys: new Set([formatBotRouteKey(betaRoute)])
    })
    expect(deduped.shouldRelay).toBe(false)
    expect(deduped.reason).toBe('deduped_or_self_only')
  })
})
