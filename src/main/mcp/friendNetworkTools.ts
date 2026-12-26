/**
 * BotArk Friend Network MCP Tools & Loopback Streamable HTTP Server (RHEA-656)
 *
 * Exposes standard, transport-safe autonomous friend-network tools to Codex / ChatGPT
 * Developer Mode MCP, Grok Custom MCP, Hermes `mcp_servers`, and other authorized MCP clients:
 * - `botark.friends.discover`
 * - `botark.friends.delegate_parallel`
 * - `botark.friends.get_batch_status`
 * - `botark.friends.retry_task`
 * - `botark.friends.cancel_task`
 * - `botark.friends.cancel_batch`
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` loopback by default (never exposes Hub to public network).
 * - Authenticates every request via Bearer token bound to server-side `(ctx, callerRoute, sourceConversationId)`;
 *   callers can NEVER spoof `callerRoute`, `tenantId`, `accountId`, or `humanApproved: true`.
 * - Rejects missing/invalid/revoked tokens fail-closed (`401` / `403`).
 * - Delegates all visibility, concurrency, anti-loop, approval ticket, and secret-redaction checks
 *   directly to `AutonomousDelegationToolsEngine` (100% aligned with `dcfad1c`).
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type Server as HttpServer, type ServerResponse } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool
} from '@modelcontextprotocol/sdk/types.js'
import {
  AUTONOMOUS_FRIEND_TOOL_NAMES,
  type AutonomousFriendToolName
} from '../../shared/botDelegation/parallelBatch.ts'
import type { BotRouteTuple } from '../../shared/hub/types.ts'
import type { RequestContext } from '../hubPrototype/contract.ts'
import {
  AutonomousDelegationToolsEngine,
  HARD_MAX_PARALLEL_CONCURRENCY,
  type ServerToolExecutionOptions
} from '../hubPrototype/autonomousDelegationTools.ts'
import { CloudConnectorError } from '../hubPrototype/cloudConnectorVault.ts'
import { sharedMcpJsonSchemaValidator } from './mcpValidator.ts'

const LOOPBACK_HOST = '127.0.0.1'
const MAX_MCP_BODY_BYTES = 256 * 1024

export const FRIEND_NETWORK_MCP_SERVER_INFO = {
  name: 'botark-friend-network',
  version: '1.0.0'
} as const

const ROUTE_TUPLE_SCHEMA = {
  type: 'object',
  properties: {
    hubId: { type: 'string', minLength: 1 },
    providerId: { type: 'string', minLength: 1 },
    accountId: { type: 'string', minLength: 1 },
    botId: { type: 'string', minLength: 1 }
  },
  required: ['providerId', 'accountId', 'botId'],
  additionalProperties: false
} as const

const FRIEND_NETWORK_MCP_TOOLS_LIST: Tool[] = [
  {
    name: AUTONOMOUS_FRIEND_TOOL_NAMES.discover,
    description:
      'Discover authorized BotArk friend bots visible to this caller in shared_workspace mode. ' +
      'Returns canonical 4-tuple (hubId, providerId, accountId, botId), displayName, accountAlias, ' +
      'capabilities, onlineStatus, locality, and autonomousToolCalling support. Strictly excludes isolated_account bots.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional text search over friend displayName, accountAlias, provider, or capability.' },
        providerId: { type: 'string', description: 'Optional provider filter (e.g. gemini, qwen, doubao, meta-muse, dot).' },
        capability: { type: 'string', description: 'Optional capability tag filter (e.g. search, coding, design, analysis).' },
        onlyOnline: { type: 'boolean', description: 'When true, return only currently online friends.' },
        onlyDelegatable: { type: 'boolean', description: 'When true, return only friends accepting delegation.' }
      },
      additionalProperties: false
    }
  },
  {
    name: AUTONOMOUS_FRIEND_TOOL_NAMES.delegateParallel,
    description:
      'Dispatch one natural-language inquiry concurrently to multiple authorized friend bots under a single batchId. ' +
      'Each target runs with independent status, timeout, failure isolation, idempotent retry, and anti-loop guardrails. ' +
      'Never forward full DM history or credentials; approval-gated targets return status=approval_required with a server approvalId.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceConversationId: {
          type: 'string',
          description: 'Origin conversation ID where attributed results will flow back (defaults to caller session conversation).'
        },
        batchId: { type: 'string', description: 'Optional caller-chosen batch identifier.' },
        correlationId: { type: 'string', description: 'Optional correlation chain ID for anti-loop tracking.' },
        instruction: {
          type: 'string',
          description: 'Minimal self-contained consultation prompt. Never include secrets, cookies, or full private DM logs.'
        },
        userIntent: { type: 'string', description: 'Short human-readable intent label for the collaboration batch.' },
        maxConcurrency: {
          type: 'integer',
          minimum: 1,
          maximum: HARD_MAX_PARALLEL_CONCURRENCY,
          description: `Optional downward concurrency cap (server hard ceiling: ${HARD_MAX_PARALLEL_CONCURRENCY}).`
        },
        defaultTimeoutMs: { type: 'integer', minimum: 50, maximum: 90000 },
        maxRetries: { type: 'integer', minimum: 0, maximum: 3 },
        writeBackToOrigin: { type: 'boolean', description: 'Write provenance-attributed summary back into the origin conversation (default true).' },
        targets: {
          type: 'array',
          minItems: 1,
          description: 'Target friend bots to consult concurrently (identified by canonical 4-tuple route).',
          items: {
            type: 'object',
            properties: {
              taskId: { type: 'string' },
              targetRoute: ROUTE_TUPLE_SCHEMA,
              instruction: { type: 'string', description: 'Optional target-specific prompt override.' },
              timeoutMs: { type: 'integer', minimum: 50, maximum: 90000 },
              approvalId: { type: 'string', description: 'Optional server-issued approved ticket ID for approval-gated targets.' },
              idempotencyKey: { type: 'string' },
              allowPrimaryThreadPollution: { type: 'boolean' }
            },
            required: ['targetRoute'],
            additionalProperties: false
          }
        },
        excerpts: {
          type: 'array',
          description: 'Optional explicitly authorized message excerpts (never full DM history).',
          items: {
            type: 'object',
            properties: {
              messageId: { type: 'string' },
              author: { type: 'string' },
              text: { type: 'string' }
            },
            required: ['messageId', 'author', 'text'],
            additionalProperties: false
          }
        },
        authorizedExcerptIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit allowlist of messageIds from excerpts; unlisted excerpts are dropped fail-closed.'
        },
        authorizedArtifactIds: {
          type: 'array',
          items: { type: 'string' }
        },
        includesFullHistory: {
          type: 'boolean',
          description: 'Safety tripwire; setting true is rejected fail-closed.'
        }
      },
      required: ['instruction', 'targets'],
      additionalProperties: false
    }
  },
  {
    name: AUTONOMOUS_FRIEND_TOOL_NAMES.getBatchStatus,
    description:
      'Retrieve current per-task status, latency, attribution, raw replies, errors, and approval tickets for a caller-owned parallel batch.',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: { type: 'string', minLength: 1 }
      },
      required: ['batchId'],
      additionalProperties: false
    }
  },
  {
    name: AUTONOMOUS_FRIEND_TOOL_NAMES.retryTask,
    description:
      'Idempotently retry a single failed/timed-out/node_offline/approval_required task inside a batch without re-running completed siblings.',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: { type: 'string', minLength: 1 },
        taskId: { type: 'string', minLength: 1 },
        retryIdempotencyKey: { type: 'string', description: 'Stable idempotency key so duplicate retry calls never double-send.' },
        approvalId: { type: 'string', description: 'Optional server-issued approved ticket ID when retrying an approval_required task.' },
        timeoutMs: { type: 'integer', minimum: 50, maximum: 90000 }
      },
      required: ['batchId', 'taskId'],
      additionalProperties: false
    }
  },
  {
    name: AUTONOMOUS_FRIEND_TOOL_NAMES.cancelTask,
    description: 'Cancel a single queued/running/approval_required task inside a batch without affecting sibling tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: { type: 'string', minLength: 1 },
        taskId: { type: 'string', minLength: 1 },
        reason: { type: 'string' }
      },
      required: ['batchId', 'taskId'],
      additionalProperties: false
    }
  },
  {
    name: AUTONOMOUS_FRIEND_TOOL_NAMES.cancelBatch,
    description: 'Cancel all non-terminal tasks inside a caller-owned parallel batch.',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: { type: 'string', minLength: 1 },
        reason: { type: 'string' }
      },
      required: ['batchId'],
      additionalProperties: false
    }
  }
]

export const FRIEND_NETWORK_MCP_TOOLS: readonly Tool[] = Object.freeze(FRIEND_NETWORK_MCP_TOOLS_LIST)

export interface FriendNetworkMcpPrincipal {
  readonly tokenId: string
  readonly ctx: RequestContext
  readonly callerRoute: BotRouteTuple
  readonly callerDisplayName?: string
  readonly defaultSourceConversationId?: string
  /** Server-verified flag indicating whether this session represents a live human-initiated turn. */
  readonly verifiedHumanTurnTrigger: boolean
  readonly allowedTools?: readonly AutonomousFriendToolName[]
}

