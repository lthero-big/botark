/**
 * Pure Node HTTPS + SSE client core for Volcengine Ark Doubao API (T1 Cloud Connector).
 *
 * Strictly zero Electron (`app`, `safeStorage`, `ipcMain`), zero desktop SQLite store,
 * and zero desktop proxy coupling. Pins the official Ark endpoint by default, permitting
 * strict loopback overrides ONLY when explicitly opted in by tests.
 */
import {
  DOUBAO_CHAT_URL,
  DOUBAO_MODELS,
  type DoubaoModel,
  type DoubaoUsage
} from '../../shared/doubao.ts'
import { SseParser } from '../sseParser.ts'

export const DOUBAO_FALLBACK_MODELS: DoubaoModel[] = DOUBAO_MODELS.map((model) => ({ ...model }))
export const DOUBAO_CONNECT_TIMEOUT_MS = 45_000
export const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 90_000
export const DOUBAO_TOTAL_TIMEOUT_MS = 10 * 60_000
export const DOUBAO_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

export type DoubaoFetchFn = (url: string, init: RequestInit) => Promise<Response>

export interface DoubaoChatTurn {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface DoubaoCoreEndpoint {
  apiKey: string
  /** Optional strict-loopback override for automated local stub testing only. */
  loopbackEndpointOverride?: string
}

export interface DoubaoStreamRequest {
  endpoint: DoubaoCoreEndpoint
  model: string
  messages: DoubaoChatTurn[]
  temperature?: number
  isolatedRun?: boolean
  signal?: AbortSignal
  fetchImpl?: DoubaoFetchFn
  onAccepted?: () => void
  onProgress?: (update: { text: string; delta: string }) => void
}

export interface DoubaoStreamOutcome {
  text: string
  usage?: DoubaoUsage
}

function isStrictLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
  } catch {
    return false
  }
}

export function resolveDoubaoEndpointUrl(endpoint: DoubaoCoreEndpoint): string {
  if (endpoint.loopbackEndpointOverride) {
    if (!isStrictLoopbackUrl(endpoint.loopbackEndpointOverride)) {
      throw new Error('Doubao refused a non-Ark endpoint')
    }
    return endpoint.loopbackEndpointOverride
  }
  return DOUBAO_CHAT_URL
}

