/**
 * Pure Node HTTPS + SSE client core for Google Gemini API (T1 Cloud Connector).
 *
 * Strictly zero Electron (`app`, `safeStorage`, `ipcMain`), zero desktop SQLite store,
 * and zero desktop proxy coupling so both Electron main (`geminiClient.ts`) and the
 * standalone Hub cloud connector runtime (`cloudConnectorRuntime.ts`) share one implementation.
 */
import {
  GEMINI_BASE_URL,
  GEMINI_MODEL,
  type GeminiAttachment,
  type GeminiModel,
  type GeminiSearchWidget,
  type GeminiUsage
} from '../../shared/gemini.ts'
import { SseParser } from '../sseParser.ts'

export const GEMINI_FALLBACK_MODELS: GeminiModel[] = [
  'gemini-2.5-pro',
  GEMINI_MODEL,
  'gemini-2.5-flash-lite'
].map((id) => ({ id, label: id, thinking: true }))

export const GEMINI_CONNECT_TIMEOUT_MS = 45_000
export const GEMINI_STREAM_IDLE_TIMEOUT_MS = 90_000
export const GEMINI_TOTAL_TIMEOUT_MS = 10 * 60_000

export type GeminiFetchFn = (url: string, init: RequestInit) => Promise<Response>

export interface GeminiContentPart {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  inlineData?: { mimeType: string; data: string }
}

export interface GeminiContent {
  role: 'user' | 'model'
  parts: GeminiContentPart[]
}

export interface GeminiCoreEndpoint {
  baseUrl: string
  apiKey: string
}

export interface GeminiGrounding {
  searchEntryPoint?: { renderedContent?: string }
  groundingChunks?: { web?: { uri?: string; title?: string } }[]
  groundingSupports?: { segment?: { text?: string; endIndex?: number }; groundingChunkIndices?: number[] }[]
  webSearchQueries?: string[]
}

interface GeminiSseFrame {
  error?: { code?: number }
  candidates?: { content?: GeminiContent; finishReason?: string; groundingMetadata?: GeminiGrounding }[]
  promptFeedback?: { blockReason?: string }
  usageMetadata?: GeminiUsage
}

export interface GeminiStreamRequest {
  endpoint: GeminiCoreEndpoint
  model: string
  contents: GeminiContent[]
  systemInstruction?: string
  temperature?: number
  showThinking?: boolean
  thinkingLevel?: 'low' | 'medium' | 'high'
  modelSupportsThinking?: boolean
  enableSearchGrounding?: boolean
  isolatedRun?: boolean
  requestId: string
  signal?: AbortSignal
  fetchImpl?: GeminiFetchFn
  onAccepted?: () => void
  onProgress?: (update: { text: string; delta: string; thought?: string }) => void
}

export interface GeminiStreamOutcome {
  text: string
  thought?: string
  parts: GeminiContentPart[]
  usage?: GeminiUsage
  richWidgets?: GeminiSearchWidget[]
  finishReason: string
}

export function normalizeGeminiBaseUrl(rawBaseUrl?: string): string {
  const url = new URL(rawBaseUrl?.trim() || GEMINI_BASE_URL)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Gemini 地址需要 HTTPS 或本机 HTTP')
  }
  return url.href.replace(/\/+$/, '').replace(/\/v1beta$/, '')
}

function link(label: string, uri: string): string {
  return `[${label.replace(/[\[\]\\\r\n]/g, ' ')}](${uri.replace(/[()\s]/g, encodeURIComponentEscaped)})`
}

function encodeURIComponentEscaped(char: string): string {
  return '%' + char.charCodeAt(0).toString(16)
}

export function formatGeminiGroundedText(text: string, grounding: GeminiGrounding): string {
  const chunks = grounding.groundingChunks ?? []
  const sources = new Map<number, { number: number; uri: string; label: string }>()
  for (const [index, { web }] of chunks.entries()) {
    if (!web?.uri || !URL.canParse(web.uri)) continue
    const url = new URL(web.uri)
    if (!['https:', 'http:'].includes(url.protocol)) continue
    sources.set(index, { number: sources.size + 1, uri: url.href, label: web.title || url.hostname })
  }
  const citations = new Map<number, Set<number>>()
  const bytes = grounding.groundingSupports?.length ? Buffer.from(text) : undefined
  for (const support of grounding.groundingSupports ?? []) {
    const segment = support.segment
    if (!segment?.text) continue
    // Google gives UTF-8 byte offsets. Some compatible servers send only segment text.
    const prefix = bytes?.subarray(0, segment.endIndex).toString() ?? ''
    const end =
      segment.endIndex !== undefined && prefix.endsWith(segment.text)
        ? prefix.length
        : text.includes(segment.text)
          ? text.indexOf(segment.text) + segment.text.length
          : -1
    if (end < 0) continue
    const refs = citations.get(end) ?? new Set<number>()
    for (const index of support.groundingChunkIndices ?? []) if (sources.has(index)) refs.add(index)
    citations.set(end, refs)
  }
  for (const [end, indices] of [...citations].sort(([a], [b]) => b - a)) {
    const links = [...indices].map((i) => {
      const source = sources.get(i)!
      return link(String(source.number), source.uri)
    })
    if (links.length) text = text.slice(0, end) + ' ' + links.join(' ') + text.slice(end)
  }
  if (sources.size) {
    text += '\n\n' + [...sources.values()].map((s) => link(s.number + '. ' + s.label, s.uri)).join('\n')
  }
  if (!grounding.searchEntryPoint?.renderedContent && grounding.webSearchQueries?.length) {
    text +=
      '\n\nGoogle Search · ' +
      grounding.webSearchQueries
        .map((q) => link(q, 'https://www.google.com/search?' + new URLSearchParams({ q })))
        .join(' · ')
  }
  return text
}

