/**
 * Keeps this device's Bot groups and the Hub's in step (RHEA-791 1b).
 *
 * The Mac has local groups linked to Hub groups (`botGroupLinks`). The web shows the Hub's groups
 * directly and only uploads local groups that its conversations use.
 *
 * - A group missing from a failed or empty read was not deleted.
 * - A group missing here was not deleted by the user either; only `deleting` sends a DELETE.
 * - The Hub's Bot assignments are taken first, then this device decides which groups to upload.
 */
import { createId } from '@shared/id'
import { buildBotRouteKey } from '@shared/richMessage'
import { resolveDmPrimaryBotRoute } from '@/lib/botDisplayName'
import {
  forgetAgreedGroupValues, getBotGroupLinks, setAgreedGroupOrder, setBotGroupLink, type BotGroupLink,
  type GroupEdits
} from '@/lib/botGroupLinks'
import { forgetAgreedBotGroups, getBotSettingsBaseline, setBotSettingsBaseline } from '@/lib/botSettingsBaseline'
import { forgetPendingPins } from '@/lib/botPins'
import { getLocalHubConversationGroupIds, setLocalHubConversationGroupId } from '@/lib/hubConversationPrefs'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { useHubConnectionStore, type ScopedHubData } from '@/store/hubConnectionStore'
import type { BotGroup } from '@/types'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { useAccountSyncSettingsStore } from './accountSyncSettings'
import { describePinEdits } from './botPinSync'
import { findOwnLocalHubBot } from './botSettingsSync'
import {
  BOT_GROUP_SYNC_CAPABILITY, createHubBotGroup, deleteHubBotGroup, fetchHubBotGroups, HubClientError, patchLocalBot,
  reorderHubBotGroups, updateHubBotGroup, type HubBotGroupRecord
} from './hubClient'
import { localGrant, localRoutes } from './localNodeAccess'

/** The Hub limits group names by UTF-8 bytes, about 26 Chinese characters. */
export const HUB_GROUP_NAME_MAX_BYTES = 80

/** Stands in for the Hub ID of a group that was deleted before this device learned the ID. */
const DELETED = 'deleted'

export function clipGroupName(name: string): string {
  const encoder = new TextEncoder()
  let out = ''
  let bytes = 0
  for (const char of name.trim()) {
    bytes += encoder.encode(char).length
    if (bytes > HUB_GROUP_NAME_MAX_BYTES) break
    out += char
  }
  return out.trim()
}

export interface GroupTarget {
  readonly scopeKey: string
  readonly scope: ScopedHubData
  /** This device has local Bots and groups of its own. */
  readonly mac: boolean
}

/** The account whose groups are shared, or `undefined` when groups stay on this device. */
export function sharedGroupTarget(): GroupTarget | undefined {
  const hub = useHubConnectionStore.getState()
  const scope = hub.getActiveScopedData()
  const scopeKey = hub.getActiveScopeKey()
  if (!scope || !scopeKey || !hub.getActiveProfile()?.capabilities?.includes(BOT_GROUP_SYNC_CAPABILITY)) return undefined
  if (!useAccountSyncSettingsStore.getState().getPreference(scope.hubId, scope.accountId).crossDeviceSyncEnabled) return undefined
  return { scopeKey, scope, mac: Boolean(globalThis.window?.botark?.executionNode) }
}

const isOnline = (scopeKey: string) =>
  sharedGroupTarget()?.scopeKey === scopeKey && useHubConnectionStore.getState().wsStatus === 'connected'

/** The Bots, chats and groups were all read on the current connection. One sync stores all three. */
export const isFreshlyRead = (scopeKey: string) =>
  isOnline(scopeKey) && useHubConnectionStore.getState().botGroupsReadFor === scopeKey

export function notifyGroups(text: string, kind: 'info' | 'warning' = 'warning') {
  useHubConnectionStore.setState({ notice: { id: Date.now(), kind, text } })
}

