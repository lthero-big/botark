/**
 * Real T1 API Adapter Native Function/Tool Calling Loop (RHEA-656)
 *
 * Wires real native function calling for T1 stateless API adapters (`gemini`, `qwen`, `doubao`)
 * directly onto `AutonomousDelegationToolsEngine`, while honestly rejecting unsupported platforms
 * (`autonomousToolCalling === 'unsupported'`) with an explicit `UNSUPPORTED_AUTONOMOUS_TOOL_CALLING`
 * error rather than faking execution.
 *
 * Wire protocols implemented cleanly without Electron dependencies:
 * - **Gemini (`gemini`)**: `v1beta/models/{model}:generateContent` with `tools: [{ functionDeclarations }]`,
 *   intercepting `candidates[0].content.parts[].functionCall` -> executing `AutonomousDelegationToolsEngine`
 *   -> sending `role: 'user'` `parts[].functionResponse` -> returning natural synthesized reply.
 * - **Qwen (`qwen`) & Doubao (`doubao`)**: OpenAI-compatible `chat/completions` with
 *   `tools: [{ type: 'function', function: { name: 'botark_friends_*', ... } }]`,
 *   intercepting `choices[0].message.tool_calls` -> executing `AutonomousDelegationToolsEngine`
 *   -> appending `role: 'tool'` (`tool_call_id`) -> returning natural synthesized reply.
 */

import {
  getAdapterCapabilities,
  getAutonomousToolCallingMode,
  type AutonomousToolCallingMode
} from '../../adapters/capabilities.ts'
import type { PlatformId } from '../../adapters/types.ts'
import {
  AUTONOMOUS_FRIEND_TOOL_NAMES,
  toFunctionToolAlias,
  type AutonomousFriendToolName,
  type ParallelDelegationBatchSnapshot
} from '../../shared/botDelegation/parallelBatch.ts'
import type { BotRouteTuple } from '../../shared/hub/types.ts'
import {
  doubaoHttpRequest,
  type DoubaoCoreEndpoint,
  type DoubaoFetchFn
} from '../doubao/doubaoHttpCore.ts'
import {
  geminiHttpRequest,
  type GeminiCoreEndpoint,
  type GeminiFetchFn
} from '../gemini/geminiHttpCore.ts'
import {
  qwenHttpRequest,
  type QwenCoreEndpoint,
  type QwenFetchFn
} from '../qwen/qwenHttpCore.ts'
import type { RequestContext } from './contract.ts'
import {
  AutonomousDelegationToolsEngine,
  HARD_MAX_PARALLEL_CONCURRENCY,
  type ServerToolExecutionOptions
} from './autonomousDelegationTools.ts'
import { CloudConnectorError } from './cloudConnectorVault.ts'

export const DEFAULT_MAX_TOOL_ROUNDS = 4

export interface AutonomousToolCallTraceEntry {
  readonly round: number
  readonly toolCallId: string
  readonly wireToolName: string
  readonly canonicalToolName: AutonomousFriendToolName | string
  readonly ok: boolean
  readonly batchId?: string
  readonly errorCode?: string
}

export interface T1ToolCallingLoopResult {
  readonly providerId: 'gemini' | 'qwen' | 'doubao'
  readonly finalText: string
  readonly rounds: number
  readonly toolCalls: readonly AutonomousToolCallTraceEntry[]
  readonly batches: readonly ParallelDelegationBatchSnapshot[]
}

export interface PlatformAutonomousCapabilityCheck {
  readonly platformId: PlatformId
  readonly mode: AutonomousToolCallingMode
  readonly supported: boolean
  readonly reason: string
}

/**
 * Checks whether a platform can honestly execute autonomous friend-network tool calls.
 * Unsupported platforms (e.g. `meta-muse`, `gemini-web`, `antigravity`, `hark`, `cue`,
 * `ds-bot`, `today`, `orca`) are reported transparently with `supported: false`.
 */
