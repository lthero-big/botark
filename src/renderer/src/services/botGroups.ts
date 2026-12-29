/**
 * The groups shown in the sidebar and settings, and every way to change them.
 *
 * On the Mac these are local groups, which `botGroupSync` keeps in step with the Hub. On the web they
 * are the Hub's own groups. When groups are not shared, both use the local ones as before.
 */
import { useEffect, useMemo, useState } from 'react'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import { getBotGroupLinks, setBotGroupLink, useBotGroupLinksVersion } from '@/lib/botGroupLinks'
import { useBotStore } from '@/store/botStore'
import { uniqueGroupName } from '@/store/botNaming'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import type { BotGroup } from '@/types'
import { useAccountSyncSettingsStore } from './accountSyncSettings'
import {
  clipGroupName, createLinkedHubGroup, deleteHubGroup, GROUP_DELETED_NOTICE, groupErrorCode, groupErrorStatus,
  moveHubBotGroup, notifyGroups, renameHubGroup, reorderHubGroups, requestGroups, sharedGroupTarget,
  type GroupTarget
} from './botGroupSync'
import { createHubBotGroup } from './hubClient'

export interface BotGroupsView {
  readonly groups: readonly BotGroup[]
  /** Set when groups are shared between the account's devices. */
  readonly target?: GroupTarget
  /** Where a Hub Bot is shown. Bots without a known group go into the first one, for display only. */
  groupIdOf(hubGroupId: string | null | undefined): string | undefined
}

function readView(): BotGroupsView {
  const { groups, bots } = useBotStore.getState()
  const target = sharedGroupTarget()
  if (!target) return { groups, groupIdOf: () => groups[0]?.id }
  const { scopeKey, scope, mac } = target
  if (mac) {
    const links = getBotGroupLinks(scopeKey).groups
    // Hide empty groups that came from another Hub account.
    const shown = groups.filter((g) => !g.fromHub || links[g.id] || bots.some((b) => b.groupId === g.id))
    const byHubId = new Map(Object.entries(links).map(([id, link]) => [link.hubId, id]))
    return {
      groups: shown,
      target,
      groupIdOf: (id) => {
        const localId = id ? byHubId.get(id) : undefined
        return shown.some((g) => g.id === localId) ? localId : shown[0]?.id
      }
    }
  }
  // Until the account has its first group, the web keeps showing its local ones.
  const shown = scope.botGroups?.length ? scope.botGroups.map((g) => ({ id: g.groupId, name: g.name })) : groups
  return { groups: shown, target, groupIdOf: (id) => (shown.some((g) => g.id === id) ? id! : shown[0]?.id) }
}

export function useBotGroups(): BotGroupsView {
  const groups = useBotStore((s) => s.groups)
  const bots = useBotStore((s) => s.bots)
  const scope = useHubConnectionStore((s) => s.getActiveScopedData())
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const prefs = useAccountSyncSettingsStore((s) => s.byScope)
  const links = useBotGroupLinksVersion()
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `readView` reads exactly these stores
  return useMemo(readView, [groups, bots, scope, profile, prefs, links])
}

/** This Mac's Bots by route key, so that a Bot known both here and to the Hub is counted once. */
export function useLocalRouteKeys(): ReadonlyMap<string, string> {
  const hubId = useHubConnectionStore((s) => s.getActiveScopedData()?.hubId)
  const accountId = useHubConnectionStore((s) => s.getActiveScopedData()?.accountId)
  const deviceId = useHubConnectionStore((s) => s.getActiveSession()?.deviceId)
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const [keys, setKeys] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    let stale = false
    if (!hubId || !accountId || !deviceId || !bots.length) {
      setKeys((prev) => (prev.size ? new Map() : prev))
      return
    }
    void buildLocalRouteMapping(hubId, accountId, deviceId, bots, accounts)
      .then((res) => { if (!stale) setKeys(res.routeKeyToLocalBotId) })
      .catch(() => undefined)
    return () => { stale = true }
  }, [hubId, accountId, deviceId, bots, accounts])
  return keys
}

