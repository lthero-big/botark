// Bundle electronMain.ts into a tiny standalone app; with --package, also build
// an unpacked (asar) Electron app from it. Usage: node tests/grok-manage/build.mjs [--package]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'vite'

const root = resolve(import.meta.dirname, '../..')
const appDir = join(root, 'dist', 'grok-manage-check')
await build({
  configFile: false,
  root,
  logLevel: 'warn',
  resolve: { alias: { '@shared': join(root, 'src/shared'), '@adapters': join(root, 'src/adapters') } },
  ssr: { noExternal: true, external: ['electron'] },
  build: {
    ssr: join(root, 'tests/grok-manage/electronMain.ts'),
    outDir: join(appDir, 'out'),
    emptyOutDir: true,
    minify: true,
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'main.cjs' } }
  }
})
mkdirSync(appDir, { recursive: true })
writeFileSync(join(appDir, 'package.json'), JSON.stringify({
  name: 'grok-manage-check', version: '0.0.0', main: 'out/main.cjs', author: 'BotArk', description: 'Test only'
}))

if (process.argv.includes('--package')) {
  const { build: pack } = await import('electron-builder')
  await pack({
    projectDir: appDir,
    dir: true,
    publish: 'never',
    config: {
      appId: 'test.botark.grok-manage-check',
      productName: 'GrokManageCheck',
      electronVersion: JSON.parse(readFileSync(join(root, 'node_modules/electron/package.json'), 'utf8')).version,
      directories: { output: 'release' },
      files: ['out/**/*', 'package.json'],
      asar: true,
      npmRebuild: false,
      mac: { identity: '-', target: 'dir' },
      linux: { target: 'dir', executableName: 'grok-manage-check' }
    }
  })
}