export const GROUP_DELETED_NOTICE = '分组已被删除'
export const groupErrorStatus = (error: unknown) => (error instanceof HubClientError ? error.status : undefined)
export const groupErrorCode = (error: unknown) => (error instanceof HubClientError ? error.code : undefined)

const localGroups = () => useBotStore.getState().groups
const linksOf = (scopeKey: string) => getBotGroupLinks(scopeKey).groups

export function localGroupIdOf(scopeKey: string, hubGroupId: string): string | undefined {
  return Object.entries(linksOf(scopeKey)).find(([, link]) => link.hubId === hubGroupId)?.[0]
}

/** Send one group request and merge its result, so an older directory read cannot undo it. */
export function requestGroups<T>(
  scopeKey: string,
  request: Parameters<typeof patchLocalBot>[0] extends infer A ? (auth: A) => Promise<T> : never,
  apply?: (scope: ScopedHubData, result: T) => Partial<ScopedHubData>
): Promise<T> {
  if (!isOnline(scopeKey)) return Promise.reject(new Error('Not connected'))
  return useHubConnectionStore.getState().requestBotGroups(scopeKey, request, apply)
}

const withGroup = (group: HubBotGroupRecord) => (scope: ScopedHubData) => ({
  botGroups: (scope.botGroups ?? []).some((g) => g.groupId === group.groupId)
    ? scope.botGroups!.map((g) => (g.groupId === group.groupId ? group : g))
    : [...(scope.botGroups ?? []), group]
})

/** Upload one local group. Safe to repeat after any interruption. */
export async function createLinkedHubGroup(scopeKey: string, localId: string, name: string): Promise<string> {
  const link = linksOf(scopeKey)[localId]
  if (link?.hubId) return link.hubId
  const creationKey = link?.creationKey ?? crypto.randomUUID()
  if (!setBotGroupLink(scopeKey, localId, { creationKey, sent: true })) throw new Error('Storage unavailable')
  const { group } = await requestGroups(
    scopeKey,
    (auth) => createHubBotGroup(auth, { name: clipGroupName(name), creationKey }),
    (scope, result) => withGroup(result.group)(scope)
  )
  setBotGroupLink(scopeKey, localId, { hubId: group.groupId, name: group.name })
  return group.groupId
}

export async function renameHubGroup(scopeKey: string, group: HubBotGroupRecord, name: string): Promise<HubBotGroupRecord> {
  const result = await requestGroups(
    scopeKey,
    (auth) => updateHubBotGroup(auth, group.groupId, { name: clipGroupName(name), expectedConfigVersion: group.configVersion }),
    (scope, saved) => withGroup(saved.group)(scope)
  )
  return result.group
}

export function reorderHubGroups(scopeKey: string, groupIds: readonly string[]) {
  return requestGroups(
    scopeKey,
    (auth) => reorderHubBotGroups(auth, groupIds.map((groupId, sortOrder) => ({ groupId, sortOrder }))),
    (_scope, result) => ({ botGroups: result.groups })
  )
}

export function deleteHubGroup(scopeKey: string, groupId: string) {
  return requestGroups(scopeKey, (auth) => deleteHubBotGroup(auth, groupId), (scope, result) => ({
    botGroups: scope.botGroups?.filter((g) => g.groupId !== groupId),
    bots: scope.bots.map((b) => (result.movedBotRouteKeys.includes(b.routeKey) ? { ...b, groupId: result.movedToGroupId } : b))
  }))
}

/** Move any Bot of this account. Returns the group the Hub actually stored. */
export async function moveHubBotGroup(scopeKey: string, bot: HubBotDirectoryItem, groupId: string) {
  const { bot: saved } = await requestGroups(
    scopeKey,
    (auth) => patchLocalBot(auth, bot.routeKey, { groupId, expectedConfigVersion: bot.configVersion }),
    (scope, result) => ({
      bots: scope.bots.map((b) => (result.bot && b.routeKey === bot.routeKey
        ? { ...b, groupId: result.bot.groupId ?? undefined, configVersion: result.bot.configVersion } : b))
    })
  )
  return { groupId: saved?.groupId ?? undefined, configVersion: saved?.configVersion }
}