export function inspectPlatformAutonomousToolCalling(
  platformId: PlatformId
): PlatformAutonomousCapabilityCheck {
  const caps = getAdapterCapabilities(platformId)
  return {
    platformId,
    mode: caps.autonomousToolCalling,
    supported: caps.autonomousToolCalling !== 'unsupported',
    reason: caps.autonomousToolCallingReason
  }
}

/**
 * Fail-closed guard for host-side native function calling (`gemini`, `qwen`, `doubao`).
 * Refuses unsupported platforms honestly instead of pretending to run tools.
 */
export function assertSupportsNativeFunctionCalling(
  platformId: PlatformId
): asserts platformId is 'gemini' | 'qwen' | 'doubao' {
  const mode = getAutonomousToolCallingMode(platformId)
  if (mode !== 'native_function_calling') {
    const caps = getAdapterCapabilities(platformId)
    throw new CloudConnectorError(
      'LOCAL_NODE_ONLY',
      `Platform '${platformId}' does not support host-side native function calling (autonomousToolCalling='${mode}'): ${caps.autonomousToolCallingReason}`,
      400,
      {
        errorCode: 'UNSUPPORTED_AUTONOMOUS_TOOL_CALLING',
        platformId,
        autonomousToolCalling: mode,
        reason: caps.autonomousToolCallingReason
      }
    )
  }
}

const TOOL_SPECS: ReadonlyArray<{
  readonly canonical: AutonomousFriendToolName
  readonly description: string
  readonly parameters: Record<string, unknown>
}> = [
  {
    canonical: AUTONOMOUS_FRIEND_TOOL_NAMES.discover,
    description:
      'Discover authorized BotArk friend bots visible in shared_workspace (returns 4-tuple route, displayName, accountAlias, capabilities, onlineStatus, locality). Never sees isolated_account bots.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        providerId: { type: 'string' },
        capability: { type: 'string' },
        onlyOnline: { type: 'boolean' },
        onlyDelegatable: { type: 'boolean' }
      }
    }
  },
  {
    canonical: AUTONOMOUS_FRIEND_TOOL_NAMES.delegateParallel,
    description:
      `Consult multiple authorized friend bots concurrently under one batchId (maxConcurrency <= ${HARD_MAX_PARALLEL_CONCURRENCY}). Send only minimal self-contained instruction; never include full DM history or secrets.`,
    parameters: {
      type: 'object',
      properties: {
        instruction: { type: 'string' },
        userIntent: { type: 'string' },
        maxConcurrency: { type: 'integer' },
        defaultTimeoutMs: { type: 'integer' },
        targets: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              taskId: { type: 'string' },
              targetRoute: {
                type: 'object',
                properties: {
                  hubId: { type: 'string' },
                  providerId: { type: 'string' },
                  accountId: { type: 'string' },
                  botId: { type: 'string' }
                },
                required: ['providerId', 'accountId', 'botId']
              },
              instruction: { type: 'string' },
              timeoutMs: { type: 'integer' },
              approvalId: { type: 'string' }
            },
            required: ['targetRoute']
          }
        }
      },
      required: ['instruction', 'targets']
    }
  },
  {
    canonical: AUTONOMOUS_FRIEND_TOOL_NAMES.getBatchStatus,
    description: 'Check per-task status, replies, and errors for a parallel collaboration batchId.',
    parameters: {
      type: 'object',
      properties: { batchId: { type: 'string' } },
      required: ['batchId']
    }
  },
  {
    canonical: AUTONOMOUS_FRIEND_TOOL_NAMES.retryTask,
    description: 'Idempotently retry one failed/timed-out/offline/approval_required task in a batch.',
    parameters: {
      type: 'object',
      properties: {
        batchId: { type: 'string' },
        taskId: { type: 'string' },
        retryIdempotencyKey: { type: 'string' },
        approvalId: { type: 'string' },
        timeoutMs: { type: 'integer' }
      },
      required: ['batchId', 'taskId']
    }
  },
  {
    canonical: AUTONOMOUS_FRIEND_TOOL_NAMES.cancelTask,
    description: 'Cancel one non-terminal task inside a batch without cancelling sibling tasks.',
    parameters: {
      type: 'object',
      properties: {
        batchId: { type: 'string' },
        taskId: { type: 'string' },
        reason: { type: 'string' }
      },
      required: ['batchId', 'taskId']
    }
  },
  {
    canonical: AUTONOMOUS_FRIEND_TOOL_NAMES.cancelBatch,
    description: 'Cancel all non-terminal tasks inside a batch.',
    parameters: {
      type: 'object',
      properties: {
        batchId: { type: 'string' },
        reason: { type: 'string' }
      },
      required: ['batchId']
    }
  }
]