export function buildGeminiUserContent(text: string, attachments?: GeminiAttachment[]): GeminiContent {
  const parts: GeminiContentPart[] = text ? [{ text }] : []
  for (const file of attachments ?? []) {
    if (!file.dataBase64) throw new Error('Gemini attachment data is missing')
    let mimeType = file.mimeType
    if (
      /^text\/|^application\/(json|xml|javascript)$/.test(mimeType) ||
      (mimeType === 'application/octet-stream' && /\.(txt|md|csv|log|yaml|json|xml)$/i.test(file.name))
    ) {
      mimeType = 'text/plain'
    }
    if (!/^(image\/|audio\/|text\/plain$|application\/pdf$)/.test(mimeType)) {
      throw new Error('Gemini 不支持此附件类型')
    }
    parts.push({ inlineData: { mimeType, data: file.dataBase64 } })
  }
  if (!parts.length) throw new Error('Gemini message is empty')
  return { role: 'user', parts }
}

export async function geminiHttpRequest(
  endpoint: GeminiCoreEndpoint,
  path: string,
  init: RequestInit,
  fetchImpl: GeminiFetchFn = (url, reqInit) => fetch(url, reqInit)
): Promise<Response> {
  const response = await fetchImpl(endpoint.baseUrl + '/v1beta/' + path, {
    ...init,
    redirect: 'error',
    headers: {
      'x-goog-api-key': endpoint.apiKey,
      'Content-Type': 'application/json',
      ...init.headers
    }
  }).catch(() => {
    init.signal?.throwIfAborted()
    throw new Error('Gemini 网络请求失败，请检查 API 地址与账号代理')
  })
  if (!response.ok) {
    await response.body?.cancel()
    // Custom endpoints can echo request headers. Never relay an upstream error body.
    throw new Error(`Gemini HTTP ${response.status}`)
  }
  return response
}

