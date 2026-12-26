import { randomUUID } from 'node:crypto'
import type { DispatchAgentTarget, DispatchGrokAgentOption } from '@shared/dispatchMcp'
import type { PlatformId } from '../../../adapters/types'
import { canonicalExternalBotId } from './security'
import type {
  ExternalBotDescriptor,
  ExternalBotTarget,
  ExternalMcpBotProviderAdapter,
  ExternalProviderDispatchInput,
  ExternalProviderDispatchOutput
} from './types'

/**
 * Multi-platform adapter router that generalizes BotArk's legacy Grok-only dispatch wiring
 * into a uniform `platformId -> ExternalMcpBotProviderAdapter` contract.
 */
export class ExternalBotAdapterRouter {
  private readonly adapters = new Map<PlatformId, ExternalMcpBotProviderAdapter>()

  register(adapter: ExternalMcpBotProviderAdapter): this {
    this.adapters.set(adapter.platformId, adapter)
    return this
  }

  get(platformId: PlatformId): ExternalMcpBotProviderAdapter | undefined {
    return this.adapters.get(platformId)
  }

  listRegisteredPlatforms(): PlatformId[] {
    return [...this.adapters.keys()]
  }

  async listBots(targets: readonly ExternalBotTarget[]): Promise<ExternalBotDescriptor[]> {
    const byPlatform = new Map<PlatformId, ExternalBotTarget[]>()
    for (const target of targets) {
      const bucket = byPlatform.get(target.platformId) ?? []
      bucket.push(target)
      byPlatform.set(target.platformId, bucket)
    }
    const results: ExternalBotDescriptor[] = []
    for (const [platformId, group] of byPlatform) {
      const adapter = this.adapters.get(platformId)
      if (!adapter) continue
      const bots = await adapter.listBots(group)
      const allowedKeys = new Set(group.map(canonicalExternalBotId))
      for (const bot of bots) {
        if (allowedKeys.has(bot.botId)) results.push(bot)
      }
    }
    return results.sort((a, b) => a.botId.localeCompare(b.botId))
  }

  async dispatch(input: ExternalProviderDispatchInput): Promise<ExternalProviderDispatchOutput> {
    const adapter = this.adapters.get(input.target.platformId)
    if (!adapter) {
      throw new Error(`No external MCP provider adapter is registered for platform "${input.target.platformId}".`)
    }
    return adapter.dispatch(input)
  }

  async cancelRemote(requestId: string, target: ExternalBotTarget, providerSessionId?: string): Promise<boolean> {
    const adapter = this.adapters.get(target.platformId)
    if (!adapter?.cancelRemote) return false
    return adapter.cancelRemote(requestId, target, providerSessionId)
  }
}

/**
 * Zero-rewrite compatibility shim showing how existing `src/main/mcp/dispatchGrok.ts`
 * functions (`listGrokAgentsForAccounts` + `runDelegatedGrokTask`) plug into the generalized
 * multi-platform external MCP router without duplicating Grok RPC logic.
 */