/** Gemini `tools` payload (`functionDeclarations` using underscore-safe aliases). */
export function buildGeminiFriendToolDeclarations(): Array<{
  functionDeclarations: Array<{
    name: string
    description: string
    parameters: Record<string, unknown>
  }>
}> {
  return [
    {
      functionDeclarations: TOOL_SPECS.map((spec) => ({
        name: toFunctionToolAlias(spec.canonical),
        description: spec.description,
        parameters: spec.parameters
      }))
    }
  ]
}

/** OpenAI-compatible `tools` payload for Qwen (DashScope) & Doubao (Volcengine Ark). */
export function buildOpenAiFriendToolDeclarations(): Array<{
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}> {
  return TOOL_SPECS.map((spec) => ({
    type: 'function',
    function: {
      name: toFunctionToolAlias(spec.canonical),
      description: spec.description,
      parameters: spec.parameters
    }
  }))
}

async function executeEngineToolSafely(params: {
  engine: AutonomousDelegationToolsEngine
  ctx: RequestContext
  callerRoute: BotRouteTuple
  wireToolName: string
  args: Record<string, unknown>
  serverOpts: ServerToolExecutionOptions
  round: number
  toolCallId: string
  batchesById: Map<string, ParallelDelegationBatchSnapshot>
}): Promise<{ trace: AutonomousToolCallTraceEntry; responsePayload: Record<string, unknown> }> {
  try {
    const outcome = await params.engine.invokeTool(
      params.ctx,
      params.callerRoute,
      params.wireToolName,
      params.args,
      params.serverOpts
    )
    let batchId: string | undefined
    if (
      outcome.result &&
      typeof outcome.result === 'object' &&
      'batchId' in outcome.result &&
      typeof (outcome.result as { batchId?: unknown }).batchId === 'string'
    ) {
      const snap = outcome.result as ParallelDelegationBatchSnapshot
      batchId = snap.batchId
      params.batchesById.set(snap.batchId, snap)
    }
    return {
      trace: {
        round: params.round,
        toolCallId: params.toolCallId,
        wireToolName: params.wireToolName,
        canonicalToolName: outcome.toolName,
        ok: true,
        ...(batchId ? { batchId } : {})
      },
      responsePayload: { ok: true, tool: outcome.toolName, data: outcome.result }
    }
  } catch (error) {
    const errorCode =
      error instanceof CloudConnectorError
        ? String(error.details?.errorCode ?? error.code)
        : 'TOOL_EXECUTION_ERROR'
    const message = error instanceof Error ? error.message : String(error)
    return {
      trace: {
        round: params.round,
        toolCallId: params.toolCallId,
        wireToolName: params.wireToolName,
        canonicalToolName: params.wireToolName,
        ok: false,
        errorCode
      },
      responsePayload: { ok: false, errorCode, message }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Gemini Native Function-Calling Loop                                        */
/* -------------------------------------------------------------------------- */

interface GeminiWirePart {
  text?: string
  functionCall?: { name: string; args?: Record<string, unknown> }
  functionResponse?: { name: string; response: Record<string, unknown> }
}

interface GeminiWireContent {
  role: 'user' | 'model'
  parts: GeminiWirePart[]
}

export interface RunGeminiAutonomousToolLoopInput {
  readonly endpoint: GeminiCoreEndpoint
  readonly model: string
  readonly userPrompt: string
  readonly systemInstruction?: string
  readonly engine: AutonomousDelegationToolsEngine
  readonly ctx: RequestContext
  readonly callerRoute: BotRouteTuple
  readonly sourceConversationId: string
  readonly verifiedHumanTurnTrigger: boolean
  readonly maxToolRounds?: number
  readonly signal?: AbortSignal
  readonly fetchImpl?: GeminiFetchFn
}

export async function runGeminiAutonomousToolLoop(
  input: RunGeminiAutonomousToolLoopInput
): Promise<T1ToolCallingLoopResult> {
  assertSupportsNativeFunctionCalling('gemini')
  const maxRounds = Math.max(1, Math.min(8, input.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS))
  const tools = buildGeminiFriendToolDeclarations()
  const contents: GeminiWireContent[] = [{ role: 'user', parts: [{ text: input.userPrompt }] }]
  const toolCalls: AutonomousToolCallTraceEntry[] = []
  const batchesById = new Map<string, ParallelDelegationBatchSnapshot>()
  const serverOpts: ServerToolExecutionOptions = {
    verifiedHumanTurnTrigger: input.verifiedHumanTurnTrigger,
    sourceConversationId: input.sourceConversationId
  }

  for (let round = 1; round <= maxRounds; round += 1) {
    const response = await geminiHttpRequest(
      input.endpoint,
      `models/${input.model}:generateContent`,
      {
        method: 'POST',
        signal: input.signal,
        body: JSON.stringify({
          contents,
          tools,
          ...(input.systemInstruction
            ? { systemInstruction: { parts: [{ text: input.systemInstruction }] } }
            : {})
        })
      },
      input.fetchImpl
    )
    const payload = (await response.json()) as {
      candidates?: Array<{ content?: GeminiWireContent }>
    }
    const modelParts = payload.candidates?.[0]?.content?.parts ?? []
    const fnCalls = modelParts.filter((p) => Boolean(p.functionCall?.name))

    if (fnCalls.length === 0) {
      const finalText = modelParts
        .map((p) => p.text ?? '')
        .join('')
        .trim()
      if (!finalText) {
        throw new Error('Gemini returned an empty final response after tool calling')
      }
      return {
        providerId: 'gemini',
        finalText,
        rounds: round,
        toolCalls,
        batches: [...batchesById.values()]
      }
    }

    contents.push({ role: 'model', parts: modelParts })
    const responseParts: GeminiWirePart[] = []

    for (let idx = 0; idx < fnCalls.length; idx += 1) {
      const call = fnCalls[idx]!.functionCall!
      const executed = await executeEngineToolSafely({
        engine: input.engine,
        ctx: input.ctx,
        callerRoute: input.callerRoute,
        wireToolName: call.name,
        args: call.args ?? {},
        serverOpts,
        round,
        toolCallId: `gemini_call_${round}_${idx + 1}`,
        batchesById
      })
      toolCalls.push(executed.trace)
      responseParts.push({
        functionResponse: {
          name: call.name,
          response: executed.responsePayload
        }
      })
    }

    contents.push({ role: 'user', parts: responseParts })
  }

  throw new Error(`Gemini autonomous tool-calling loop exceeded maxToolRounds=${maxRounds}`)
}

/* -------------------------------------------------------------------------- */
/* Qwen & Doubao OpenAI-Compatible Native Function-Calling Loop               */
/* -------------------------------------------------------------------------- */

interface OpenAiCompatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

type OpenAiCompatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAiCompatToolCall[] }
  | { role: 'tool'; tool_call_id: string; name: string; content: string }

export interface RunOpenAiCompatAutonomousToolLoopInput {
  readonly providerId: 'qwen' | 'doubao'
  readonly qwenEndpoint?: QwenCoreEndpoint
  readonly doubaoEndpoint?: DoubaoCoreEndpoint
  readonly model: string
  readonly userPrompt: string
  readonly systemInstruction?: string
  readonly engine: AutonomousDelegationToolsEngine
  readonly ctx: RequestContext
  readonly callerRoute: BotRouteTuple
  readonly sourceConversationId: string
  readonly verifiedHumanTurnTrigger: boolean
  readonly maxToolRounds?: number
  readonly signal?: AbortSignal
  readonly fetchImpl?: QwenFetchFn | DoubaoFetchFn
}

export async function runOpenAiCompatAutonomousToolLoop(
  input: RunOpenAiCompatAutonomousToolLoopInput
): Promise<T1ToolCallingLoopResult> {
  assertSupportsNativeFunctionCalling(input.providerId)
  const maxRounds = Math.max(1, Math.min(8, input.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS))
  const tools = buildOpenAiFriendToolDeclarations()
  const messages: OpenAiCompatMessage[] = [
    ...(input.systemInstruction ? [{ role: 'system' as const, content: input.systemInstruction }] : []),
    { role: 'user', content: input.userPrompt }
  ]
  const toolCalls: AutonomousToolCallTraceEntry[] = []
  const batchesById = new Map<string, ParallelDelegationBatchSnapshot>()
  const serverOpts: ServerToolExecutionOptions = {
    verifiedHumanTurnTrigger: input.verifiedHumanTurnTrigger,
    sourceConversationId: input.sourceConversationId
  }

  for (let round = 1; round <= maxRounds; round += 1) {
    const reqInit: RequestInit = {
      method: 'POST',
      signal: input.signal,
      headers: { Accept: 'application/json' },
      body: JSON.stringify({
        model: input.model,
        messages,
        tools,
        tool_choice: 'auto',
        stream: false
      })
    }

    const response =
      input.providerId === 'qwen'
        ? await qwenHttpRequest(
            input.qwenEndpoint ?? (() => { throw new Error('qwenEndpoint is required') })(),
            reqInit,
            input.fetchImpl as QwenFetchFn | undefined
          )
        : await doubaoHttpRequest(
            input.doubaoEndpoint ?? (() => { throw new Error('doubaoEndpoint is required') })(),
            reqInit,
            input.fetchImpl as DoubaoFetchFn | undefined
          )

    const payload = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null
          tool_calls?: OpenAiCompatToolCall[]
        }
      }>
    }
    const msg = payload.choices?.[0]?.message
    const wireCalls = msg?.tool_calls ?? []

    if (wireCalls.length === 0) {
      const finalText = (msg?.content ?? '').trim()
      if (!finalText) {
        throw new Error(`${input.providerId} returned an empty final response after tool calling`)
      }
      return {
        providerId: input.providerId,
        finalText,
        rounds: round,
        toolCalls,
        batches: [...batchesById.values()]
      }
    }

    messages.push({
      role: 'assistant',
      content: msg?.content ?? null,
      tool_calls: wireCalls
    })

    for (const wireCall of wireCalls) {
      let parsedArgs: Record<string, unknown> = {}
      try {
        const raw = JSON.parse(wireCall.function.arguments || '{}') as unknown
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsedArgs = raw as Record<string, unknown>
        }
      } catch {
        parsedArgs = {}
      }

      const executed = await executeEngineToolSafely({
        engine: input.engine,
        ctx: input.ctx,
        callerRoute: input.callerRoute,
        wireToolName: wireCall.function.name,
        args: parsedArgs,
        serverOpts,
        round,
        toolCallId: wireCall.id,
        batchesById
      })
      toolCalls.push(executed.trace)

      messages.push({
        role: 'tool',
        tool_call_id: wireCall.id,
        name: wireCall.function.name,
        content: JSON.stringify(executed.responsePayload)
      })
    }
  }

  throw new Error(`${input.providerId} autonomous tool-calling loop exceeded maxToolRounds=${maxRounds}`)
}