/** Requests the Hub refused, kept for this session so they are not resent every 30 seconds. */
const refused = new Set<string>()
const refusal = (scopeKey: string, id: string, value: string) => JSON.stringify([scopeKey, id, value])

/** True: the Hub changed meanwhile, so read it again. False: refused for good. Throws when offline. */
function settleError(error: unknown, refusedKey: string): boolean {
  const status = groupErrorStatus(error)
  if (groupErrorCode(error) === 'BOT_GROUP_LIMIT_REACHED') {
    refused.add(refusedKey)
    notifyGroups('分组数量已达上限，新分组没有同步到其他设备')
    return false
  }
  if (status === 404 || status === 409) return true
  if (status === 400 || status === 413 || status === 422) {
    refused.add(refusedKey)
    return false
  }
  throw error
}

async function upload(scopeKey: string, localId: string, name: string): Promise<boolean> {
  const key = refusal(scopeKey, localId, name)
  if (refused.has(key)) return false
  try {
    await createLinkedHubGroup(scopeKey, localId, name)
    return true
  } catch (error) {
    if (groupErrorStatus(error) !== 410) return settleError(error, key)
    // Created earlier and deleted on another device since: treat it like any other deletion.
    setBotGroupLink(scopeKey, localId, { hubId: DELETED })
    return true
  }
}

function setLocalGroups(update: (groups: BotGroup[]) => BotGroup[]) {
  useBotStore.setState((state) => ({ groups: update(state.groups) }))
  // Saved before the agreed value: after a crash in between, the old value would look like a local edit.
  flushWorkspacePersistence()
}

/** Moves, renames and a new order made here that the Hub does not have yet. They are dropped when the account changes. */
export function findUnsentGroupEdits(scopeKey: string, routeKeyOf: (botId: string) => string | undefined): GroupEdits {
  const { groups: links, order = [] } = getBotGroupLinks(scopeKey)
  const { bots, groups } = useBotStore.getState()
  const deleting = new Set(Object.values(links).filter((link) => link.deleting).map((link) => link.hubId))
  const localOrder = groups.map((g) => links[g.id]?.hubId ?? '').filter((id) => order.includes(id))
  return {
    movedBots: bots.filter((bot) => {
      const routeKey = routeKeyOf(bot.id)
      const agreed = routeKey && !bot.groupFromHub ? getBotSettingsBaseline(scopeKey, routeKey)?.group : undefined
      return agreed !== undefined && !deleting.has(agreed) && links[bot.groupId]?.hubId !== agreed
    }).map((bot) => bot.id),
    renamedGroups: groups.filter(({ id, name, fromHub }) => !fromHub && links[id]?.hubId &&
      links[id].name !== undefined && links[id].name !== name).map((g) => g.id),
    reordered: order.filter((id) => localOrder.includes(id)).some((id, i) => id !== localOrder[i])
  }
}

/** New and deleted groups the Hub does not know yet. These survive a change of account. */
export function hasUnsentGroups(scopeKey: string): boolean {
  return Object.values(linksOf(scopeKey)).some((link) => link.deleting || (link.creationKey && !link.hubId))
}

/** For the user. Contains names from this device only. */
export function describeGroupEdits({ movedBots, renamedGroups, reordered }: GroupEdits): string {
  const { bots, groups } = useBotStore.getState()
  const quote = (ids: readonly string[], items: readonly { id: string; name: string }[]) =>
    items.filter((item) => ids.includes(item.id)).map((item) => `「${item.name}」`).join('')
  const moved = quote(movedBots, bots)
  const renamed = quote(renamedGroups, groups)
  return [moved && `移动${moved}`, renamedGroups.length > 0 && `分组改名${renamed}`, reordered && '分组排序'].filter(Boolean).join('、')
}

