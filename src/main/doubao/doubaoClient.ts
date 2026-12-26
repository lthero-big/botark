import { randomUUID } from 'node:crypto'
import type {
  DoubaoBridge, DoubaoChatRequest, DoubaoChatResult, DoubaoDraft, DoubaoEvent, DoubaoMessage, DoubaoModel
} from '@shared/doubao'
import { loadAccountProxyUrl } from '../muse/accountProxy'
import { proxyFetch } from '../proxyTransport'
import {
  doubaoStreamChat,
  doubaoVerifyConnection,
  type DoubaoFetchFn
} from './doubaoHttpCore'
import {
  appendTurn, createSession, credentials, deleteSession, getContents, resolveDraft,
  type ChatTurn
} from './doubaoStore'

export {
  doubaoHttpRequest,
  doubaoStreamChat,
  doubaoVerifyConnection,
  readDoubaoBoundedBody,
  resolveDoubaoEndpointUrl
} from './doubaoHttpCore'

const runs = new Map<string, DoubaoChatRequest & { controller: AbortController }>()
type Target = Parameters<DoubaoBridge['cancelChat']>[1]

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

function makeProxyFetch(proxy: string | undefined): DoubaoFetchFn {
  return (url, init) => proxyFetch(proxy, url, init)
}

export async function verifyAndListModels(accountId: string, draft?: DoubaoDraft): Promise<DoubaoModel[]> {
  const account = resolveDraft(await credentials(accountId), draft)
  const proxy = await loadAccountProxyUrl(accountId)
  return doubaoVerifyConnection(
    { apiKey: account.apiKey },
    account.model,
    { fetchImpl: makeProxyFetch(proxy) }
  )
}

export async function isolatedDoubaoComplete(accountId: string, text: string, signal?: AbortSignal): Promise<string> {
  const result = await streamChat({
    accountId,
    conversationId: randomUUID(),
    requestId: randomUUID(),
    text,
    isolatedRun: true
  }, () => undefined, signal)
  return result.message.text
}

export async function streamChat(
  req: DoubaoChatRequest,
  emit: (event: DoubaoEvent) => void,
  externalSignal?: AbortSignal
): Promise<DoubaoChatResult> {
  if (req.isolatedRun && req.sessionId) throw new Error('Isolated Doubao run cannot reuse a session')
  if (req.isolatedRun && req.attachments?.length) throw new Error('Isolated Doubao run cannot read attachments')
  if (!req.requestId || !req.conversationId || runs.has(req.requestId)) throw new Error('Invalid Doubao run ID')
  if (!req.text.trim()) throw new Error('Doubao message is empty')
  for (const run of runs.values()) {
    if (run.accountId === req.accountId && (req.sessionId ? run.sessionId === req.sessionId :
      run.conversationId === req.conversationId)) throw new Error('Doubao 会话正在生成回复')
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
    const isolated = req.isolatedRun === true
    const history = !isolated && req.sessionId ? getContents(req.accountId, req.sessionId) : []
    const messages: ChatTurn[] = [
      ...(!isolated && account.systemInstruction ? [{ role: 'system' as const, content: account.systemInstruction }] : []),
      ...history,
      { role: 'user', content: req.text }
    ]
    let sessionId = ''
    let ids = { sessionId: '', accountId: req.accountId, requestId: req.requestId }

    const outcome = await doubaoStreamChat({
      endpoint: { apiKey: account.apiKey },
      model: account.model,
      messages: isolated ? [{ role: 'user', content: req.text }] : messages,
      temperature: account.temperature,
      isolatedRun: isolated,
      signal: runSignal,
      fetchImpl: makeProxyFetch(proxy),
      onAccepted: () => {
        sessionId = isolated
          ? ''
          : req.sessionId ?? createSession(req.accountId, req.text.trim().slice(0, 60)).id
        allocated = !isolated && !req.sessionId
        if (!isolated) run.sessionId = sessionId
        ids = { sessionId, accountId: req.accountId, requestId: req.requestId }
        emit({ ...ids, type: 'accepted' })
      },
      onProgress: ({ text }) => {
        emit({ ...ids, type: 'progress', text })
      }
    })

    const message: DoubaoMessage = {
      id: req.requestId,
      role: 'bot',
      text: outcome.text,
      createdAt: Date.now(),
      usage: outcome.usage
    }
    if (isolated) {
      committed = true
      return { sessionId: '', message }
    }
    appendTurn(req.accountId, sessionId, [
      { content: { role: 'user', content: req.text }, message: {
        id: req.userMessageId ?? randomUUID(), text: req.text, role: 'user', createdAt: Date.now()
      } },
      { content: { role: 'assistant', content: outcome.text }, message }
    ])
    committed = true
    return { sessionId, message }
  } finally {
    controller.abort()
    runs.delete(req.requestId)
    if (allocated && !committed && run.sessionId) deleteSession(req.accountId, run.sessionId)
  }
}
