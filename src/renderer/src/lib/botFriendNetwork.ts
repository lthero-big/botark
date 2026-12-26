import type { PlatformId } from '@adapters/types'
import type {
  BotRouteTuple,
  HubAccountCollaborationPolicy,
  HubBotDirectoryItem,
  WorkspaceContactGrant
} from '@shared/hub/types'
import { buildBotRouteKey } from '@shared/richMessage'
import type { DelegationTrace } from '@/components/hub/types'
import { platformDisplayName } from '@/lib/conversationExport'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import type { HubDelegationView } from '@/services/hubClient'

export type FriendRelationshipKind =
  | 'same_account'
  | 'shared_workspace_friend'
  | 'explicit_contact_grant'

export interface DiscoverableBotFriend {
  readonly bot: HubBotDirectoryItem
  readonly routeKey: string
  readonly relationship: FriendRelationshipKind
  readonly relationshipLabel: string
  readonly isDuplicateName: boolean
  readonly isSelf: boolean
  readonly canMention: boolean
  readonly canDelegate: boolean
  readonly grantIds: readonly string[]
}

export interface DiscoverableFriendsSummary {
  readonly friends: readonly DiscoverableBotFriend[]
  readonly workspaceMode: 'shared_workspace' | 'isolated_account'
  readonly workspaceId?: string
  readonly hiddenCrossAccountCount: number
  readonly activeGrantCount: number
}

const MAX_QUOTE_CONTEXT_CHARS = 240
const DUPLICATE_DELEGATION_WINDOW_MS = 60_000
const DEFAULT_MAX_DELEGATION_DEPTH = 3

const SECRET_LEAK_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._-]{16,}/i,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /(?:^|\n)\s*cookie\s*:\s*\S+/i,
  /\b(?:refresh_token|access_token|api_key)\s*[:=]\s*['"]?[A-Za-z0-9._-]{12,}/i
]

export function detectSensitiveSecretInText(text: string): boolean {
  return SECRET_LEAK_PATTERNS.some((re) => re.test(text))
}

/**
 * Resolves the real, policy-enforced discoverable Bot Friend Network from
 * Hub `/directory/bots` + `/workspace/contacts` + `/accounts/policy`.
 *
 * Security invariants:
 * - In `isolated_account` mode, cross-account bots are strictly excluded
 *   (invisible & non-delegatable) as client-side defense-in-depth matching Hub ACLs.
 * - In `shared_workspace` mode, all enabled bots inside the same authorized
 *   workspace are discoverable mutual friends by default, enriched with any
 *   explicit `/workspace/contacts` grant metadata.
 */
