/**
 * Lightweight zero-dependency Node 22 native test runner for the RHEA-614 Hub prototype.
 *
 * Usage (no `npm install` or Electron download required):
 *   node --test scripts/test-hub-prototype.ts
 */
import { describe, it } from 'node:test'
import { HUB_TEST_CASES } from '../src/main/hubPrototype/hubSuite.ts'

const bySuite = new Map<string, Array<(typeof HUB_TEST_CASES)[number]>>()
for (const testCase of HUB_TEST_CASES) {
  const list = bySuite.get(testCase.suite) ?? []
  list.push(testCase)
  bySuite.set(testCase.suite, list)
}

for (const [suiteName, cases] of bySuite) {
  describe(`HubPrototype: ${suiteName}`, () => {
    for (const testCase of cases) {
      it(testCase.name, () => testCase.run())
    }
  })
}
