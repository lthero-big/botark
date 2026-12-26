/**
 * Zero-dependency RFC 6455 WebSocket / WSS transport helper (Node 22 stdlib only).
 *
 * Used by `StandaloneHubServer` for foreground real-time push (`/api/hub/v1/ws`) and
 * by `hubSuite.ts` for real loopback WS/WSS integration tests without requiring external
 * npm packages (keeps `node --test scripts/test-hub-prototype.ts` 100% dependency-free).
 *
 * Wire-compatible with standard RFC 6455 clients: OkHttp WebSocket (Android),
 * URLSessionWebSocketTask (iOS), browser WebSocket, and Node `ws`.
 */
import { createHash, randomBytes } from 'node:crypto'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 1024 * 1024

export const WS_OPCODE_CONT = 0x0
export const WS_OPCODE_TEXT = 0x1
export const WS_OPCODE_BINARY = 0x2
export const WS_OPCODE_CLOSE = 0x8
export const WS_OPCODE_PING = 0x9
export const WS_OPCODE_PONG = 0xa

export function computeWebSocketAccept(secWebSocketKey: string): string {
  return createHash('sha1').update(`${secWebSocketKey.trim()}${WS_GUID}`, 'utf8').digest('base64')
}

export function encodeWsFrame(
  opcode: number,
  payload: Buffer,
  options: { mask?: boolean; fin?: boolean } = {}
): Buffer {
  const finBit = (options.fin ?? true) ? 0x80 : 0x00
  const maskBit = options.mask ? 0x80 : 0x00
  const len = payload.length

  let headerLen = 2
  if (len >= 126 && len <= 0xffff) headerLen += 2
  else if (len > 0xffff) headerLen += 8
  if (options.mask) headerLen += 4

  const frame = Buffer.allocUnsafe(headerLen + len)
  frame[0] = finBit | (opcode & 0x0f)

  let offset = 2
  if (len < 126) {
    frame[1] = maskBit | len
  } else if (len <= 0xffff) {
    frame[1] = maskBit | 126
    frame.writeUInt16BE(len, 2)
    offset = 4
  } else {
    frame[1] = maskBit | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
    offset = 10
  }

  if (options.mask) {
    const maskKey = randomBytes(4)
    maskKey.copy(frame, offset)
    offset += 4
    for (let i = 0; i < len; i++) {
      frame[offset + i] = payload[i]! ^ maskKey[i & 3]!
    }
  } else {
    payload.copy(frame, offset)
  }
  return frame
}

export function encodeClosePayload(code: number, reason = ''): Buffer {
  const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123)
  const buf = Buffer.allocUnsafe(2 + reasonBuf.length)
  buf.writeUInt16BE(code, 0)
  reasonBuf.copy(buf, 2)
  return buf
}

interface ParsedWsFrame {
  fin: boolean
  opcode: number
  masked: boolean
  payload: Buffer
  consumed: number
}

function tryParseWsFrame(buffer: Buffer, requireMasked: boolean): ParsedWsFrame | 'incomplete' | 'protocol_error' {
  if (buffer.length < 2) return 'incomplete'
  const b0 = buffer[0]!
  const b1 = buffer[1]!
  const fin = (b0 & 0x80) !== 0
  const rsv = b0 & 0x70
  if (rsv !== 0) return 'protocol_error'
  const opcode = b0 & 0x0f
  const masked = (b1 & 0x80) !== 0
  if (requireMasked && !masked) return 'protocol_error'

  let payloadLen = b1 & 0x7f
  let offset = 2
  if (payloadLen === 126) {
    if (buffer.length < 4) return 'incomplete'
    payloadLen = buffer.readUInt16BE(2)
    offset = 4
  } else if (payloadLen === 127) {
    if (buffer.length < 10) return 'incomplete'
    const bigLen = buffer.readBigUInt64BE(2)
    if (bigLen > BigInt(MAX_FRAME_BYTES)) return 'protocol_error'
    payloadLen = Number(bigLen)
    offset = 10
  }

  if (payloadLen > MAX_FRAME_BYTES) return 'protocol_error'
  const maskOffset = offset
  if (masked) offset += 4
  if (buffer.length < offset + payloadLen) return 'incomplete'

  const payload = Buffer.allocUnsafe(payloadLen)
  if (masked) {
    const m0 = buffer[maskOffset]!
    const m1 = buffer[maskOffset + 1]!
    const m2 = buffer[maskOffset + 2]!
    const m3 = buffer[maskOffset + 3]!
    const mask = [m0, m1, m2, m3]
    for (let i = 0; i < payloadLen; i++) {
      payload[i] = buffer[offset + i]! ^ mask[i & 3]!
    }
  } else {
    buffer.copy(payload, 0, offset, offset + payloadLen)
  }

  return {
    fin,
    opcode,
    masked,
    payload,
    consumed: offset + payloadLen
  }
}

export interface Rfc6455ConnectionHandlers {
  onText?: (text: string) => void
  onClose?: (code: number, reason: string) => void
  onError?: (error: Error) => void
}

