/**
 * Bot pins across devices (RHEA-791 1c). The Hub keeps the pin on the Bot's canonical private chat, so there
 * is nothing to keep in step on the web. The Mac also pins its own Bots locally:
 *
 * - A pin that exists only on this Mac is added to the Hub once, and only if the private chat already exists.
 * - After that the Hub decides, except for a change the user made here for this account (`pending`), which wins
 *   over the Bot's own state too.
 * - A pin made only for this Mac (`pinned` without `pinOnAccount`) is never removed because the Hub has none.
 * - A pin that belongs to a Hub account (`pinOnAccount`) is never sent to another one.
 */
import { buildBotRouteKey } from '@shared/richMessage'
import { resolveDmPrimaryBotRoute } from '@/lib/botDisplayName'
import { getBotPins, setPendingPin, settlePin, type PinEdit } from '@/lib/botPins'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { useHubConnectionStore, type ScopedHubData } from '@/store/hubConnectionStore'
import type { Bot } from '@/types'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { groupErrorStatus, isFreshlyRead, notifyGroups, requestGroups, sharedGroupTarget } from './botGroupSync'
import { findOwnLocalHubBot } from './botSettingsSync'
import { openOrCreateDirectDm, pinHubConversation, type HubConversationView } from './hubClient'

const bots = () => useBotStore.getState().bots

const routesOf = async ({ hubId, accountId }: ScopedHubData, deviceId: string) =>
  (await buildLocalRouteMapping(hubId, accountId, deviceId, bots(), useBotStore.getState().accounts)).localBotIdToRouteKey

/** For the user. Contains names from this device only. */
export function describePinEdits(edits: readonly PinEdit[]): string {
  const names = (pinned: boolean) => bots()
    .filter((bot) => edits.some((edit) => edit.botId === bot.id && edit.pinned === pinned))
    .map((bot) => `「${bot.name}」`).join('')
  return [names(true) && `置顶${names(true)}`, names(false) && `取消置顶${names(false)}`].filter(Boolean).join('、')
}

const applyConversation = (conv: HubConversationView, pinned: boolean) => (scope: ScopedHubData): Partial<ScopedHubData> => ({
  conversationsById: { ...scope.conversationsById, [conv.conversationId]: { ...scope.conversationsById[conv.conversationId], ...conv, pinned } },
  previews: scope.previews.some((p) => p.conversationId === conv.conversationId)
    ? scope.previews.map((p) => (p.conversationId === conv.conversationId ? { ...p, pinned } : p))
    : [{
        conversationId: conv.conversationId, kind: 'dm', title: conv.title, pinned, lastVisibleSeq: 0, unreadCount: 0,
        lastActivityAtMs: conv.updatedAtMs ?? Date.now(),
        ...(conv.primaryBotRoute ? { primaryBotRoute: conv.primaryBotRoute } : {})
      }, ...scope.previews]
})

/** The Hub returns the Bot's canonical private chat, and creates it only when there is none. */
async function openCanonicalDm(scopeKey: string, bot: HubBotDirectoryItem): Promise<HubConversationView> {
  const conversationOf = (res: Awaited<ReturnType<typeof openOrCreateDirectDm>>) => res.conversation ?? res.data
  return conversationOf(await requestGroups(
    scopeKey,
    // No title: the chat has to keep following the Bot's name.
    (auth) => openOrCreateDirectDm(auth, { targetRouteKey: bot.routeKey, targetRoute: bot.route }),
    (scope, res) => applyConversation(conversationOf(res), Boolean(conversationOf(res).pinned))(scope)
  ))
}

async function writePin(scopeKey: string, bot: HubBotDirectoryItem, pinned: boolean): Promise<void> {
  const conv = await openCanonicalDm(scopeKey, bot)
  if (Boolean(conv.pinned) === pinned) return
  await requestGroups(scopeKey, (auth) => pinHubConversation(auth, conv.conversationId, pinned), (scope) => applyConversation(conv, pinned)(scope))
}

/** Pin a Bot that is not on this device and has no private chat yet. */
export async function pinHubBot(bot: HubBotDirectoryItem): Promise<void> {
  const target = sharedGroupTarget()
  try {
    if (!target) throw new Error('Not connected')
    await writePin(target.scopeKey, bot, true)
  } catch {
    notifyGroups(`「${bot.displayName}」没有置顶，请检查连接后重试`)
  }
}

/** Bots whose newest click is not in `pending` yet. A pass must not take their old state for the user's choice. */
const clicked = new Map<string, object>()

/** Pin or unpin one of this Mac's Bots, for the whole account when it is synced. */
export async function setBotPin(botId: string, pinned: boolean): Promise<void> {
  const target = sharedGroupTarget()
  const deviceId = useHubConnectionStore.getState().getActiveSession()?.deviceId
  const shared = Boolean(target?.mac && deviceId)
  useBotStore.getState().setBotPinned(botId, pinned, shared)
  if (!shared) return
  const { scope, scopeKey } = target!
  const click = {}
  clicked.set(botId, click)
  try {
    const routeKey = (await routesOf(scope, deviceId!)).get(botId)
    const known = routeKey && (findOwnLocalHubBot(routeKey) || getBotPins(scopeKey).matched.includes(routeKey))
    if (clicked.get(botId) !== click || sharedGroupTarget()?.scopeKey !== scopeKey) return
    // Not published to this account, or nothing could be saved: the pin stays on this Mac.
    if (!known || !setPendingPin(scopeKey, routeKey, { botId, pinned })) {
      useBotStore.getState().setBotPinned(botId, pinned, false)
      return
    }
  } finally {
    if (clicked.get(botId) === click) clicked.delete(botId)
  }
  await syncBotPins(deviceId!)
}

