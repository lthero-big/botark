import { defineConfig } from 'vitest/config'
import { rendererAlias } from '../../vite.shared.mts'

export default defineConfig({
  resolve: { alias: rendererAlias },
  // One real Hub at a time.
  test: { include: ['tests/rust-hub-compat/*-wire.test.mjs'], testTimeout: 120000, fileParallelism: false }
})
