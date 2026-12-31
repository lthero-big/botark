import { randomBytes } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type { TLSSocket } from 'node:tls'
import type {
  ExecutionNodeOnlineStatus,
  HubExecutionNodeStatus,
  HubHandshakeInfo,
  HubProfileKind
} from '@shared/hub/types'
import { MANAGE_CAPABILITY } from '@shared/manageSync'
import {
  normalizeCertFingerprintSha256,
  validateDesktopServerEndpoint,
  type DesktopServerCompatibilityView,
  type DesktopServerTestConnectionResult
} from '@shared/desktopServerBridge'

// Node pools sockets by origin and TLS options. Keep the per-Hub limit across all callers.
export const hubHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4, maxCachedSessions: 0 })

export const claimHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 1, maxCachedSessions: 0 })

const DEFAULT_REQUEST_TIMEOUT_MS = 8_000
const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_BINARY_RESPONSE_BYTES = 20 * 1024 * 1024

export interface LowLevelHubResponse {
  readonly statusCode: number
  readonly contentType?: string
  readonly body: Record<string, unknown>
  readonly rawBuffer?: Buffer
  readonly latencyMs: number
  readonly tlsProtocol?: string
  readonly certPinVerified?: boolean
}

export interface SecureHubRequestOptions {
  readonly endpointUrl: string
  readonly kind?: HubProfileKind
  readonly allowIsolatedLoopback?: boolean
  readonly legacyLanOptInConfirmed?: boolean
  readonly trustedCertPinSha256?: string
  readonly path: string
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  readonly headers?: Record<string, string>
  readonly jsonBody?: Record<string, unknown>
  /** Sent as it is, for the chunks of a copy. */
  readonly rawBody?: Buffer
  readonly responseType?: 'json' | 'binary'
  readonly longPollClaim?: boolean
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export class DesktopHubTransportError extends Error {
  readonly code: string
  readonly statusCode?: number
  /** Preserved authoritative server error code (e.g. `RUN_ALREADY_TERMINAL`, `LEASE_EXPIRED`, `RHEA-941 P2 #2`). */
  readonly serverCode?: string

  constructor(code: string, message: string, statusCode?: number, serverCode?: string) {
    super(message)
    this.name = 'DesktopHubTransportError'
    this.code = code
    this.statusCode = statusCode
    this.serverCode = serverCode
  }
}

export async function sendSecureHubJsonRequest(
  options: SecureHubRequestOptions
): Promise<LowLevelHubResponse> {
  if (options.signal?.aborted) {
    throw new DesktopHubTransportError('aborted', 'Hub request was aborted before dispatch.')
  }

  const endpointCheck = validateDesktopServerEndpoint({
    endpointUrl: options.endpointUrl,
    kind: options.kind,
    allowIsolatedLoopback: options.allowIsolatedLoopback,
    legacyLanOptInConfirmed: options.legacyLanOptInConfirmed
  })
  if (!endpointCheck.ok) {
    throw new DesktopHubTransportError(
      endpointCheck.detailCode ?? endpointCheck.code,
      endpointCheck.message
    )
  }

  let expectedPin: string | null = null
  if (options.trustedCertPinSha256 && options.trustedCertPinSha256.trim()) {
    expectedPin = normalizeCertFingerprintSha256(options.trustedCertPinSha256)
    if (!expectedPin) {
      throw new DesktopHubTransportError(
        'invalid_cert_pin',
        'trustedCertPinSha256 must be a valid SHA-256 hex fingerprint.'
      )
    }
  }

  const targetUrl = new URL(options.path, endpointCheck.normalizedOrigin)
  // Strict origin lock: ensure path parsing could never redirect to another origin/host.
  if (targetUrl.origin !== endpointCheck.normalizedOrigin) {
    throw new DesktopHubTransportError(
      'origin_mismatch',
      'Resolved Hub request origin escaped the authorized profile origin.'
    )
  }

  const isHttps = targetUrl.protocol === 'https:'
  const payload = options.rawBody ??
    (options.jsonBody ? Buffer.from(JSON.stringify(options.jsonBody), 'utf8') : undefined)
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, 30_000))
  const responseType = options.responseType ?? 'json'
  const maxBytes = responseType === 'binary' ? MAX_BINARY_RESPONSE_BYTES : MAX_JSON_RESPONSE_BYTES
  const startedAt = Date.now()

  const headerEntries = new Map<string, [string, string]>()
  headerEntries.set('accept', ['Accept', responseType === 'binary' ? '*/*' : 'application/json'])
  if (options.headers) {
    for (const [rawKey, rawVal] of Object.entries(options.headers)) {
      const lower = rawKey.trim().toLowerCase()
      if (!lower) continue
      headerEntries.set(lower, [rawKey.trim(), rawVal])
    }
  }
  if (payload) {
    // Lock single canonical Content-Type & Content-Length when sending a payload.
    headerEntries.set('content-type', ['Content-Type', options.rawBody ? 'application/octet-stream' : 'application/json'])
    headerEntries.set('content-length', ['Content-Length', String(payload.byteLength)])
  }
  const headers: Record<string, string> = {}
  for (const [canonicalKey, value] of headerEntries.values()) {
    headers[canonicalKey] = value
  }

  return new Promise<LowLevelHubResponse>((resolve, reject) => {
    let settled = false
    let tlsProtocol: string | undefined
    let certPinVerified: boolean | undefined

    const cleanupSignal = () => {
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort)
      }
    }

    const finishReject = (err: Error) => {
      if (settled) return
      settled = true
      cleanupSignal()
      reject(err)
    }

    const onResponse = (res: http.IncomingMessage) => {
      const statusCode = res.statusCode ?? 0
      // Strictly forbid HTTP 3xx redirects to prevent cross-origin SSRF or credential leakage.
      if (statusCode >= 300 && statusCode < 400) {
        res.destroy()
        finishReject(
          new DesktopHubTransportError(
            'redirect_forbidden',
            `HTTP ${statusCode} redirect is forbidden on controlled Hub transport.`,
            statusCode
          )
        )
        return
      }

      if (isHttps) {
        const tlsSocket = res.socket as TLSSocket | undefined
        tlsProtocol = tlsSocket?.getProtocol?.() ?? undefined
        if (expectedPin) {
          const peerCert = tlsSocket?.getPeerCertificate?.()
          const actualPin = peerCert?.fingerprint256
            ? normalizeCertFingerprintSha256(peerCert.fingerprint256)
            : null
          if (!actualPin || actualPin !== expectedPin) {
            res.destroy()
            finishReject(
              new DesktopHubTransportError(
                'cert_pin_mismatch',
                'Remote Hub TLS certificate SHA-256 fingerprint does not match trustedCertPinSha256.'
              )
            )
            return
          }
          certPinVerified = true
        }
      }

      const contentType = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : undefined
      const chunks: Buffer[] = []
      let totalBytes = 0
      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.byteLength
        if (totalBytes > maxBytes) {
          res.destroy()
          finishReject(
            new DesktopHubTransportError(
              'response_too_large',
              `Hub response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`
            )
          )
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (settled) return
        settled = true
        cleanupSignal()
        const latencyMs = Math.max(0, Date.now() - startedAt)
        const rawBuffer = Buffer.concat(chunks)

        if (responseType === 'binary' && statusCode >= 200 && statusCode < 300) {
          resolve({
            statusCode,
            contentType,
            body: {},
            rawBuffer,
            latencyMs,
            tlsProtocol,
            certPinVerified
          })
          return
        }

        const rawText = rawBuffer.toString('utf8').trim()
        let body: Record<string, unknown> = {}
        if (rawText) {
          try {
            const parsed = JSON.parse(rawText) as unknown
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              body = parsed as Record<string, unknown>
            }
          } catch {
            if (responseType === 'binary') {
              body = { message: rawText.slice(0, 300) }
            } else {
              finishReject(
                new DesktopHubTransportError(
                  'invalid_json_response',
                  `Hub returned malformed JSON (HTTP ${statusCode}).`,
                  statusCode
                )
              )
              return
            }
          }
        }
        resolve({
          statusCode,
          contentType,
          body,
          latencyMs,
          tlsProtocol,
          certPinVerified
        })
      })
      res.on('error', (error) => {
        finishReject(new DesktopHubTransportError('network_error', error.message))
      })
    }

    const req = isHttps
      ? https.request(
          targetUrl,
          {
            method: options.method,
            headers,
            timeout: timeoutMs,
            agent: options.longPollClaim ? claimHttpsAgent : hubHttpsAgent,
            // Strict TLS 1.3 and strict certificate validation (fail-closed; never bypassable).
            minVersion: 'TLSv1.3',
            rejectUnauthorized: true
          },
          onResponse
        )
      : http.request(
          targetUrl,
          {
            method: options.method,
            headers,
            timeout: timeoutMs
          },
          onResponse
        )

    const onAbort = () => {
      req.destroy()
      finishReject(new DesktopHubTransportError('aborted', 'Hub request was aborted due to scope switch or cancellation.'))
    }
    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    req.on('timeout', () => {
      req.destroy()
      finishReject(new DesktopHubTransportError('timeout', `Hub request timed out after ${timeoutMs}ms.`))
    })
    req.on('error', (error) => {
      finishReject(new DesktopHubTransportError('network_error', error.message))
    })

    if (payload) req.write(payload)
    req.end()
  })
}

