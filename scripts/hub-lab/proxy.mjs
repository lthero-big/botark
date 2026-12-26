/**
 * BotArk 152 Isolated Hub Same-Origin Reverse Proxy & Web Preview Entrypoint (RHEA-650).
 *
 * Strictly binds loopback (`127.0.0.1:18842` by default):
 * - Proxies `/api/hub/v1/*` (HTTP) and `/api/hub/v1/ws` + `/ws/hub/v1` (WebSocket upgrade)
 *   to the isolated Hub core server (`127.0.0.1:18841`).
 * - Exposes `GET /health` aggregating Hub handshake/stats + proxy/web-dist status.
 * - Supports hot-switching static frontend assets via `--web-dist <dir>` or `BOTARK_WEB_DIST`:
 *   - If `<webDist>/index.html` exists, serves the mounted `RHEA-648` Web bundle safely with SPA fallback.
 *   - Otherwise, serves a lightweight, honest diagnostic status page explicitly labeled as
 *     "152 隔离 Hub 状态页 / 待挂载 RHEA-648 正式 Web 包" (never masquerading as the final Web client).
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CORS_ALLOWED_HEADERS,
  CORS_ALLOWED_METHODS
} from '../../src/main/hubPrototype/httpServer.ts'
import { assertNoUrlQueryToken, isLoopbackHost } from '../../src/main/hubPrototype/security.ts'
import { writeHttpUpgradeRejection } from '../../src/main/hubPrototype/wsTransport.ts'

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(payload)
}

function resolveMountedWebDist(webDistDir) {
  if (!webDistDir || !String(webDistDir).trim()) return null
  const abs = resolve(String(webDistDir).trim())
  const indexPath = resolve(abs, 'index.html')
  if (!existsSync(indexPath)) return null
  try {
    if (!statSync(indexPath).isFile()) return null
  } catch {
    return null
  }
  return abs
}

function resolveSafeStaticFile(rootDir, urlPathname) {
  let decoded
  try {
    decoded = decodeURIComponent(urlPathname)
  } catch {
    return null
  }
  if (decoded.includes('\0')) return null
  const normalized = decoded === '/' ? '/index.html' : decoded
  const segments = normalized.split('/').filter(Boolean)
  if (segments.some((seg) => seg === '..' || seg === '.' || seg.startsWith('.'))) {
    return null
  }
  const candidate = resolve(rootDir, ...segments)
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`
  if (candidate !== rootDir && !candidate.startsWith(rootPrefix)) {
    return null
  }
  if (existsSync(candidate)) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      return null
    }
  }
  // SPA fallback only for extensionless navigation routes
  if (!extname(normalized)) {
    const fallback = resolve(rootDir, 'index.html')
    if (existsSync(fallback)) return fallback
  }
  return null
}

function renderStatusHtml({ upstreamHost, upstreamPort, listenHost, listenPort }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>BotArk 152 隔离 Hub 状态页（待挂载 RHEA-648 正式 Web 包）</title>
  <style>
    :root { color-scheme: dark; --bg: #0b1020; --card: #121a30; --border: #243154; --text: #e6ecff; --muted: #9aa7c7; --ok: #22c55e; --warn: #f59e0b; --err: #ef4444; --accent: #38bdf8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 20px; line-height: 1.5; }
    .wrap { max-width: 860px; margin: 0 auto; display: grid; gap: 16px; }
    .banner { background: rgba(245,158,11,0.12); border: 1px solid rgba(245,158,11,0.45); border-radius: 10px; padding: 12px 16px; font-size: 14px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    h1 { margin: 0 0 6px; font-size: 20px; }
    h2 { margin: 0 0 10px; font-size: 15px; color: var(--accent); }
    .muted { color: var(--muted); font-size: 13px; }
    .kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin-top: 10px; }
    .pill { background: rgba(255,255,255,0.03); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; }
    .pill b { display: block; font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .pill span { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; word-break: break-all; }
    .ok { color: var(--ok); }
    .err { color: var(--err); }
    form { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; align-items: end; }
    label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
    input { background: #0a1020; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; color: var(--text); font-size: 14px; }
    button { background: #0284c7; color: #fff; border: 0; border-radius: 8px; padding: 9px 14px; font-weight: 600; cursor: pointer; font-size: 13px; }
    button.secondary { background: #1e293b; border: 1px solid var(--border); }
    button.danger { background: #b91c1c; }
    pre { background: #070b16; border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow: auto; font-size: 12px; max-height: 280px; margin: 10px 0 0; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>BotArk 152 隔离 Hub 状态页（待挂载 RHEA-648 正式 Web 包）</h1>
      <div class="muted">
        当前为 <b>RHEA-650 152 单用户隔离测试服务端</b>（TS <code>hubPrototype</code> AES-256-GCM 加密文件存储），非生产多租户服务器（生产存储与云连接器运行时对齐 <code>RHEA-630</code> Rust Hub）。
      </div>
    </div>

    <div class="banner">
      <b>诚实边界提示：</b>本页仅用于验证独立 Hub 健康握手、同源代理与合成测试用户登录，<b>不是</b> <code>RHEA-648</code> 正式 Web 客户端。待 <code>RHEA-648</code> Web 产物就绪后，设置 <code>BOTARK_WEB_DIST=/srv/botark-hub-lab/web-dist</code> 或将构建产物放入该目录即可热切换，无需重启或修改反代。
    </div>

    <div class="card">
      <h2>实时健康与握手状态（同源 <code>/health</code>）</h2>
      <div class="kv" id="health-kv">
        <div class="pill"><b>状态</b><span id="h-status">检查中...</span></div>
        <div class="pill"><b>Hub ID</b><span id="h-hub">-</span></div>
        <div class="pill"><b>协议版本</b><span id="h-proto">-</span></div>
        <div class="pill"><b>最低客户端</b><span id="h-min">-</span></div>
        <div class="pill"><b>WebSocket 路径</b><span id="h-ws">-</span></div>
        <div class="pill"><b>Web 包状态</b><span id="h-web">未挂载（诊断页）</span></div>
      </div>
      <div class="muted" style="margin-top:10px">
        回环拓扑：Proxy <code>${listenHost}:${listenPort}</code> → Hub Core <code>${upstreamHost}:${upstreamPort}</code>（仅私有 Tailnet HTTPS 暴露，零公网端口，未触碰 <code>nginx:443</code>）。
      </div>
      <pre id="health-json">{}</pre>
    </div>

    <div class="card">
      <h2>合成用户登录联调（<code>/api/hub/v1/auth/login</code> · 仅限合成测试账号）</h2>
      <form id="login-form">
        <label>合成用户名<input id="f-user" autocomplete="username" placeholder="lab_tester" required /></label>
        <label>合成口令<input id="f-pass" type="password" autocomplete="current-password" required /></label>
        <label>设备名称<input id="f-dev" value="Browser Diagnostic" /></label>
        <button type="submit">登录获取短期令牌</button>
      </form>
      <div class="row">
        <button type="button" class="secondary" id="btn-me">GET /auth/me</button>
        <button type="button" class="secondary" id="btn-devices">GET /auth/devices</button>
        <button type="button" class="secondary" id="btn-bots">GET /directory/bots</button>
        <button type="button" class="secondary" id="btn-convs">GET /conversations/previews</button>
        <button type="button" class="danger" id="btn-logout">POST /auth/logout</button>
      </div>
      <pre id="auth-out">尚未登录（严禁使用任何真实平台凭据）</pre>
    </div>
  </div>
  <script>
    let accessToken = '';
    const out = document.getElementById('auth-out');
    function makeNonce() {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      return 'web_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    async function refreshHealth() {
      try {
        const res = await fetch('/health', { cache: 'no-store' });
        const data = await res.json();
        document.getElementById('h-status').textContent = data.ok ? 'ONLINE' : 'DEGRADED';
        document.getElementById('h-status').className = data.ok ? 'ok' : 'err';
        document.getElementById('h-hub').textContent = data.hubId || '-';
        document.getElementById('h-proto').textContent = data.protocolVersion || '-';
        document.getElementById('h-min').textContent = data.minClientVersion || '-';
        document.getElementById('h-ws').textContent = data.wsPath || '/api/hub/v1/ws';
        document.getElementById('h-web').textContent = data.proxy && data.proxy.webDistMounted ? '已挂载' : '未挂载（诊断页）';
        document.getElementById('health-json').textContent = JSON.stringify(data, null, 2);
      } catch (e) {
        document.getElementById('h-status').textContent = 'UNREACHABLE';
        document.getElementById('h-status').className = 'err';
        document.getElementById('health-json').textContent = String(e);
      }
    }
    async function callApi(path, method = 'GET', body = undefined) {
      const headers = {};
      if (accessToken) headers['Authorization'] = 'Bearer ' + accessToken;
      if (method !== 'GET') {
        headers['Content-Type'] = 'application/json';
        headers['X-Hub-Timestamp'] = String(Date.now());
        headers['X-Hub-Nonce'] = makeNonce();
      }
      const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
      const data = await res.json().catch(() => ({}));
      out.textContent = method + ' ' + path + ' -> HTTP ' + res.status + '\\n' + JSON.stringify(data, null, 2);
      return { status: res.status, data };
    }
    document.getElementById('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const { status, data } = await callApi('/api/hub/v1/auth/login', 'POST', {
        username: document.getElementById('f-user').value.trim(),
        password: document.getElementById('f-pass').value,
        deviceName: document.getElementById('f-dev').value.trim() || 'Browser Diagnostic',
        platform: 'web'
      });
      if (status === 200 && data.accessToken) accessToken = data.accessToken;
    });
    document.getElementById('btn-me').onclick = () => callApi('/api/hub/v1/auth/me');
    document.getElementById('btn-devices').onclick = () => callApi('/api/hub/v1/auth/devices');
    document.getElementById('btn-bots').onclick = () => callApi('/api/hub/v1/directory/bots');
    document.getElementById('btn-convs').onclick = () => callApi('/api/hub/v1/conversations/previews');
    document.getElementById('btn-logout').onclick = async () => {
      await callApi('/api/hub/v1/auth/logout', 'POST', {});
      accessToken = '';
    };
    refreshHealth();
  </script>
</body>
</html>`
}

function normalizeExactOrigin(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().replace(/\/+$/, '')
  if (!clean || clean === '*' || clean === 'null') return null
  try {
    const parsed = new URL(clean)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    if (parsed.origin !== clean) return null
    return parsed.origin
  } catch {
    return null
  }
}

function buildAllowedOrigins(host, port, rawExtra) {
  const set = new Set([
    `http://${host}:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
    'https://netcup-de.tail416d55.ts.net:8443'
  ])
  const entries = Array.isArray(rawExtra)
    ? rawExtra
    : typeof rawExtra === 'string' && rawExtra.trim()
      ? rawExtra.split(',')
      : []
  for (const entry of entries) {
    const normalized = normalizeExactOrigin(entry)
    if (normalized) set.add(normalized)
  }
  return set
}

function validateOrigin(req, allowedOrigins) {
  const origin = req.headers['origin']
  if (typeof origin !== 'string' || !origin.trim()) {
    return { allowed: true, origin: null }
  }
  const normalized = normalizeExactOrigin(origin)
  if (!normalized) {
    return { allowed: false, origin: null }
  }
  return { allowed: allowedOrigins.has(normalized), origin: normalized }
}

function fetchUpstreamHealth(host, port) {
  return new Promise((resolveFn, rejectFn) => {
    const req = httpRequest(
      {
        hostname: host,
        port,
        method: 'GET',
        path: '/health',
        timeout: 3000,
        agent: false
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            resolveFn({ status: res.statusCode ?? 200, body: parsed })
          } catch (err) {
            rejectFn(err)
          }
        })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error('Upstream health check timeout'))
    })
    req.on('error', rejectFn)
    req.end()
  })
}

export function createHubLabProxyServer(options = {}) {
  const host = options.host ?? process.env.BOTARK_PROXY_HOST ?? '127.0.0.1'
  const port = Number(options.port ?? process.env.BOTARK_PROXY_PORT ?? 18842)
  const upstreamHost = options.upstreamHost ?? process.env.BOTARK_HUB_HOST ?? '127.0.0.1'
  const upstreamPort = Number(options.upstreamPort ?? process.env.BOTARK_HUB_PORT ?? 18841)
  const webDistDir = options.webDistDir ?? process.env.BOTARK_WEB_DIST ?? ''
  const buildCommit =
    typeof options.buildCommit === 'string' && options.buildCommit.trim()
      ? options.buildCommit.trim()
      : (process.env.BOTARK_BUILD_COMMIT || '').trim() || undefined
  const allowedOrigins = buildAllowedOrigins(
    host,
    port,
    options.allowedOrigins ?? process.env.BOTARK_ALLOWED_ORIGINS ?? ''
  )

  if (!isLoopbackHost(host)) {
    throw new Error(`Refusing to bind hub-lab proxy on non-loopback host "${host}"`)
  }
  if (!isLoopbackHost(upstreamHost)) {
    throw new Error(`Refusing to proxy hub-lab traffic to non-loopback upstream "${upstreamHost}"`)
  }

  const openUpgradeSockets = new Set()

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      assertNoUrlQueryToken(url.searchParams)

      if (url.pathname === '/health' && (method === 'GET' || method === 'OPTIONS')) {
        const originCheck = validateOrigin(req, allowedOrigins)
        if (!originCheck.allowed) {
          sendJson(res, 403, {
            ok: false,
            code: 'ORIGIN_FORBIDDEN',
            message: 'Untrusted Origin rejected by Hub proxy'
          })
          return
        }
        if (method === 'OPTIONS') {
          res.writeHead(204, {
            ...(originCheck.origin
              ? {
                  'Access-Control-Allow-Origin': originCheck.origin,
                  Vary: 'Origin'
                }
              : {}),
            'Access-Control-Allow-Methods': CORS_ALLOWED_METHODS,
            'Access-Control-Allow-Headers': CORS_ALLOWED_HEADERS,
            'Access-Control-Max-Age': '600',
            'Cache-Control': 'no-store'
          })
          res.end()
          return
        }
        if (originCheck.origin) {
          res.setHeader('Access-Control-Allow-Origin', originCheck.origin)
          res.setHeader('Vary', 'Origin')
        }
        const mounted = resolveMountedWebDist(webDistDir)
        try {
          const upstream = await fetchUpstreamHealth(upstreamHost, upstreamPort)
          sendJson(res, upstream.status, {
            ...upstream.body,
            ...(buildCommit && !upstream.body.buildCommit ? { buildCommit } : {}),
            proxy: {
              ok: true,
              listen: `${host}:${port}`,
              upstream: `${upstreamHost}:${upstreamPort}`,
              webDistMounted: Boolean(mounted),
              mode: mounted ? 'web_dist_mounted' : 'diagnostic_status_page',
              ...(buildCommit ? { buildCommit } : {})
            }
          })
        } catch {
          sendJson(res, 502, {
            ok: false,
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Hub core upstream is unreachable',
            proxy: {
              ok: true,
              listen: `${host}:${port}`,
              upstream: `${upstreamHost}:${upstreamPort}`,
              webDistMounted: Boolean(mounted)
            }
          })
        }
        return
      }

      if (url.pathname.startsWith('/api/hub/v1/')) {
        const originCheck = validateOrigin(req, allowedOrigins)
        if (!originCheck.allowed) {
          sendJson(res, 403, {
            ok: false,
            code: 'ORIGIN_FORBIDDEN',
            message: 'Untrusted Origin rejected by Hub proxy'
          })
          return
        }
        if (method === 'OPTIONS') {
          res.writeHead(204, {
            ...(originCheck.origin
              ? {
                  'Access-Control-Allow-Origin': originCheck.origin,
                  Vary: 'Origin'
                }
              : {}),
            'Access-Control-Allow-Methods': CORS_ALLOWED_METHODS,
            'Access-Control-Allow-Headers': CORS_ALLOWED_HEADERS,
            'Access-Control-Max-Age': '600',
            'Cache-Control': 'no-store'
          })
          res.end()
          return
        }
        const remoteIp = req.socket?.remoteAddress ?? '127.0.0.1'
        const headers = {
          ...req.headers,
          host: `${upstreamHost}:${upstreamPort}`,
          'x-forwarded-for': req.headers['x-forwarded-for']
            ? `${req.headers['x-forwarded-for']}, ${remoteIp}`
            : remoteIp
        }
        const proxyReq = httpRequest(
          {
            hostname: upstreamHost,
            port: upstreamPort,
            method,
            path: req.url,
            headers,
            agent: false
          },
          (proxyRes) => {
            const respHeaders = { ...proxyRes.headers }
            if (originCheck.origin) {
              respHeaders['access-control-allow-origin'] = originCheck.origin
              respHeaders['vary'] = 'Origin'
            }
            res.writeHead(proxyRes.statusCode ?? 502, respHeaders)
            proxyRes.pipe(res)
          }
        )
        proxyReq.on('error', () => {
          if (!res.headersSent) {
            sendJson(res, 502, {
              ok: false,
              code: 'UPSTREAM_UNAVAILABLE',
              message: 'Hub core upstream is unreachable'
            })
          } else {
            res.end()
          }
        })
        req.pipe(proxyReq)
        return
      }

      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' })
        return
      }

      const mountedRoot = resolveMountedWebDist(webDistDir)
      if (mountedRoot) {
        const filePath = resolveSafeStaticFile(mountedRoot, url.pathname)
        if (!filePath) {
          sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Static asset not found' })
          return
        }
        const ext = extname(filePath).toLowerCase()
        const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
        const isHtml = ext === '.html'
        const content = readFileSync(filePath)
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': content.byteLength,
          'Cache-Control': isHtml ? 'no-store' : 'public, max-age=300',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        })
        res.end(method === 'HEAD' ? undefined : content)
        return
      }

      if (url.pathname === '/' || url.pathname === '/index.html') {
        const html = renderStatusHtml({
          upstreamHost,
          upstreamPort,
          listenHost: host,
          listenPort: port
        })
        const buf = Buffer.from(html, 'utf8')
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': buf.byteLength,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        })
        res.end(method === 'HEAD' ? undefined : buf)
        return
      }

      sendJson(res, 404, {
        ok: false,
        code: 'NOT_FOUND',
        message: 'Route not found (RHEA-648 web-dist not mounted yet)'
      })
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error && 'code' in error) {
        sendJson(res, Number(error.status), {
          ok: false,
          code: String(error.code),
          message: String(error.message ?? 'Request rejected')
        })
        return
      }
      sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', message: 'Unexpected proxy error' })
    }
  })

  server.on('upgrade', (req, clientSocket, head) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      assertNoUrlQueryToken(url.searchParams)

      const originCheck = validateOrigin(req, allowedOrigins)
      if (!originCheck.allowed) {
        writeHttpUpgradeRejection(clientSocket, 403, 'Forbidden', {
          ok: false,
          code: 'ORIGIN_FORBIDDEN',
          message: 'Untrusted WebSocket Origin rejected by Hub proxy'
        })
        return
      }

      if (url.pathname !== '/api/hub/v1/ws' && url.pathname !== '/ws/hub/v1') {
        writeHttpUpgradeRejection(clientSocket, 404, 'Not Found', {
          ok: false,
          code: 'NOT_FOUND',
          message: `Unknown WebSocket route: ${url.pathname}`
        })
        return
      }

      const upstream = netConnect(upstreamPort, upstreamHost)
      openUpgradeSockets.add(upstream)
      openUpgradeSockets.add(clientSocket)
      let connected = false

      upstream.once('connect', () => {
        connected = true
        const targetPath = `${url.pathname}${url.search}`
        const lines = [`GET ${targetPath} HTTP/1.1`]
        const raw = req.rawHeaders
        let sawHost = false
        for (let i = 0; i < raw.length; i += 2) {
          const name = raw[i]
          const value = raw[i + 1] ?? ''
          if (name.toLowerCase() === 'host') {
            lines.push(`Host: ${upstreamHost}:${upstreamPort}`)
            sawHost = true
          } else {
            lines.push(`${name}: ${value}`)
          }
        }
        if (!sawHost) {
          lines.push(`Host: ${upstreamHost}:${upstreamPort}`)
        }
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })

      upstream.on('error', () => {
        openUpgradeSockets.delete(upstream)
        if (!connected && !clientSocket.destroyed) {
          writeHttpUpgradeRejection(clientSocket, 502, 'Bad Gateway', {
            ok: false,
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Hub WebSocket upstream is unreachable'
          })
          return
        }
        if (!clientSocket.destroyed) clientSocket.destroy()
      })
      clientSocket.on('error', () => {
        openUpgradeSockets.delete(clientSocket)
        if (!upstream.destroyed) upstream.destroy()
      })
      upstream.on('close', () => {
        openUpgradeSockets.delete(upstream)
        if (!clientSocket.destroyed) clientSocket.destroy()
      })
      clientSocket.on('close', () => {
        openUpgradeSockets.delete(clientSocket)
        if (!upstream.destroyed) upstream.destroy()
      })
    } catch (error) {
      const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 401
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'UNAUTHORIZED'
      writeHttpUpgradeRejection(clientSocket, status, status === 401 ? 'Unauthorized' : 'Bad Request', {
        ok: false,
        code,
        message: String(error?.message ?? 'WebSocket upgrade rejected')
      })
    }
  })

  return {
    start() {
      return new Promise((resolveStart, rejectStart) => {
        server.once('error', rejectStart)
        server.listen(port, host, () => {
          const addr = server.address()
          const boundPort = typeof addr === 'object' && addr ? addr.port : port
          allowedOrigins.add(`http://${host}:${boundPort}`)
          allowedOrigins.add(`http://localhost:${boundPort}`)
          allowedOrigins.add(`http://[::1]:${boundPort}`)
          resolveStart({
            host,
            port: boundPort,
            baseUrl: `http://${host}:${boundPort}`,
            webDistMounted: Boolean(resolveMountedWebDist(webDistDir))
          })
        })
      })
    },
    stop() {
      for (const sock of [...openUpgradeSockets]) sock.destroy()
      openUpgradeSockets.clear()
      return new Promise((resolveStop) => {
        server.close(() => resolveStop())
        server.closeAllConnections()
      })
    }
  }
}

function parseCliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--host' && argv[i + 1]) out.host = argv[++i]
    else if (arg === '--port' && argv[i + 1]) out.port = Number(argv[++i])
    else if (arg === '--upstream-host' && argv[i + 1]) out.upstreamHost = argv[++i]
    else if (arg === '--upstream-port' && argv[i + 1]) out.upstreamPort = Number(argv[++i])
    else if (arg === '--web-dist' && argv[i + 1]) out.webDistDir = argv[++i]
  }
  return out
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  process.umask(0o077)
  const opts = parseCliArgs(process.argv.slice(2))
  const proxy = createHubLabProxyServer(opts)
  const info = await proxy.start()
  console.log(
    `[botark-hub-lab-proxy] listening on ${info.baseUrl} (webDistMounted=${info.webDistMounted})`
  )
  const shutdown = async (signal) => {
    console.log(`[botark-hub-lab-proxy] received ${signal}, shutting down...`)
    await proxy.stop()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown('SIGINT'))
  process.once('SIGTERM', () => void shutdown('SIGTERM'))
}