/** Text for a notice that waits until the account is synced; earlier, the notice of the switch would replace it. */
let lostNotice = ''

/**
 * Another account's names, order, Bot group assignments and unsent pins must not look like edits made for this one, nor may
 * edits made here be compared with them later. So they go as soon as the account changes, even while offline.
 */
function leaveOtherAccounts(scopeKey: string) {
  const lost = forgetAgreedGroupValues((key) => key !== scopeKey)
  forgetAgreedBotGroups((key) => key !== scopeKey)
  const pins = forgetPendingPins((key) => key !== scopeKey)
  if (lost || pins.length) lostNotice = [lost && describeGroupEdits(lost), describePinEdits(pins)].filter(Boolean).join('、')
}

let lastScopeKey: string | null = null
useHubConnectionStore.subscribe((state) => {
  const scopeKey = state.getActiveScopeKey()
  if (!scopeKey || scopeKey === lastScopeKey) return
  lastScopeKey = scopeKey
  leaveOtherAccounts(scopeKey)
})

let running = false
let again = false

/** Compare and write until nothing is left to do. Each round uses one fresh directory snapshot. */
export async function syncBotGroups(deviceId: string): Promise<void> {
  const target = sharedGroupTarget()
  if (!target) return
  if (running) {
    again = true
    return
  }
  running = true
  const { scopeKey } = target
  try {
    leaveOtherAccounts(scopeKey)
    if (lostNotice) notifyGroups(`切换账号前这些改动没有同步到原账号：${lostNotice}。切回后以云端为准。`)
    lostNotice = ''
    for (let round = 0; round < 12; round += 1) {
      const hub = useHubConnectionStore.getState()
      if (!isOnline(scopeKey) || hub.botGroupsReadFor !== scopeKey) return
      again = false
      if (await syncRound(scopeKey, target.mac, deviceId)) await hub.syncActiveHub().catch(() => undefined)
      else if (!again) return
    }
  } catch {
    // Offline or signed out: the next pass continues from what was saved.
  } finally {
    running = false
  }
}