export class Rfc6455Connection {
  private readonly socket: Duplex
  private readonly isServer: boolean
  private readonly handlers: Rfc6455ConnectionHandlers
  private recvBuf: Buffer = Buffer.alloc(0)
  private fragOpcode: number | null = null
  private fragChunks: Buffer[] = []
  private _closed = false
  private _closeCode = 1006
  private _closeReason = ''

  constructor(
    socket: Duplex,
    options: { isServer: boolean; initialHead?: Buffer },
    handlers: Rfc6455ConnectionHandlers = {}
  ) {
    this.socket = socket
    this.isServer = options.isServer
    this.handlers = handlers

    this.socket.on('data', (chunk: Buffer) => this.handleData(chunk))
    this.socket.on('close', () => this.finishClose(this._closeCode, this._closeReason))
    this.socket.on('error', (err) => {
      if (!this._closed) this.handlers.onError?.(err)
      this.finishClose(1006, err.message)
    })

    if (options.initialHead && options.initialHead.length > 0) {
      this.handleData(options.initialHead)
    }
  }

  get closed(): boolean {
    return this._closed
  }

  sendText(text: string): boolean {
    if (this._closed || this.socket.destroyed) return false
    const frame = encodeWsFrame(WS_OPCODE_TEXT, Buffer.from(text, 'utf8'), {
      mask: !this.isServer
    })
    return this.socket.write(frame)
  }

  sendJson(payload: unknown): boolean {
    return this.sendText(JSON.stringify(payload))
  }

  ping(payload = ''): boolean {
    if (this._closed || this.socket.destroyed) return false
    const frame = encodeWsFrame(WS_OPCODE_PING, Buffer.from(payload, 'utf8'), {
      mask: !this.isServer
    })
    return this.socket.write(frame)
  }

  close(code = 1000, reason = ''): void {
    if (this._closed) return
    this._closeCode = code
    this._closeReason = reason
    if (!this.socket.destroyed) {
      try {
        const frame = encodeWsFrame(WS_OPCODE_CLOSE, encodeClosePayload(code, reason), {
          mask: !this.isServer
        })
        this.socket.write(frame, () => {
          this.socket.end()
        })
      } catch {
        this.socket.destroy()
      }
    }
    this.finishClose(code, reason)
  }

  private finishClose(code: number, reason: string): void {
    if (this._closed) return
    this._closed = true
    this._closeCode = code
    this._closeReason = reason
    this.handlers.onClose?.(code, reason)
  }

  private handleData(chunk: Buffer): void {
    if (this._closed) return
    this.recvBuf = this.recvBuf.length === 0 ? chunk : Buffer.concat([this.recvBuf, chunk])

    while (!this._closed && this.recvBuf.length > 0) {
      const parsed = tryParseWsFrame(this.recvBuf, this.isServer)
      if (parsed === 'incomplete') return
      if (parsed === 'protocol_error') {
        this.close(1002, 'protocol_error')
        return
      }
      this.recvBuf = this.recvBuf.subarray(parsed.consumed)

      if (parsed.opcode === WS_OPCODE_PING) {
        if (!this.socket.destroyed) {
          this.socket.write(
            encodeWsFrame(WS_OPCODE_PONG, parsed.payload, { mask: !this.isServer })
          )
        }
        continue
      }
      if (parsed.opcode === WS_OPCODE_PONG) {
        continue
      }
      if (parsed.opcode === WS_OPCODE_CLOSE) {
        const code = parsed.payload.length >= 2 ? parsed.payload.readUInt16BE(0) : 1005
        const reason = parsed.payload.length > 2 ? parsed.payload.subarray(2).toString('utf8') : ''
        this.close(code, reason)
        return
      }

      if (parsed.opcode === WS_OPCODE_CONT) {
        if (this.fragOpcode === null) {
          this.close(1002, 'unexpected_continuation')
          return
        }
        this.fragChunks.push(parsed.payload)
        if (parsed.fin) {
          const full = Buffer.concat(this.fragChunks)
          const op = this.fragOpcode
          this.fragOpcode = null
          this.fragChunks = []
          if (op === WS_OPCODE_TEXT) this.handlers.onText?.(full.toString('utf8'))
        }
        continue
      }

      if (parsed.opcode === WS_OPCODE_TEXT || parsed.opcode === WS_OPCODE_BINARY) {
        if (!parsed.fin) {
          this.fragOpcode = parsed.opcode
          this.fragChunks = [parsed.payload]
          continue
        }
        if (parsed.opcode === WS_OPCODE_TEXT) {
          this.handlers.onText?.(parsed.payload.toString('utf8'))
        }
      }
    }
  }
}

export function writeHttpUpgradeRejection(
  socket: Duplex,
  status: number,
  statusText: string,
  body: Record<string, unknown>
): void {
  const json = JSON.stringify(body)
  const raw =
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    `Content-Type: application/json; charset=utf-8\r\n` +
    `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n` +
    `Cache-Control: no-store\r\n` +
    `Connection: close\r\n\r\n` +
    json
  socket.write(raw, () => socket.end())
}

