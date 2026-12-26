/**
 * Group-Chat 4-Tuple Routing & AC-8A Account Collaboration Policy (Stage 4C / RHEA-634).
 *
 * Enforces canonical `(hubId, providerId, accountId, botId)` routing identity and
 * `shared_workspace` vs `isolated_account` collaboration boundaries in collaboration rooms:
 * - Same-account bots can always collaborate within their own account.
 * - Cross-account bots require the same `hubId`, matching `workspaceId`, and BOTH accounts
 *   explicitly configured as `shared_workspace` (using `canCollaborateBetweenAccounts` from
 *   `src/shared/richMessage/actionRouter.ts`).
 * - Switching any account to `isolated_account` immediately revokes cross-account room access
 *   (no directory exposure, no `@` routing, no `[HANDOFF]` delegation, no DM history migration,
 *   and strict credential isolation).
 * - Legacy rooms whose accounts have zero explicit entries in `useAccountIdentityStore`
 *   preserve backward-compatible behavior so existing single-workspace tests never regress.
 */

import type { PlatformId } from '@adapters/types'
import {
  formatBotRouteKey,
  type AccountCollaborationMode,
  type BotRouteTuple
} from '@shared/hub/types'
import { canCollaborateBetweenAccounts } from '@shared/richMessage'
import {
  buildBotRouteTuple,
  resolveAccountAlias,
  resolveAccountHubDisplay
} from '@/lib/botIdentity'
import {
  DEFAULT_ACCOUNT_IDENTITY_META,
  DEFAULT_LOCAL_HUB_ID,
  type AccountIdentityMeta
} from '@/store/accountIdentityStore'
import type { Bot, BotAccount } from '@/types'
import { normalizeMentionName, type RoomMember } from './model'

export type RoomRevocationReason =
  | 'isolated_account_blocked'
  | 'cross_hub_blocked'
  | 'different_workspace_blocked'

export interface RoomMemberIdentityResolution {
  readonly routeTuple: BotRouteTuple
  readonly routeKey: string
  readonly hubId: string
  readonly hubLabel: string
  readonly isNonLocalHub: boolean
  readonly accountAlias: string
  readonly collaborationMode: AccountCollaborationMode
  readonly workspaceId?: string
  readonly hasExplicitIdentity: boolean
}

export function resolveMemberIdentity(
  member: Pick<RoomMember, 'botId' | 'accountId' | 'platform' | 'hubId' | 'hubLabel' | 'accountAlias' | 'collaborationMode' | 'workspaceId'>,
  accounts: Record<string, Pick<BotAccount, 'id' | 'displayName' | 'handle' | 'label'> | undefined>,
  identityEntries: Record<string, AccountIdentityMeta>
): RoomMemberIdentityResolution {
  const entry = identityEntries[member.accountId]
  const effectiveMeta: AccountIdentityMeta = entry ?? {
    ...DEFAULT_ACCOUNT_IDENTITY_META,
    ...(member.hubId ? { hubId: member.hubId } : {}),
    ...(member.hubLabel ? { hubLabel: member.hubLabel } : {}),
    ...(member.accountAlias ? { alias: member.accountAlias } : {}),
    ...(member.collaborationMode ? { collaborationMode: member.collaborationMode } : {}),
    ...(member.workspaceId ? { workspaceId: member.workspaceId } : {})
  }
  const { hubId, hubLabel, isNonLocalHub } = resolveAccountHubDisplay(effectiveMeta)
  const routeTuple = buildBotRouteTuple({
    hubId,
    providerId: member.platform,
    accountId: member.accountId,
    botId: member.botId
  })
  const routeKey = formatBotRouteKey(routeTuple)
  const accountAlias = resolveAccountAlias(
    accounts[member.accountId],
    effectiveMeta,
    member.accountId
  )
  const hasExplicitIdentity = Boolean(
    entry ||
      member.collaborationMode !== undefined ||
      (member.hubId && member.hubId !== DEFAULT_LOCAL_HUB_ID)
  )
  return {
    routeTuple,
    routeKey,
    hubId,
    hubLabel,
    isNonLocalHub,
    accountAlias,
    collaborationMode: effectiveMeta.collaborationMode,
    workspaceId: effectiveMeta.workspaceId,
    hasExplicitIdentity
  }
}