/** Returns whether anything was sent, in which case the directory has to be read again. */
async function syncRound(scopeKey: string, mac: boolean, deviceId: string): Promise<boolean> {
  const { bots, accounts } = useBotStore.getState()
  const start = sharedGroupTarget()!.scope
  const routes = mac
    ? (await localRoutes(start.hubId, start.accountId, deviceId, bots.map((b) => localGrant(b, accounts[b.activeAccountId])))).routes
    : []
  if (!isOnline(scopeKey)) return false
  const scope = sharedGroupTarget()!.scope
  const hubGroups = scope.botGroups ?? []
  const onHub = new Map(hubGroups.map((g) => [g.groupId, g]))
  const links = () => linksOf(scopeKey)
  let sent = false

  // Finish interrupted uploads first, or their groups would be imported as new ones.
  for (const [localId, link] of Object.entries(links())) {
    if (link.hubId || !link.creationKey) continue
    const group = localGroups().find((g) => g.id === localId)
    if (group ? link.deleting && !link.sent : !link.deleting || !link.sent) setBotGroupLink(scopeKey, localId, null)
    else if (!group) {
      // Deleted here before the Hub answered. The list read earlier may be older than that upload.
      const { groups } = await requestGroups(scopeKey, fetchHubBotGroups, (_scope, read) => ({ botGroups: read.groups }))
      const uploaded = groups.find((g) => g.creationKey === link.creationKey)
      setBotGroupLink(scopeKey, localId, uploaded ? { hubId: uploaded.groupId } : null)
      sent = true
    } else if (await upload(scopeKey, localId, group.name)) sent = true
  }
  if (sent) return true

  const canUpload = (localId: string) =>
    !links()[localId] && localGroups().some((g) => g.id === localId && !g.fromHub)
  const renames: { hub: HubBotGroupRecord; localId: string; name: string }[] = []
  const moves: { bot: HubBotDirectoryItem; groupId: string }[] = []
  // Some Bot's Hub group is not known yet, so do not decide which groups are in use.
  let unsettled = false

  if (mac) {
    takeHubGroups(scopeKey, hubGroups, renames)

    for (const { routeKey, grant } of routes) {
      const bot = useBotStore.getState().bots.find((b) => b.id === grant.botId)
      const hubBot = findOwnLocalHubBot(routeKey)
      if (!bot || !hubBot) continue
      const baseline = getBotSettingsBaseline(scopeKey, routeKey)
      const hubGroup = hubBot.groupId || undefined
      if ((hubBot.configVersion ?? 0) < (baseline?.configVersion ?? 0) || (hubGroup && !onHub.has(hubGroup))) {
        unsettled = true
        continue
      }
      const link: BotGroupLink | undefined = links()[bot.groupId]
      const localGroup = link?.hubId && !link.deleting && onHub.has(link.hubId) ? link.hubId : undefined
      if (!hubGroup) {
        if (localGroup) moves.push({ bot: hubBot, groupId: localGroup })
        continue
      }
      const agree = () => setBotSettingsBaseline(scopeKey, routeKey, { group: hubGroup, configVersion: hubBot.configVersion })
      if (hubGroup === localGroup) {
        if (baseline?.group !== hubGroup) agree()
        continue
      }
      const agreed = baseline?.group
      // Only a move the user made here is sent, and only if the Bot was not moved elsewhere too. When the
      // group it left was deleted, the Hub's value is just the deletion's fallback.
      const movedHere = !bot.groupFromHub && agreed !== undefined && agreed !== localGroup &&
        (agreed === hubGroup || !onHub.has(agreed))
      if (movedHere && localGroup) {
        moves.push({ bot: hubBot, groupId: localGroup })
        continue
      }
      if (movedHere && canUpload(bot.groupId)) continue
      const target = localGroupIdOf(scopeKey, hubGroup)
      if (!target || links()[target]?.deleting) continue
      useBotStore.setState((state) => ({
        bots: state.bots.map((b) => (b.id === bot.id ? { ...b, groupId: target, groupFromHub: true } : b))
      }))
      flushWorkspacePersistence()
      agree()
    }

    // Deleted elsewhere. Bots that are only on this Mac move along instead of disappearing.
    if (hubGroups.length) {
      const receiving = hubGroups.map((g) => localGroupIdOf(scopeKey, g.groupId)).find((id) => id && !links()[id]?.deleting)
      if (receiving) {
        for (const [localId, link] of Object.entries(links())) {
          if (!link.hubId || onHub.has(link.hubId)) continue
          useBotStore.getState().removeGroup(localId, receiving)
          flushWorkspacePersistence()
          if (!localGroups().some((g) => g.id === localId)) setBotGroupLink(scopeKey, localId, null)
        }
      }
    }
  }

  const conversationGroups = getLocalHubConversationGroupIds(scopeKey)
  const usedByConversations = new Set(scope.previews.map((p) => conversationGroups[p.conversationId]))
  if (!unsettled) {
    for (const { id, name } of localGroups()) {
      const used = usedByConversations.has(id) || (mac && useBotStore.getState().bots.some((b) => b.groupId === id))
      if (used && canUpload(id) && await upload(scopeKey, id, name)) sent = true
    }
  }
  for (const { hub, localId, name } of renames) {
    try {
      const saved = await renameHubGroup(scopeKey, hub, name)
      // The Hub may have shortened the name.
      setLocalGroups((groups) => groups.map((g) =>
        g.id === localId && g.name === name && saved.name !== name ? { ...g, name: saved.name, fromHub: true } : g))
      setBotGroupLink(scopeKey, localId, { name: saved.name })
      sent = true
    } catch (error) {
      if (settleError(error, refusal(scopeKey, localId, name))) sent = true
    }
  }
  if (sent) return true

  if (mac && await syncOrder(scopeKey, hubGroups)) return true

  for (const { bot, groupId } of moves) {
    const key = refusal(scopeKey, bot.routeKey, groupId)
    if (refused.has(key)) continue
    try {
      const saved = await moveHubBotGroup(scopeKey, bot, groupId)
      if (saved.groupId === groupId) {
        setBotSettingsBaseline(scopeKey, bot.routeKey, { group: groupId, configVersion: saved.configVersion })
      } else {
        refused.add(key)
        notifyGroups(GROUP_DELETED_NOTICE)
      }
      sent = true
    } catch (error) {
      if (settleError(error, key)) sent = true
    }
  }
  if (sent) return true

  if (await syncConversationGroups(scopeKey, mac, onHub, new Set(routes.map((r) => r.routeKey)))) return true
  if (mac) return syncDeletions(scopeKey, onHub)
  if (onHub.size) {
    for (const [localId, { hubId }] of Object.entries(links())) {
      if (hubId && !onHub.has(hubId)) setBotGroupLink(scopeKey, localId, null)
    }
  }
  return false
}

