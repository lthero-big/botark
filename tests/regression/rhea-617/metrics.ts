/**
 * Deterministic prompt/token/duplicate-byte & constraint-retention measurement utilities.
 *
 * All token values are explicitly labeled as deterministic heuristic estimates
 * derived from actual prompt bytes/characters — never fabricated provider telemetry.
 */

import type {
  BaselineComparisonReport,
  RegressionGateThresholds,
  ScenarioBaselineSummary,
  SessionPersistenceMode,
  TurnMeasurement
} from './contract'
import { FROZEN_BASELINE_COMMIT } from './fixtures'

const textEncoder = new TextEncoder()

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength
}

/**
 * Deterministic heuristic token estimator:
 * - CJK / non-ASCII code points ~ 0.65 tokens/char (UTF-8 3 bytes -> ~1.5 chars/token)
 * - ASCII runs ~ 1 token per 4 chars
 * Transparent, deterministic, and independent of external tokenizer binaries.
 */
export function estimateTokensHeuristic(text: string): number {
  if (!text) return 0
  let asciiChars = 0
  let nonAsciiChars = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) asciiChars++
    else nonAsciiChars++
  }
  return Math.ceil(asciiChars / 4 + nonAsciiChars * 0.7)
}

/**
 * Computes how many UTF-8 bytes in `currentPrompt` duplicate non-trivial lines
 * (>= 24 chars, trimmed) that were ALREADY sent to the SAME bot in any earlier turn.
 */
export function measureDuplicateHistoryBytes(
  currentPrompt: string,
  previousPromptsForSameBot: readonly string[]
): { duplicateBytes: number; totalBytes: number; duplicateRatio: number } {
  const totalBytes = utf8ByteLength(currentPrompt)
  if (!totalBytes || previousPromptsForSameBot.length === 0) {
    return { duplicateBytes: 0, totalBytes, duplicateRatio: 0 }
  }
  const seenLines = new Set<string>()
  for (const prev of previousPromptsForSameBot) {
    for (const rawLine of prev.split(/\r?\n/)) {
      const normalized = rawLine.trim()
      if (normalized.length >= 24) seenLines.add(normalized)
    }
  }
  let duplicateBytes = 0
  for (const rawLine of currentPrompt.split(/\r?\n/)) {
    const normalized = rawLine.trim()
    if (normalized.length >= 24 && seenLines.has(normalized)) {
      duplicateBytes += utf8ByteLength(rawLine)
    }
  }
  const bounded = Math.min(duplicateBytes, totalBytes)
  return {
    duplicateBytes: bounded,
    totalBytes,
    duplicateRatio: totalBytes > 0 ? Number((bounded / totalBytes).toFixed(4)) : 0
  }
}

/**
 * Checks whether required human constraints (or their canonical ID prefix like
 * `CONSTRAINT-01`) remain visible in the prompt or were already delivered to an
 * intact upstream provider session without session rotation.
 */
export function evaluateConstraintRetention(
  prompt: string,
  requiredConstraints: readonly string[],
  opts: {
    botHasIntactUpstreamSession: boolean
    previouslyDeliveredConstraints?: ReadonlySet<string>
  }
): {
  retained: number
  total: number
  omitted: string[]
} {
  const omitted: string[] = []
  let retained = 0
  for (const constraint of requiredConstraints) {
    const idToken = constraint.split(':')[0]!.trim()
    const inCurrentPrompt = prompt.includes(constraint) || (idToken.length >= 8 && prompt.includes(idToken))
    const preservedInUpstreamSession =
      opts.botHasIntactUpstreamSession && Boolean(opts.previouslyDeliveredConstraints?.has(constraint))
    if (inCurrentPrompt || preservedInUpstreamSession) {
      retained++
    } else {
      omitted.push(constraint)
    }
  }
  return { retained, total: requiredConstraints.length, omitted }
}

function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx]!.toFixed(3))
}

