/**
 * Deterministic, sanitized synthetic fixtures for RHEA-617 regression & fault-injection suites.
 *
 * Security & Compliance:
 * - Zero real user conversations, zero cookies, zero API keys, zero local absolute paths.
 * - All bot IDs, account IDs, tokens, and messages are synthetic test strings.
 */

import type { PlatformId } from '@adapters/types'
import type { CollabRoom, RoomMember, RoomMessage, RoomReference } from '@/rooms/model'
import { advanceRoomMemory } from '@/rooms/roomMemory'
import type { Bot, BotAccount } from '@/types'

export const FROZEN_BASELINE_COMMIT = '41c02d01faca80a3448e1b9ae9e6bb2bf5992234'

export interface SyntheticBotSpec {
  readonly botId: string
  readonly accountId: string
  readonly name: string
  readonly platform: PlatformId
  readonly sessionId?: string
}

export const THREE_BOT_SPECS: readonly SyntheticBotSpec[] = [
  {
    botId: 'syn-bot-alpha',
    accountId: 'syn-acc-alpha',
    name: 'AlphaBot',
    platform: 'dot',
    sessionId: 'syn-sess-alpha-1'
  },
  {
    botId: 'syn-bot-beta',
    accountId: 'syn-acc-beta',
    name: 'BetaBot',
    platform: 'gemini',
    sessionId: 'syn-sess-beta-1'
  },
  {
    botId: 'syn-bot-gamma',
    accountId: 'syn-acc-gamma',
    name: 'GammaBot',
    platform: 'meta-muse',
    sessionId: 'syn-sess-gamma-1'
  }
] as const

export const REQUIRED_HUMAN_CONSTRAINTS: readonly string[] = [
  'CONSTRAINT-01: Must preserve idempotency key on every retry',
  'CONSTRAINT-02: Never forward private DM history into group prompts',
  'CONSTRAINT-03: Must keep deleted message body out of future prompts'
] as const

export const SYNTHETIC_BRIEF_WITH_CONSTRAINTS = [
  'Synthetic design review for message delivery pipeline (RHEA-617 fixture).',
  `Constraint: ${REQUIRED_HUMAN_CONSTRAINTS[0]}`,
  `Constraint: ${REQUIRED_HUMAN_CONSTRAINTS[1]}`,
  `Constraint: ${REQUIRED_HUMAN_CONSTRAINTS[2]}`,
  'Decision: Use synthetic fixture IDs only and reference docs/spec-fixture.md.',
  'Please coordinate @AlphaBot -> @BetaBot -> @GammaBot across 10 turns.'
].join('\n')

export const SYNTHETIC_QUOTE_REFERENCES: readonly RoomReference[] = [
  {
    label: '@file src/shared/fixture-protocol.ts',
    text: 'export const PROTOCOL_INVARIANT = "EXACTLY_ONCE_DELIVERY_TOKEN_9471";'
  },
  {
    label: 'Quoted earlier decision #msg-0',
    text: 'Do not merge schema breaking changes without version bump v2.'
  }
] as const

export function makeSyntheticStoreBot(spec: SyntheticBotSpec): Bot {
  return {
    id: spec.botId,
    name: spec.name,
    emoji: '',
    description: `Synthetic ${spec.platform} fixture bot`,
    platformId: spec.platform,
    groupId: 'syn-group-1',
    accountIds: [spec.accountId],
    activeAccountId: spec.accountId,
    activeSessionId: spec.sessionId,
    memory: [],
    notes: '',
    createdAt: 1_700_000_000_000,
    unread: 0
  }
}

export function makeSyntheticAccount(
  spec: SyntheticBotSpec,
  status: BotAccount['status'] = 'online'
): BotAccount {
  return {
    id: spec.accountId,
    platformId: spec.platform,
    displayName: spec.name,
    handle: `${spec.botId}@synthetic.local`,
    status
  }
}

export function makeSyntheticMembers(
  specs: readonly SyntheticBotSpec[] = THREE_BOT_SPECS,
  opts: { withSessionIds?: boolean } = {}
): RoomMember[] {
  const withSessionIds = opts.withSessionIds ?? true
  return specs.map((spec) => ({
    botId: spec.botId,
    accountId: spec.accountId,
    platform: spec.platform,
    name: spec.name,
    cursor: 0,
    ...(withSessionIds && spec.sessionId ? { sessionId: spec.sessionId } : {})
  }))
}

export function makeThreeBotRoom(opts: {
  id?: string
  title?: string
  withSessionIds?: boolean
  mode?: CollabRoom['mode']
  limit?: number
  withReferences?: boolean
  brief?: string
} = {}): CollabRoom {
  const brief = opts.brief ?? SYNTHETIC_BRIEF_WITH_CONSTRAINTS
  const seedMessage: RoomMessage = {
    id: 'syn-post-0',
    author: 'User',
    text: brief,
    ...(opts.withReferences ? { references: [...SYNTHETIC_QUOTE_REFERENCES] } : {}),
    createdAt: 1_700_000_000_000
  }
  const room: CollabRoom = {
    id: opts.id ?? 'syn-room-3bot-10turn',
    title: opts.title ?? 'Synthetic 3-Bot 10-Turn Regression Room',
    members: makeSyntheticMembers(THREE_BOT_SPECS, { withSessionIds: opts.withSessionIds ?? true }),
    messages: [seedMessage],
    mode: opts.mode ?? 'auto',
    limit: opts.limit ?? 12,
    brief,
    createdAt: 1_700_000_000_000
  }
  return advanceRoomMemory(room, { now: 1_700_000_000_000 })
}

