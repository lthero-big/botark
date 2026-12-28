import { defineConfig } from 'vitest/config'
import { rendererAlias } from '../../vite.shared.mts'

export default defineConfig({
  resolve: { alias: rendererAlias },
  test: { include: ['tests/rust-hub-compat/direct-dm-wire.test.mjs'], testTimeout: 120000 }
})