export function hasExplicitCollaborationPolicy(
  members: ReadonlyArray<Pick<RoomMember, 'accountId' | 'hubId' | 'collaborationMode'>>,
  identityEntries: Record<string, AccountIdentityMeta>
): boolean {
  return members.some(
    (m) =>
      Boolean(identityEntries[m.accountId]) ||
      m.collaborationMode !== undefined ||
      Boolean(m.hubId && m.hubId !== DEFAULT_LOCAL_HUB_ID)
  )
}

function isMultiAccountRoster(
  members: ReadonlyArray<Pick<RoomMember, 'accountId' | 'hubId'>>,
  identityEntries: Record<string, AccountIdentityMeta>
): boolean {
  const keys = new Set(
    members.map((m) => {
      const hubId = identityEntries[m.accountId]?.hubId ?? m.hubId ?? DEFAULT_LOCAL_HUB_ID
      return `${hubId}::${m.accountId}`
    })
  )
  return keys.size > 1
}

/**
 * Evaluates collaboration authorization for every member in a room.
 * In a cross-account room with explicit AC-8A policies:
 * - Any `isolated_account` member is immediately revoked (`isolated_account_blocked`).
 * - Any member whose `hubId` or `workspaceId` does not match the room's shared workspace
 *   anchor is revoked (`cross_hub_blocked` / `different_workspace_blocked`).
 */
export function evaluateRoomCollaboration(
  members: ReadonlyArray<RoomMember>,
  accounts: Record<string, Pick<BotAccount, 'id' | 'displayName' | 'handle' | 'label'> | undefined>,
  identityEntries: Record<string, AccountIdentityMeta>
): Map<string, {
  readonly identity: RoomMemberIdentityResolution
  readonly allowed: boolean
  readonly revokedReason?: RoomRevocationReason
}> {
  const result = new Map<
    string,
    {
      readonly identity: RoomMemberIdentityResolution
      readonly allowed: boolean
      readonly revokedReason?: RoomRevocationReason
    }
  >()
  const resolutions = members.map((m) => ({
    member: m,
    identity: resolveMemberIdentity(m, accounts, identityEntries)
  }))

  const enforcePolicy =
    isMultiAccountRoster(members, identityEntries) &&
    hasExplicitCollaborationPolicy(members, identityEntries)

  if (!enforcePolicy) {
    for (const item of resolutions) {
      result.set(item.member.botId, { identity: item.identity, allowed: true })
    }
    return result
  }

  // Pick the room's shared workspace anchor (first shared_workspace member with a workspaceId)
  const anchor = resolutions.find(
    (item) => item.identity.collaborationMode === 'shared_workspace' && item.identity.workspaceId
  )

  for (const item of resolutions) {
    const id = item.identity
    if (id.collaborationMode === 'isolated_account') {
      result.set(item.member.botId, {
        identity: id,
        allowed: false,
        revokedReason: 'isolated_account_blocked'
      })
      continue
    }
    if (!anchor) {
      result.set(item.member.botId, {
        identity: id,
        allowed: false,
        revokedReason: 'different_workspace_blocked'
      })
      continue
    }
    const check = canCollaborateBetweenAccounts(
      {
        hubId: anchor.identity.hubId,
        accountId: anchor.member.accountId,
        workspaceMode: anchor.identity.collaborationMode,
        workspaceId: anchor.identity.workspaceId
      },
      {
        hubId: id.hubId,
        accountId: item.member.accountId,
        workspaceMode: id.collaborationMode,
        workspaceId: id.workspaceId
      }
    )
    result.set(item.member.botId, {
      identity: id,
      allowed: check.allowed,
      ...(check.allowed
        ? {}
        : {
            revokedReason:
              check.reason === 'cross_hub_blocked' ||
              check.reason === 'isolated_account_blocked' ||
              check.reason === 'different_workspace_blocked'
                ? check.reason
                : 'isolated_account_blocked'
          })
    })
  }

  return result
}

