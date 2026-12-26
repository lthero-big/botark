#!/usr/bin/env node
/**
 * RHEA-617 Lightweight Isolated Regression Runner & Baseline Consumer
 *
 * Usage:
 *   node tests/regression/rhea-617/run-regression.mjs
 *   node tests/regression/rhea-617/run-regression.mjs --json /path/to/vitest-report.json
 *   node tests/regression/rhea-617/run-regression.mjs --compare before.json after.json
 *
 * Runs strictly the isolated RHEA-617 regression & fault-injection suite without
 * invoking Electron builds or modifying shared repository configs.
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = process.argv.slice(2)

function compareBaselineFiles(beforePath, afterPath) {
  const before = JSON.parse(readFileSync(resolve(beforePath), 'utf8'))
  const after = JSON.parse(readFileSync(resolve(afterPath), 'utf8'))
  const pct = (prev, next) => (prev === 0 ? 0 : Number((((next - prev) / prev) * 100).toFixed(2)))

  const summary = {
    scenarioId: after.scenarioId ?? before.scenarioId ?? 'unknown',
    sessionMode: after.sessionMode ?? before.sessionMode ?? 'unknown',
    beforeBuilderId: before.builderId ?? 'before',
    afterBuilderId: after.builderId ?? 'after',
    tokenDeltaPct: pct(before.totalEstimatedInputTokens ?? 0, after.totalEstimatedInputTokens ?? 0),
    duplicateBytesDeltaPct: pct(
      before.totalDuplicateHistoryBytes ?? 0,
      after.totalDuplicateHistoryBytes ?? 0
    ),
    beforeDuplicateRatio: before.overallDuplicateRatio ?? 0,
    afterDuplicateRatio: after.overallDuplicateRatio ?? 0,
    beforeConstraintOmissionRate: before.constraintOmissionRate ?? 0,
    afterConstraintOmissionRate: after.constraintOmissionRate ?? 0,
    beforeCursorResets: before.cursorResetCount ?? 0,
    afterCursorResets: after.cursorResetCount ?? 0
  }
  console.log(JSON.stringify(summary, null, 2))
  if (summary.afterConstraintOmissionRate > 0) {
    console.error('GATE FAILED: constraintOmissionRate must be 0')
    process.exit(1)
  }
}

const compareIdx = args.indexOf('--compare')
if (compareIdx !== -1) {
  const beforePath = args[compareIdx + 1]
  const afterPath = args[compareIdx + 2]
  if (!beforePath || !afterPath) {
    console.error('Usage: run-regression.mjs --compare <before.json> <after.json>')
    process.exit(2)
  }
  compareBaselineFiles(beforePath, afterPath)
  process.exit(0)
}

const vitestArgs = [
  'vitest',
  'run',
  '--config',
  'tests/regression/rhea-617/vitest.rhea617.config.mts',
  '--pool=forks'
]

const jsonIdx = args.indexOf('--json')
if (jsonIdx !== -1 && args[jsonIdx + 1]) {
  vitestArgs.push('--reporter=default', '--reporter=json', `--outputFile=${args[jsonIdx + 1]}`)
}

const result = spawnSync('npx', vitestArgs, {
  stdio: 'inherit',
  cwd: process.cwd(),
  env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=1024' }
})

process.exit(result.status ?? 1)