export type FriendNetworkMcpAuthResult =
  | { readonly ok: true; readonly principal: FriendNetworkMcpPrincipal }
  | { readonly ok: false; readonly status: 401 | 403; readonly errorCode: string; readonly message: string }

export interface RegisterFriendNetworkMcpToolsOptions {
  readonly engine: AutonomousDelegationToolsEngine
  readonly getPrincipal: () => FriendNetworkMcpPrincipal
}

function jsonToolResult(payload: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(payload) }]
  }
}

/**
 * Registers the `botark.friends.*` MCP tools onto an MCP SDK `Server` instance.
 */
export function registerFriendNetworkMcpTools(
  server: Server,
  options: RegisterFriendNetworkMcpToolsOptions
): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const principal = options.getPrincipal()
    const tools = principal.allowedTools
      ? FRIEND_NETWORK_MCP_TOOLS.filter((tool) =>
          principal.allowedTools!.includes(tool.name as AutonomousFriendToolName)
        )
      : [...FRIEND_NETWORK_MCP_TOOLS]
    return { tools }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const principal = options.getPrincipal()
    const toolName = request.params.name
    if (
      principal.allowedTools &&
      !principal.allowedTools.includes(toolName as AutonomousFriendToolName)
    ) {
      return jsonToolResult(
        {
          ok: false,
          errorCode: 'TOOL_SCOPE_DENIED',
          message: `Token '${principal.tokenId}' is not authorized to invoke tool '${toolName}'`
        },
        true
      )
    }

    const args =
      request.params.arguments && typeof request.params.arguments === 'object' && !Array.isArray(request.params.arguments)
        ? (request.params.arguments as Record<string, unknown>)
        : {}

    const serverOpts: ServerToolExecutionOptions = {
      verifiedHumanTurnTrigger: principal.verifiedHumanTurnTrigger,
      ...(principal.defaultSourceConversationId && !args.sourceConversationId
        ? { sourceConversationId: principal.defaultSourceConversationId }
        : {}),
      ...(principal.callerDisplayName ? { callerDisplayName: principal.callerDisplayName } : {})
    }

    try {
      const outcome = await options.engine.invokeTool(
        principal.ctx,
        principal.callerRoute,
        toolName,
        args,
        serverOpts
      )
      return jsonToolResult({ ok: true, tool: outcome.toolName, data: outcome.result })
    } catch (error) {
      if (error instanceof CloudConnectorError) {
        return jsonToolResult(
          {
            ok: false,
            status: error.status,
            errorCode: error.details?.errorCode ?? error.code,
            message: error.message,
            ...(error.details ? { details: error.details } : {})
          },
          true
        )
      }
      return jsonToolResult(
        {
          ok: false,
          status: 500,
          errorCode: 'TOOL_EXECUTION_ERROR',
          message: error instanceof Error ? error.message : String(error)
        },
        true
      )
    }
  })
}