function parseHandshakeInfo(body: Record<string, unknown>): HubHandshakeInfo | null {
  const candidate =
    body['handshake'] && typeof body['handshake'] === 'object' && !Array.isArray(body['handshake'])
      ? (body['handshake'] as Record<string, unknown>)
      : body

  if (
    typeof candidate['hubId'] !== 'string' ||
    typeof candidate['protocolVersion'] !== 'string' ||
    typeof candidate['minClientVersion'] !== 'string'
  ) {
    return null
  }

  return {
    hubId: candidate['hubId'],
    hubVersion: typeof candidate['hubVersion'] === 'string' ? candidate['hubVersion'] : '0.0.0',
    protocolVersion: candidate['protocolVersion'],
    supportedProtocolVersions: Array.isArray(candidate['supportedProtocolVersions'])
      ? candidate['supportedProtocolVersions'].map(String)
      : [candidate['protocolVersion']],
    minClientVersion: candidate['minClientVersion'],
    ...(typeof candidate['recommendedClientVersion'] === 'string'
      ? { recommendedClientVersion: candidate['recommendedClientVersion'] }
      : {}),
    readOnlyDegradedSupported: Boolean(candidate['readOnlyDegradedSupported']),
    ...(Array.isArray(candidate['capabilities'])
      ? { capabilities: candidate['capabilities'].map(String) }
      : {}),
    ...(typeof candidate['wsPath'] === 'string' ? { wsPath: candidate['wsPath'] } : {}),
    ...(typeof candidate['serverTimeMs'] === 'number' ? { serverTimeMs: candidate['serverTimeMs'] } : {}),
    ...(typeof candidate['publicOrigin'] === 'string'
      ? { publicOrigin: candidate['publicOrigin'] }
      : candidate['publicOrigin'] === null
        ? { publicOrigin: null }
        : {})
  }
}