export function resolveDiscoverableFriends(input: {
  readonly currentAccountId: string
  readonly policy: HubAccountCollaborationPolicy | null
  readonly bots: readonly HubBotDirectoryItem[]
  readonly workspaceContacts: readonly WorkspaceContactGrant[]
  readonly currentBotRouteKey?: string | null
  readonly query?: string
}): DiscoverableFriendsSummary {
  const mode = input.policy?.workspaceMode ?? 'isolated_account'
  const workspaceId = input.policy?.workspaceId

  const grantsByTargetKey = new Map<string, WorkspaceContactGrant[]>()
  for (const grant of input.workspaceContacts) {
    const key = buildBotRouteKey(grant.target)
    const list = grantsByTargetKey.get(key)
    if (list) list.push(grant)
    else grantsByTargetKey.set(key, [grant])
  }

  let hiddenCrossAccountCount = 0
  const eligible: Array<{
    bot: HubBotDirectoryItem
    routeKey: string
    relationship: FriendRelationshipKind
    relationshipLabel: string
    grantIds: string[]
    canMention: boolean
    canDelegate: boolean
  }> = []

  for (const bot of input.bots) {
    if (!bot.enabled) continue
    const routeKey = buildBotRouteKey(bot.route)
    const isSameAccount = bot.route.accountId === input.currentAccountId

    if (mode === 'isolated_account' && !isSameAccount) {
      hiddenCrossAccountCount += 1
      continue
    }

    const grants = grantsByTargetKey.get(routeKey) ?? []
    const sameWorkspace =
      mode === 'shared_workspace' &&
      Boolean(workspaceId) &&
      bot.collaborationMode === 'shared_workspace' &&
      bot.workspaceId === workspaceId

    if (!isSameAccount && !sameWorkspace && grants.length === 0) {
      hiddenCrossAccountCount += 1
      continue
    }

    const grantActions = new Set(grants.flatMap((g) => g.actions))
    const relationship: FriendRelationshipKind = isSameAccount
      ? 'same_account'
      : grants.length > 0
        ? 'explicit_contact_grant'
        : 'shared_workspace_friend'
    const relationshipLabel =
      relationship === 'same_account'
        ? '本账号好友'
        : relationship === 'explicit_contact_grant'
          ? '共享空间授权好友'
          : '共享空间互为好友'

    const canMention =
      isSameAccount || sameWorkspace || grantActions.has('MESSAGE') || grantActions.has('GROUP')
    const canDelegate =
      bot.acceptsDelegation && (isSameAccount || sameWorkspace || grantActions.has('DELEGATE'))

    eligible.push({
      bot,
      routeKey,
      relationship,
      relationshipLabel,
      grantIds: grants.map((g) => g.grantId),
      canMention,
      canDelegate
    })
  }

  const nameCounts = new Map<string, number>()
  for (const item of eligible) {
    const norm = item.bot.displayName.trim().toLowerCase()
    nameCounts.set(norm, (nameCounts.get(norm) ?? 0) + 1)
  }

  const q = (input.query ?? '').trim().toLowerCase()
  const friends: DiscoverableBotFriend[] = eligible
    .filter((item) => {
      if (!q) return true
      return (
        item.bot.displayName.toLowerCase().includes(q) ||
        item.bot.accountAlias.toLowerCase().includes(q) ||
        item.bot.route.providerId.toLowerCase().includes(q) ||
        item.routeKey.toLowerCase().includes(q) ||
        item.bot.capabilities.some((c) => c.toLowerCase().includes(q))
      )
    })
    .map((item) => ({
      bot: item.bot,
      routeKey: item.routeKey,
      relationship: item.relationship,
      relationshipLabel: item.relationshipLabel,
      isDuplicateName: (nameCounts.get(item.bot.displayName.trim().toLowerCase()) ?? 0) > 1,
      isSelf: Boolean(input.currentBotRouteKey && item.routeKey === input.currentBotRouteKey),
      canMention: item.canMention,
      canDelegate: item.canDelegate,
      grantIds: item.grantIds
    }))

  return {
    friends,
    workspaceMode: mode,
    workspaceId,
    hiddenCrossAccountCount,
    activeGrantCount: input.workspaceContacts.length
  }
}

export type DelegationSafetyCheckResult =
  | { readonly allowed: true; readonly idempotencyKey: string }
  | {
      readonly allowed: false
      readonly code:
        | 'EMPTY_INSTRUCTION'
        | 'ISOLATED_ACCOUNT_DENIED'
        | 'SELF_DELEGATION_BLOCKED'
        | 'MAX_DEPTH_EXCEEDED'
        | 'DUPLICATE_DELEGATION'
        | 'SECRET_LEAK_BLOCKED'
      readonly message: string
    }

/**
 * Client-side preflight guard mirroring Hub's server-side DelegationGuard:
 * blocks isolated cross-account delegation, self-looping, hop-depth overflow,
 * rapid duplicate submissions, and accidental secret/cookie leaks.
 */
