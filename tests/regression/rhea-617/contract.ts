/**
 * RHEA-617: Isolated Regression, Fault-Injection & Fix-Verification Contract
 *
 * Frozen baseline commit: 41c02d01faca80a3448e1b9ae9e6bb2bf5992234 (lthero-big/botark main)
 *
 * This module defines the non-invasive verification contract between:
 *   - RHEA-613 (current-state reproduction & quantitative baseline)
 *   - RHEA-617 (isolated regression tests, fault-injection harness & synthetic fixtures)
 *   - Stage 2 fixes by DE代码高手--anti / DE 后端工程师-neon (context compiler,
 *     unified message edit/delete tombstones, and Hub/adapter reliability)
 *
 * No production source files under `src/` are modified by this contract.
 */

import type { CollabRoom, RoomMember, RoomMessage, TurnPromptOptions } from '@/rooms/model'

/**
 * Pluggable prompt compiler interface for Before/After verification.
 *
 * Stage 1 (Before): wraps current `turnPrompt(room, contextMember, trigger, options)`.
 * Stage 2 (After):  wraps the new incremental context compiler (`src/shared/hub/contextCompiler.ts`
 *                   or wired `roomStore` adapter) under the EXACT same 3-Bot × 10-turn fixtures.
 */
export interface ContextPromptBuilder {
  readonly id: string
  readonly description: string
  buildTurnPrompt(input: {
    room: CollabRoom
    member: RoomMember
    trigger?: RoomMessage
    options?: TurnPromptOptions
  }): {
    prompt: string
    /** Optional native observability reported by Stage 2 compiler. */
    includedMessageIds?: readonly string[]
    excludedReasons?: Readonly<Record<string, string>>
  }
}

export type SessionPersistenceMode = 'stateful' | 'stateless' | 'rotated_mid_run'

export interface TurnMeasurement {
  readonly turnIndex: number
  readonly botId: string
  readonly botName: string
  readonly sessionMode: SessionPersistenceMode
  readonly sessionIdBefore?: string
  readonly sessionIdAfter?: string
  readonly sessionRotated: boolean
  readonly cursorBefore: number
  readonly cursorAfter: number
  readonly cursorResetOccurred: boolean
  readonly promptChars: number
  readonly promptUtf8Bytes: number
  /**
   * Deterministic heuristic token estimate (UTF-8 / CJK-aware).
   * Explicitly NOT a fabricated provider billing count.
   */
  readonly estimatedInputTokens: number
  /**
   * UTF-8 bytes of transcript/frame blocks repeated from earlier turns sent to the SAME bot.
   */
  readonly duplicateHistoryBytes: number
  readonly duplicateHistoryRatio: number
  /** Number of required human constraints present verbatim or by key token in this prompt. */
  readonly retainedHumanConstraints: number
  readonly totalHumanConstraints: number
  readonly omittedHumanConstraints: readonly string[]
  readonly latencyMs: number
  readonly delivered: boolean
}

export interface ScenarioBaselineSummary {
  readonly schemaVersion: 1
  readonly frozenCommit: string
  readonly scenarioId: string
  readonly builderId: string
  readonly sessionMode: SessionPersistenceMode
  readonly totalTurns: number
  readonly deliveredTurns: number
  readonly deliverySuccessRate: number
  readonly totalPromptChars: number
  readonly totalPromptUtf8Bytes: number
  readonly totalEstimatedInputTokens: number
  readonly totalDuplicateHistoryBytes: number
  readonly overallDuplicateRatio: number
  readonly cursorResetCount: number
  readonly totalConstraintChecks: number
  readonly omittedConstraintCount: number
  readonly constraintOmissionRate: number
  readonly p50LatencyMs: number
  readonly p95LatencyMs: number
  readonly turns: readonly TurnMeasurement[]
}

export interface RegressionGateThresholds {
  /** Human constraints must never be silently dropped (AC-1 requires 0). */
  readonly maxConstraintOmissionRate: number
  /** Cross-room / unauthorized visibility leaks must be strictly 0. */
  readonly maxCrossRoomLeakCount: number
  /** Duplicate message sends under retry/offline/reload must be strictly 0. */
  readonly maxDuplicateSendCount: number
  /** Expected reduction target for stateless/rotated duplicate bytes once Stage 2 lands. */
  readonly targetStatelessDuplicateRatioCeiling?: number
}

export const STAGE2_ACCEPTANCE_GATES: RegressionGateThresholds = {
  maxConstraintOmissionRate: 0,
  maxCrossRoomLeakCount: 0,
  maxDuplicateSendCount: 0,
  targetStatelessDuplicateRatioCeiling: 0.25
}

export interface BaselineComparisonReport {
  readonly beforeBuilderId: string
  readonly afterBuilderId: string
  readonly scenarioId: string
  readonly sessionMode: SessionPersistenceMode
  readonly tokenDeltaPct: number
  readonly duplicateBytesDeltaPct: number
  readonly beforeDuplicateRatio: number
  readonly afterDuplicateRatio: number
  readonly beforeConstraintOmissionRate: number
  readonly afterConstraintOmissionRate: number
  readonly beforeCursorResets: number
  readonly afterCursorResets: number
  readonly passesStage2Gates: boolean
  readonly failures: readonly string[]
}

/**
 * Expected Stage 2 message lifecycle mutation hooks for edit/delete regression testing.
 * Current `RoomMessage` (`src/renderer/src/rooms/model.ts`) does not yet carry these fields;
 * Stage 2 unified message storage should satisfy this contract so edits/deletes never corrupt
 * per-bot cursors or leave deleted bodies inside `roomMemory`.
 */
export interface MessageMutationContract {
  editMessage(room: CollabRoom, messageId: string, newText: string, editedAt: number): CollabRoom
  deleteMessage(room: CollabRoom, messageId: string, deletedAt: number): CollabRoom
}

export interface FaultScenarioResult {
  readonly scenarioId: string
  readonly category:
    | 'offline_reconnect'
    | 'out_of_order_duplicate'
    | 'context_isolation'
    | 'quote_edit_delete'
    | 'timeout_cancel'
  readonly passed: boolean
  readonly duplicateDeliveries: number
  readonly lostMessages: number
  readonly leakCount: number
  readonly notes: string
}
