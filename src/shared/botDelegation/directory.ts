/**
 * Bot Friends Directory (RHEA-619 Prototype)
 *
 * Manages exact multi-platform Bot identities, same-name/multi-account
 * disambiguation, capability tags, groups, enable/disable toggles, and strict
 * caller-scoped ACLs (non-enumeration guarantee for unauthorized accounts).
 */
import type {
  BotAccessRule,
  BotCapabilityTag,
  BotDiscoveryQuery,
  BotFriendProfile,
  BotFriendPublicView,
  BotOnlineStatus
} from './types'

export class BotFriendsDirectory {
  private readonly profiles = new Map<string, BotFriendProfile>()

  register(profile: BotFriendProfile): void {
    const botId = profile.identity.botId.trim()
    if (!botId) {
      throw new Error('BotFriendProfile.identity.botId must be non-empty')
    }
    this.profiles.set(botId, cloneProfile(profile))
  }

  registerMany(profiles: readonly BotFriendProfile[]): void {
    for (const profile of profiles) {
      this.register(profile)
    }
  }

  remove(botId: string): boolean {
    return this.profiles.delete(botId)
  }

  /** Internal lookup for Hub/orchestrator use only; never expose directly to callers. */
  getInternal(botId: string): BotFriendProfile | undefined {
    const found = this.profiles.get(botId)
    return found ? cloneProfile(found) : undefined
  }

  setOnlineStatus(botId: string, status: BotOnlineStatus): boolean {
    const existing = this.profiles.get(botId)
    if (!existing) return false
    existing.onlineStatus = status
    return true
  }

  setEnabled(botId: string, enabled: boolean): boolean {
    const existing = this.profiles.get(botId)
    if (!existing) return false
    existing.access = { ...existing.access, enabled }
    return true
  }

  setAcceptsDelegation(botId: string, acceptsDelegation: boolean): boolean {
    const existing = this.profiles.get(botId)
    if (!existing) return false
    existing.access = { ...existing.access, acceptsDelegation }
    return true
  }

  updateAccess(botId: string, patch: Partial<BotAccessRule>): boolean {
    const existing = this.profiles.get(botId)
    if (!existing) return false
    existing.access = {
      ...existing.access,
      ...patch,
      allowedCallers: patch.allowedCallers ? [...patch.allowedCallers] : [...existing.access.allowedCallers],
      ...(patch.trustedWorkspaces
        ? { trustedWorkspaces: [...patch.trustedWorkspaces] }
        : existing.access.trustedWorkspaces
          ? { trustedWorkspaces: [...existing.access.trustedWorkspaces] }
          : {})
    }
    return true
  }

  setGroups(botId: string, groups: readonly string[]): boolean {
    const existing = this.profiles.get(botId)
    if (!existing) return false
    existing.groups = [...new Set(groups.map((g) => g.trim()).filter(Boolean))]
    return true
  }

  /**
   * Lists ONLY bots that `callerId` is explicitly authorized to see.
   * Disabled bots or bots without `callerId` in `allowedCallers` are completely
   * omitted so callers can never enumerate unauthorized accounts.
   */
  listVisibleFriends(callerId: string, query: BotDiscoveryQuery = {}): BotFriendPublicView[] {
    const visible: BotFriendProfile[] = []
    for (const profile of this.profiles.values()) {
      if (profile.identity.botId === callerId) continue
      if (!this.isCallerAuthorized(profile, callerId)) continue
      if (query.platformId && profile.identity.platformId !== query.platformId) continue
      if (query.group && !profile.groups.includes(query.group)) continue
      if (query.onlyOnline && profile.onlineStatus !== 'online') continue
      if (query.onlyDelegatable && !profile.access.acceptsDelegation) continue
      if (query.requiredTags && query.requiredTags.length > 0) {
        const hasAll = query.requiredTags.every((tag) => profile.capabilityTags.includes(tag))
        if (!hasAll) continue
      }
      if (query.searchText) {
        const needle = query.searchText.trim().toLowerCase()
        const haystack = [
          profile.identity.displayName,
          profile.identity.accountLabel,
          profile.identity.platformId,
          profile.identity.modelVersion ?? '',
          ...profile.capabilityTags,
          ...profile.groups
        ]
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(needle)) continue
      }
      visible.push(profile)
    }