/** Add, restore and rename local groups to match the Hub, and collect names the user changed here. */
function takeHubGroups(
  scopeKey: string,
  hubGroups: readonly HubBotGroupRecord[],
  renames: { hub: HubBotGroupRecord; localId: string; name: string }[]
) {
  for (const hub of hubGroups) {
    const localId = localGroupIdOf(scopeKey, hub.groupId)
    const link = localId ? linksOf(scopeKey)[localId]! : undefined
    if (link?.deleting) continue
    const group = localGroups().find((g) => g.id === localId)
    if (!localId || !link || !group) {
      const id = localId ?? createId('grp')
      setLocalGroups((groups) => [...groups, { id, name: hub.name, fromHub: true }])
      setBotGroupLink(scopeKey, id, { hubId: hub.groupId, name: hub.name })
      continue
    }
    if (group.name !== hub.name) {
      const edited = !group.fromHub && link.name !== undefined && link.name !== group.name
      if (edited && link.name === hub.name) {
        if (!refused.has(refusal(scopeKey, localId, group.name))) renames.push({ hub, localId, name: group.name })
        continue
      }
      if (edited) notifyGroups(`分组「${group.name}」已在其他设备上改名为「${hub.name}」`, 'info')
      setLocalGroups((groups) => groups.map((g) => (g.id === localId ? { ...g, name: hub.name, fromHub: true } : g)))
    }
    if (link.name !== hub.name) setBotGroupLink(scopeKey, localId, { name: hub.name })
  }
}

async function syncOrder(scopeKey: string, hubGroups: readonly HubBotGroupRecord[]): Promise<boolean> {
  const { groups: links, order: agreed } = getBotGroupLinks(scopeKey)
  const hubOrder = hubGroups.map((g) => g.groupId).filter((id) => {
    const localId = localGroupIdOf(scopeKey, id)
    return localId !== undefined && !links[localId]!.deleting
  })
  const localOrder = localGroups().map((g) => links[g.id]?.hubId).filter((id): id is string => id !== undefined && hubOrder.includes(id))
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i])
  if (!same(localOrder, hubOrder)) {
    // Compare only groups known last time: a new group goes last on the Hub, which is not a reorder.
    const known = agreed?.filter((id) => hubOrder.includes(id)) ?? []
    const keepKnown = (ids: readonly string[]) => ids.filter((id) => known.includes(id))
    const key = refusal(scopeKey, 'order', localOrder.join())
    if (agreed && !same(keepKnown(localOrder), known) && same(keepKnown(hubOrder), known) && !refused.has(key)) {
      try {
        const others = hubGroups.map((g) => g.groupId).filter((id) => !localOrder.includes(id))
        await reorderHubGroups(scopeKey, [...localOrder, ...others])
        setAgreedGroupOrder(scopeKey, localOrder)
        return true
      } catch (error) {
        return settleError(error, key)
      }
    }
    // Shared groups take the Hub's order; groups that are only here keep their places.
    setLocalGroups((groups) => {
      const next = hubOrder.map((id) => groups.find((g) => links[g.id]?.hubId === id)!)
      return groups.map((g) => (hubOrder.includes(links[g.id]?.hubId ?? '') ? next.shift()! : g))
    })
  }
  if (!agreed || !same(agreed, hubOrder)) setAgreedGroupOrder(scopeKey, hubOrder)
  return false
}