function parseCompatibility(body: Record<string, unknown>): DesktopServerCompatibilityView | undefined {
  const compat = body['compatibility']
  if (!compat || typeof compat !== 'object' || Array.isArray(compat)) return undefined
  const rec = compat as Record<string, unknown>
  if (typeof rec['compatible'] !== 'boolean' || typeof rec['minClientVersion'] !== 'string') {
    return undefined
  }
  return {
    compatible: rec['compatible'],
    upgradeRequired: Boolean(rec['upgradeRequired']),
    mode: typeof rec['mode'] === 'string' ? rec['mode'] : 'unknown',
    reasonCode: typeof rec['reasonCode'] === 'string' ? rec['reasonCode'] : 'unknown',
    minClientVersion: rec['minClientVersion']
  }
}

export interface ProbeHubHealthParams {
  readonly expectedHubId?: string
  readonly endpointUrl: string
  readonly kind?: HubProfileKind
  readonly allowIsolatedLoopback?: boolean
  readonly legacyLanOptInConfirmed?: boolean
  readonly trustedCertPinSha256?: string
  readonly clientVersion?: string
  readonly capabilities?: readonly string[]
  readonly timeoutMs?: number
  readonly now?: () => number
}

export async function probeHubHealth(
  params: ProbeHubHealthParams
): Promise<DesktopServerTestConnectionResult> {
  const endpointCheck = validateDesktopServerEndpoint({
    endpointUrl: params.endpointUrl,
    kind: params.kind,
    allowIsolatedLoopback: params.allowIsolatedLoopback,
    legacyLanOptInConfirmed: params.legacyLanOptInConfirmed
  })
  if (!endpointCheck.ok) {
    return {
      ok: false,
      hubId: params.expectedHubId,
      errorCode: endpointCheck.detailCode ?? endpointCheck.code,
      errorMessage: endpointCheck.message
    }
  }

  try {
    const query = params.clientVersion
      ? `?clientVersion=${encodeURIComponent(params.clientVersion)}`
      : ''
    const probeHeaders: Record<string, string> = {}
    if (params.clientVersion) probeHeaders['X-Client-Version'] = params.clientVersion
    if (params.capabilities && params.capabilities.length > 0) {
      probeHeaders['X-Hub-Capabilities'] = params.capabilities.join(',')
    }
    const response = await sendSecureHubJsonRequest({
      endpointUrl: endpointCheck.normalizedOrigin,
      kind: params.kind,
      allowIsolatedLoopback: params.allowIsolatedLoopback,
      legacyLanOptInConfirmed: params.legacyLanOptInConfirmed,
      trustedCertPinSha256: params.trustedCertPinSha256,
      path: `/api/hub/v1/health${query}`,
      method: 'GET',
      headers: Object.keys(probeHeaders).length > 0 ? probeHeaders : undefined,
      timeoutMs: params.timeoutMs
    })

    if (response.statusCode < 200 || response.statusCode >= 300) {
      return {
        ok: false,
        hubId: params.expectedHubId,
        domain: endpointCheck.domain,
        latencyMs: response.latencyMs,
        enforcedMinTlsVersion: endpointCheck.enforcedMinTlsVersion,
        errorCode:
          typeof response.body['code'] === 'string'
            ? response.body['code']
            : `http_${response.statusCode}`,
        errorMessage:
          typeof response.body['message'] === 'string'
            ? response.body['message']
            : `Hub health check failed with HTTP ${response.statusCode}.`
      }
    }

    const handshake = parseHandshakeInfo(response.body)
    if (!handshake) {
      return {
        ok: false,
        hubId: params.expectedHubId,
        domain: endpointCheck.domain,
        latencyMs: response.latencyMs,
        enforcedMinTlsVersion: endpointCheck.enforcedMinTlsVersion,
        errorCode: 'invalid_handshake',
        errorMessage: 'Hub /api/hub/v1/health response did not contain a valid HubHandshakeInfo payload.'
      }
    }

    if (params.expectedHubId && handshake.hubId !== params.expectedHubId) {
      return {
        ok: false,
        hubId: params.expectedHubId,
        domain: endpointCheck.domain,
        latencyMs: response.latencyMs,
        enforcedMinTlsVersion: endpointCheck.enforcedMinTlsVersion,
        errorCode: 'hub_identity_mismatch',
        errorMessage: `Hub identity mismatch: profile expects "${params.expectedHubId}" but remote endpoint advertised "${handshake.hubId}".`
      }
    }

    const nowMs = (params.now ?? Date.now)()
    const serverTimeMs = handshake.serverTimeMs
    const clockSkewMs = typeof serverTimeMs === 'number' ? serverTimeMs - nowMs : undefined
    const compatibility = parseCompatibility(response.body)
    const wsPath = handshake.wsPath || '/api/hub/v1/ws'
    const wsUrl = `${endpointCheck.wsOrigin}${wsPath.startsWith('/') ? wsPath : `/${wsPath}`}`

    const authMeta =
      response.body['auth'] && typeof response.body['auth'] === 'object' && !Array.isArray(response.body['auth'])
        ? (response.body['auth'] as Record<string, unknown>)
        : undefined
    const hubUpdatedAt =
      typeof response.body['hubUpdatedAt'] === 'string'
        ? response.body['hubUpdatedAt']
        : typeof response.body['updatedAt'] === 'string'
          ? response.body['updatedAt']
          : typeof response.body['builtAt'] === 'string'
            ? response.body['builtAt']
            : undefined

    return {
      ok: true,
      hubId: handshake.hubId,
      hubVersion: handshake.hubVersion,
      ...(typeof response.body['hubRuntime'] === 'string'
        ? { hubRuntime: response.body['hubRuntime'] }
        : typeof response.body['runtime'] === 'string'
          ? { hubRuntime: response.body['runtime'] }
          : {}),
      ...(typeof response.body['buildCommit'] === 'string'
        ? { buildCommit: response.body['buildCommit'] }
        : {}),
      ...(hubUpdatedAt ? { hubUpdatedAt } : {}),
      domain: endpointCheck.domain,
      wsUrl,
      protocolVersion: handshake.protocolVersion,
      minClientVersion: handshake.minClientVersion,
      latencyMs: response.latencyMs,
      enforcedMinTlsVersion: endpointCheck.enforcedMinTlsVersion,
      tlsEnabled:
        typeof response.body['tlsEnabled'] === 'boolean'
          ? response.body['tlsEnabled']
          : endpointCheck.normalizedOrigin.startsWith('https://'),
      userAuthEnabled: Boolean(response.body['userAuthEnabled'] || authMeta?.['enabled']),
      replayProtection:
        typeof response.body['replayProtection'] === 'boolean'
          ? response.body['replayProtection']
          : true,
      ...(handshake.capabilities ? { capabilities: handshake.capabilities } : {}),
      ...(Array.isArray(response.body['negotiatedCapabilities'])
        ? { negotiatedCapabilities: response.body['negotiatedCapabilities'].map(String) }
        : {}),
      handshake,
      serverTimeMs,
      clockSkewMs,
      tlsProtocol: response.tlsProtocol,
      certPinVerified: response.certPinVerified,
      compatibility
    }
  } catch (error) {
    if (error instanceof DesktopHubTransportError) {
      return {
        ok: false,
        hubId: params.expectedHubId,
        domain: endpointCheck.domain,
        enforcedMinTlsVersion: endpointCheck.enforcedMinTlsVersion,
        errorCode: error.code,
        errorMessage: error.message
      }
    }
    return {
      ok: false,
      hubId: params.expectedHubId,
      domain: endpointCheck.domain,
      enforcedMinTlsVersion: endpointCheck.enforcedMinTlsVersion,
      errorCode: 'hub_offline',
      errorMessage: error instanceof Error ? error.message : String(error)
    }
  }
}

