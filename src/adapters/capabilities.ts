/**
 * Declarative, source-verified capability registry for all 14 BotArk platform adapters.
 *
 * Frozen audit baseline: commit `41c02d01faca80a3448e1b9ae9e6bb2bf5992234`.
 * See `docs/architecture/p0-adapter-capability-matrix.md` for line-by-line source evidence.
 *
 * Keep this module free of DOM, Node, and Electron imports so it can be shared safely
 * across the renderer, main process, standalone Hub, context compiler, and delegation router.
 */

import { PLATFORMS } from './platforms.ts'
import type { PlatformId } from './types.ts'

/**
 * Upstream conversation state model:
 * - `'stateful'`: Upstream platform/host retains conversation history per session/thread.
 * - `'stateless'`: Upstream API is stateless; BotArk replays local history on every turn.
 * - `'ephemeral'`: Reserved for single-shot adapters with no cross-turn persistence.
 */
export type SessionPersistence = 'stateful' | 'stateless' | 'ephemeral'

/** Primary authentication mechanism verified in `src/main/<platform>/`. */
export type AuthMode =
  | 'api-key'
  | 'oauth-pkce'
  | 'browser-session'
  | 'hybrid-oauth-or-browser'
  | 'hybrid-apikey-or-browser'
  | 'local-gateway-token'
  | 'local-cli'
  | 'desktop-credential-import'

/** Outgoing attachment capability verified in each adapter's `sendMessage()`. */
export type AttachmentSupport = 'none' | 'images-only' | 'full'

/**
 * Isolation level available when delegating a standalone task to this platform:
 * - `'ephemeral-stateless'`: Verified history-free, tool-free, file-free one-shot completion
 *   (`isolatedGeminiComplete` / `isolatedQwenComplete` / `isolatedDoubaoComplete`).
 * - `'fresh-session'`: Can allocate a fresh platform conversation/session per delegated task
 *   without polluting an existing chat, while remaining inside the platform account/tool boundary.
 * - `'none'`: Sticky personal thread or shared channel with no isolated session allocation;
 *   delegating tasks would pollute the owner's primary conversation.
 */
export type IsolatedDelegationMode = 'ephemeral-stateless' | 'fresh-session' | 'none'

/** How `AbortSignal` / `cancelPlatformTurn` stops an in-flight turn. */
export type CancellationMode = 'server-interrupt' | 'local-abort-only'

/**
 * Whether this platform can autonomously invoke BotArk friend-network tools
 * (`botark.friends.discover` / `botark.friends.delegate_parallel` / etc.) during a turn:
 * - `'mcp_native'`: Platform natively acts as an MCP client (Codex / Dot Developer Mode MCP,
 *   Grok Custom MCP, Hermes `mcp_servers`) and can call Rust Hub `/mcp/friends` (`rust/botark-hub/src/friend_mcp.rs`).
 * - `'native_function_calling'`: Stateless official API (Gemini / Qwen / Doubao) supporting
 *   host-managed native function/tool calling loops (`tool_calls` -> `tool_result` synthesis).
 * - `'unsupported'`: Upstream web/proprietary/CLI protocol does not expose an authorized
 *   autonomous tool-calling surface; BotArk honestly degrades to manual trigger or native session
 *   and NEVER fakes execution.
 */
export type AutonomousToolCallingMode =
  | 'mcp_native'
  | 'native_function_calling'
  | 'unsupported'

