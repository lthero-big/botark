/**
 * Reactive Desktop RichMessage Action Store (Stage 4C / RHEA-634).
 *
 * Wraps the shared `RichActionRouter` so desktop `MessageBubble` and `ChatArea`
 * share a single 4-tuple-scoped runtime for:
 * - Native write-back via `createDesktopNativeActionExecutor`
 * - Idempotency deduplication & optimistic concurrency (`VERSION_CONFLICT`)
 * - Sensitive / external-side-effect confirmation gating
 * - Offline queueing (`offline_pending`) with user edit, revoke, and reconnect flush
 * - Safe native web fallback (with `javascript:` / `file:` URL blocking)
 */

import { create } from 'zustand'
import {
  RichActionRouter,
  buildBotRouteKey,
  type ActionExecutionContext,
  type BotRouteTuple,
  type InteractiveActionPayload,
  type InteractiveActionRequest,
  type InteractiveActionResult,
  type NativeActionExecutor,
  type NativeWebFallback,
  type OfflinePendingAction,
  type RichMessageEnvelope
} from '@shared/richMessage'
import {
  createDesktopNativeActionExecutor,
  openNativeSessionFromFallback,
  type NativeFallbackOpenResult
} from '@/services/desktopRichActionBridge'
import { useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'

export function richEnvelopeScopeKey(tuple: BotRouteTuple, envelopeId: string): string {
  return `${buildBotRouteKey(tuple)}::${envelopeId}`
}

export interface RichActionStoreState {
  /** Authoritative live envelope snapshots keyed by `richEnvelopeScopeKey(env, env.envelopeId)`. */
  envelopes: Record<string, RichMessageEnvelope>
  /** Active offline pending draft IDs keyed by `richEnvelopeScopeKey(env, env.envelopeId)`. */
  pendingDraftIds: Record<string, string>
  /** Human-readable errors surfaced inline on the matching `RichMessageCard`. */
  errors: Record<string, string>
  /** Last dispatch outcome per envelope (useful for UI badges & regression verification). */
  lastResults: Record<string, InteractiveActionResult>
  /** Optional explicit connectivity override (null = auto from account status / navigator.onLine). */
  networkStatusOverride: 'online' | 'offline' | null

  ensureEnvelope: (envelope: RichMessageEnvelope) => RichMessageEnvelope
  dispatchAction: (
    request: InteractiveActionRequest,
    contextOverride?: Partial<ActionExecutionContext>
  ) => Promise<InteractiveActionResult>
  editOfflineDraft: (
    draftId: string,
    patch: { readonly payload: InteractiveActionPayload; readonly confirmationAccepted?: boolean },
    context: Pick<
      ActionExecutionContext,
      'authorizedHubId' | 'authorizedAccountId' | 'authorizedProviderId' | 'authorizedBotId' | 'nowMs'
    >
  ) => { ok: boolean; draft?: OfflinePendingAction; errorMessage?: string }
  revokeOfflineDraft: (
    draftId: string,
    context: Pick<
      ActionExecutionContext,
      'authorizedHubId' | 'authorizedAccountId' | 'authorizedProviderId' | 'authorizedBotId' | 'nowMs'
    >
  ) => { ok: boolean; newState?: RichMessageEnvelope['state']; errorMessage?: string }
  flushOfflineForScope: (
    context: ActionExecutionContext
  ) => Promise<ReadonlyArray<{ readonly draftId: string; readonly result: InteractiveActionResult }>>
  listOfflineForScope: (
    tuple: Pick<BotRouteTuple, 'hubId' | 'accountId'> & Partial<Pick<BotRouteTuple, 'providerId' | 'botId'>>
  ) => readonly OfflinePendingAction[]
  openNativeSession: (
    fallback: NativeWebFallback,
    envelope: RichMessageEnvelope
  ) => NativeFallbackOpenResult
  setNetworkStatusOverride: (mode: 'online' | 'offline' | null) => void
  clearError: (key: string) => void
  reset: (customExecutor?: NativeActionExecutor) => void
}

let routerInstance: RichActionRouter = createRouter(createDesktopNativeActionExecutor())

function createRouter(executor: NativeActionExecutor): RichActionRouter {
  const router = new RichActionRouter(executor)
  router.subscribe((event) => {
    const key = richEnvelopeScopeKey(event, event.envelopeId)
    const latest = router.getEnvelope(event, event.envelopeId)
    if (!latest) return
    useRichActionStore.setState((s) => {
      const nextPending = { ...s.pendingDraftIds }
      if (latest.state !== 'offline_pending') {
        delete nextPending[key]
      }
      return {
        envelopes: { ...s.envelopes, [key]: latest },
        pendingDraftIds: nextPending
      }
    })
  })
  return router
}

function resolveDefaultNetworkStatus(
  accountId: string,
  override: 'online' | 'offline' | null
): 'online' | 'offline' {
  if (override) return override
  const account = useBotStore.getState().accounts[accountId]
  if (account?.status === 'offline') return 'offline'
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline'
  return 'online'
}

function resolveDefaultContext(
  request: InteractiveActionRequest,
  override?: Partial<ActionExecutionContext>
): ActionExecutionContext {
  const identity = useAccountIdentityStore.getState().entries[request.accountId]
  const authorizedHubId = override?.authorizedHubId ?? identity?.hubId ?? request.hubId
  const authorizedAccountId = override?.authorizedAccountId ?? request.accountId
  const networkStatus =
    override?.networkStatus ??
    resolveDefaultNetworkStatus(request.accountId, useRichActionStore.getState().networkStatusOverride)
  return {
    authorizedHubId,
    authorizedAccountId,
    authorizedProviderId: override?.authorizedProviderId ?? request.providerId,
    authorizedBotId: override?.authorizedBotId ?? request.botId,
    allowNativeActions: override?.allowNativeActions ?? true,
    networkStatus,
    nowMs: override?.nowMs
  }
}

export const useRichActionStore = create<RichActionStoreState>()((set, get) => ({
  envelopes: {},
  pendingDraftIds: {},
  errors: {},
  lastResults: {},
  networkStatusOverride: null,

  ensureEnvelope: (envelope) => {
    const key = richEnvelopeScopeKey(envelope, envelope.envelopeId)
    const existing = routerInstance.getEnvelope(envelope, envelope.envelopeId)
    if (existing) {
      // Preserve live interactive states (offline_pending / responded / submitting / expired)
      // unless upstream pushed a strictly newer card version while still active.
      const shouldUpdate =
        existing.state === 'active' &&
        (envelope.version > existing.version || envelope.state !== existing.state)
      if (!shouldUpdate) {
        if (get().envelopes[key] !== existing) {
          set((s) => ({ envelopes: { ...s.envelopes, [key]: existing } }))
        }
        return existing
      }
    }
    const registered = routerInstance.registerEnvelope(envelope)
    const stored = registered.ok ? (routerInstance.getEnvelope(envelope, envelope.envelopeId) ?? envelope) : envelope
    set((s) => ({
      envelopes: { ...s.envelopes, [key]: stored }
    }))
    return stored
  },

  dispatchAction: async (request, contextOverride) => {
    const key = richEnvelopeScopeKey(request, request.envelopeId)
    const ctx = resolveDefaultContext(request, contextOverride)
    const result = await routerInstance.dispatchAction(request, ctx)
    const latest = routerInstance.getEnvelope(request, request.envelopeId)

    set((s) => {
      const nextEnvelopes = latest ? { ...s.envelopes, [key]: latest } : s.envelopes
      const nextPending = { ...s.pendingDraftIds }
      if (result.status === 'queued_offline' && result.pendingDraftId) {
        nextPending[key] = result.pendingDraftId
      } else if (latest && latest.state !== 'offline_pending') {
        delete nextPending[key]
      }
      const nextErrors = { ...s.errors }
      if (result.ok) {
        delete nextErrors[key]
      } else if (result.errorMessage) {
        nextErrors[key] = result.errorMessage
      }
      return {
        envelopes: nextEnvelopes,
        pendingDraftIds: nextPending,
        errors: nextErrors,
        lastResults: { ...s.lastResults, [key]: result }
      }
    })
    return result
  },

  editOfflineDraft: (draftId, patch, context) => {
    const res = routerInstance.editOfflineAction(draftId, patch, context)
    if (res.ok && res.draft) {
      const key = richEnvelopeScopeKey(res.draft.request, res.draft.request.envelopeId)
      const latest = routerInstance.getEnvelope(res.draft.request, res.draft.request.envelopeId)
      set((s) => {
        const nextErrors = { ...s.errors }
        delete nextErrors[key]
        return {
          envelopes: latest ? { ...s.envelopes, [key]: latest } : s.envelopes,
          pendingDraftIds: { ...s.pendingDraftIds, [key]: draftId },
          errors: nextErrors
        }
      })
    }
    return res
  },

  revokeOfflineDraft: (draftId, context) => {
    const res = routerInstance.revokeOfflineAction(draftId, context)
    if (res.ok) {
      set((s) => {
        const nextPending = { ...s.pendingDraftIds }
        const nextErrors = { ...s.errors }
        for (const [k, id] of Object.entries(nextPending)) {
          if (id === draftId) {
            delete nextPending[k]
            delete nextErrors[k]
          }
        }
        return { pendingDraftIds: nextPending, errors: nextErrors }
      })
    }
    return res
  },

  flushOfflineForScope: async (context) => {
    const results = await routerInstance.flushOfflineActions(context)
    set((s) => {
      const nextPending = { ...s.pendingDraftIds }
      const nextErrors = { ...s.errors }
      const nextResults = { ...s.lastResults }
      const nextEnvelopes = { ...s.envelopes }
      for (const { draftId, result } of results) {
        for (const [k, id] of Object.entries(nextPending)) {
          if (id === draftId && result.ok) {
            delete nextPending[k]
            delete nextErrors[k]
          } else if (id === draftId && !result.ok && result.errorMessage) {
            nextErrors[k] = result.errorMessage
          }
        }
        const env = routerInstance.getEnvelope(
          {
            hubId: context.authorizedHubId,
            providerId: context.authorizedProviderId ?? 'meta-muse',
            accountId: context.authorizedAccountId,
            botId: context.authorizedBotId ?? ''
          },
          result.envelopeId
        )
        if (env) {
          const k = richEnvelopeScopeKey(env, env.envelopeId)
          nextEnvelopes[k] = env
          nextResults[k] = result
        }
      }
      return {
        envelopes: nextEnvelopes,
        pendingDraftIds: nextPending,
        errors: nextErrors,
        lastResults: nextResults
      }
    })
    return results
  },

  listOfflineForScope: (tuple) => routerInstance.listOfflineActions(tuple),

  openNativeSession: (fallback, envelope) => {
    const key = richEnvelopeScopeKey(envelope, envelope.envelopeId)
    const opened = openNativeSessionFromFallback(fallback, envelope)
    if (!opened.ok && opened.errorMessage) {
      set((s) => ({ errors: { ...s.errors, [key]: opened.errorMessage! } }))
    } else {
      set((s) => {
        if (!Object.hasOwn(s.errors, key)) return s
        const nextErrors = { ...s.errors }
        delete nextErrors[key]
        return { errors: nextErrors }
      })
    }
    return opened
  },

  setNetworkStatusOverride: (mode) => set({ networkStatusOverride: mode }),

  clearError: (key) =>
    set((s) => {
      if (!Object.hasOwn(s.errors, key)) return s
      const nextErrors = { ...s.errors }
      delete nextErrors[key]
      return { errors: nextErrors }
    }),

  reset: (customExecutor) => {
    routerInstance = createRouter(customExecutor ?? createDesktopNativeActionExecutor())
    set({
      envelopes: {},
      pendingDraftIds: {},
      errors: {},
      lastResults: {},
      networkStatusOverride: null
    })
  }
}))