export interface PostExecutionNodeStatusParams {
  readonly endpointUrl: string
  readonly kind?: HubProfileKind
  readonly allowIsolatedLoopback?: boolean
  readonly legacyLanOptInConfirmed?: boolean
  readonly trustedCertPinSha256?: string
  readonly accessToken: string
  readonly nodeId: string
  readonly displayName: string
  readonly platform: 'mac' | 'windows' | 'linux'
  readonly status: ExecutionNodeOnlineStatus
  readonly catalogBotKeys?: readonly string[]
  readonly exposedBotKeys: readonly string[]
  readonly directDmBotKeys?: readonly string[]
  readonly mainSessionDirectDmBotKeys?: readonly string[]
  readonly offlineReason?: string
  readonly timeoutMs?: number
  readonly now?: () => number
}

export type PostExecutionNodeStatusResult =
  | {
      readonly ok: true
      readonly node: HubExecutionNodeStatus
      readonly latencyMs: number
      /** Present only if the Hub offers management. True when a page asks for newer content. */
      readonly manageOpsPending?: boolean
    }
  | { readonly ok: false; readonly errorCode: string; readonly errorMessage: string; readonly statusCode?: number }

/** Only a Mac can be the source of management data, so nothing else declares it. */
function manageCapability(platform: PostExecutionNodeStatusParams['platform']): Record<string, string> {
  return platform === 'mac' ? { 'X-Hub-Capabilities': MANAGE_CAPABILITY } : {}
}

