/**
 * Pure Node HTTPS + SSE client core for Alibaba DashScope Qwen API (T1 Cloud Connector).
 *
 * Strictly zero Electron (`app`, `safeStorage`, `ipcMain`), zero desktop SQLite store,
 * and zero desktop proxy coupling. Pins official China/International DashScope endpoints
 * by default, permitting strict loopback overrides ONLY when explicitly opted in by tests.
 */
import {
  QWEN_CHAT_URL,
  QWEN_INTL_CHAT_URL,
  QWEN_MODELS,
  qwenChatUrl,
  type QwenModel,
  type QwenRegion,
  type QwenUsage
} from '../../shared/qwen.ts'
import { SseParser } from '../sseParser.ts'

export const QWEN_FALLBACK_MODELS: QwenModel[] = QWEN_MODELS.map((model) => ({ ...model }))
export const QWEN_CONNECT_TIMEOUT_MS = 45_000
export const QWEN_STREAM_IDLE_TIMEOUT_MS = 90_000
export const QWEN_TOTAL_TIMEOUT_MS = 10 * 60_000
export const QWEN_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

const ALLOWED_OFFICIAL_QWEN_URLS = new Set<string>([QWEN_CHAT_URL, QWEN_INTL_CHAT_URL])

export type QwenFetchFn = (url: string, init: RequestInit) => Promise<Response>

export interface QwenChatTurn {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface QwenCoreEndpoint {
  region: QwenRegion
  apiKey: string
  /** Optional strict-loopback override for automated local stub testing only. */
  loopbackEndpointOverride?: string
}

export interface QwenStreamRequest {
  endpoint: QwenCoreEndpoint
  model: string
  messages: QwenChatTurn[]
  temperature?: number
  isolatedRun?: boolean
  signal?: AbortSignal
  fetchImpl?: QwenFetchFn
  onAccepted?: () => void
  onProgress?: (update: { text: string; delta: string }) => void
}

export interface QwenStreamOutcome {
  text: string
  usage?: QwenUsage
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

export function resolveQwenEndpointUrl(endpoint: QwenCoreEndpoint): string {
  if (endpoint.loopbackEndpointOverride) {
    if (!isStrictLoopbackUrl(endpoint.loopbackEndpointOverride)) {
      throw new Error('Qwen refused a non-DashScope endpoint')
    }
    return endpoint.loopbackEndpointOverride
  }
  const url = qwenChatUrl(endpoint.region)
  if (!ALLOWED_OFFICIAL_QWEN_URLS.has(url)) {
    throw new Error('Qwen refused a non-DashScope endpoint')
  }
  return url
}

export async function readQwenBoundedBody(response: Response, signal: AbortSignal): Promise<string> {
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
      if (size > QWEN_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error('Qwen response is too large')
      }
      chunks.push(chunk.value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

export async function qwenHttpRequest(
  endpoint: QwenCoreEndpoint,
  init: RequestInit,
  fetchImpl: QwenFetchFn = (url, reqInit) => fetch(url, reqInit)
): Promise<Response> {
  const url = resolveQwenEndpointUrl(endpoint)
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
    throw new Error('Qwen 网络请求失败，请检查账号代理')
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Qwen HTTP ${response.status}`)
  }
  return response
}

export async function qwenVerifyConnection(
  endpoint: QwenCoreEndpoint,
  model: string,
  options: { signal?: AbortSignal; fetchImpl?: QwenFetchFn } = {}
): Promise<QwenModel[]> {
  const signal = options.signal ?? AbortSignal.timeout(30_000)
  const response = await qwenHttpRequest(
    endpoint,
    {
      method: 'POST',
      signal,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false
      })
    },
    options.fetchImpl
  )
  await readQwenBoundedBody(response, signal)
  return QWEN_FALLBACK_MODELS.map((item) => ({ ...item }))
}

export async function qwenStreamChat(req: QwenStreamRequest): Promise<QwenStreamOutcome> {
  const isolated = req.isolatedRun === true
  if (isolated && (req.messages.length !== 1 || req.messages[0]?.role !== 'user')) {
    throw new Error('Isolated Qwen run must send only the quoted prompt')
  }
  const body = JSON.stringify({
    model: req.model,
    messages: req.messages,
    stream: !isolated,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {})
  })
  const parsedBody = JSON.parse(body) as Record<string, unknown>
  if (
    isolated &&
    (parsedBody.tools || parsedBody.functions || parsedBody.enable_search || parsedBody.tool_choice)
  ) {
    throw new Error('Isolated Qwen run cannot enable tools')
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
    : setTimeout(() => connectTimeout.abort(), QWEN_CONNECT_TIMEOUT_MS)
  const totalTimer = setTimeout(() => totalTimeout.abort(), QWEN_TOTAL_TIMEOUT_MS)
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const resetIdle = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => idle.abort(), QWEN_STREAM_IDLE_TIMEOUT_MS)
  }

  try {
    signal.throwIfAborted()
    const response = await qwenHttpRequest(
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
        throw new Error('Qwen 连接超时（45 秒未响应），请检查网络或账号代理')
      }
      throw error
    })
    clearTimeout(connectTimer)
    signal.throwIfAborted()

    req.onAccepted?.()
    let text = ''
    let usage: QwenUsage | undefined

    if (isolated) {
      const raw = await readQwenBoundedBody(response, signal)
      const payload = JSON.parse(raw) as {
        choices?: Array<{ message?: { content?: string } }>
        usage?: QwenUsage
        error?: { message?: string }
      }
      if (payload.error) throw new Error('Qwen request failed')
      text = payload.choices?.[0]?.message?.content ?? ''
      usage = payload.usage
    } else {
      if (!response.body) throw new Error('Qwen returned an empty stream')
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
          if (size > QWEN_MAX_RESPONSE_BYTES) throw new Error('Qwen response is too large')
          resetIdle()
          for (const frame of parser.frames(decoder.decode(chunk.value, { stream: true }))) {
            if (!frame.data) continue
            if (frame.data.trim() === '[DONE]') {
              streamDone = true
              break
            }
            const payload = JSON.parse(frame.data) as {
              choices?: Array<{ delta?: { content?: string } }>
              usage?: QwenUsage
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
              usage?: QwenUsage
            }
            const delta = payload.choices?.[0]?.delta?.content ?? ''
            text += delta
            if (payload.usage) usage = payload.usage
          }
        }
        signal.throwIfAborted()
      } catch (error) {
        if (!req.signal?.aborted && (idle.signal.aborted || totalTimeout.signal.aborted)) {
          throw new Error('Qwen 流式响应超时（长时间未收到数据），请重试')
        }
        throw error
      } finally {
        clearTimeout(idleTimer)
        signal.removeEventListener('abort', cancel)
        await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    }

    if (!text.trim()) throw new Error('Qwen 未返回可用的文本回复')
    return { text, usage }
  } finally {
    clearTimeout(connectTimer)
    clearTimeout(totalTimer)
    clearTimeout(idleTimer)
  }
}