export interface AdapterCapabilities {
  readonly platformId: PlatformId
  /** Supports 1:1 direct chat in BotArk. */
  readonly directChat: boolean
  /** Eligible for local multi-agent collaboration rooms (`supportsCollabRooms`). */
  readonly groupChat: boolean
  /** Rejects BotArk's multi-agent room frame & `[TOOL]` protocol (`refusesRoomFrame`). */
  readonly refusesRoomFrame: boolean
  readonly sessionPersistence: SessionPersistence
  /**
   * Whether `sendMessage()` currently returns a durable `SendReceipt.sessionId` (or uses
   * `hermesSessionKey`) that `roomStore` can safely bind an incremental cursor to.
   */
  readonly returnsStableSessionId: boolean
  /** Whether upstream may rotate/recreate the session mid-conversation (requiring cursor reset). */
  readonly canRotateSession: boolean
  /** Emits incremental streaming updates (`message_delta` or live stream frames). */
  readonly streaming: boolean
  /** Honors `OutgoingMessage.signal` / `cancelPlatformTurn`. */
  readonly cancellation: boolean
  readonly cancellationMode: CancellationMode
  /** Native reply/quote protocol (`replyToId` / `replyQuote`) wired in `sendMessage()`. */
  readonly replyQuote: boolean
  readonly attachments: AttachmentSupport
  /** Adapter implements `listApprovals`/`decideApproval` or surfaces approval checkpoints. */
  readonly toolApprovals: boolean
  /** Isolation level available for cross-Bot delegation without polluting existing chats. */
  readonly isolatedDelegation: IsolatedDelegationMode
  /**
   * Verified in this repository to act as a native external MCP client
   * (Dot Developer Mode Custom MCP, Grok Custom MCP protocol, Hermes `mcp_servers`).
   */
  readonly mcpClientNative: boolean
  /** Already wired as a callable target in `src/main/mcp/dispatchServer.ts`. */
  readonly wiredInDispatchMcp: boolean
  /**
   * Honest declaration of whether this platform can autonomously invoke BotArk
   * friend-network discovery & parallel delegation tools.
   */
  readonly autonomousToolCalling: AutonomousToolCallingMode
  /** Source-verified explanation of autonomous tool-calling capability or honest limitation. */
  readonly autonomousToolCallingReason: string
  readonly authMode: AuthMode
  /** Source-verified gaps, compliance boundaries, and degradation/bridging notes. */
  readonly degradationNotes: readonly string[]
}

export interface DelegationTargetOptions {
  /**
   * When `true`, require strict history-free, tool-free, file-free ephemeral execution
   * (matches `ISOLATED_PLATFORMS` in `src/main/peersync/isolated-adapters.ts`).
   */
  readonly requireEphemeralIsolation?: boolean
}