export async function readDoubaoBoundedBody(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > DOUBAO_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error('Doubao response is too large')
      }
      chunks.push(chunk.value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

export async function doubaoHttpRequest(
  endpoint: DoubaoCoreEndpoint,
  init: RequestInit,
  fetchImpl: DoubaoFetchFn = (url, reqInit) => fetch(url, reqInit)
): Promise<Response> {
  const url = resolveDoubaoEndpointUrl(endpoint)
  const response = await fetchImpl(url, {
    ...init,
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${endpoint.apiKey}`,
      'Content-Type': 'application/json',
      ...init.headers
    }
  }).catch(() => {
    init.signal?.throwIfAborted()
    throw new Error('Doubao 网络请求失败，请检查账号代理')
  })
  if (!response.ok) {
    await response.body?.cancel()
    // Ark answers 404 when the owner has not activated the model in the console.
    throw new Error(
      response.status === 404
        ? 'Doubao HTTP 404：请先在火山方舟控制台开通所选模型'
        : `Doubao HTTP ${response.status}`
    )
  }
  return response
}

export async function doubaoVerifyConnection(
  endpoint: DoubaoCoreEndpoint,
  model: string,
  options: { signal?: AbortSignal; fetchImpl?: DoubaoFetchFn } = {}
): Promise<DoubaoModel[]> {
  const signal = options.signal ?? AbortSignal.timeout(30_000)
  const response = await doubaoHttpRequest(
    endpoint,
    {
      method: 'POST',
      signal,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        thinking: { type: 'disabled' },
        stream: false
      })
    },
    options.fetchImpl
  )
  await readDoubaoBoundedBody(response, signal)
  return DOUBAO_FALLBACK_MODELS.map((item) => ({ ...item }))
}

export async function doubaoStreamChat(req: DoubaoStreamRequest): Promise<DoubaoStreamOutcome> {
  const isolated = req.isolatedRun === true
  if (isolated && (req.messages.length !== 1 || req.messages[0]?.role !== 'user')) {
    throw new Error('Isolated Doubao run must send only the quoted prompt')
  }
  const body = JSON.stringify({
    model: req.model,
    messages: req.messages,
    stream: !isolated,
    // Seed models think by default. An isolated reply has 120 s, so it answers directly.
    ...(isolated ? { thinking: { type: 'disabled' } } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {})
  })
  const parsedBody = JSON.parse(body) as Record<string, unknown>
  if (isolated && (parsedBody.tools || parsedBody.functions || parsedBody.tool_choice)) {
    throw new Error('Isolated Doubao run cannot enable tools')
  }

  const connectTimeout = new AbortController()
  const totalTimeout = new AbortController()
  const idle = new AbortController()
  const signal = AbortSignal.any([
    connectTimeout.signal,
    totalTimeout.signal,
    idle.signal,
    ...(req.signal ? [req.signal] : [])
  ])
  const connectTimer = isolated
    ? undefined
    : setTimeout(() => connectTimeout.abort(), DOUBAO_CONNECT_TIMEOUT_MS)
  const totalTimer = setTimeout(() => totalTimeout.abort(), DOUBAO_TOTAL_TIMEOUT_MS)
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const resetIdle = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => idle.abort(), DOUBAO_STREAM_IDLE_TIMEOUT_MS)
  }

  try {
    signal.throwIfAborted()
    const response = await doubaoHttpRequest(
      req.endpoint,
      {
        method: 'POST',
        signal,
        headers: isolated ? { Accept: 'application/json' } : { Accept: 'text/event-stream' },
        body
      },
      req.fetchImpl
    ).catch((error) => {
      if (!req.signal?.aborted && connectTimeout.signal.aborted) {
        throw new Error('Doubao 连接超时（45 秒未响应），请检查网络或账号代理')
      }
      throw error
    })
    clearTimeout(connectTimer)
    signal.throwIfAborted()

    req.onAccepted?.()
    let text = ''
    let usage: DoubaoUsage | undefined

    if (isolated) {
      const raw = await readDoubaoBoundedBody(response, signal)
      const payload = JSON.parse(raw) as {
        choices?: Array<{ message?: { content?: string } }>
        usage?: DoubaoUsage
        error?: { message?: string }
      }
      if (payload.error) throw new Error('Doubao request failed')
      text = payload.choices?.[0]?.message?.content ?? ''
      usage = payload.usage
    } else {
      if (!response.body) throw new Error('Doubao returned an empty stream')
      const reader = response.body.getReader()
      const cancel = () => {
        void reader.cancel().catch(() => undefined)
      }
      signal.addEventListener('abort', cancel, { once: true })
      const parser = new SseParser()
      const decoder = new TextDecoder()
      let size = 0
      let streamDone = false
      resetIdle()
      try {
        while (!streamDone) {
          signal.throwIfAborted()
          const chunk = await reader.read()
          if (chunk.done) break
          size += chunk.value.byteLength
          if (size > DOUBAO_MAX_RESPONSE_BYTES) throw new Error('Doubao response is too large')
          resetIdle()
          for (const frame of parser.frames(decoder.decode(chunk.value, { stream: true }))) {
            if (!frame.data) continue
            if (frame.data.trim() === '[DONE]') {
              streamDone = true
              break
            }
            const payload = JSON.parse(frame.data) as {
              choices?: Array<{ delta?: { content?: string } }>
              usage?: DoubaoUsage
            }
            const delta = payload.choices?.[0]?.delta?.content ?? ''
            text += delta
            if (payload.usage) usage = payload.usage
            req.onProgress?.({ text, delta })
          }
        }
        if (!streamDone) {
          for (const frame of [...parser.feed(decoder.decode()), ...parser.flush()]) {
            if (!frame.data) continue
            if (frame.data.trim() === '[DONE]') break
            const payload = JSON.parse(frame.data) as {
              choices?: Array<{ delta?: { content?: string } }>
              usage?: DoubaoUsage
            }
            const delta = payload.choices?.[0]?.delta?.content ?? ''
            text += delta
            if (payload.usage) usage = payload.usage
          }
        }
        signal.throwIfAborted()
      } catch (error) {
        if (!req.signal?.aborted && (idle.signal.aborted || totalTimeout.signal.aborted)) {
          throw new Error('Doubao 流式响应超时（长时间未收到数据），请重试')
        }
        throw error
      } finally {
        clearTimeout(idleTimer)
        signal.removeEventListener('abort', cancel)
        await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    }

    if (!text.trim()) throw new Error('Doubao 未返回可用的文本回复')
    return { text, usage }
  } finally {
    clearTimeout(connectTimer)
    clearTimeout(totalTimer)
    clearTimeout(idleTimer)
  }
}