export function createLegacyGrokBridgeAdapter(deps: {
  listGrokAgents: (accountIds: string[]) => Promise<DispatchGrokAgentOption[]>
  runDelegatedGrokTask: (target: DispatchAgentTarget, task: string, signal: AbortSignal) => Promise<string>
}): ExternalMcpBotProviderAdapter {
  return {
    platformId: 'grok',
    async listBots(targets: readonly ExternalBotTarget[]): Promise<ExternalBotDescriptor[]> {
      const accountIds = [...new Set(targets.map((t) => t.accountId))]
      if (accountIds.length === 0) return []
      const allowed = new Set(targets.map((t) => `${t.accountId}:${t.agentId}`))
      const rawAgents = await deps.listGrokAgents(accountIds)
      return rawAgents
        .filter((agent) => allowed.has(`${agent.accountId}:${agent.agentId}`))
        .map((agent) => {
          const target: ExternalBotTarget = {
            platformId: 'grok',
            accountId: agent.accountId,
            agentId: agent.agentId
          }
          return {
            botId: canonicalExternalBotId(target),
            target,
            name: agent.name,
            description: agent.description,
            accountLabel: agent.accountLabel,
            online: true,
            capabilities: ['search', 'analysis', 'general'],
            supportsFollowUp: false,
            supportsPartialResult: false,
            supportsRemoteCancel: false,
            supportsDmReturn: true,
            approvalRequired: true,
            connectorMode: 'authorized_connector',
            limitations: [
              'Legacy Grok RPC starts a fresh conversation per call (StartFreshGrokBotConversation) and does not expose remote turn cancel.',
              'Follow-up requires stateless explicit summary quoting until Grok SendReceipt returns persistent sessionId.'
            ]
          }
        })
    },
    async dispatch(input: ExternalProviderDispatchInput): Promise<ExternalProviderDispatchOutput> {
      const prompt = input.authorizedSnippets.length
        ? `${input.task}\n\n[Authorized Context]\n${input.authorizedSnippets.map((s) => `- (${s.sourceLabel}) ${s.text}`).join('\n')}`
        : input.task
      const text = await deps.runDelegatedGrokTask(
        { accountId: input.target.accountId, agentId: input.target.agentId },
        prompt,
        input.signal
      )
      return {
        text,
        continuationMode: 'stateless_explicit_quote'
      }
    }
  }
}

export interface SyntheticBotBehavior {
  delayMs?: number
  partialChunks?: readonly string[]
  failWith?: string
  requireProviderApprovalReason?: string
  replyPrefix?: string
}

export interface SyntheticCallRecord {
  requestId: string
  botId: string
  task: string
  snippetCount: number
  isFollowUp: boolean
  providerSessionId?: string
  aborted: boolean
}

export interface SyntheticMultiBotSuite {
  router: ExternalBotAdapterRouter
  allBots: readonly ExternalBotDescriptor[]
  calls: SyntheticCallRecord[]
  remoteCancellations: string[]
  setBehavior(botId: string, behavior: SyntheticBotBehavior | undefined): void
  setOnline(botId: string, online: boolean): void
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal.aborted) return Promise.reject(new Error('Aborted'))
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Deterministic, purely synthetic multi-target adapter suite (zero network calls,
 * zero real accounts or credentials) modeling BotArk's 5 core delegation targets:
 * `grok`, `dot`, `meta-muse`, `gemini`, and `gemini-web`.
 */
