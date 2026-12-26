import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import { rendererAlias } from '../../../vite.shared.mts'

/**
 * Isolated Vitest config for RHEA-617 regression & fault-injection suites.
 * Does not modify root vitest.config.mts or package.json.
 */
export default defineConfig({
  resolve: {
    alias: {
      ...rendererAlias,
      '@main': resolve('src/main')
    }
  },
  test: {
    include: ['tests/regression/rhea-617/**/*.regression.test.ts'],
    environment: 'node',
    testTimeout: 15_000,
    hookTimeout: 15_000,
    clearMocks: true
  }
})