/** Number of Bots shown in each group, including Bots of the account's other devices. */
export function useBotGroupCounts(view: BotGroupsView): ReadonlyMap<string, number> {
  const bots = useBotStore((s) => s.bots)
  const localKeys = useLocalRouteKeys()
  return useMemo(() => {
    const counts = new Map<string, number>()
    const add = (id: string | undefined) => { if (id) counts.set(id, (counts.get(id) ?? 0) + 1) }
    for (const bot of bots) add(view.groups.some((g) => g.id === bot.groupId) ? bot.groupId : view.groups[0]?.id)
    const scope = view.target?.scope
    for (const bot of scope?.bots ?? []) {
      if (bot.enabled && bot.route.accountId === scope!.accountId && !localKeys.has(bot.routeKey)) add(view.groupIdOf(bot.groupId))
    }
    return counts
  }, [bots, localKeys, view])
}

/** The group that gets the Bots when `groupId` is deleted. The Hub picks its first remaining group. */
export function receivingGroup(view: BotGroupsView, groupId: string): BotGroup | undefined {
  const others = view.groups.filter((g) => g.id !== groupId)
  if (!view.target?.mac) return others[0]
  const links = getBotGroupLinks(view.target.scopeKey).groups
  for (const { groupId: hubId } of view.target.scope.botGroups ?? []) {
    const match = others.find((g) => links[g.id]?.hubId === hubId)
    if (match) return match
  }
  const { bots } = useBotStore.getState()
  return others.find((g) => bots.some((b) => b.groupId === g.id)) ?? others[0]
}

function explain(error: unknown) {
  const status = groupErrorStatus(error)
  const code = groupErrorCode(error)
  if (code === 'LAST_BOT_GROUP') notifyGroups('至少要保留一个分组')
  else if (code === 'BOT_GROUP_LIMIT_REACHED') notifyGroups('分组数量已达上限')
  else if (status === 404 || status === 410) notifyGroups(GROUP_DELETED_NOTICE)
  else if (status === 409) notifyGroups('分组刚在其他设备上改过，请确认后重试')
  else if (status === undefined) notifyGroups('未连接到服务器，分组没有保存')
  else notifyGroups('分组没有保存，请重试')
}

/** Run one change against the Hub, then read the directory again whatever the outcome. */
async function change(work: () => Promise<unknown>): Promise<boolean> {
  let ok = true
  try {
    await work()
  } catch (error) {
    ok = false
    explain(error)
  }
  await useHubConnectionStore.getState().syncActiveHub().catch(() => undefined)
  return ok
}

/** The web only: the Hub group for a shown ID, uploading the local group it stands for when there is none yet. */
async function hubGroupFor(view: BotGroupsView, groupId: string): Promise<string> {
  const { scopeKey, scope } = view.target!
  if (scope.botGroups?.some((g) => g.groupId === groupId)) return groupId
  const local = view.groups.find((g) => g.id === groupId)
  return createLinkedHubGroup(scopeKey, groupId, local?.name ?? 'Workspace')
}

/** The key of a creation whose answer never arrived, so that trying again does not add a second group. */
let unansweredCreate: { readonly scopeKey: string; readonly name: string; readonly key: string } | undefined

