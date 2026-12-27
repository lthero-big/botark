import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { rendererAlias, rendererPlugins, rendererRoot } from './vite.shared.mts'

function resolveWebAppVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version?: string }
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim()
  } catch {
    /* ignore */
  }
  return '0.27.0'
}

function resolveWebBuildCommit(): string {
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

function resolveWebBuiltAt(): string {
  const fromEnv = (process.env.BOTARK_BUILT_AT || '').trim()
  if (fromEnv) return fromEnv
  return new Date().toISOString()
}

const WEB_APP_VERSION = resolveWebAppVersion()
const WEB_BUILD_COMMIT = resolveWebBuildCommit()
const WEB_BUILT_AT = resolveWebBuiltAt()

/**
 * Emits same-origin, unauthenticated, read-only static `dist/web/build-info.json`
 * and serves `/build-info.json` with `Cache-Control: no-store` during dev/preview
 * so Web clients can accurately verify deployed SHA updates.
 */
function webBuildInfoPlugin(): Plugin {
  const payload = JSON.stringify(
    {
      appVersion: WEB_APP_VERSION,
      buildCommit: WEB_BUILD_COMMIT,
      builtAt: WEB_BUILT_AT
    },
    null,
    2
  )
  const serveBuildInfo = (
    req: { url?: string },
    res: { setHeader: (k: string, v: string) => void; end: (body: string) => void },
    next: () => void
  ) => {
    const path = (req.url || '').split('?')[0]
    if (path === '/build-info.json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(payload)
      return
    }
    next()
  }
  return {
    name: 'botark-web-build-info',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'build-info.json',
        source: payload
      })
    },
    configureServer(server) {
      server.middlewares.use(serveBuildInfo)
    },
    configurePreviewServer(server) {
      server.middlewares.use(serveBuildInfo)
    }
  }
}

/**
 * Web-First CSP plugin: widens ONLY `connect-src` for browser clients so the
 * Web renderer can talk directly to loopback (`127.0.0.1` / `localhost`) and
 * TLS (`https:` / `wss:`) standalone Hub servers while keeping `script-src 'self'`
 * and external `img-src` / `media-src` strictly locked down.
 */
function webHubConnectCspPlugin(): Plugin {
  return {
    name: 'botark-web-hub-csp',
    transformIndexHtml(html) {
      let out = html.replace(
        /connect-src\s+[^;"]+/,
        "connect-src 'self' https: wss: http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:*"
      )
      if (!/rel=["']icon["']/.test(out)) {
        out = out.replace(
          '</head>',
          '    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 32 32\'%3E%3Crect width=\'32\' height=\'32\' rx=\'8\' fill=\'%23111827\'/%3E%3Ccircle cx=\'16\' cy=\'16\' r=\'7\' fill=\'%23ffffff\'/%3E%3C/svg%3E" />\n  </head>'
        )
      }
      return out
    }
  }
}

/**
 * Runs the shared renderer directly in a regular browser (Web-First mode, no Electron preload).
 * Binds strictly to loopback `127.0.0.1:5174` so local preview is never exposed publicly.
 */
export default defineConfig({
  root: rendererRoot,
  resolve: { alias: rendererAlias },
  define: {
    __BOTARK_APP_VERSION__: JSON.stringify(WEB_APP_VERSION),
    __BOTARK_BUILD_COMMIT__: JSON.stringify(WEB_BUILD_COMMIT),
    __BOTARK_BUILT_AT__: JSON.stringify(WEB_BUILT_AT)
  },
  plugins: [...rendererPlugins(), webHubConnectCspPlugin(), webBuildInfoPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: false
  },
  preview: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: false
  },
  build: {
    outDir: resolve('dist/web'),
    emptyOutDir: true
  }
})