/** Conversations used to have their own group on each device. A DM now follows its Bot; group chats stay per device. */
async function syncConversationGroups(
  scopeKey: string,
  mac: boolean,
  onHub: ReadonlyMap<string, HubBotGroupRecord>,
  ownRouteKeys: ReadonlySet<string>
): Promise<boolean> {
  const scope = sharedGroupTarget()!.scope
  let sent = false
  for (const [conversationId, saved] of Object.entries(getLocalHubConversationGroupIds(scopeKey))) {
    const preview = scope.previews.find((p) => p.conversationId === conversationId)
    if (!preview) continue
    const move = (groupId: string | null) => setLocalHubConversationGroupId(scopeKey, conversationId, groupId)
    const linked = onHub.has(saved) ? saved : linksOf(scopeKey)[saved]?.hubId
    const hubGroup = linked && onHub.has(linked) ? linked : undefined
    if (preview.kind !== 'dm') {
      if (!mac && linked && saved !== hubGroup && onHub.size) move(hubGroup ?? null)
      continue
    }
    const route = resolveDmPrimaryBotRoute(scope, preview, scope.conversationsById[conversationId])
    const routeKey = route ? buildBotRouteKey(route) : undefined
    const bot = scope.bots.find((b) => b.routeKey === routeKey && b.route.accountId === scope.accountId)
    if (!bot) continue
    if (ownRouteKeys.has(bot.routeKey) || bot.groupId || (linked && !hubGroup && onHub.size)) {
      move(null)
      continue
    }
    const key = refusal(scopeKey, bot.routeKey, saved)
    if (!hubGroup || refused.has(key)) continue
    try {
      const result = await moveHubBotGroup(scopeKey, bot, hubGroup)
      if (result.groupId === hubGroup) move(null)
      else refused.add(key)
      sent = true
    } catch (error) {
      if (settleError(error, key)) sent = true
    }
  }
  return sent
}

async function syncDeletions(scopeKey: string, onHub: ReadonlyMap<string, HubBotGroupRecord>): Promise<boolean> {
  const links = linksOf(scopeKey)
  const deleting = Object.entries(links).filter(([, link]) => link.deleting && link.hubId && onHub.has(link.hubId))
  if (!deleting.length) return false
  // The Hub keeps at least one group, so the one that receives the Bots has to exist there first.
  if (deleting.length === onHub.size) {
    const candidates = localGroups().filter((g) => !links[g.id] && !g.fromHub)
    const bots = useBotStore.getState().bots
    const receiving = candidates.find((g) => bots.some((b) => b.groupId === g.id)) ?? candidates[0]
    if (receiving && await upload(scopeKey, receiving.id, receiving.name)) return true
  }
  let sent = false
  for (const [localId, link] of deleting) {
    const key = refusal(scopeKey, localId, 'delete')
    if (refused.has(key)) continue
    try {
      await deleteHubGroup(scopeKey, link.hubId!)
    } catch (error) {
      if (groupErrorCode(error) === 'LAST_BOT_GROUP') {
        // The next round puts the group back.
        setBotGroupLink(scopeKey, localId, { deleting: undefined })
        notifyGroups('至少要保留一个分组，已恢复刚才删除的分组')
        return true
      }
      if (groupErrorStatus(error) !== 404) {
        if (settleError(error, key)) sent = true
        continue
      }
    }
    if (localGroups().some((g) => g.id === localId)) useBotStore.getState().removeGroup(localId)
    if (!localGroups().some((g) => g.id === localId)) setBotGroupLink(scopeKey, localId, null)
    sent = true
  }
  return sent
}