export async function postExecutionNodeStatus(
  params: PostExecutionNodeStatusParams
): Promise<PostExecutionNodeStatusResult> {
  const nowMs = (params.now ?? Date.now)()
  const nonce = randomBytes(16).toString('hex')
  const idempotencyKey = `node-status:${params.nodeId}:${params.status}:${nowMs}:${nonce.slice(0, 8)}`

  try {
    const response = await sendSecureHubJsonRequest({
      endpointUrl: params.endpointUrl,
      kind: params.kind,
      allowIsolatedLoopback: params.allowIsolatedLoopback,
      legacyLanOptInConfirmed: params.legacyLanOptInConfirmed,
      trustedCertPinSha256: params.trustedCertPinSha256,
      path: '/api/hub/v1/nodes/status',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'X-Hub-Timestamp': String(nowMs),
        'X-Hub-Nonce': nonce,
        'Idempotency-Key': idempotencyKey,
        ...manageCapability(params.platform)
      },
      jsonBody: {
        nodeId: params.nodeId,
        displayName: params.displayName,
        platform: params.platform,
        status: params.status,
        catalogBotKeys: params.catalogBotKeys ?? params.exposedBotKeys,
        exposedBotKeys: [...params.exposedBotKeys],
        ...(params.directDmBotKeys ? { directDmBotKeys: [...params.directDmBotKeys] } : {}),
        ...(params.mainSessionDirectDmBotKeys
          ? { mainSessionDirectDmBotKeys: [...params.mainSessionDirectDmBotKeys] }
          : {}),
        ...(params.offlineReason ? { offlineReason: params.offlineReason } : {})
      },
      timeoutMs: params.timeoutMs
    })

    if (response.statusCode < 200 || response.statusCode >= 300) {
      return {
        ok: false,
        statusCode: response.statusCode,
        errorCode:
          typeof response.body['code'] === 'string'
            ? response.body['code']
            : `http_${response.statusCode}`,
        errorMessage:
          typeof response.body['message'] === 'string'
            ? response.body['message']
            : `Execution node heartbeat failed with HTTP ${response.statusCode}.`
      }
    }

    const node = response.body['node'] as HubExecutionNodeStatus | undefined
    if (!node || typeof node !== 'object' || typeof node.nodeId !== 'string') {
      return {
        ok: false,
        statusCode: response.statusCode,
        errorCode: 'invalid_node_response',
        errorMessage: 'Hub /api/hub/v1/nodes/status did not return a valid node status record.'
      }
    }

    const manage = response.body['manageOpsPending']
    return {
      ok: true,
      node,
      latencyMs: response.latencyMs,
      ...(typeof manage === 'boolean' ? { manageOpsPending: manage } : {})
    }
  } catch (error) {
    if (error instanceof DesktopHubTransportError) {
      return {
        ok: false,
        statusCode: error.statusCode,
        errorCode: error.code,
        errorMessage: error.message
      }
    }
    return {
      ok: false,
      errorCode: 'network_error',
      errorMessage: error instanceof Error ? error.message : String(error)
    }
  }
}

