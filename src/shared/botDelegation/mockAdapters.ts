/**
 * Deterministic Synthetic Mock Adapters for Cross-Bot Delegation Testing (RHEA-619)
 *
 * Uses strictly synthetic, non-sensitive test data. Never calls live vendor APIs,
 * never accesses real credentials/cookies, and never modifies existing adapters.
 */
import type {
  AdapterDispatchInput,
  AdapterDispatchOutput,
  BotFriendProfile,
  DelegationAdapterTransport
} from './types'

export interface RecordedTransportCall {
  requestId: string
  attempt: number
  targetBotId: string
  delegationConversationId: string
  existingSessionId?: string
  assignedSessionId?: string
  prompt: string
  snippetCount: number
  artifactCount: number
  aborted: boolean
}

export interface SyntheticBehavior {
  /** Artificial latency in ms before resolving/failing (default 5ms). */
  delayMs?: number
  /** Whether to invoke `onAccepted` before failing (tests double-send prevention). */
  acceptBeforeFailure?: boolean
  /** Number of initial attempts that fail before succeeding (tests retry recovery). */
  failFirstNAttempts?: number
  /** Custom failure message. */
  failureMessage?: string
  /** Optional custom reply generator. */
  buildReply?: (input: AdapterDispatchInput, turnNumber: number) => string
}

export class SyntheticMockTransport implements DelegationAdapterTransport {
  readonly transportId: string
  readonly calls: RecordedTransportCall[] = []
  private readonly sessionTurns = new Map<string, number>()
  private readonly perBotAttempts = new Map<string, number>()
  private readonly behaviors = new Map<string, SyntheticBehavior>()

  constructor(transportId = 'synthetic-mock-transport') {
    this.transportId = transportId
  }

  setBehavior(botId: string, behavior: SyntheticBehavior): void {
    this.behaviors.set(botId, behavior)
  }

  clearBehavior(botId: string): void {
    this.behaviors.delete(botId)
  }

  callsForBot(botId: string): RecordedTransportCall[] {
    return this.calls.filter((c) => c.targetBotId === botId)
  }

  async dispatch(input: AdapterDispatchInput): Promise<AdapterDispatchOutput> {
    const botId = input.target.identity.botId
    const behavior = this.behaviors.get(botId) ?? {}
    const delayMs = behavior.delayMs ?? 5

    const attemptCount = (this.perBotAttempts.get(input.requestId) ?? 0) + 1
    this.perBotAttempts.set(input.requestId, attemptCount)

    const isStateful = input.target.capabilities.sessionPersistence === 'stateful'
    const sessionId = isStateful
      ? input.existingSessionId ?? `sess_${botId}_${input.delegationConversationId}`
      : undefined

    const record: RecordedTransportCall = {
      requestId: input.requestId,
      attempt: input.attempt,
      targetBotId: botId,
      delegationConversationId: input.delegationConversationId,
      ...(input.existingSessionId ? { existingSessionId: input.existingSessionId } : {}),
      ...(sessionId ? { assignedSessionId: sessionId } : {}),
      prompt: input.prompt,
      snippetCount: input.authorizedSnippets.length,
      artifactCount: input.artifactRefs.length,
      aborted: false
    }
    this.calls.push(record)

    await waitWithAbort(delayMs, input.signal, () => {
      record.aborted = true
    })

    if (input.signal.aborted) {
      record.aborted = true
      throw new Error('Transport aborted')
    }

    if (behavior.failFirstNAttempts && attemptCount <= behavior.failFirstNAttempts) {
      if (behavior.acceptBeforeFailure) {
        input.onAccepted(sessionId)
      }
      throw new Error(behavior.failureMessage ?? `Synthetic transient failure on attempt ${attemptCount}`)
    }

    input.onAccepted(sessionId)

    const turnKey = `${botId}:${input.delegationConversationId}`
    const turnNumber = (this.sessionTurns.get(turnKey) ?? 0) + 1
    this.sessionTurns.set(turnKey, turnNumber)

    const text = behavior.buildReply
      ? behavior.buildReply(input, turnNumber)
      : `[${input.target.identity.displayName} turn #${turnNumber}] Synthetic answer to: ${input.prompt}`

    return {
      text,
      ...(sessionId ? { sessionId } : {}),
      providerMessageId: `pmsg_${botId}_${turnNumber}`
    }
  }
}