export function formatRevocationReasonMessage(reason?: RoomRevocationReason): string {
  switch (reason) {
    case 'cross_hub_blocked':
      return '跨 Hub 账号默认隔离，禁止直接加入同一协作群聊或相互委派'
    case 'different_workspace_blocked':
      return '账号不属于同一共享协作空间（shared_workspace），禁止跨空间群聊协作'
    case 'isolated_account_blocked':
    default:
      return '该账号处于隔离模式（isolated_account），禁止跨账号群聊协作与委派'
  }
}

/**
 * Validates whether a candidate set of bots/members may collaborate together in one room.
 * Rejects mixing `isolated_account` bots with any other account's bots, cross-Hub mixing,
 * or mismatched `workspaceId`s.
 */
export function validateRoomRosterCollaboration(
  candidates: ReadonlyArray<Pick<RoomMember, 'botId' | 'accountId' | 'platform' | 'hubId' | 'collaborationMode' | 'workspaceId'>>,
  identityEntries: Record<string, AccountIdentityMeta>
): { readonly allowed: boolean; readonly reason?: RoomRevocationReason; readonly message?: string } {
  if (candidates.length <= 1) return { allowed: true }
  if (!isMultiAccountRoster(candidates, identityEntries)) return { allowed: true }
  if (!hasExplicitCollaborationPolicy(candidates, identityEntries)) return { allowed: true }

  const peers = candidates.map((m) => {
    const entry = identityEntries[m.accountId]
    const hubId = entry?.hubId ?? m.hubId ?? DEFAULT_LOCAL_HUB_ID
    const workspaceMode = entry?.collaborationMode ?? m.collaborationMode ?? 'isolated_account'
    const workspaceId = entry?.workspaceId ?? m.workspaceId
    return { hubId, accountId: m.accountId, workspaceMode, workspaceId }
  })

  const first = peers[0]!
  for (let i = 1; i < peers.length; i++) {
    const check = canCollaborateBetweenAccounts(first, peers[i]!)
    if (!check.allowed) {
      const reason: RoomRevocationReason =
        check.reason === 'cross_hub_blocked' ||
        check.reason === 'isolated_account_blocked' ||
        check.reason === 'different_workspace_blocked'
          ? check.reason
          : 'isolated_account_blocked'
      return {
        allowed: false,
        reason,
        message: formatRevocationReasonMessage(reason)
      }
    }
  }
  return { allowed: true }
}

/**
 * Filters which bots are visible/discoverable to a given peer account for cross-account
 * group chat creation or coordinator assignment (AC-8A anti-enumeration).
 */
export function filterAuthorizedRoomDirectory(
  bots: readonly Bot[],
  identityEntries: Record<string, AccountIdentityMeta>,
  viewerAccountId: string
): Bot[] {
  const viewerEntry = identityEntries[viewerAccountId]
  const hasAnyPolicy =
    Boolean(viewerEntry) || bots.some((b) => Boolean(identityEntries[b.activeAccountId]))
  if (!hasAnyPolicy) return [...bots]

  const viewerHub = viewerEntry?.hubId ?? DEFAULT_LOCAL_HUB_ID
  const viewerMode = viewerEntry?.collaborationMode ?? 'isolated_account'
  const viewerWorkspace = viewerEntry?.workspaceId

  return bots.filter((bot) => {
    const targetEntry = identityEntries[bot.activeAccountId]
    const targetHub = targetEntry?.hubId ?? DEFAULT_LOCAL_HUB_ID
    const targetMode = targetEntry?.collaborationMode ?? 'isolated_account'
    const targetWorkspace = targetEntry?.workspaceId
    return canCollaborateBetweenAccounts(
      {
        hubId: viewerHub,
        accountId: viewerAccountId,
        workspaceMode: viewerMode,
        workspaceId: viewerWorkspace
      },
      {
        hubId: targetHub,
        accountId: bot.activeAccountId,
        workspaceMode: targetMode,
        workspaceId: targetWorkspace
      }
    ).allowed
  })
}