export async function postCollabJob(
  params: PostExecutionNodeStatusParams,
  action: 'claim' | 'heartbeat' | 'complete',
  jsonBody: Record<string, unknown>,
  leaseId?: string,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const nonce = randomBytes(16).toString('hex')
  const waitMs = action === 'claim' ? Number(jsonBody.waitMs) || 0 : 0
  const suffix = leaseId ? encodeURIComponent(leaseId) + '/' + action : action
  const response = await sendSecureHubJsonRequest({
    endpointUrl: params.endpointUrl,
    kind: params.kind,
    allowIsolatedLoopback: params.allowIsolatedLoopback,
    legacyLanOptInConfirmed: params.legacyLanOptInConfirmed,
    trustedCertPinSha256: params.trustedCertPinSha256,
    path: '/api/hub/v1/nodes/' + encodeURIComponent(params.nodeId) + '/collab-jobs/' + suffix,
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + params.accessToken,
      'X-Hub-Timestamp': String((params.now ?? Date.now)()),
      'X-Hub-Nonce': nonce,
      'Idempotency-Key': 'relay:' + nonce,
      ...(action === 'claim' ? manageCapability(params.platform) : {})
    },
    jsonBody,
    signal,
    longPollClaim: waitMs > 0,
    timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS + waitMs
  })
  if (response.statusCode !== 200 || response.body.ok !== true) {
    const serverCode =
      typeof response.body.code === 'string' && response.body.code.trim()
        ? response.body.code.trim()
        : undefined
    throw new DesktopHubTransportError(
      'relay_rejected',
      'Relay request rejected',
      response.statusCode,
      serverCode
    )
  }
  return response.body
}

/**
 * Queries a conversation's relay job state on Hub (`RHEA-941 P2 #2`) when a `/complete` retry
 * receives `409 RUN_ALREADY_TERMINAL`, so the worker can distinguish an already-committed reply
 * (`state === 'completed'`) from an expired/cancelled/failed lease before settling local display.
 */
export async function fetchCollabJobState(
  params: PostExecutionNodeStatusParams,
  conversationId: string,
  jobId: string,
  signal?: AbortSignal
): Promise<string | undefined> {
  const response = await sendSecureHubJsonRequest({
    endpointUrl: params.endpointUrl,
    kind: params.kind,
    allowIsolatedLoopback: params.allowIsolatedLoopback,
    legacyLanOptInConfirmed: params.legacyLanOptInConfirmed,
    trustedCertPinSha256: params.trustedCertPinSha256,
    path: '/api/hub/v1/conversations/' + encodeURIComponent(conversationId) + '/relay-jobs',
    method: 'GET',
    headers: {
      Authorization: 'Bearer ' + params.accessToken
    },
    signal,
    timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS
  })
  if (response.statusCode !== 200 || !Array.isArray(response.body.jobs)) {
    return undefined
  }
  const match = (response.body.jobs as Array<Record<string, unknown>>).find(
    (j) => typeof j['jobId'] === 'string' && j['jobId'] === jobId
  )
  return typeof match?.['state'] === 'string' ? match['state'] : undefined
}