export const ADAPTER_CAPABILITIES: Readonly<Record<PlatformId, AdapterCapabilities>> = Object.freeze({
  antigravity: Object.freeze({
    platformId: 'antigravity',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateful',
    returnsStableSessionId: true,
    canRotateSession: false,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'none',
    toolApprovals: false,
    isolatedDelegation: 'fresh-session',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'unsupported',
    autonomousToolCallingReason:
      'Antigravity Web RPC (JetskiRemoteAgentProxyService) runs on a desktop browser session without an authorized external MCP client or host-side function-calling API; use manual trigger or native session.',
    authMode: 'browser-session',
    degradationNotes: Object.freeze([
      'Outgoing attachments are not forwarded by AntigravityAdapter.sendMessage.',
      'Approval requests surface as needs_approval activity only; human confirmation must happen in Antigravity Web.',
      'PeerSync isolatedRun is rejected; cross-Bot delegation requires explicit fresh StartCascade bridging.'
    ])
  }),

  'meta-muse': Object.freeze({
    platformId: 'meta-muse',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateful',
    returnsStableSessionId: true,
    canRotateSession: true,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'full',
    toolApprovals: true,
    isolatedDelegation: 'fresh-session',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'unsupported',
    autonomousToolCallingReason:
      'Meta Muse uses proprietary Noise_XX connectors.list/egress.approvals without a verified custom MCP client or host function-calling hook; autonomous delegation is unsupported (manual/Hub trigger only).',
    authMode: 'browser-session',
    degradationNotes: Object.freeze([
      'Uses proprietary connectors.list / egress.approvals rather than a verified external MCP client; initiating delegation from Muse requires explicit BotArk Hub UI/command bridging.',
      'Can act as a delegation target via session.start + chat.stream, but shares account workspace/connectors and must route egress.approvals to Decision Inbox.',
      'session.start can fail on specific VMs and falls back to chat.stream session allocation.'
    ])
  }),

  grok: Object.freeze({
    platformId: 'grok',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateful',
    returnsStableSessionId: false,
    canRotateSession: false,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: true,
    attachments: 'full',
    toolApprovals: true,
    isolatedDelegation: 'none',
    mcpClientNative: true,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'mcp_native',
    autonomousToolCallingReason:
      'Grok Bot supports Custom MCP client configuration and Connect-RPC tool calls, allowing autonomous invocation of botark.friends.* MCP tools when authorized.',
    authMode: 'oauth-pkce',
    degradationNotes: Object.freeze([
      'Upstream StartFreshGrokBotConversation returns 400 failed_precondition ("Reset is not available for this conversation."); Grok does not support isolated fresh sessions or background/MCP delegation targets.',
      'Cross-device direct DM is supported only via per-bot explicit user authorization on the official main session (sessionKind="main", owner_only, manual human sends only).',
      'Live streaming arrives via window.electron.grok.onEvent rather than AdapterEvent message_delta.'
    ])
  }),

  dot: Object.freeze({
    platformId: 'dot',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateful',
    returnsStableSessionId: true,
    canRotateSession: false,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'full',
    toolApprovals: false,
    isolatedDelegation: 'none',
    mcpClientNative: true,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'mcp_native',
    autonomousToolCallingReason:
      'Codex / ChatGPT & Dot Developer Mode support standard Streamable HTTP MCP connectors (OAuth/Bearer), enabling autonomous botark.friends.* tool discovery and parallel delegation.',
    authMode: 'hybrid-oauth-or-browser',
    degradationNotes: Object.freeze([
      'Verified native external MCP client via ChatGPT / Dot Developer Mode custom MCP connectors (Streamable HTTP + Bearer/OAuth).',
      'Default Calpico mode binds each Dot profile to a single persistent messagingRoomId; using Dot as a delegation target without native Codex thread/start would pollute that room.',
      'Does not implement AdapterEvent approval decision cards.'
    ])
  }),

  hark: Object.freeze({
    platformId: 'hark',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: true,
    sessionPersistence: 'stateful',
    returnsStableSessionId: true,
    canRotateSession: false,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'full',
    toolApprovals: false,
    isolatedDelegation: 'fresh-session',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'unsupported',
    autonomousToolCallingReason:
      'Hark refuses multi-agent [TOOL] frames (refusesRoomFrame=true) and exposes no verified external MCP client or function-calling surface; manual/native session only.',
    authMode: 'browser-session',
    degradationNotes: Object.freeze([
      'refusesRoomFrame=true: Hark rejects multi-agent room frames and BotArk [TOOL] instructions; non-coordinator turns degrade to a plain assistant frame plus WorkspacePortal.',
      'Can isolate room/delegated sessions via createConversation, but has no verified external MCP client or approval decision cards.'
    ])
  }),

  gemini: Object.freeze({
    platformId: 'gemini',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateless',
    returnsStableSessionId: false,
    canRotateSession: false,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'full',
    toolApprovals: false,
    isolatedDelegation: 'ephemeral-stateless',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'native_function_calling',
    autonomousToolCallingReason:
      'Google Gemini REST API supports native functionDeclarations / functionCall / functionResponse loops executed by BotArk Hub host-side tool runner.',
    authMode: 'api-key',
    degradationNotes: Object.freeze([
      'Stateless REST API: geminiClient replays local history in contents[] on every turn; context compiler must use stateless budget/prefix strategy rather than stateful cursor assumptions.',
      'Supports verified history-free, tool-free, file-free isolatedGeminiComplete for safe cross-Bot delegation (not yet wired in dispatchServer.ts).',
      'Not a native MCP client; initiating delegation from Gemini API requires BotArk Hub host-side tool calling.'
    ])
  }),

  qwen: Object.freeze({
    platformId: 'qwen',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateless',
    returnsStableSessionId: false,
    canRotateSession: false,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'none',
    toolApprovals: false,
    isolatedDelegation: 'ephemeral-stateless',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'native_function_calling',
    autonomousToolCallingReason:
      'Alibaba DashScope Qwen OpenAI-compatible API supports native tools / tool_calls / role=tool result loops executed by BotArk Hub host-side tool runner.',
    authMode: 'api-key',
    degradationNotes: Object.freeze([
      'Stateless DashScope OpenAI-compatible API: qwenClient replays local history on every turn.',
      'Explicitly rejects outgoing attachments with AdapterError("unsupported").',
      'Supports verified isolatedQwenComplete for history-free delegation; initiating delegation requires host-side tool calling.'
    ])
  }),

  doubao: Object.freeze({
    platformId: 'doubao',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateless',
    returnsStableSessionId: false,
    canRotateSession: false,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'none',
    toolApprovals: false,
    isolatedDelegation: 'ephemeral-stateless',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'native_function_calling',
    autonomousToolCallingReason:
      'Volcengine Ark Doubao OpenAI-compatible API supports native tools / tool_calls / role=tool result loops executed by BotArk Hub host-side tool runner.',
    authMode: 'api-key',
    degradationNotes: Object.freeze([
      'Stateless Volcengine Ark OpenAI-compatible API: doubaoClient replays local history on every turn.',
      'Explicitly rejects outgoing attachments with AdapterError("unsupported").',
      'Supports verified isolatedDoubaoComplete for history-free delegation; initiating delegation requires host-side tool calling.'
    ])
  }),

  'gemini-web': Object.freeze({
    platformId: 'gemini-web',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateful',
    returnsStableSessionId: true,
    canRotateSession: false,
    streaming: true,
    cancellation: true,
    cancellationMode: 'local-abort-only',
    replyQuote: false,
    attachments: 'images-only',
    toolApprovals: false,
    isolatedDelegation: 'fresh-session',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'unsupported',
    autonomousToolCallingReason:
      'Gemini Web (BardChatUi batchexecute) relies on browser-partition cookies and exposes no official MCP client or function-calling schema; never implicitly reroute to Gemini API.',
    authMode: 'browser-session',
    degradationNotes: Object.freeze([
      'Outgoing attachments are restricted to PNG/JPEG/WebP/GIF images (<=10 images, <=20 MiB each); non-image files fail fast with unsupported.',
      'Cancellation only aborts the local StreamGenerate/upload HTTP request; Gemini Web has no documented standalone cancel RPC.',
      'No external MCP client; delegation target bridging can open a fresh cloud chat (sessionId: undefined) but depends on live Google partition cookies (including host-only OSID).'
    ])
  }),

  hermes: Object.freeze({
    platformId: 'hermes',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateful',
    returnsStableSessionId: true,
    canRotateSession: true,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'full',
    toolApprovals: true,
    isolatedDelegation: 'fresh-session',
    mcpClientNative: true,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'mcp_native',
    autonomousToolCallingReason:
      'Hermes supports ~/.hermes/config.yaml mcp_servers and can autonomously invoke authorized botark.friends.* MCP tools over loopback or private gateway.',
    authMode: 'local-gateway-token',
    degradationNotes: Object.freeze([
      'Native session 404 (session_not_found) triggers automatic session recreation (sessionRotated) and cursor reset; legacy gateways fall back to /v1/chat/completions with X-Hermes-Session-Key.',
      'Verified MCP client via ~/.hermes/config.yaml mcp_servers (loopback workspace MCP already wired by hub.ts connectHermes).'
    ])
  }),

  cue: Object.freeze({
    platformId: 'cue',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateful',
    returnsStableSessionId: true,
    canRotateSession: false,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'full',
    toolApprovals: true,
    isolatedDelegation: 'none',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'unsupported',
    autonomousToolCallingReason:
      'Cue Connect-RPC/OpenAPI mode does not expose a verified custom MCP client or host tool-calling loop in BotArk; manual trigger or native session only.',
    authMode: 'hybrid-apikey-or-browser',
    degradationNotes: Object.freeze([
      'Native session mode streams via WebSocket/IPC, whereas Manus OpenAPI key mode falls back to watchUntilReply polling.',
      'OpenAPI path defaults to shared IM_TASK when sessionId is omitted, so isolated delegation is conservatively disabled until explicit per-task session creation is wired.'
    ])
  }),

  'ds-bot': Object.freeze({
    platformId: 'ds-bot',
    directChat: true,
    groupChat: true,
    refusesRoomFrame: false,
    sessionPersistence: 'stateful',
    returnsStableSessionId: false,
    canRotateSession: false,
    streaming: true,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'full',
    toolApprovals: true,
    isolatedDelegation: 'none',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'unsupported',
    autonomousToolCallingReason:
      'DS-Bot acts as an MCP Server to BotArk rather than a verified external MCP client for autonomous friend delegation; manual trigger or native channel only.',
    authMode: 'local-gateway-token',
    degradationNotes: Object.freeze([
      'P0 gap: DsBotAdapter.sendMessage does not return sessionId in SendReceipt, causing roomStore cursor resets to 0.',
      'MCP transport mode polls wait_for_reply and exposes DS-Bot as an MCP Server to BotArk (not a verified external MCP client).',
      'Messages target persistent DS-Bot channels/rooms with no per-delegation ephemeral session creation.'
    ])
  }),

  today: Object.freeze({
    platformId: 'today',
    directChat: true,
    groupChat: false,
    refusesRoomFrame: false,
    sessionPersistence: 'stateful',
    returnsStableSessionId: true,
    canRotateSession: false,
    streaming: false,
    cancellation: true,
    cancellationMode: 'local-abort-only',
    replyQuote: false,
    attachments: 'none',
    toolApprovals: false,
    isolatedDelegation: 'none',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'unsupported',
    autonomousToolCallingReason:
      'Today uses a single sticky personal thread polled over HTTP with no MCP client or function-calling surface; autonomous delegation is unsupported.',
    authMode: 'desktop-credential-import',
    degradationNotes: Object.freeze([
      'Disabled in collaboration rooms (supportsCollabRooms=false) and isolated delegation because Today uses a single sticky personal thread with proactive polling.',
      'No streaming (1.5s GET /v1/messages polling), no outgoing attachments, and cancellation only stops local polling.'
    ])
  }),

  orca: Object.freeze({
    platformId: 'orca',
    directChat: true,
    groupChat: false,
    refusesRoomFrame: false,
    sessionPersistence: 'stateful',
    returnsStableSessionId: true,
    canRotateSession: false,
    streaming: false,
    cancellation: true,
    cancellationMode: 'server-interrupt',
    replyQuote: false,
    attachments: 'none',
    toolApprovals: false,
    isolatedDelegation: 'none',
    mcpClientNative: false,
    wiredInDispatchMcp: false,
    autonomousToolCalling: 'unsupported',
    autonomousToolCallingReason:
      'Orca local CLI targets a single personal Home chat with no external MCP client or host tool-calling surface; autonomous delegation is unsupported.',
    authMode: 'local-cli',
    degradationNotes: Object.freeze([
      'Disabled in collaboration rooms (supportsCollabRooms=false) and isolated delegation because Orca CLI messages a single personal Home chat.',
      'No streaming (CLI agent send/wait/read), explicitly rejects attachments, rejects prompts starting with "--", and keeps approvals inside the Orca app.'
    ])
  })
})