export interface SyntheticTurnStep {
  readonly turnIndex: number
  readonly speakerIndex: number
  readonly nextSpeakerIndex?: number
  readonly replyBody: string
  readonly references?: readonly RoomReference[]
  /** Optional synthetic user follow-up / quote injected before this turn. */
  readonly injectUserMessage?: RoomMessage
  /** Optional synthetic session rotation simulated on the speaker's reply. */
  readonly simulateSessionRotation?: boolean
}

/**
 * Builds a deterministic 10-turn 3-Bot script including:
 * - Turn 1..3: initial round-robin discussion referencing constraints & artifacts
 * - Turn 4: user injects an explicit quoted reference follow-up
 * - Turn 5: simulated mid-run session rotation / reconnect on BetaBot
 * - Turn 6..9: continued handoffs with rich technical payloads (>400 chars each)
 * - Turn 10: [FINAL] synthesis referencing all three human constraints
 */
export function buildTenTurnScript(): SyntheticTurnStep[] {
  const names = THREE_BOT_SPECS.map((s) => s.name)
  const steps: SyntheticTurnStep[] = []
  for (let i = 0; i < 10; i++) {
    const speakerIndex = i % 3
    const nextSpeakerIndex = i < 9 ? (i + 1) % 3 : undefined
    const nextTag = nextSpeakerIndex !== undefined ? `@${names[nextSpeakerIndex]} ` : ''
    const isFinal = i === 9
    const payloadParagraph =
      `Turn ${i + 1} synthetic analysis payload for RHEA-617 regression verification: ` +
      `validating cursor progression, incremental delta boundaries, duplicate-byte tracking, ` +
      `and constraint preservation across multi-bot handoffs (artifact: src/shared/turn-${i + 1}.ts, ` +
      `marker: TURN_MARKER_${String(i + 1).padStart(2, '0')}_SYNTHETIC_BODY).`

    const replyBody = isFinal
      ? `[FINAL]\nCompleted 10-turn synthesis honoring CONSTRAINT-01, CONSTRAINT-02, and CONSTRAINT-03. ${payloadParagraph}`
      : `${nextTag}Please review turn ${i + 1} findings and continue.\n${payloadParagraph}\nDecision: Turn ${i + 1} checkpoint recorded.`

    const injectUserMessage: RoomMessage | undefined =
      i === 3
        ? {
            id: 'syn-post-user-quote-4',
            author: 'User',
            text: '@AlphaBot Please double-check the quoted protocol invariant before proceeding.',
            references: [SYNTHETIC_QUOTE_REFERENCES[0]!],
            createdAt: 1_700_000_004_000
          }
        : undefined

    steps.push({
      turnIndex: i + 1,
      speakerIndex,
      nextSpeakerIndex,
      replyBody,
      ...(injectUserMessage ? { injectUserMessage } : {}),
      ...(i === 4 ? { simulateSessionRotation: true } : {})
    })
  }
  return steps
}

/**
 * Creates two separate rooms with distinct synthetic canary tokens to verify
 * strict cross-room context isolation.
 */
export function makeCrossRoomIsolationPair(): {
  roomA: CollabRoom
  roomB: CollabRoom
  canarySecretA: string
  canarySecretB: string
} {
  const canarySecretA = 'CANARY_PRIVATE_ROOM_A_TOKEN_739104'
  const canarySecretB = 'CANARY_PRIVATE_ROOM_B_TOKEN_882419'

  const roomA = advanceRoomMemory(
    {
      id: 'syn-room-iso-a',
      title: 'Private Isolation Room A',
      members: makeSyntheticMembers(THREE_BOT_SPECS.slice(0, 2)),
      messages: [
        {
          id: 'iso-a-1',
          author: 'User',
          text: `Constraint: Keep ${canarySecretA} strictly inside Room A.`,
          references: [{ label: 'Room A private note', text: `Confidential ref ${canarySecretA}` }],
          createdAt: 1_700_000_010_000
        },
        {
          id: 'iso-a-2',
          author: 'AlphaBot',
          authorBotId: THREE_BOT_SPECS[0]!.botId,
          text: `Acknowledged ${canarySecretA} in Room A.`,
          createdAt: 1_700_000_011_000
        }
      ],
      mode: 'manual',
      limit: 6,
      brief: `Room A brief containing ${canarySecretA}`,
      createdAt: 1_700_000_010_000
    },
    { now: 1_700_000_012_000 }
  )

  const roomB = advanceRoomMemory(
    {
      id: 'syn-room-iso-b',
      title: 'Separate Isolation Room B',
      members: makeSyntheticMembers(THREE_BOT_SPECS.slice(0, 2)),
      messages: [
        {
          id: 'iso-b-1',
          author: 'User',
          text: `Constraint: Only discuss ${canarySecretB} in Room B.`,
          createdAt: 1_700_000_020_000
        }
      ],
      mode: 'manual',
      limit: 6,
      brief: `Room B brief containing ${canarySecretB}`,
      createdAt: 1_700_000_020_000
    },
    { now: 1_700_000_021_000 }
  )

  return { roomA, roomB, canarySecretA, canarySecretB }
}
