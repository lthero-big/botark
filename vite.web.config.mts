import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { rendererAlias, rendererPlugins, rendererRoot } from './vite.shared.mts'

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
    __BOTARK_BUILD_COMMIT__: JSON.stringify(resolveWebBuildCommit())
  },
  plugins: [...rendererPlugins(), webHubConnectCspPlugin()],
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