export function extractBaseMemberName(member: Pick<RoomMember, 'name' | 'accountAlias' | 'hubLabel'>): string {
  const raw = member.name.trim()
  const idx = raw.indexOf(' · ')
  if (idx > 0) {
    const suffix = raw.slice(idx + 3).trim()
    if (
      (member.accountAlias && suffix.startsWith(member.accountAlias)) ||
      (member.hubLabel && suffix.includes(member.hubLabel))
    ) {
      return raw.slice(0, idx).trim()
    }
  }
  return raw.replace(/\s*\(\d+\)$/, '').trim()
}

/**
 * Detects bare ambiguous `@BaseName` mentions (e.g. `@每日新闻推荐` without the account alias
 * suffix) when two or more active members share that base name, preventing silent misrouting.
 */
export function detectAmbiguousBaseMention(
  text: string,
  members: ReadonlyArray<RoomMember>,
  matchedMembers: ReadonlyArray<RoomMember>
): { readonly baseName: string; readonly candidates: readonly RoomMember[] } | undefined {
  if (!text || !/[@＠]/u.test(text)) return undefined
  const active = members.filter((m) => !m.accessRevoked)
  if (active.length < 2) return undefined

  const byBase = new Map<string, RoomMember[]>()
  for (const m of active) {
    const base = normalizeMentionName(extractBaseMemberName(m))
    if (!base) continue
    const list = byBase.get(base) ?? []
    list.push(m)
    byBase.set(base, list)
  }

  const matchedIds = new Set(matchedMembers.map((m) => m.botId))
  for (const [, group] of byBase) {
    if (group.length < 2) continue
    // If any member of this duplicate-name group was already matched unambiguously, skip
    if (group.some((m) => matchedIds.has(m.botId))) continue
    const baseName = extractBaseMemberName(group[0]!)
    const escaped = baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const bareRe = new RegExp(`[@＠]${escaped}(?=$|[\\s,，。！!？?：:；;、])`, 'iu')
    if (bareRe.test(text)) {
      return { baseName, candidates: group }
    }
  }
  return undefined
}

/**
 * Detects if a message explicitly `@`-mentions a member whose cross-account access
 * has been revoked (e.g. switched to `isolated_account`).
 */
export function detectRevokedMemberMention(
  text: string,
  members: ReadonlyArray<RoomMember>
): RoomMember | undefined {
  if (!text || !/[@＠]/u.test(text)) return undefined
  const revoked = members.filter((m) => m.accessRevoked)
  if (!revoked.length) return undefined
  const normalizedText = normalizeMentionName(text)
  for (const m of revoked) {
    const full = normalizeMentionName(m.name)
    if (full && (normalizedText.includes(`@${full}`) || normalizedText.includes(`＠${full}`))) {
      return m
    }
  }
  return undefined
}

export function buildDisambiguatedMemberName(params: {
  baseName: string
  accountAlias?: string
  handle?: string
  hubLabel?: string
  showHubBadge?: boolean
  usedNames: ReadonlySet<string>
  forceDisambiguate?: boolean
}): string {
  const { baseName, accountAlias, handle, hubLabel, showHubBadge, usedNames, forceDisambiguate } = params
  const suffixTag =
    accountAlias && showHubBadge && hubLabel
      ? `${accountAlias} · ${hubLabel}`
      : accountAlias || handle

  if (!forceDisambiguate && !usedNames.has(normalizeMentionName(baseName))) {
    return baseName
  }
  if (suffixTag && !usedNames.has(normalizeMentionName(`${baseName} · ${suffixTag}`))) {
    return `${baseName} · ${suffixTag}`
  }
  if (handle && !usedNames.has(normalizeMentionName(`${baseName} · ${handle}`))) {
    return `${baseName} · ${handle}`
  }
  let n = 2
  while (usedNames.has(normalizeMentionName(`${baseName} (${n})`))) n++
  return `${baseName} (${n})`
}

export function roomMemberPlatformLabel(platform: PlatformId): string {
  return platform
}
