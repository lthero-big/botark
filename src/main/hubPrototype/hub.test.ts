/**
 * Vitest entry point for the RHEA-614 standalone Hub prototype test suite.
 * Runs automatically under CI `npm test` (`vitest run`).
 */
import { describe, it } from 'vitest'
import { HUB_TEST_CASES } from './hubSuite.ts'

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