/** Which of several private chats counts, by account and chats, so the Hub is asked once and not on every pass. */
const canonicalChats = new Map<string, string>()

/** `undefined` when there is no private chat. Old accounts can have several; then the Hub says which one counts. */
async function hubPin(scopeKey: string, scope: ScopedHubData, bot: HubBotDirectoryItem): Promise<boolean | undefined> {
  const chats = scope.previews.filter((p) => {
    const route = p.kind === 'dm' ? resolveDmPrimaryBotRoute(scope, p, scope.conversationsById[p.conversationId]) : null
    return route && buildBotRouteKey(route) === bot.routeKey
  })
  if (chats.length < 2 || chats.every((p) => p.pinned === chats[0]!.pinned)) return chats[0] && Boolean(chats[0].pinned)
  const key = [scopeKey, bot.routeKey, ...chats.map((p) => p.conversationId).sort()].join('|')
  const canonical = chats.find((p) => p.conversationId === canonicalChats.get(key))
  if (canonical) return Boolean(canonical.pinned)
  const conv = await openCanonicalDm(scopeKey, bot)
  canonicalChats.set(key, conv.conversationId)
  return Boolean(conv.pinned)
}

function follow(bot: Bot, pinned: boolean) {
  if (Boolean(bot.pinned) === pinned && (!pinned || bot.pinOnAccount)) return
  useBotStore.getState().setBotPinned(bot.id, pinned, true)
  // Saved before the match: after a crash in between, the old value would look like a local one.
  flushWorkspacePersistence()
}

/** First matches the Hub refused, kept for this session so they are not resent on every pass. */
const refused = new Set<string>()
let running = false
let again = false

/** Compare this Mac's Bots with the Hub. Does nothing until the Bots and chats were read on this connection. */
export async function syncBotPins(deviceId: string): Promise<void> {
  if (running) {
    again = true
    return
  }
  running = true
  try {
    do {
      again = false
      const target = sharedGroupTarget()
      if (!target?.mac) return
      const { scopeKey } = target
      const routes = await routesOf(target.scope, deviceId)
      for (const [botId, routeKey] of routes) {
        if (!isFreshlyRead(scopeKey)) return
        const hubBot = findOwnLocalHubBot(routeKey)
        if (hubBot) await syncOne(scopeKey, botId, hubBot)
      }
    } while (again)
  } catch {
    // Offline or signed out: the next pass continues from what was saved.
  } finally {
    running = false
  }
}

async function syncOne(scopeKey: string, botId: string, hubBot: HubBotDirectoryItem): Promise<void> {
  const { routeKey } = hubBot
  const current = () => bots().find((b) => b.id === botId)
  const edit = () => getBotPins(scopeKey).pending[routeKey]
  const known = await hubPin(scopeKey, sharedGroupTarget()!.scope, hubBot)
  const bot = current()
  if (!bot || clicked.has(botId) || !isFreshlyRead(scopeKey)) return
  const matched = getBotPins(scopeKey).matched.includes(routeKey)
  const pending = edit()
  const key = `${scopeKey}|${routeKey}`
  // The one time a pin from before this account counts, too. Not for a missing chat: upgrading creates none.
  const firstMatch = !matched && bot.pinned && !bot.pinOnAccount && known !== undefined && !refused.has(key)
  const wanted = pending ? pending.pinned : firstMatch ? true : undefined

  if (wanted === undefined) {
    if (bot.pinned && !bot.pinOnAccount && !known) return // Made only for this Mac, so it stays.
    if (known !== undefined) {
      follow(bot, known)
      settlePin(scopeKey, routeKey)
    } else if (matched || bot.pinOnAccount) follow(bot, false)
    return
  }
  // They can differ after a crash, or after a change made while sync was off.
  if (pending) follow(bot, wanted)
  if (wanted !== (known ?? false)) {
    try {
      await writePin(scopeKey, hubBot, wanted)
    } catch (error) {
      const status = groupErrorStatus(error)
      if (!status || ![400, 403, 404, 405, 422, 501].includes(status)) throw error
      notifyGroups(`服务器没有接受对「${bot.name}」的${wanted ? '置顶' : '取消置顶'}`)
      if (pending) {
        follow(current() ?? bot, known ?? false)
        settlePin(scopeKey, routeKey)
      } else refused.add(key)
      return
    }
  }
  const now = current()
  if (!now || !isFreshlyRead(scopeKey)) return
  // Changed again while it was being sent: the next round sends the newer value.
  if (edit()?.pinned !== pending?.pinned) {
    again = true
    return
  }
  // Changed here without a record, or not recorded yet. A later pass settles it.
  if (Boolean(now.pinned) !== wanted) return
  follow(now, wanted)
  settlePin(scopeKey, routeKey)
}