export function createSyntheticMultiBotSuite(): SyntheticMultiBotSuite {
  const catalog: ExternalBotDescriptor[] = [
    {
      botId: 'grok:acc-grok-1:grok-research',
      target: { platformId: 'grok', accountId: 'acc-grok-1', agentId: 'grok-research' },
      name: 'Grok Research (Synthetic)',
      description: 'Synthesizes web/technical findings via authorized xAI connector.',
      accountLabel: 'grok-synth@example.test',
      online: true,
      capabilities: ['search', 'analysis'],
      supportsFollowUp: true,
      supportsPartialResult: true,
      supportsRemoteCancel: false,
      supportsDmReturn: true,
      approvalRequired: true,
      connectorMode: 'authorized_connector',
      limitations: [
        'Remote cancel is unavailable on legacy Grok watch RPC; cancellation aborts local waiting only.'
      ]
    },
    {
      botId: 'grok:acc-grok-1:grok-private',
      target: { platformId: 'grok', accountId: 'acc-grok-1', agentId: 'grok-private' },
      name: 'Grok Private (Unauthorized Test Bot)',
      description: 'Intentionally excluded from default external allowlists for anti-enumeration tests.',
      accountLabel: 'grok-synth@example.test',
      online: true,
      capabilities: ['general'],
      supportsFollowUp: false,
      supportsPartialResult: false,
      supportsRemoteCancel: false,
      supportsDmReturn: false,
      approvalRequired: true,
      connectorMode: 'authorized_connector',
      limitations: ['Not allowlisted for external callers.']
    },
    {
      botId: 'dot:acc-dot-1:dot-primary',
      target: { platformId: 'dot', accountId: 'acc-dot-1', agentId: 'dot-primary' },
      name: 'OpenAI Dot (Synthetic)',
      description: 'Persistent companion agent via authorized ChatGPT Dot connector.',
      accountLabel: 'dot-synth@example.test',
      online: true,
      capabilities: ['voice_companion', 'writing', 'general'],
      supportsFollowUp: true,
      supportsPartialResult: true,
      supportsRemoteCancel: true,
      supportsDmReturn: true,
      approvalRequired: true,
      connectorMode: 'authorized_connector',
      limitations: [
        'Official ChatGPT Dot real-time voice mode tool execution is controlled by OpenAI client/plan policies; BotArk cannot force voice-mode write tools.'
      ]
    },
    {
      botId: 'meta-muse:acc-muse-1:muse-studio',
      target: { platformId: 'meta-muse', accountId: 'acc-muse-1', agentId: 'muse-studio' },
      name: 'Meta Muse Studio (Synthetic)',
      description: 'Design & synthesis agent with provider-side egress approval gates.',
      accountLabel: 'muse-synth@example.test',
      online: true,
      capabilities: ['design', 'analysis'],
      supportsFollowUp: true,
      supportsPartialResult: true,
      supportsRemoteCancel: true,
      supportsDmReturn: true,
      approvalRequired: true,
      connectorMode: 'authorized_connector',
      limitations: [
        'Consumer Meta Muse app has no generic custom MCP URL box; Muse acts as a delegated target or via approved Muse Connector Platform.',
        'Sensitive egress actions require Muse egress.approvals confirmation.'
      ]
    },
    {
      botId: 'gemini:acc-gem-1:gemini-api',
      target: { platformId: 'gemini', accountId: 'acc-gem-1', agentId: 'gemini-api' },
      name: 'Gemini API Analyst (Synthetic)',
      description: 'Stateless official Gemini API Key target (isolated history-free calls).',
      accountLabel: 'gemini-api@example.test',
      online: true,
      capabilities: ['coding', 'analysis'],
      supportsFollowUp: true,
      supportsPartialResult: true,
      supportsRemoteCancel: true,
      supportsDmReturn: true,
      approvalRequired: false,
      connectorMode: 'official_api',
      limitations: [
        'Stateless official API: follow-ups pass explicit minimal quoted context rather than mutating a persistent cloud thread.'
      ]
    },
    {
      botId: 'gemini-web:acc-gweb-1:gemini-web-gems',
      target: { platformId: 'gemini-web', accountId: 'acc-gweb-1', agentId: 'gemini-web-gems' },
      name: 'Gemini Web Gems (Synthetic)',
      description: 'Web-session bridged Gemini target with explicit session/cancel caveats.',
      accountLabel: 'gemini-web@example.test',
      online: true,
      capabilities: ['search', 'writing'],
      supportsFollowUp: false,
      supportsPartialResult: false,
      supportsRemoteCancel: false,
      supportsDmReturn: true,
      approvalRequired: true,
      connectorMode: 'web_session_bridge',
      limitations: [
        'Web-session bridge depends on user Google session cookies (may expire without warning).',
        'No upstream remote cancellation API: cancel_delegation only aborts local waiting (local_wait_aborted).'
      ]
    }
  ]

  const behaviors = new Map<string, SyntheticBotBehavior>()
  const onlineOverrides = new Map<string, boolean>()
  const calls: SyntheticCallRecord[] = []
  const remoteCancellations: string[] = []
  const router = new ExternalBotAdapterRouter()

  const platforms: PlatformId[] = ['grok', 'dot', 'meta-muse', 'gemini', 'gemini-web']
  for (const platformId of platforms) {
    const adapter: ExternalMcpBotProviderAdapter = {
      platformId,
      async listBots(targets: readonly ExternalBotTarget[]): Promise<ExternalBotDescriptor[]> {
        const wanted = new Set(targets.map(canonicalExternalBotId))
        return catalog
          .filter((bot) => bot.target.platformId === platformId && wanted.has(bot.botId))
          .map((bot) => ({
            ...bot,
            online: onlineOverrides.get(bot.botId) ?? bot.online
          }))
      },
      async dispatch(input: ExternalProviderDispatchInput): Promise<ExternalProviderDispatchOutput> {
        const botId = canonicalExternalBotId(input.target)
        const bot = catalog.find((item) => item.botId === botId)
        if (!bot) throw new Error(`Unknown synthetic bot: ${botId}`)
        const isOnline = onlineOverrides.get(botId) ?? bot.online
        if (!isOnline) throw new Error(`Target bot ${bot.name} is currently offline.`)

        const record: SyntheticCallRecord = {
          requestId: input.requestId,
          botId,
          task: input.task,
          snippetCount: input.authorizedSnippets.length,
          isFollowUp: input.isFollowUp,
          ...(input.providerSessionId ? { providerSessionId: input.providerSessionId } : {}),
          aborted: false
        }
        calls.push(record)

        const behavior = behaviors.get(botId) ?? {}
        if (behavior.requireProviderApprovalReason) {
          input.onProviderApprovalRequired?.(behavior.requireProviderApprovalReason)
          throw new Error(`Provider approval required (${bot.name}): ${behavior.requireProviderApprovalReason}`)
        }

        const chunks = behavior.partialChunks ?? []
        const stepDelay = behavior.delayMs ? Math.max(1, Math.floor(behavior.delayMs / (chunks.length + 1))) : 0

        try {
          for (let i = 0; i < chunks.length; i++) {
            await sleepWithAbort(stepDelay, input.signal)
            input.onPartialResult?.(chunks.slice(0, i + 1).join(' '), 'streaming')
          }
          if (stepDelay > 0) {
            await sleepWithAbort(stepDelay, input.signal)
          }
        } catch (err) {
          record.aborted = true
          throw err
        }

        if (behavior.failWith) {
          throw new Error(behavior.failWith)
        }

        const continuationMode =
          platformId === 'gemini' || platformId === 'gemini-web' ? 'stateless_explicit_quote' : 'native_session'
        const sessionId =
          continuationMode === 'native_session' ? input.providerSessionId ?? `${platformId}_sess_${randomUUID().slice(0, 8)}` : undefined
        const prefix = behavior.replyPrefix ?? `[${bot.name}]`
        const snippetNote =
          input.authorizedSnippets.length > 0 ? ` (used ${input.authorizedSnippets.length} authorized snippet(s))` : ''
        const followUpNote = input.isFollowUp ? ' [follow-up]' : ''
        const body = chunks.length > 0 ? `${prefix}${followUpNote} ${chunks.join(' ')} — Final answer for: ${input.task}${snippetNote}` : `${prefix}${followUpNote} Completed: ${input.task}${snippetNote}`
        return {
          text: body,
          ...(sessionId ? { providerSessionId: sessionId } : {}),
          continuationMode
        }
      },
      ...(platformId === 'dot' || platformId === 'meta-muse' || platformId === 'gemini'
        ? {
            async cancelRemote(requestId: string): Promise<boolean> {
              remoteCancellations.push(requestId)
              return true
            }
          }
        : {})
    }
    router.register(adapter)
  }

  return {
    router,
    allBots: catalog,
    calls,
    remoteCancellations,
    setBehavior(botId, behavior) {
      if (!behavior) behaviors.delete(botId)
      else behaviors.set(botId, behavior)
    },
    setOnline(botId, online) {
      onlineOverrides.set(botId, online)
    }
  }
}