/**
 * Builds a canonical synthetic Bot Friends catalog covering:
 * - Dot (primary caller)
 * - Grok (work & personal accounts with same display name for disambiguation tests)
 * - Meta Muse (stateful design/planning specialist)
 * - Gemini API (stateless analysis/search specialist)
 * - Gemini Web (explicit-bridge-only official bot without native MCP)
 * - Today (unsupported sticky-thread bot — fail-closed degradation)
 * - Hidden Unauthorized Bot (must never be enumerated by Dot)
 */
export function createCanonicalSyntheticFriends(callerBotId = 'bot_dot_main'): BotFriendProfile[] {
  return [
    {
      identity: {
        botId: 'bot_grok_work',
        displayName: 'Grok',
        platformId: 'grok',
        accountId: 'acct_grok_work',
        accountLabel: 'work-grok@synth.local',
        remoteAgentId: 'grok_agent_research',
        modelVersion: 'grok-3-synth',
        workspaceId: 'ws_main'
      },
      onlineStatus: 'online',
      capabilityTags: ['search', 'analysis', 'coding'],
      capabilities: {
        sessionPersistence: 'stateful',
        supportsIsolatedSession: true,
        supportsFollowUp: true,
        supportsCancellation: true,
        supportsStreaming: true,
        supportsAttachments: true,
        supportsNativeMcp: true,
        transportMode: 'hub_bridge'
      },
      groups: ['research', 'boardroom'],
      access: {
        acceptsDelegation: true,
        allowedCallers: [callerBotId, 'bot_muse_main'],
        enabled: true
      }
    },
    {
      identity: {
        botId: 'bot_grok_personal',
        displayName: 'Grok',
        platformId: 'grok',
        accountId: 'acct_grok_personal',
        accountLabel: 'personal-grok@synth.local',
        remoteAgentId: 'grok_agent_personal',
        modelVersion: 'grok-3-mini-synth',
        workspaceId: 'ws_personal'
      },
      onlineStatus: 'online',
      capabilityTags: ['writing', 'search'],
      capabilities: {
        sessionPersistence: 'stateful',
        supportsIsolatedSession: true,
        supportsFollowUp: true,
        supportsCancellation: true,
        supportsStreaming: true,
        supportsAttachments: false,
        supportsNativeMcp: true,
        transportMode: 'hub_bridge'
      },
      groups: ['personal'],
      access: {
        acceptsDelegation: true,
        allowedCallers: [callerBotId],
        enabled: true
      }
    },
    {
      identity: {
        botId: 'bot_muse_main',
        displayName: 'Muse',
        platformId: 'meta-muse',
        accountId: 'acct_muse_primary',
        accountLabel: 'muse-studio@synth.local',
        remoteAgentId: 'muse_design_lead',
        modelVersion: 'muse-v2-synth',
        workspaceId: 'ws_main'
      },
      onlineStatus: 'online',
      capabilityTags: ['design', 'planning', 'multimodal'],
      capabilities: {
        sessionPersistence: 'stateful',
        supportsIsolatedSession: true,
        supportsFollowUp: true,
        supportsCancellation: true,
        supportsStreaming: true,
        supportsAttachments: true,
        supportsNativeMcp: false,
        transportMode: 'hub_bridge',
        degradationReason: 'Uses BotArk authorized session bridge; native MCP client not assumed.'
      },
      groups: ['design', 'boardroom'],
      access: {
        acceptsDelegation: true,
        allowedCallers: [callerBotId, 'bot_grok_work'],
        enabled: true
      }
    },
    {
      identity: {
        botId: 'bot_gemini_api',
        displayName: 'Gemini',
        platformId: 'gemini',
        accountId: 'acct_gemini_api',
        accountLabel: 'gemini-api-key-1',
        modelVersion: 'gemini-2.5-pro-synth',
        workspaceId: 'ws_main'
      },
      onlineStatus: 'online',
      capabilityTags: ['analysis', 'coding', 'search'],
      capabilities: {
        sessionPersistence: 'stateless',
        supportsIsolatedSession: true,
        supportsFollowUp: true,
        supportsCancellation: true,
        supportsStreaming: true,
        supportsAttachments: true,
        supportsNativeMcp: true,
        transportMode: 'hub_bridge'
      },
      groups: ['engineering', 'boardroom'],
      access: {
        acceptsDelegation: true,
        allowedCallers: [callerBotId, 'bot_grok_work', 'bot_muse_main'],
        enabled: true
      }
    },
    {
      identity: {
        botId: 'bot_gemini_web',
        displayName: 'Gemini Web',
        platformId: 'gemini-web',
        accountId: 'acct_gemini_web',
        accountLabel: 'google-web@synth.local',
        modelVersion: 'gemini-web-synth',
        workspaceId: 'ws_main'
      },
      onlineStatus: 'online',
      capabilityTags: ['search', 'writing'],
      capabilities: {
        sessionPersistence: 'stateful',
        supportsIsolatedSession: false,
        supportsFollowUp: true,
        supportsCancellation: false,
        supportsStreaming: true,
        supportsAttachments: false,
        supportsNativeMcp: false,
        transportMode: 'explicit_bridge_only',
        degradationReason:
          'Gemini Web lacks official MCP / isolated API; requires explicit user-approved bridge and cannot auto-connect.'
      },
      groups: ['web-assistants'],
      access: {
        acceptsDelegation: true,
        allowedCallers: [callerBotId],
        enabled: true
      }
    },
    {
      identity: {
        botId: 'bot_today_sticky',
        displayName: 'Today',
        platformId: 'today',
        accountId: 'acct_today_1',
        accountLabel: 'today@synth.local',
        workspaceId: 'ws_main'
      },
      onlineStatus: 'online',
      capabilityTags: ['planning'],
      capabilities: {
        sessionPersistence: 'stateful',
        supportsIsolatedSession: false,
        supportsFollowUp: false,
        supportsCancellation: false,
        supportsStreaming: false,
        supportsAttachments: false,
        supportsNativeMcp: false,
        transportMode: 'unsupported',
        degradationReason:
          'Today uses a single sticky personal thread without isolated session or MCP support; delegation is disabled.'
      },
      groups: ['personal'],
      access: {
        acceptsDelegation: true,
        allowedCallers: [callerBotId],
        enabled: true
      }
    },
    {
      identity: {
        botId: 'bot_secret_finance',
        displayName: 'Private Finance Bot',
        platformId: 'hermes',
        accountId: 'acct_private_finance',
        accountLabel: 'finance-locked@synth.local',
        workspaceId: 'ws_private'
      },
      onlineStatus: 'online',
      capabilityTags: ['analysis'],
      capabilities: {
        sessionPersistence: 'stateful',
        supportsIsolatedSession: true,
        supportsFollowUp: true,
        supportsCancellation: true,
        supportsStreaming: true,
        supportsAttachments: false,
        supportsNativeMcp: true,
        transportMode: 'native_mcp'
      },
      groups: ['private'],
      access: {
        acceptsDelegation: true,
        allowedCallers: ['user:owner_only'],
        enabled: true
      }
    }
  ]
}

function waitWithAbort(ms: number, signal: AbortSignal, onAbort: () => void): Promise<void> {
  if (signal.aborted) {
    onAbort()
    return Promise.reject(new Error('Aborted'))
  }
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', handleAbort)
      resolve()
    }, ms)
    const handleAbort = () => {
      clearTimeout(timer)
      onAbort()
      reject(new Error('Aborted'))
    }
    signal.addEventListener('abort', handleAbort, { once: true })
  })
}