/* -------------------------------------------------------------------------- */
/* Scoped Bearer Token Authenticator for Loopback Friend-Network MCP Server   */
/* -------------------------------------------------------------------------- */

export interface FriendNetworkTokenBinding {
  readonly tokenId: string
  readonly tokenHashHex: string
  readonly principal: FriendNetworkMcpPrincipal
  revoked: boolean
}

export class FriendNetworkMcpTokenRegistry {
  private readonly bindings = new Map<string, FriendNetworkTokenBinding>()

  registerToken(rawBearerToken: string, principal: FriendNetworkMcpPrincipal): void {
    const hash = createHash('sha256').update(rawBearerToken, 'utf8').digest('hex')
    this.bindings.set(principal.tokenId, {
      tokenId: principal.tokenId,
      tokenHashHex: hash,
      principal,
      revoked: false
    })
  }

  revokeToken(tokenId: string): boolean {
    const binding = this.bindings.get(tokenId)
    if (!binding) return false
    binding.revoked = true
    return true
  }

  authenticateHeaders(headers: IncomingHttpHeaders): FriendNetworkMcpAuthResult {
    const authHeader = headers['authorization']
    const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader
    if (!raw || !raw.startsWith('Bearer ')) {
      return {
        ok: false,
        status: 401,
        errorCode: 'UNAUTHORIZED',
        message: 'Missing Bearer token for BotArk Friend Network MCP'
      }
    }
    const candidate = raw.slice('Bearer '.length).trim()
    if (!candidate) {
      return {
        ok: false,
        status: 401,
        errorCode: 'UNAUTHORIZED',
        message: 'Empty Bearer token'
      }
    }
    const candidateHash = createHash('sha256').update(candidate, 'utf8').digest()
    for (const binding of this.bindings.values()) {
      const expectedHash = Buffer.from(binding.tokenHashHex, 'hex')
      if (candidateHash.length === expectedHash.length && timingSafeEqual(candidateHash, expectedHash)) {
        if (binding.revoked) {
          return {
            ok: false,
            status: 403,
            errorCode: 'TOKEN_REVOKED',
            message: `Token '${binding.tokenId}' has been revoked`
          }
        }
        return { ok: true, principal: binding.principal }
      }
    }
    return {
      ok: false,
      status: 401,
      errorCode: 'UNAUTHORIZED',
      message: 'Invalid Bearer token'
    }
  }
}