export function summarizeScenarioBaseline(input: {
  scenarioId: string
  builderId: string
  sessionMode: SessionPersistenceMode
  turns: readonly TurnMeasurement[]
  frozenCommit?: string
}): ScenarioBaselineSummary {
  const totalTurns = input.turns.length
  const deliveredTurns = input.turns.filter((t) => t.delivered).length
  const totalPromptChars = input.turns.reduce((s, t) => s + t.promptChars, 0)
  const totalPromptUtf8Bytes = input.turns.reduce((s, t) => s + t.promptUtf8Bytes, 0)
  const totalEstimatedInputTokens = input.turns.reduce((s, t) => s + t.estimatedInputTokens, 0)
  const totalDuplicateHistoryBytes = input.turns.reduce((s, t) => s + t.duplicateHistoryBytes, 0)
  const cursorResetCount = input.turns.filter((t) => t.cursorResetOccurred).length
  const totalConstraintChecks = input.turns.reduce((s, t) => s + t.totalHumanConstraints, 0)
  const omittedConstraintCount = input.turns.reduce((s, t) => s + t.omittedHumanConstraints.length, 0)
  const latencies = input.turns.map((t) => t.latencyMs)

  return {
    schemaVersion: 1,
    frozenCommit: input.frozenCommit ?? FROZEN_BASELINE_COMMIT,
    scenarioId: input.scenarioId,
    builderId: input.builderId,
    sessionMode: input.sessionMode,
    totalTurns,
    deliveredTurns,
    deliverySuccessRate: totalTurns > 0 ? Number((deliveredTurns / totalTurns).toFixed(4)) : 0,
    totalPromptChars,
    totalPromptUtf8Bytes,
    totalEstimatedInputTokens,
    totalDuplicateHistoryBytes,
    overallDuplicateRatio:
      totalPromptUtf8Bytes > 0
        ? Number((totalDuplicateHistoryBytes / totalPromptUtf8Bytes).toFixed(4))
        : 0,
    cursorResetCount,
    totalConstraintChecks,
    omittedConstraintCount,
    constraintOmissionRate:
      totalConstraintChecks > 0
        ? Number((omittedConstraintCount / totalConstraintChecks).toFixed(4))
        : 0,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    turns: input.turns
  }
}

export function compareBaselines(
  before: ScenarioBaselineSummary,
  after: ScenarioBaselineSummary,
  gates: RegressionGateThresholds
): BaselineComparisonReport {
  const pct = (prev: number, next: number) =>
    prev === 0 ? 0 : Number((((next - prev) / prev) * 100).toFixed(2))

  const failures: string[] = []
  if (after.constraintOmissionRate > gates.maxConstraintOmissionRate) {
    failures.push(
      `Constraint omission rate ${after.constraintOmissionRate} exceeds ceiling ${gates.maxConstraintOmissionRate}`
    )
  }
  if (
    after.sessionMode !== 'stateful' &&
    gates.targetStatelessDuplicateRatioCeiling !== undefined &&
    after.overallDuplicateRatio > gates.targetStatelessDuplicateRatioCeiling
  ) {
    failures.push(
      `Stateless/rotated duplicate ratio ${after.overallDuplicateRatio} exceeds target ${gates.targetStatelessDuplicateRatioCeiling}`
    )
  }
  if (after.deliverySuccessRate < before.deliverySuccessRate) {
    failures.push(
      `Delivery success rate regressed from ${before.deliverySuccessRate} to ${after.deliverySuccessRate}`
    )
  }

  return {
    beforeBuilderId: before.builderId,
    afterBuilderId: after.builderId,
    scenarioId: after.scenarioId,
    sessionMode: after.sessionMode,
    tokenDeltaPct: pct(before.totalEstimatedInputTokens, after.totalEstimatedInputTokens),
    duplicateBytesDeltaPct: pct(before.totalDuplicateHistoryBytes, after.totalDuplicateHistoryBytes),
    beforeDuplicateRatio: before.overallDuplicateRatio,
    afterDuplicateRatio: after.overallDuplicateRatio,
    beforeConstraintOmissionRate: before.constraintOmissionRate,
    afterConstraintOmissionRate: after.constraintOmissionRate,
    beforeCursorResets: before.cursorResetCount,
    afterCursorResets: after.cursorResetCount,
    passesStage2Gates: failures.length === 0,
    failures
  }
}