export async function addBotGroup(name?: string): Promise<void> {
  const view = readView()
  const { target } = view
  if (!target || target.mac) {
    const id = useBotStore.getState().addGroup(name)
    // Uploaded even while it is empty, because the user asked for it.
    if (target) setBotGroupLink(target.scopeKey, id, { creationKey: crypto.randomUUID() })
    return
  }
  const { scopeKey } = target
  const wanted = clipGroupName(uniqueGroupName(view.groups, name?.trim() || undefined))
  await change(async () => {
    // Otherwise every Bot would jump into the new group, the only one the account has.
    if (!target.scope.botGroups?.length && view.groups[0]) await hubGroupFor(view, view.groups[0].id)
    const key = unansweredCreate?.scopeKey === scopeKey && unansweredCreate.name === wanted
      ? unansweredCreate.key : crypto.randomUUID()
    unansweredCreate = { scopeKey, name: wanted, key }
    try {
      await requestGroups(scopeKey, (auth) => createHubBotGroup(auth, { name: wanted, creationKey: key }))
      unansweredCreate = undefined
    } catch (error) {
      if (groupErrorStatus(error) !== undefined) unansweredCreate = undefined
      throw error
    }
  })
}

export async function renameBotGroup(groupId: string, name: string): Promise<void> {
  const view = readView()
  const next = name.trim()
  if (!next) return
  if (view.target && clipGroupName(next) !== next) notifyGroups('分组名称过长，已自动缩短', 'info')
  if (!view.target || view.target.mac) {
    useBotStore.getState().renameGroup(groupId, view.target ? clipGroupName(next) : next)
    return
  }
  const { scopeKey, scope } = view.target
  await change(async () => {
    const group = scope.botGroups?.find((g) => g.groupId === groupId)
    if (group) await renameHubGroup(scopeKey, group, next)
    else await createLinkedHubGroup(scopeKey, groupId, next)
  })
}

export async function removeBotGroup(groupId: string): Promise<void> {
  const view = readView()
  const receiving = receivingGroup(view, groupId)
  if (!receiving) return
  const { target } = view
  if (!target || target.mac) {
    if (target) {
      const link = getBotGroupLinks(target.scopeKey).groups[groupId]
      if (link) setBotGroupLink(target.scopeKey, groupId, link.hubId || link.sent ? { deleting: true } : null)
    }
    useBotStore.getState().removeGroup(groupId, receiving.id)
    return
  }
  if (!target.scope.botGroups?.some((g) => g.groupId === groupId)) useBotStore.getState().removeGroup(groupId, receiving.id)
  else await change(() => deleteHubGroup(target.scopeKey, groupId))
}

export async function reorderBotGroup(groupId: string, beforeId: string | null): Promise<void> {
  const view = readView()
  if (!view.target || view.target.mac || !view.target.scope.botGroups?.length) {
    useBotStore.getState().reorderGroup(groupId, beforeId)
    return
  }
  const ids = view.groups.map((g) => g.id).filter((id) => id !== groupId)
  const at = beforeId ? ids.indexOf(beforeId) : ids.length
  ids.splice(at < 0 ? ids.length : at, 0, groupId)
  const { scopeKey } = view.target
  await change(() => reorderHubGroups(scopeKey, ids))
}

/** Move a Bot that is not one of this Mac's own: a cloud Bot, or one on another device. */
export async function moveHubBotToGroup(routeKey: string, groupId: string): Promise<boolean> {
  const view = readView()
  const { target } = view
  if (!target) return false
  const { scopeKey, mac } = target
  const current = () => useHubConnectionStore.getState().scopedData[scopeKey]?.bots.find((b) => b.routeKey === routeKey)
  return change(async () => {
    const hubGroup = !mac ? await hubGroupFor(view, groupId)
      : await createLinkedHubGroup(scopeKey, groupId, view.groups.find((g) => g.id === groupId)?.name ?? '')
    const send = async () => {
      const bot = current()
      if (!bot) throw new Error('Bot unavailable')
      return moveHubBotGroup(scopeKey, bot, hubGroup)
    }
    // Any status change of the Bot bumps its version, so a first conflict says nothing about its group.
    const saved = await send().catch(async (error: unknown) => {
      if (groupErrorStatus(error) !== 409) throw error
      await useHubConnectionStore.getState().syncActiveHub()
      return send()
    })
    if (saved.groupId !== hubGroup) notifyGroups(GROUP_DELETED_NOTICE)
  })
}