export interface FriendNetworkMcpServerOptions {
  readonly engine: AutonomousDelegationToolsEngine
  readonly authenticate: (headers: IncomingHttpHeaders) => FriendNetworkMcpAuthResult
  readonly host?: string
  readonly port?: number
}

export interface RunningFriendNetworkMcpServer {
  readonly host: string
  readonly port: number
  readonly mcpUrl: string
  readonly healthUrl: string
  close(): Promise<void>
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.byteLength),
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

/**
 * Starts a strict loopback (`127.0.0.1`) Streamable HTTP MCP server exposing `botark.friends.*`.
 * Suitable for Codex MCP config, Grok/Hermes loopback MCP clients, and isolated local E2E runs.
 */
export async function startFriendNetworkMcpServer(
  options: FriendNetworkMcpServerOptions
): Promise<RunningFriendNetworkMcpServer> {
  const host = options.host ?? LOOPBACK_HOST
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    throw new Error(`Refusing non-loopback bind host '${host}' for FriendNetworkMcpServer`)
  }

  const httpServer: HttpServer = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://${host}`)
    if (reqUrl.pathname === '/health' && req.method === 'GET') {
      writeJson(res, 200, {
        ok: true,
        service: FRIEND_NETWORK_MCP_SERVER_INFO.name,
        version: FRIEND_NETWORK_MCP_SERVER_INFO.version,
        tools: FRIEND_NETWORK_MCP_TOOLS.map((t) => t.name)
      })
      return
    }

    if (reqUrl.pathname !== '/mcp') {
      writeJson(res, 404, { ok: false, errorCode: 'NOT_FOUND', message: 'Not found' })
      return
    }

    const auth = options.authenticate(req.headers)
    if (!auth.ok) {
      writeJson(res, auth.status, {
        ok: false,
        errorCode: auth.errorCode,
        message: auth.message
      })
      return
    }

    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, errorCode: 'METHOD_NOT_ALLOWED', message: 'Use POST for MCP Streamable HTTP' })
      return
    }

    const chunks: Buffer[] = []
    let totalBytes = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.byteLength
      if (totalBytes > MAX_MCP_BODY_BYTES) {
        writeJson(res, 413, { ok: false, errorCode: 'PAYLOAD_TOO_LARGE', message: 'MCP payload exceeded 256 KiB' })
        return
      }
      chunks.push(buf)
    }

    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      writeJson(res, 400, { ok: false, errorCode: 'INVALID_JSON', message: 'Request body must be valid JSON' })
      return
    }

    const mcpServer = new Server(FRIEND_NETWORK_MCP_SERVER_INFO, {
      capabilities: { tools: {} },
      jsonSchemaValidator: sharedMcpJsonSchemaValidator()
    })
    registerFriendNetworkMcpTools(mcpServer, {
      engine: options.engine,
      getPrincipal: () => auth.principal
    })

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    })

    try {
      await mcpServer.connect(transport)
      await transport.handleRequest(req, res, parsedBody)
    } finally {
      await transport.close().catch(() => undefined)
      await mcpServer.close().catch(() => undefined)
    }
  })

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(options.port ?? 0, host, () => {
      httpServer.removeListener('error', reject)
      resolve()
    })
  })

  const address = httpServer.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to resolve listening port for FriendNetworkMcpServer')
  }

  return {
    host,
    port: address.port,
    mcpUrl: `http://${host}:${address.port}/mcp`,
    healthUrl: `http://${host}:${address.port}/health`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()))
      })
  }
}