export function acceptWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: { selectedProtocol?: string } = {},
  handlers: Rfc6455ConnectionHandlers = {}
): Rfc6455Connection {
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || !key.trim()) {
    throw new Error('Missing Sec-WebSocket-Key header')
  }
  const accept = computeWebSocketAccept(key)
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`
  ]
  if (options.selectedProtocol) {
    lines.push(`Sec-WebSocket-Protocol: ${options.selectedProtocol}`)
  }
  socket.write(`${lines.join('\r\n')}\r\n\r\n`)
  return new Rfc6455Connection(socket, { isServer: true, initialHead: head }, handlers)
}

export interface TestWsClientHandle {
  readonly connection: Rfc6455Connection
  readonly messages: Array<Record<string, unknown>>
  readonly closedPromise: Promise<{ code: number; reason: string }>
  sendJson(payload: unknown): void
  waitForMessage(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number
  ): Promise<Record<string, unknown>>
  close(code?: number, reason?: string): void
}

export interface WsConnectError extends Error {
  readonly statusCode: number
  readonly body: Record<string, unknown> | null
}

/**
 * Real RFC 6455 client over Node `http`/`https` supporting custom `Authorization` / `X-Hub-Ws-Ticket`
 * / `Sec-WebSocket-Protocol` headers (for real loopback WS/WSS integration tests).
 */
export function connectRfc6455WebSocket(
  wsUrl: string,
  options: {
    headers?: Record<string, string>
    protocols?: string[]
    ca?: string | Buffer
    rejectUnauthorized?: boolean
  } = {}
): Promise<TestWsClientHandle> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl)
    const isSecure = parsed.protocol === 'wss:' || parsed.protocol === 'https:'
    const key = randomBytes(16).toString('base64')
    const expectedAccept = computeWebSocketAccept(key)

    const headers: Record<string, string> = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
      ...(options.protocols && options.protocols.length > 0
        ? { 'Sec-WebSocket-Protocol': options.protocols.join(', ') }
        : {}),
      ...(options.headers ?? {})
    }

    const req = isSecure
      ? httpsRequest({
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          headers,
          ...(options.ca ? { ca: options.ca } : {}),
          ...(options.rejectUnauthorized !== undefined
            ? { rejectUnauthorized: options.rejectUnauthorized }
            : {})
        })
      : httpRequest({
          hostname: parsed.hostname,
          port: parsed.port || 80,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          headers
        })

    req.once('error', reject)
    req.once('response', (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: Record<string, unknown> | null = null
        try {
          body = JSON.parse(raw) as Record<string, unknown>
        } catch {
          body = null
        }
        const err = Object.assign(
          new Error(`WebSocket upgrade rejected with HTTP ${res.statusCode ?? 0}`),
          { statusCode: res.statusCode ?? 0, body }
        ) as WsConnectError
        reject(err)
      })
    })

    req.once('upgrade', (res, socket, head) => {
      const accept = res.headers['sec-websocket-accept']
      if (accept !== expectedAccept) {
        socket.destroy()
        reject(new Error('Invalid Sec-WebSocket-Accept header'))
        return
      }

      const messages: Array<Record<string, unknown>> = []
      const waiters: Array<{
        predicate: (msg: Record<string, unknown>) => boolean
        resolve: (msg: Record<string, unknown>) => void
        reject: (err: Error) => void
        timer: ReturnType<typeof setTimeout>
      }> = []

      let resolveClosed!: (info: { code: number; reason: string }) => void
      const closedPromise = new Promise<{ code: number; reason: string }>((r) => {
        resolveClosed = r
      })

      const conn = new Rfc6455Connection(
        socket,
        { isServer: false, initialHead: head },
        {
          onText: (text) => {
            try {
              const parsedMsg = JSON.parse(text) as Record<string, unknown>
              messages.push(parsedMsg)
              for (let i = waiters.length - 1; i >= 0; i--) {
                const w = waiters[i]!
                if (w.predicate(parsedMsg)) {
                  clearTimeout(w.timer)
                  waiters.splice(i, 1)
                  w.resolve(parsedMsg)
                }
              }
            } catch {
              /* ignore non-JSON frame */
            }
          },
          onClose: (code, reason) => {
            resolveClosed({ code, reason })
            while (waiters.length > 0) {
              const w = waiters.pop()!
              clearTimeout(w.timer)
              w.reject(new Error(`WebSocket closed before expected message (code=${code}, reason=${reason})`))
            }
          }
        }
      )

      resolve({
        connection: conn,
        messages,
        closedPromise,
        sendJson: (payload: unknown) => {
          conn.sendJson(payload)
        },
        waitForMessage: (predicate, timeoutMs = 3000) => {
          const existing = messages.find(predicate)
          if (existing) return Promise.resolve(existing)
          if (conn.closed) {
            return Promise.reject(new Error('WebSocket already closed'))
          }
          return new Promise((resMsg, rejMsg) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === resMsg)
              if (idx >= 0) waiters.splice(idx, 1)
              rejMsg(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`))
            }, timeoutMs)
            waiters.push({ predicate, resolve: resMsg, reject: rejMsg, timer })
          })
        },
        close: (code = 1000, reason = '') => conn.close(code, reason)
      })
    })

    req.end()
  })
}
