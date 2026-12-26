/**
 * Zero-dependency Node 22 test runner for `src/main/hubPrototype/userAuth.test.ts`.
 *
 * Allows running the standard Vitest test file directly with:
 *   node --experimental-strip-types --test scripts/hub-lab/test-user-auth.mjs
 * without running `npm install` or downloading Electron on low-memory hosts.
 */
import { register } from 'node:module'

const shimSource = `
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

function expect(actual) {
  const api = {
    toBe(expected) {
      assert.strictEqual(actual, expected)
    },
    toEqual(expected) {
      assert.deepStrictEqual(actual, expected)
    },
    toContain(expected) {
      if (typeof actual === 'string' || Array.isArray(actual)) {
        assert.ok(actual.includes(expected), \`Expected \${JSON.stringify(actual)} to contain \${JSON.stringify(expected)}\`)
        return
      }
      assert.fail('toContain requires string or array')
    },
    toBeGreaterThan(expected) {
      assert.ok(actual > expected, \`Expected \${actual} > \${expected}\`)
    },
    toBeLessThanOrEqual(expected) {
      assert.ok(actual <= expected, \`Expected \${actual} <= \${expected}\`)
    },
    not: {
      toBe(expected) {
        assert.notStrictEqual(actual, expected)
      },
      toContain(expected) {
        if (typeof actual === 'string' || Array.isArray(actual)) {
          assert.ok(!actual.includes(expected), \`Expected value not to contain \${JSON.stringify(expected)}\`)
          return
        }
        assert.fail('not.toContain requires string or array')
      }
    }
  }
  return api
}

export { describe, expect, it }
`

const loaderSource = `
const SHIM_URL = 'data:text/javascript;base64,' + ${JSON.stringify(Buffer.from(shimSource, 'utf8').toString('base64'))}
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vitest') {
    return { url: SHIM_URL, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
`

register(`data:text/javascript;base64,${Buffer.from(loaderSource, 'utf8').toString('base64')}`)

await import('../../src/main/hubPrototype/userAuth.test.ts')