    const nameCounts = new Map<string, number>()
    for (const p of visible) {
      const key = p.identity.displayName.trim().toLowerCase()
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
    }

    return visible
      .map((profile) => toPublicFriendView(profile, nameCounts))
      .sort((a, b) => a.disambiguatedName.localeCompare(b.disambiguatedName) || a.botId.localeCompare(b.botId))
  }

  /**
   * Suggests authorized friends matching capability tags (for primary bots like Dot
   * to recommend specialists without exposing unauthorized bots).
   */
  recommendFriends(
    callerId: string,
    desiredTags: readonly BotCapabilityTag[],
    opts: { onlyOnline?: boolean } = {}
  ): BotFriendPublicView[] {
    const candidates = this.listVisibleFriends(callerId, {
      onlyDelegatable: true,
      ...(opts.onlyOnline ? { onlyOnline: true } : {})
    })
    if (desiredTags.length === 0) return candidates
    const scored = candidates
      .map((friend) => {
        const matchCount = desiredTags.filter((tag) => friend.capabilityTags.includes(tag)).length
        return { friend, matchCount }
      })
      .filter((item) => item.matchCount > 0)
      .sort((a, b) => b.matchCount - a.matchCount || a.friend.disambiguatedName.localeCompare(b.friend.disambiguatedName))
    return scored.map((item) => item.friend)
  }

  /**
   * Fail-closed target authorization lookup.
   * Returns `undefined` for nonexistent, disabled, non-accepting, or unauthorized
   * bots so callers cannot distinguish "does not exist" from "forbidden".
   */
  resolveAuthorizedTarget(callerId: string, targetBotId: string): BotFriendProfile | undefined {
    if (!callerId || !targetBotId || callerId === targetBotId) return undefined
    const profile = this.profiles.get(targetBotId)
    if (!profile) return undefined
    if (!this.isCallerAuthorized(profile, callerId)) return undefined
    if (!profile.access.acceptsDelegation) return undefined
    return cloneProfile(profile)
  }

  private isCallerAuthorized(profile: BotFriendProfile, callerId: string): boolean {
    if (!profile.access.enabled) return false
    return profile.access.allowedCallers.includes(callerId)
  }
}

function toPublicFriendView(
  profile: BotFriendProfile,
  nameCounts: ReadonlyMap<string, number>
): BotFriendPublicView {
  const key = profile.identity.displayName.trim().toLowerCase()
  const isDuplicateName = (nameCounts.get(key) ?? 0) > 1
  const disambiguatedName = isDuplicateName
    ? `${profile.identity.displayName} (${profile.identity.platformId} · ${profile.identity.accountLabel})`
    : profile.identity.displayName

  return {
    botId: profile.identity.botId,
    displayName: profile.identity.displayName,
    disambiguatedName,
    ...(profile.identity.avatarUrl ? { avatarUrl: profile.identity.avatarUrl } : {}),
    platformId: profile.identity.platformId,
    accountId: profile.identity.accountId,
    accountLabel: profile.identity.accountLabel,
    ...(profile.identity.remoteAgentId ? { remoteAgentId: profile.identity.remoteAgentId } : {}),
    ...(profile.identity.modelVersion ? { modelVersion: profile.identity.modelVersion } : {}),
    workspaceId: profile.identity.workspaceId,
    onlineStatus: profile.onlineStatus,
    capabilityTags: [...profile.capabilityTags],
    capabilities: { ...profile.capabilities },
    groups: [...profile.groups],
    acceptsDelegation: profile.access.acceptsDelegation
  }
}

function cloneProfile(profile: BotFriendProfile): BotFriendProfile {
  return {
    identity: { ...profile.identity },
    onlineStatus: profile.onlineStatus,
    capabilityTags: [...profile.capabilityTags],
    capabilities: { ...profile.capabilities },
    groups: [...profile.groups],
    access: {
      acceptsDelegation: profile.access.acceptsDelegation,
      allowedCallers: [...profile.access.allowedCallers],
      ...(profile.access.trustedWorkspaces ? { trustedWorkspaces: [...profile.access.trustedWorkspaces] } : {}),
      enabled: profile.access.enabled
    }
  }
}