export function evaluateDelegationSafety(input: {
  readonly currentAccountId: string
  readonly policy: HubAccountCollaborationPolicy | null
  readonly sourceConversationId: string
  readonly sourceBotRouteKey?: string | null
  readonly targetRoute: BotRouteTuple
  readonly instruction: string
  readonly existingDelegations: readonly HubDelegationView[]
  readonly currentDepth?: number
  readonly maxDepth?: number
  readonly nowMs?: number
}): DelegationSafetyCheckResult {
  const cleanInstruction = input.instruction.trim()
  if (!cleanInstruction) {
    return {
      allowed: false,
      code: 'EMPTY_INSTRUCTION',
      message: '请输入明确的跨 Bot 协作指令。'
    }
  }

  const mode = input.policy?.workspaceMode ?? 'isolated_account'
  if (mode === 'isolated_account' && input.targetRoute.accountId !== input.currentAccountId) {
    return {
      allowed: false,
      code: 'ISOLATED_ACCOUNT_DENIED',
      message: '当前处于隔离账号模式，严禁向其他账号的 Bot 发起委派。'
    }
  }

  const targetRouteKey = buildBotRouteKey(input.targetRoute)
  if (input.sourceBotRouteKey && targetRouteKey === input.sourceBotRouteKey) {
    return {
      allowed: false,
      code: 'SELF_DELEGATION_BLOCKED',
      message: '防循环护栏：不能让当前 Bot 向自己发起跨 Bot 委派。'
    }
  }

  const maxDepth = input.maxDepth ?? DEFAULT_MAX_DELEGATION_DEPTH
  const depth = input.currentDepth ?? 1
  if (depth > maxDepth) {
    return {
      allowed: false,
      code: 'MAX_DEPTH_EXCEEDED',
      message: `防循环护栏：委派深度（${depth}）超过最大限制（${maxDepth}）。`
    }
  }

  if (detectSensitiveSecretInText(cleanInstruction)) {
    return {
      allowed: false,
      code: 'SECRET_LEAK_BLOCKED',
      message: '安全护栏：检测到疑似 API Key / Cookie / Token，请移除敏感凭据后再委派。'
    }
  }

  const now = input.nowMs ?? Date.now()
  const norm = cleanInstruction.toLowerCase().replace(/\s+/g, ' ')
  const duplicate = input.existingDelegations.find(
    (d) =>
      d.status !== 'revoked' &&
      d.sourceConversationId === input.sourceConversationId &&
      d.targetRouteKey === targetRouteKey &&
      d.instruction.trim().toLowerCase().replace(/\s+/g, ' ') === norm &&
      now - d.createdAtMs < DUPLICATE_DELEGATION_WINDOW_MS
  )
  if (duplicate) {
    return {
      allowed: false,
      code: 'DUPLICATE_DELEGATION',
      message: `防重复委派护栏：最近 60 秒内已向该 Bot 发起相同指令（${duplicate.delegationId}）。`
    }
  }

  // Deterministic 10s bucket idempotency key so accidental double-clicks deduplicate cleanly
  const bucket = Math.floor(now / 10_000)
  const hashInput = `${input.sourceConversationId}|${targetRouteKey}|${norm}|${bucket}`
  let hash = 2166136261
  for (let i = 0; i < hashInput.length; i++) {
    hash ^= hashInput.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  const idempotencyKey = `delg_${(hash >>> 0).toString(36)}_${bucket.toString(36)}`

  return { allowed: true, idempotencyKey }
}

/**
 * Composes a minimal, self-contained delegation payload: only the user's
 * explicit request plus an optional bounded single quoted snippet — never
 * full DM history, cookies, or credentials.
 */
export function composeMinimalDelegationPayload(input: {
  readonly instruction: string
  readonly quotedSnippet?: string | null
}): string {
  const clean = input.instruction.trim()
  const snippet = (input.quotedSnippet ?? '').trim().slice(0, MAX_QUOTE_CONTEXT_CHARS)
  if (!snippet) return clean
  return `${clean}\n\n[最小引用上下文]: ${snippet}`
}

/**
 * Maps a real Hub `/api/hub/v1/delegations` record into `DelegationTrace`
 * for `DelegationTraceCard`, preserving source attribution, status, and
 * expandable verbatim `replyText`.
 */
export function toDelegationTraceView(
  d: HubDelegationView,
  initiator: { readonly id: string; readonly name: string },
  depth = 1
): DelegationTrace {
  const targetPlatform: PlatformId = isKnownPlatformId(d.targetRoute.providerId)
    ? d.targetRoute.providerId
    : isKnownPlatformId(d.targetProviderId)
      ? d.targetProviderId
      : 'grok'
  const mappedStatus =
    d.status === 'completed'
      ? ('completed' as const)
      : d.status === 'revoked'
        ? ('cancelled' as const)
        : ('queued' as const)
  const rawReply = d.replyText?.trim() || undefined
  const summary = rawReply
    ? rawReply.length > 160
      ? `${rawReply.slice(0, 160)}…`
      : rawReply
    : d.status === 'queued'
      ? '目标桌面执行节点当前离线，任务已进入隔离离线队列，节点上线后自动回传结果。'
      : undefined

  return {
    requestId: d.delegationId,
    conversationId: d.sourceConversationId,
    mode: 'async',
    status: mappedStatus,
    initiatorBotId: initiator.id,
    initiatorBotName: initiator.name,
    prompt: d.instruction,
    createdAt: d.createdAtMs,
    depth,
    maxDepth: DEFAULT_MAX_DELEGATION_DEPTH,
    targets: [
      {
        targetBotId: d.targetRoute.botId,
        targetBotName: d.targetDisplayName,
        platformId: targetPlatform,
        platformName: platformDisplayName(targetPlatform),
        accountLabel: d.targetAccountAlias,
        accountHandle: d.targetRoute.accountId,
        status: mappedStatus,
        startedAt: d.createdAtMs,
        finishedAt: d.status === 'completed' ? d.updatedAtMs : undefined,
        latencyMs:
          d.status === 'completed' && d.updatedAtMs >= d.createdAtMs
            ? d.updatedAtMs - d.createdAtMs
            : undefined,
        summary,
        rawReply,
        error: d.revokedReason,
        traceConversationId: d.delegationConversationId
      }
    ]
  }
}
