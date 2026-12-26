import { randomUUID } from 'node:crypto'
import type {
  GeminiBridge, GeminiChatRequest, GeminiChatResult, GeminiDraft, GeminiEvent, GeminiMessage,
  GeminiModel
} from '@shared/gemini'
import { loadAccountProxyUrl } from '../muse/accountProxy'
import { proxyFetch } from '../proxyTransport'
import {
  buildGeminiUserContent,
  geminiFetchModels,
  geminiStreamGenerate,
  type GeminiFetchFn
} from './geminiHttpCore'
import {
  appendTurn, createSession, deleteSession, credentials, fallbackModels, getContents, resolveDraft
} from './geminiStore'

export {
  buildGeminiUserContent,
  formatGeminiGroundedText,
  geminiFetchModels,
  geminiHttpRequest,
  geminiStreamGenerate,
  normalizeGeminiBaseUrl
} from './geminiHttpCore'

type Account = ReturnType<typeof resolveDraft>
const runs = new Map<string, GeminiChatRequest & { controller: AbortController }>()
type Target = Parameters<GeminiBridge['cancelChat']>[1]

export function stopRun(accountId: string, target: Target) {
  for (const run of runs.values()) {
    if (run.accountId !== accountId) continue
    const matches = 'requestId' in target ? run.requestId === target.requestId :
      run.conversationId === target.conversationId && (!target.sessionId || run.sessionId === target.sessionId)
    if (matches) run.controller.abort()
  }
}
export function cancelAccountRuns(accountId: string) {
  for (const run of runs.values()) if (accountId === '*' || run.accountId === accountId) run.controller.abort()
}

function makeProxyFetch(proxy: string | undefined): GeminiFetchFn {
  return (url, init) => proxyFetch(proxy, url, init)
}

export async function verifyAndListModels(accountId: string, draft?: GeminiDraft): Promise<GeminiModel[]> {
  const account = resolveDraft(await credentials(accountId), draft)
  return listModels(accountId, account)
}

export async function listModels(accountId: string, account: Account): Promise<GeminiModel[]> {
  const proxy = await loadAccountProxyUrl(accountId)
  return geminiFetchModels(
    { baseUrl: account.baseUrl, apiKey: account.apiKey },
    { fetchImpl: makeProxyFetch(proxy), fallbackModels }
  )
}

export async function isolatedGeminiComplete(accountId: string, text: string, signal?: AbortSignal): Promise<string> {
  const result = await streamChat({
    accountId,
    conversationId: randomUUID(),
    requestId: randomUUID(),
    text,
    isolatedRun: true
  }, () => undefined, signal)
  return result.message.text
}

export async function streamChat(req: GeminiChatRequest, emit: (event: GeminiEvent) => void, externalSignal?: AbortSignal): Promise<GeminiChatResult> {
  if (req.isolatedRun && req.sessionId) throw new Error('Isolated Gemini run cannot reuse a session')
  if (req.isolatedRun && req.attachments?.length) throw new Error('Isolated Gemini run cannot read attachments')
  if (!req.requestId || !req.conversationId || runs.has(req.requestId)) throw new Error('Invalid Gemini run ID')
  for (const run of runs.values()) {
    if (run.accountId === req.accountId && (req.sessionId ? run.sessionId === req.sessionId :
      run.conversationId === req.conversationId)) throw new Error('Gemini 会话正在生成回复')
  }
  const controller = new AbortController()
  const run = { ...req, controller }
  runs.set(req.requestId, run)
  let allocated = false
  let committed = false
  const runSignal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal
  try {
    const account = resolveDraft(await credentials(req.accountId))
    const proxy = await loadAccountProxyUrl(req.accountId)
    runSignal.throwIfAborted()
    const user = buildGeminiUserContent(req.text, req.attachments)
    const isolated = req.isolatedRun === true
    const history = !isolated && req.sessionId ? getContents(req.accountId, req.sessionId) : []
    const createdAt = Date.now()
    let sessionId = ''
    let ids = { sessionId: '', accountId: req.accountId, requestId: req.requestId }
    const modelSupportsThinking = Boolean(account.models.find((m) => m.id === account.model)?.thinking)

    const outcome = await geminiStreamGenerate({
      endpoint: { baseUrl: account.baseUrl, apiKey: account.apiKey },
      model: account.model,
      contents: [...history, user],
      systemInstruction: account.systemInstruction,
      temperature: account.temperature,
      showThinking: account.showThinking,
      modelSupportsThinking,
      enableSearchGrounding: account.enableSearchGrounding,
      isolatedRun: isolated,
      requestId: req.requestId,
      signal: runSignal,
      fetchImpl: makeProxyFetch(proxy),
      onAccepted: () => {
        sessionId = isolated
          ? ''
          : req.sessionId ?? createSession(req.accountId, req.text.trim().slice(0, 60) || req.attachments?.[0]?.name).id
        allocated = !isolated && !req.sessionId
        if (!isolated) run.sessionId = sessionId
        ids = { sessionId, accountId: req.accountId, requestId: req.requestId }
        emit({ ...ids, type: 'accepted' })
      },
      onProgress: ({ text, thought }) => {
        emit({
          ...ids,
          type: 'progress',
          text,
          thought
        })
      }
    })

    const message: GeminiMessage = {
      id: req.requestId,
      role: 'bot',
      text: outcome.text,
      createdAt: Date.now(),
      usage: outcome.usage,
      ...(outcome.thought ? { thought: outcome.thought } : {}),
      ...(outcome.richWidgets ? { richWidgets: outcome.richWidgets } : {})
    }
    if (isolated) {
      committed = true
      return { sessionId: '', message }
    }
    appendTurn(req.accountId, sessionId, [
      { content: user, message: {
        id: req.userMessageId ?? randomUUID(), text: req.text, role: 'user', createdAt,
        attachments: req.attachments?.map(({ dataBase64: _payload, ...meta }) => meta)
      } },
      { content: { role: 'model', parts: outcome.parts }, message }
    ])
    committed = true
    return { sessionId, message }
  } finally {
    controller.abort()
    runs.delete(req.requestId)
    if (allocated && !committed && run.sessionId) deleteSession(req.accountId, run.sessionId)
  }
}