/** Look up the source-verified capability declaration for a BotArk platform. */
export function getAdapterCapabilities(platformId: PlatformId): AdapterCapabilities {
  const capabilities = ADAPTER_CAPABILITIES[platformId]
  if (!capabilities) {
    throw new Error(`Unknown platform capabilities: ${String(platformId)}`)
  }
  return capabilities
}

/** Return capability declarations in canonical `PLATFORMS` catalog order. */
export function listAdapterCapabilities(): readonly AdapterCapabilities[] {
  return PLATFORMS.map((platform) => getAdapterCapabilities(platform.id))
}

/**
 * Returns `true` when the platform retains server/host-side conversation state AND its
 * current BotArk adapter returns a stable `sessionId` (or `hermesSessionKey`) suitable
 * for stateful delta-cursor continuation.
 *
 * Stateless API platforms (`gemini`, `qwen`, `doubao`) and stateful adapters that currently
 * omit `SendReceipt.sessionId` (`grok`, `ds-bot`) return `false` so the context compiler
 * does not assume working stateful cursor advancement.
 */
export function supportsStatefulCursor(platformId: PlatformId): boolean {
  const caps = getAdapterCapabilities(platformId)
  return caps.sessionPersistence === 'stateful' && caps.returnsStableSessionId
}

/**
 * Returns `true` when the platform can safely serve as a cross-Bot delegation target
 * without polluting an owner's sticky personal conversation.
 *
 * Pass `{ requireEphemeralIsolation: true }` to restrict to strictly history-free,
 * tool-free, file-free one-shot adapters (`gemini`, `qwen`, `doubao`).
 */
export function supportsDelegationTarget(
  platformId: PlatformId,
  opts: DelegationTargetOptions = {}
): boolean {
  const caps = getAdapterCapabilities(platformId)
  if (opts.requireEphemeralIsolation) {
    return caps.isolatedDelegation === 'ephemeral-stateless'
  }
  return caps.isolatedDelegation !== 'none'
}

/** Returns the verified autonomous friend-network tool-calling mode for a platform. */
export function getAutonomousToolCallingMode(platformId: PlatformId): AutonomousToolCallingMode {
  return getAdapterCapabilities(platformId).autonomousToolCalling
}

/**
 * Returns `true` when this platform can honestly execute autonomous friend-network tool calls
 * either natively via MCP (`mcp_native`) or via BotArk host-managed API function calling
 * (`native_function_calling`). Never returns `true` for unsupported web/CLI platforms.
 */
export function supportsAutonomousToolCalling(platformId: PlatformId): boolean {
  return getAutonomousToolCallingMode(platformId) !== 'unsupported'
}
