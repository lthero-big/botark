import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { rendererAlias, rendererPlugins, rendererRoot } from './vite.shared.mts'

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
      return html.replace(
        /connect-src\s+[^;"]+/,
        "connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* https: ws: wss:"
      )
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
