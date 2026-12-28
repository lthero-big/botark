import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import { rendererAlias, rendererPlugins, sharedAlias } from './vite.shared.mts'

function resolveDesktopAppVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version?: string }
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim()
  } catch {
    /* ignore */
  }
  return '0.27.1'
}

function resolveDesktopBuildCommit(): string {
  const fromEnv = (process.env.BOTARK_BUILD_COMMIT || '').trim()
  if (fromEnv) return fromEnv
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (sha) return sha
  } catch {
    /* ignore if outside git repo */
  }
  return 'dev'
}

function resolveDesktopBuiltAt(): string {
  const fromEnv = (process.env.BOTARK_BUILT_AT || '').trim()
  if (fromEnv) return fromEnv
  return new Date().toISOString()
}

const DESKTOP_APP_VERSION = resolveDesktopAppVersion()
const DESKTOP_BUILD_COMMIT = resolveDesktopBuildCommit()
const DESKTOP_BUILT_AT = resolveDesktopBuiltAt()

export default defineConfig({
  main: {
    resolve: { alias: sharedAlias },
    build: { minify: true }
  },
  preload: {
    resolve: { alias: sharedAlias },
    build: { minify: true }
  },
  renderer: {
    resolve: { alias: rendererAlias },
    define: {
      __BOTARK_APP_VERSION__: JSON.stringify(DESKTOP_APP_VERSION),
      __BOTARK_BUILD_COMMIT__: JSON.stringify(DESKTOP_BUILD_COMMIT),
      __BOTARK_BUILT_AT__: JSON.stringify(DESKTOP_BUILT_AT)
    },
    plugins: rendererPlugins(),
    build: { minify: true }
  }
})