export async function geminiFetchModels(
  endpoint: GeminiCoreEndpoint,
  options: {
    signal?: AbortSignal
    fetchImpl?: GeminiFetchFn
    fallbackModels?: GeminiModel[]
  } = {}
): Promise<GeminiModel[]> {
  const models = new Map<string, GeminiModel>()
  const pages = new Set<string>()
  const signal = options.signal ?? AbortSignal.timeout(30_000)
  let token = ''
  let hasMetadata = false
  do {
    if (pages.has(token)) throw new Error('Gemini returned a repeated model page')
    pages.add(token)
    const query = new URLSearchParams({ pageSize: '1000' })
    if (token) query.set('pageToken', token)
    const response = await geminiHttpRequest(endpoint, 'models?' + query, { signal }, options.fetchImpl)
    const page = (await response.json()) as {
      models?: {
        name: string
        displayName?: string
        supportedGenerationMethods?: string[]
        thinking?: boolean
      }[]
      nextPageToken?: string
    }
    for (const model of page.models ?? []) {
      if (!Array.isArray(model.supportedGenerationMethods)) continue
      hasMetadata = true
      const id = model.name?.replace(/^models\//, '')
      if (id && /^[\w.-]+$/.test(id) && model.supportedGenerationMethods.includes('generateContent')) {
        models.set(id, {
          id,
          label: model.displayName || id,
          thinking: model.thinking ?? /^gemini-(2\.5|3[.-])/.test(id)
        })
      }
    }
    token = page.nextPageToken || ''
  } while (token)
  if (hasMetadata && !models.size) throw new Error('此账号没有支持 generateContent 的模型')
  return hasMetadata ? [...models.values()] : (options.fallbackModels ?? GEMINI_FALLBACK_MODELS)
}

export async function geminiStreamGenerate(req: GeminiStreamRequest): Promise<GeminiStreamOutcome> {
  const connectTimeout = new AbortController()
  const totalTimeout = new AbortController()
  const idle = new AbortController()
  const signal = AbortSignal.any([
    connectTimeout.signal,
    totalTimeout.signal,
    idle.signal,
    ...(req.signal ? [req.signal] : [])
  ])
  const connectTimer = setTimeout(() => connectTimeout.abort(), GEMINI_CONNECT_TIMEOUT_MS)
  const totalTimer = setTimeout(() => totalTimeout.abort(), GEMINI_TOTAL_TIMEOUT_MS)
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const resetIdle = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => idle.abort(), GEMINI_STREAM_IDLE_TIMEOUT_MS)
  }

  try {
    signal.throwIfAborted()
    const isolated = req.isolatedRun === true
    const thinkingConfig: Record<string, unknown> = {}
    if (!isolated && req.modelSupportsThinking) {
      if (req.showThinking) thinkingConfig['includeThoughts'] = true
      if (req.thinkingLevel) thinkingConfig['thinkingLevel'] = req.thinkingLevel.toUpperCase()
    }
    const body = JSON.stringify({
      contents: req.contents,
      ...(!isolated && req.systemInstruction
        ? { systemInstruction: { parts: [{ text: req.systemInstruction }] } }
        : {}),
      generationConfig: {
        temperature: req.temperature,
        ...(Object.keys(thinkingConfig).length > 0 ? { thinkingConfig } : {})
      },
      ...(!isolated && req.enableSearchGrounding ? { tools: [{ google_search: {} }] } : {})
    })

    const response = await geminiHttpRequest(
      req.endpoint,
      `models/${req.model}:streamGenerateContent?alt=sse`,
      { method: 'POST', signal, headers: { Accept: 'text/event-stream' }, body },
      req.fetchImpl
    ).catch((error) => {
      if (!req.signal?.aborted && connectTimeout.signal.aborted) {
        throw new Error('Gemini 连接超时（45 秒未响应），请检查网络或账号代理')
      }
      throw error
    })
    clearTimeout(connectTimer)
    signal.throwIfAborted()
    if (!response.body) throw new Error('Gemini returned an empty stream')

    req.onAccepted?.()
    const parts: GeminiContentPart[] = []
    let text = ''
    let thought = ''
    let finishReason = ''
    let grounding: GeminiGrounding = {}
    let usage: GeminiUsage | undefined

    const handle = (data: string) => {
      if (!data || data === '[DONE]') return
      let frame: GeminiSseFrame
      try {
        frame = JSON.parse(data) as GeminiSseFrame
      } catch {
        throw new Error('Invalid Gemini SSE frame')
      }
      if (frame.error) throw new Error(`Gemini stream error (HTTP ${Number(frame.error.code) || 502})`)
      if (frame.promptFeedback?.blockReason) throw new Error('Gemini blocked this prompt')
      const candidate = frame.candidates?.[0]
      let delta = ''
      for (const part of candidate?.content?.parts ?? []) {
        // Preserve signed part boundaries when replaying the model's content.
        parts.push(part)
        if (part.thought) {
          thought += part.text ?? ''
        } else {
          const piece = part.text ?? ''
          text += piece
          delta += piece
        }
      }
      if (candidate?.finishReason) finishReason = candidate.finishReason
      if (candidate?.groundingMetadata) grounding = { ...grounding, ...candidate.groundingMetadata }
      if (frame.usageMetadata) usage = { ...usage, ...frame.usageMetadata }
      if (candidate) {
        req.onProgress?.({
          text: isolated ? text : formatGeminiGroundedText(text, grounding),
          delta,
          thought: !isolated && req.showThinking ? thought : undefined
        })
      }
    }

    const reader = response.body.getReader()
    const cancel = () => {
      void reader.cancel().catch(() => undefined)
    }
    signal.addEventListener('abort', cancel, { once: true })
    const parser = new SseParser()
    const decoder = new TextDecoder()
    resetIdle()
    try {
      while (true) {
        signal.throwIfAborted()
        const chunk = await reader.read()
        if (chunk.done) break
        resetIdle()
        for (const frame of parser.frames(decoder.decode(chunk.value, { stream: true }))) {
          handle(frame.data)
        }
      }
      for (const frame of [...parser.feed(decoder.decode()), ...parser.flush()]) {
        handle(frame.data)
      }
      signal.throwIfAborted()
    } catch (error) {
      if (!req.signal?.aborted && (idle.signal.aborted || totalTimeout.signal.aborted)) {
        throw new Error('Gemini 流式响应超时（长时间未收到数据），请重试')
      }
      throw error
    } finally {
      clearTimeout(idleTimer)
      signal.removeEventListener('abort', cancel)
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }

    if (!['STOP', 'MAX_TOKENS'].includes(finishReason) || !text.trim()) {
      throw new Error(finishReason ? 'Gemini 未返回可用的文本回复' : 'Gemini stream ended before completion')
    }

    const finalText = isolated ? text : formatGeminiGroundedText(text, grounding)
    const richWidgets: GeminiSearchWidget[] | undefined =
      !isolated && grounding.searchEntryPoint?.renderedContent
        ? [
            {
              kind: 'google_search',
              widgetId: req.requestId + '_search',
              html: grounding.searchEntryPoint.renderedContent
            }
          ]
        : undefined

    return {
      text: finalText,
      ...(!isolated && req.showThinking && thought ? { thought } : {}),
      parts,
      usage,
      ...(richWidgets ? { richWidgets } : {}),
      finishReason
    }
  } finally {
    clearTimeout(connectTimer)
    clearTimeout(totalTimer)
    clearTimeout(idleTimer)
  }
}
