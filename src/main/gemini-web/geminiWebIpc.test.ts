import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GEMINI_WEB_CHANNELS, type GeminiWebSendResponse } from '@shared/ipc'

const { handle, sendAndStream, probeSession, listCookieNames } = vi.hoisted(() => ({
  handle: vi.fn(),
  sendAndStream: vi.fn(),
  probeSession: vi.fn(),
  listCookieNames: vi.fn(async () => ['SAPISID'])
}))

vi.mock('electron', () => ({
  ipcMain: { handle },
  session: { fromPartition: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => undefined }
}))

vi.mock('./geminiWebClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./geminiWebClient')>()
  return {
    ...actual,
    sendAndStreamGeminiWebMessage: sendAndStream,
    probeGeminiWebSession: probeSession,
    listGeminiWebCookieNames: listCookieNames
  }
})

vi.mock('./geminiWebLogin', () => ({
  closeGeminiWebLoginWindow: vi.fn(),
  completeGeminiWebCredentialImport: vi.fn(),
  onGeminiWebLoginEvent: vi.fn(),
  openGeminiWebLoginWindow: vi.fn()
}))

import { GeminiWebRpcError } from './geminiWebClient'
import { registerGeminiWebIpc } from './geminiWebIpc'

describe('Gemini Web sendMessage IPC attachment handling', () => {
  let sendHandler: (event: unknown, request: unknown) => Promise<GeminiWebSendResponse>
  let authStatusHandler: (event: unknown, accountId: unknown) => Promise<unknown>

  beforeAll(() => {
    registerGeminiWebIpc()
    sendHandler = handle.mock.calls.find(([channel]) => channel === GEMINI_WEB_CHANNELS.sendMessage)?.[1]
    authStatusHandler = handle.mock.calls.find(([channel]) => channel === GEMINI_WEB_CHANNELS.authStatus)?.[1]
  })

  beforeEach(() => {
    sendAndStream.mockReset()
  })

  it('allows image-only messages with empty text and forwards normalized attachments', async () => {
    sendAndStream.mockResolvedValueOnce({ sessionId: '', messageId: 'msg-1' })
    const res = await sendHandler({}, {
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-1',
      text: '',
      attachments: [{ name: 'a.png', mimeType: 'image/png', size: 8, dataBase64: 'AA==' }]
    })
    expect(res).toEqual({ ok: true, sessionId: '', messageId: 'msg-1' })
    expect(sendAndStream).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acct',
      text: '',
      attachments: [{ name: 'a.png', mimeType: 'image/png', size: 8, dataBase64: 'AA==' }]
    }))
  })

  it('rejects empty text without attachments and malformed attachment payloads before calling the client', async () => {
    await expect(sendHandler({}, { accountId: 'acct', conversationId: 'bot-1', text: '   ' }))
      .resolves.toMatchObject({ ok: false, status: 400 })
    await expect(sendHandler({}, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi',
      attachments: [{ name: 'a.png', mimeType: 'image/png', size: -1 }]
    })).resolves.toMatchObject({ ok: false, status: 400 })
    await expect(sendHandler({}, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi',
      attachments: 'not-an-array'
    })).resolves.toMatchObject({ ok: false, status: 400 })
    expect(sendAndStream).not.toHaveBeenCalled()
  })

  it('preserves GeminiWebRpcError status and attachment error codes in the IPC response', async () => {
    sendAndStream.mockRejectedValueOnce(new GeminiWebRpcError(415, 'Unsupported file', 'UNSUPPORTED_TYPE'))
    await expect(sendHandler({}, {
      accountId: 'acct',
      conversationId: 'bot-1',
      text: 'Hi',
      attachments: [{ name: 'doc.pdf', mimeType: 'application/pdf', size: 8, dataBase64: 'AA==' }]
    })).resolves.toEqual({ ok: false, status: 415, message: 'Unsupported file', code: 'UNSUPPORTED_TYPE' })
  })

  it('RHEA-789: authStatus IPC propagates redacted gatewayState, connectorState, probeReason, and diagnosticCode without secrets', async () => {
    expect(authStatusHandler).toBeTypeOf('function')

    probeSession.mockResolvedValueOnce({
      signedIn: false,
      reason: 'unauthorized',
      gatewayState: 'awaiting_auth',
      connectorState: 'auth_expired',
      diagnosticCode: 'COOKIE_MISMATCH',
      httpStatus: 401,
      redirectKind: 'cookie-mismatch',
      message: 'Gemini 网页版拒绝验证 Google 会话（HTTP 401）。'
    })
    const expiredRes = await authStatusHandler!({}, 'acct-1')
    expect(expiredRes).toMatchObject({
      accountId: 'acct-1',
      signedIn: false,
      probeReason: 'unauthorized',
      diagnosticCode: 'COOKIE_MISMATCH',
      gatewayState: 'awaiting_auth',
      connectorState: 'auth_expired',
      httpStatus: 401,
      redirectKind: 'cookie-mismatch',
      sessionCookieNames: ['SAPISID']
    })

    probeSession.mockResolvedValueOnce({
      signedIn: true,
      profile: { email: 'synth@example.com', displayName: 'Synth' },
      bootstrap: { signedIn: true, atToken: 'secret-at-token-never-returned', conversations: [], profile: {} },
      gatewayState: 'ready',
      connectorState: 'ready',
      diagnosticCode: 'OK',
      httpStatus: 200
    })
    const readyRes = await authStatusHandler!({}, 'acct-1')
    expect(readyRes).toMatchObject({
      accountId: 'acct-1',
      signedIn: true,
      diagnosticCode: 'OK',
      gatewayState: 'ready',
      connectorState: 'ready',
      httpStatus: 200
    })
    expect(JSON.stringify(readyRes)).not.toContain('secret-at-token-never-returned')
  })
})
