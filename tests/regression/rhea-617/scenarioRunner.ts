/**
 * Reusable 3-Bot × 10-turn synthetic scenario runner for RHEA-617 & Stage 2 verification.
 *
 * Stage 2 implementers (DE代码高手--anti / DE 后端工程师-neon) can pass any new
 * `ContextPromptBuilder` into `runThreeBotTenTurnScenario()` and compare against
 * `currentTurnPromptBuilder` using `compareBaselines(..., STAGE2_ACCEPTANCE_GATES)`.
 */

import {
  roomBriefKey,
  turnPrompt,
  type RoomMember,
  type RoomMessage
} from '@/rooms/model'
import { advanceRoomMemory } from '@/rooms/roomMemory'
import type {
  ContextPromptBuilder,
  ScenarioBaselineSummary,
  SessionPersistenceMode,
  TurnMeasurement
} from './contract'
import {
  buildTenTurnScript,
  makeThreeBotRoom,
  REQUIRED_HUMAN_CONSTRAINTS
} from './fixtures'
import {
  estimateTokensHeuristic,
  evaluateConstraintRetention,
  measureDuplicateHistoryBytes,
  summarizeScenarioBaseline,
  utf8ByteLength
} from './metrics'

/**
 * Current BotArk baseline prompt builder (frozen commit 41c02d01).
 * Mirrors `roomStore.ts:1268` (`contextMember`) and `roomStore.ts:1726` (`cursor`/`briefKey`).
 */
export const currentTurnPromptBuilder: ContextPromptBuilder = {
  id: 'botark-current-turnPrompt-41c02d01',
  description: 'Production turnPrompt() with roomStore.ts:1268/1726 cursor & session rules',
  buildTurnPrompt({ room, member, trigger, options }) {
    const contextMember: RoomMember =
      member.sessionId || member.hermesSessionKey
        ? member
        : { ...member, cursor: 0, briefKey: undefined }
    return { prompt: turnPrompt(room, contextMember, trigger, options) }
  }
}

export function runThreeBotTenTurnScenario(
  builder: ContextPromptBuilder,
  sessionMode: SessionPersistenceMode
): ScenarioBaselineSummary {
  const script = buildTenTurnScript()
  let room = makeThreeBotRoom({
    withSessionIds: sessionMode !== 'stateless',
    withReferences: true
  })

  const promptsByBot = new Map<string, string[]>()
  const deliveredConstraintsByBot = new Map<string, Set<string>>()
  const measurements: TurnMeasurement[] = []

  for (const step of script) {
    if (step.injectUserMessage) {
      room = advanceRoomMemory(
        { ...room, messages: [...room.messages, step.injectUserMessage] },
        { now: step.injectUserMessage.createdAt }
      )
    }

    const speaker = room.members[step.speakerIndex]!
    const trigger = room.messages.at(-1)
    const cursorBefore = speaker.cursor
    const sessionIdBefore = speaker.sessionId

    const t0 = performance.now()
    const { prompt } = builder.buildTurnPrompt({ room, member: speaker, trigger })
    const latencyMs = Number((performance.now() - t0).toFixed(3))

    const prevPrompts = promptsByBot.get(speaker.botId) ?? []
    const dup = measureDuplicateHistoryBytes(prompt, prevPrompts)
    promptsByBot.set(speaker.botId, [...prevPrompts, prompt])

    const seenConstraints = deliveredConstraintsByBot.get(speaker.botId) ?? new Set<string>()
    const hasIntactSession = Boolean(sessionIdBefore) && cursorBefore > 0
    const constraintAudit = evaluateConstraintRetention(prompt, REQUIRED_HUMAN_CONSTRAINTS, {
      botHasIntactUpstreamSession: hasIntactSession,
      previouslyDeliveredConstraints: seenConstraints
    })
    for (const c of REQUIRED_HUMAN_CONSTRAINTS) {
      const idToken = c.split(':')[0]!.trim()
      if (prompt.includes(c) || prompt.includes(idToken)) seenConstraints.add(c)
    }
    deliveredConstraintsByBot.set(speaker.botId, seenConstraints)

    // Append bot reply exactly as `roomStore.ts:1714-1745` does.
    const post: RoomMessage = {
      id: `syn-post-turn-${step.turnIndex}`,
      author: speaker.name,
      authorBotId: speaker.botId,
      text: step.replyBody,
      ...(step.turnIndex === 10 ? { final: true } : {}),
      createdAt: 1_700_000_000_000 + step.turnIndex * 1_000
    }

    const sessionRotated =
      sessionMode === 'rotated_mid_run' && Boolean(step.simulateSessionRotation)
    const nextSessionId =
      sessionMode === 'stateless'
        ? undefined
        : sessionRotated
          ? `${speaker.sessionId}-rot-${step.turnIndex}`
          : speaker.sessionId

    const hasSession = Boolean(nextSessionId)
    // Exact `roomStore.ts:1726-1727` state transition:
    const cursorAfter = sessionRotated ? 0 : hasSession ? room.messages.length + 1 : 0
    const briefKeyAfter = hasSession && !sessionRotated ? roomBriefKey(room) : undefined
    const cursorResetOccurred =
      sessionRotated || (!hasSession && prevPrompts.length > 0) || (cursorBefore > 0 && cursorAfter === 0)

    if (sessionRotated) {
      deliveredConstraintsByBot.set(speaker.botId, new Set<string>())
    }

    room = advanceRoomMemory(
      {
        ...room,
        messages: [...room.messages, post],
        members: room.members.map((m) =>
          m.botId === speaker.botId
            ? { ...m, cursor: cursorAfter, briefKey: briefKeyAfter, sessionId: nextSessionId }
            : m
        )
      },
      { now: post.createdAt }
    )

    measurements.push({
      turnIndex: step.turnIndex,
      botId: speaker.botId,
      botName: speaker.name,
      sessionMode,
      sessionIdBefore,
      sessionIdAfter: nextSessionId,
      sessionRotated,
      cursorBefore,
      cursorAfter,
      cursorResetOccurred,
      promptChars: prompt.length,
      promptUtf8Bytes: utf8ByteLength(prompt),
      estimatedInputTokens: estimateTokensHeuristic(prompt),
      duplicateHistoryBytes: dup.duplicateBytes,
      duplicateHistoryRatio: dup.duplicateRatio,
      retainedHumanConstraints: constraintAudit.retained,
      totalHumanConstraints: constraintAudit.total,
      omittedHumanConstraints: constraintAudit.omitted,
      latencyMs,
      delivered: true
    })
  }

  return summarizeScenarioBaseline({
    scenarioId: '3bot-10turn-quote-rotation',
    builderId: builder.id,
    sessionMode,
    turns: measurements
  })
}
