/**
 * Two-way sync of a local Bot's name and built-in avatar (RHEA-791 1a).
 *
 * - The Mac compares its value and the directory value against the last agreed one,
 *   so an old local value is never written over a newer web edit.
 * - The web saves one explicit user edit against the version it opened.
 * - Uploaded pictures and default avatars are never sent.
 */
import { BOT_SHAPES, resolveBotColor, resolveBotShape } from '@/components/ui/GrokBotMark'
import {
  getBotSettingsBaseline,
  setBotSettingsBaseline,
  type BotSettingsBaseline
} from '@/lib/botSettingsBaseline'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import type { Bot } from '@/types'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { useAccountSyncSettingsStore } from './accountSyncSettings'
import { BOT_USER_FIELDS_CAPABILITY, HubClientError, type LocalBotPatch } from './hubClient'
import { localGrant, localRoutes } from './localNodeAccess'

/** The Hub limits names by UTF-8 bytes, about 40 Chinese characters. */
export const HUB_BOT_NAME_MAX_BYTES = 120

export function botNameFits(name: string): boolean {
  return new TextEncoder().encode(name.trim()).length <= HUB_BOT_NAME_MAX_BYTES
}

export interface BotCharacter {
  readonly shape: string
  readonly color: string
}

const encodeCharacter = ({ shape, color }: BotCharacter) => `${shape}/${color}`

function decodeCharacter(value: string): BotCharacter {
  const [shape = '', color = ''] = value.split('/')
  return { shape, color }
}

/** Platforms whose roster refresh supplies an avatar of its own, which is not a user choice. */
const ROSTER_AVATAR_PLATFORMS: readonly string[] = ['grok', 'ds-bot']

/** Saved before `avatarLocked` existed: unknown whether the user or the platform chose this avatar. */
const isAvatarOwnerUnknown = (bot: Bot) =>
  bot.avatarLocked === undefined && Boolean(bot.avatarShape || bot.avatarColor) &&
  ROSTER_AVATAR_PLATFORMS.includes(bot.platformId)

/** The built-in avatar the user chose on this device; `undefined` for default or platform-supplied ones. */
export function localBotCharacter(bot: Bot): BotCharacter | undefined {
  if (!bot.avatarShape && !bot.avatarColor) return undefined
  if (!bot.avatarLocked && ROSTER_AVATAR_PLATFORMS.includes(bot.platformId)) return undefined
  return { shape: resolveBotShape(bot.id, bot.avatarShape), color: resolveBotColor(bot.id, bot.avatarColor) }
}

/** `undefined`: nothing stored. `null`: stored, but not a built-in avatar this version knows. */
export function hubBotCharacter(
  bot: Pick<HubBotDirectoryItem, 'avatar'>,
  seed: string
): BotCharacter | null | undefined {
  if (!bot.avatar) return undefined
  const { kind, value, color } = bot.avatar
  if (kind !== 'preset' || !(BOT_SHAPES as readonly string[]).includes(value)) return null
  return { shape: value, color: resolveBotColor(seed, color) }
}

export type SyncDecision = 'none' | 'record' | 'push' | 'adopt' | 'conflict'

/** Compare one field. `undefined` means that side has no value. */
export function decideSync(local?: string, baseline?: string, hub?: string): SyncDecision {
  if (local === hub) return local === undefined || baseline === hub ? 'none' : 'record'
  if (hub === undefined) return 'push'
  if (local === undefined) return 'adopt'
  if (baseline === undefined) return 'conflict'
  if (baseline === hub) return 'push'
  return baseline === local ? 'adopt' : 'conflict'
}

interface FieldComparison {
  readonly decision: SyncDecision
  readonly local?: string
  readonly hub?: string
}

/**
 * A value received from a Hub was not edited here, so it never replaces what a Hub has. This matters
 * when one Mac uses several Hubs or accounts: each keeps its own value.
 */
function keepReceived(decision: SyncDecision, received: boolean | undefined, hub: string | undefined): SyncDecision {
  if (!received || (decision !== 'push' && decision !== 'conflict')) return decision
  return hub === undefined ? 'none' : 'adopt'
}

export function compareBotSettings(
  bot: Bot,
  hubBot: HubBotDirectoryItem,
  baseline: BotSettingsBaseline | undefined
): { readonly name: FieldComparison; readonly avatar: FieldComparison } {
  const localName = bot.name.trim() || undefined
  const hubName = hubBot.displayName.trim() || undefined
  let nameDecision = decideSync(localName, baseline?.name, hubName)
  // A name the platform supplied is not a user edit, so a changed Hub name wins.
  if (nameDecision === 'conflict' && baseline?.name !== undefined && !bot.nameLocked) nameDecision = 'adopt'
  nameDecision = keepReceived(nameDecision, bot.nameFromHub, hubName)

  const localCharacter = localBotCharacter(bot)
  const hubCharacter = hubBotCharacter(hubBot, bot.id)
  const localAvatar = localCharacter && encodeCharacter(localCharacter)
  const hubAvatar = hubCharacter ? encodeCharacter(hubCharacter) : undefined
  return {
    name: { decision: nameDecision, local: localName, hub: hubName },
    avatar: {
      // Wait for the first roster refresh rather than replace a choice made before the upgrade.
      decision: hubCharacter === null || isAvatarOwnerUnknown(bot) ? 'none'
        : keepReceived(decideSync(localAvatar, baseline?.avatar, hubAvatar), bot.avatarFromHub, hubAvatar),
      local: localAvatar,
      hub: hubAvatar
    }
  }
}

const isStale = (hubBot: HubBotDirectoryItem, baseline: BotSettingsBaseline | undefined) =>
  hubBot.configVersion !== undefined && hubBot.configVersion < (baseline?.configVersion ?? 0)

/** This Mac's Bots whose name or avatar was changed here and is not on the Hub yet, for the user. */
export function describeUnsentBotSettings(scopeKey: string, routeKeys: ReadonlyMap<string, string>): string {
  const changed = { name: '', avatar: '' }
  for (const bot of useBotStore.getState().bots) {
    const routeKey = routeKeys.get(bot.id)
    const hubBot = findOwnLocalHubBot(routeKey)
    if (!routeKey || !hubBot) continue
    const { name, avatar } = compareBotSettings(bot, hubBot, getBotSettingsBaseline(scopeKey, routeKey))
    if (name.decision === 'push' && botNameFits(bot.name)) changed.name += `「${bot.name}」`
    if (avatar.decision === 'push') changed.avatar += `「${bot.name}」`
  }
  return [changed.name && `改名${changed.name}`, changed.avatar && `头像${changed.avatar}`].filter(Boolean).join('、')
}

export interface BotSettingsConflicts {
  readonly name?: { readonly mine: string; readonly hub: string }
  readonly avatar?: { readonly mine: BotCharacter; readonly hub: BotCharacter }
}

export function findBotSettingsConflicts(scopeKey: string, bot: Bot, hubBot: HubBotDirectoryItem): BotSettingsConflicts {
  const baseline = getBotSettingsBaseline(scopeKey, hubBot.routeKey)
  if (isStale(hubBot, baseline)) return {}
  const { name, avatar } = compareBotSettings(bot, hubBot, baseline)
  return {
    ...(name.decision === 'conflict' ? { name: { mine: name.local!, hub: name.hub! } } : {}),
    ...(avatar.decision === 'conflict'
      ? { avatar: { mine: decodeCharacter(avatar.local!), hub: decodeCharacter(avatar.hub!) } }
      : {})
  }
}

const isVersionConflict = (error: unknown) => error instanceof HubClientError && error.status === 409
/** The Hub rejected the value itself, so sending it again cannot help. */
const isRejectedValue = (error: unknown) =>
  error instanceof HubClientError && (error.status === 400 || error.status === 413 || error.status === 422)

/** Whether the connected Hub protects user-set names from older desktops. */
export function hubProtectsBotNames(): boolean {
  return useHubConnectionStore.getState().getActiveProfile()?.capabilities?.includes(BOT_USER_FIELDS_CAPABILITY) === true
}

/** The current account's own desktop Bot with exactly this route key. */
export function findOwnLocalHubBot(routeKey: string | null | undefined): HubBotDirectoryItem | undefined {
  const scope = useHubConnectionStore.getState().getActiveScopedData()
  if (!scope || !routeKey) return undefined
  return scope.bots.find((b) => b.routeKey === routeKey && b.enabled &&
    b.locality === 'desktop_local_node' && b.route.accountId === scope.accountId)
}

/** False after signing out or switching account, when nothing may be stored for `scopeKey` any more. */
export function isActiveHubScope(scopeKey: string): boolean {
  const hub = useHubConnectionStore.getState()
  return hub.getActiveScopeKey() === scopeKey && hub.getActiveScopedData() !== null
}

function adoptName(bot: Bot, name: string) {
  useBotStore.getState().renameBot(bot.id, name, { fromHub: true })
  // Saved before the agreed value: after a crash in between, the old value would look like a local edit.
  flushWorkspacePersistence()
}

function adoptAvatar(bot: Bot, avatar: string) {
  // Leaves an uploaded picture in place; only the built-in character changes.
  useBotStore.getState().setBotCharacter(bot.id, decodeCharacter(avatar), { fromHub: true })
  // Saved before the agreed value: after a crash in between, the old value would look like a local edit.
  flushWorkspacePersistence()
}

/** A DM titled exactly like the old name follows the rename; any other custom title stays. */
async function renameMatchingDms(routeKey: string, oldName: string | undefined, newName: string) {
  const hub = useHubConnectionStore.getState()
  const scope = hub.getActiveScopedData()
  if (!scope || !oldName || oldName === newName) return
  const matches = scope.previews.filter((p) => {
    const route = p.primaryBotRoute
    return p.kind === 'dm' && p.titleCustomized && p.title.trim() === oldName && route &&
      scope.bots.some((b) => b.routeKey === routeKey && b.route.botId === route.botId &&
        b.route.accountId === route.accountId && b.route.providerId === route.providerId && b.route.hubId === route.hubId)
  })
  for (const p of matches) await hub.renameHubConversation(p.conversationId, newName)
}

/** Values the Hub refused, kept for this session so they are not resent every 30 seconds. */
const refused = new Set<string>()
let syncing = false

/**
 * One pass over this Mac's Bots, deciding and writing from the same directory snapshot.
 * A version conflict only refreshes the directory; the next pass compares again.
 */
export async function syncLocalBotSettings(deviceId: string): Promise<void> {
  const start = useHubConnectionStore.getState()
  const scope = start.getActiveScopedData()
  const scopeKey = start.getActiveScopeKey()
  if (syncing || !scope || !scopeKey) return
  syncing = true
  let refresh = false
  try {
    const { bots, accounts } = useBotStore.getState()
    const grants = bots.map((b) => localGrant(b, accounts[b.activeAccountId]))
    const { routes } = await localRoutes(scope.hubId, scope.accountId, deviceId, grants)
    for (const { routeKey, grant } of routes) {
      const hub = useHubConnectionStore.getState()
      if (!isActiveHubScope(scopeKey) || hub.wsStatus !== 'connected') return
      // The user may switch sync off while an earlier request of this pass is running.
      if (!useAccountSyncSettingsStore.getState().getPreference(scope.hubId, scope.accountId).crossDeviceSyncEnabled) return
      const bot = useBotStore.getState().bots.find((b) => b.id === grant.botId)
      const hubBot = findOwnLocalHubBot(routeKey)
      if (!bot || bot.activeAccountId !== grant.localAccountId || !hubBot) continue
      const baseline = getBotSettingsBaseline(scopeKey, routeKey)
      if (isStale(hubBot, baseline)) continue

      const { name, avatar } = compareBotSettings(bot, hubBot, baseline)
      const agreed: { name?: string; avatar?: string } = {}
      if (name.decision === 'adopt') adoptName(bot, name.hub!)
      if (name.decision === 'adopt' || name.decision === 'record') agreed.name = name.hub
      if (avatar.decision === 'adopt') adoptAvatar(bot, avatar.hub!)
      if (avatar.decision === 'adopt' || avatar.decision === 'record') agreed.avatar = avatar.hub
      if (agreed.name !== undefined || agreed.avatar !== undefined) {
        setBotSettingsBaseline(scopeKey, routeKey, { ...agreed, configVersion: hubBot.configVersion })
      }

      const refusedKey = (value: string) => JSON.stringify([scopeKey, routeKey, value])
      const sendName = name.decision === 'push' && botNameFits(name.local!) && !refused.has(refusedKey(name.local!))
      const sendAvatar = avatar.decision === 'push' && !refused.has(refusedKey(avatar.local!))
      if (!sendName && !sendAvatar) continue
      // Only a rename made here, on top of the value the Hub still has, counts as a user edit.
      const userEdit = sendName && bot.nameLocked === true && baseline?.name !== undefined && hubProtectsBotNames()
      const patch: LocalBotPatch = {
        ...(sendName ? { displayName: name.local } : {}),
        ...(sendAvatar ? { avatar: toHubAvatar(decodeCharacter(avatar.local!)) } : {}),
        ...(userEdit ? { userEdit: true } : {}),
        expectedConfigVersion: hubBot.configVersion
      }
      const refuse = () => {
        if (sendName) refused.add(refusedKey(name.local!))
        if (sendAvatar) refused.add(refusedKey(avatar.local!))
      }
      try {
        const result = await hub.patchOwnLocalBot(routeKey, patch)
        refresh = true
        const saved = result.bot
        if (!saved) continue
        const next: { name?: string; avatar?: string } = {}
        if (sendName) {
          const savedName = saved.displayName.trim()
          if (savedName === name.local) {
            if (!userEdit || result.nameProtected) next.name = savedName
            await renameMatchingDms(routeKey, name.hub, savedName)
          } else if (!userEdit) {
            // The Hub kept a protected name: take it instead of sending ours again.
            const current = useBotStore.getState().bots.find((b) => b.id === bot.id)
            if (current?.name.trim() === name.local) adoptName(bot, savedName)
            next.name = savedName
          } else {
            refused.add(refusedKey(name.local!))
          }
        }
        if (sendAvatar) {
          const savedAvatar = hubBotCharacter(saved, bot.id)
          if (savedAvatar && encodeCharacter(savedAvatar) === avatar.local) next.avatar = avatar.local
          else refused.add(refusedKey(avatar.local!))
        }
        if (isActiveHubScope(scopeKey)) {
          setBotSettingsBaseline(scopeKey, routeKey, { ...next, configVersion: saved.configVersion })
        }
      } catch (error) {
        if (isVersionConflict(error)) refresh = true
        else if (isRejectedValue(error)) refuse()
        else return // Offline or signed out: the next pass tries again.
      }
    }
  } finally {
    syncing = false
    const hub = useHubConnectionStore.getState()
    if (refresh && hub.getActiveScopeKey() === scopeKey) await hub.syncActiveHub().catch(() => undefined)
  }
}

export function toHubAvatar({ shape, color }: BotCharacter) {
  return { kind: 'preset', value: shape, color }
}

/** What the editor showed when it was opened. */
export interface OpenedBotSettings {
  readonly displayName: string
  readonly avatar?: HubBotDirectoryItem['avatar']
  readonly configVersion?: number
}

export type SaveBotSettingsResult =
  | { readonly status: 'saved'; readonly bot: HubBotDirectoryItem }
  /** Someone else changed the same field; `current` is the latest directory copy. */
  | { readonly status: 'conflict'; readonly current: HubBotDirectoryItem }
  | { readonly status: 'error'; readonly reason: 'offline' | 'missing' | 'too_long' | 'unsupported' | 'unconfirmed' | 'failed'; readonly message?: string }

const sameAvatar = (a: OpenedBotSettings['avatar'], b: OpenedBotSettings['avatar']) =>
  a?.kind === b?.kind && a?.value === b?.value && (a?.color ?? '') === (b?.color ?? '')

/** Save an edit the user made themselves. Sends only the changed fields. */
export async function saveHubBotSettings(input: {
  readonly routeKey: string
  readonly opened: OpenedBotSettings
  readonly name?: string
  readonly character?: BotCharacter
}): Promise<SaveBotSettingsResult> {
  const { routeKey, opened, character } = input
  const store = useHubConnectionStore.getState
  const scopeKey = store().getActiveScopeKey()
  const name = input.name?.trim()
  if (store().wsStatus !== 'connected') return { status: 'error', reason: 'offline' }
  if (!findOwnLocalHubBot(routeKey)) return { status: 'error', reason: 'missing' }
  if (name !== undefined && !hubProtectsBotNames()) return { status: 'error', reason: 'unsupported' }
  if (name !== undefined && (!name || !botNameFits(name))) return { status: 'error', reason: 'too_long' }
  const send = (expectedConfigVersion: number | undefined) =>
    store().patchOwnLocalBot(routeKey, {
      ...(name !== undefined ? { displayName: name, userEdit: true } : {}),
      ...(character ? { avatar: toHubAvatar(character) } : {}),
      expectedConfigVersion
    })
  const changedElsewhere = (current: HubBotDirectoryItem) =>
    (name !== undefined && current.displayName.trim() !== opened.displayName.trim() && current.displayName.trim() !== name) ||
    (character !== undefined && !sameAvatar(current.avatar, opened.avatar) && !sameAvatar(current.avatar, toHubAvatar(character)))

  try {
    let result
    try {
      result = await send(opened.configVersion)
    } catch (error) {
      if (!isVersionConflict(error)) throw error
      // Sign-in state changes also bump the version, so only a changed field is a real conflict.
      await store().syncActiveHub()
      const current = store().getActiveScopeKey() === scopeKey ? findOwnLocalHubBot(routeKey) : undefined
      if (!current) return { status: 'error', reason: 'missing' }
      if (changedElsewhere(current)) return { status: 'conflict', current }
      result = await send(current.configVersion)
    }
    const saved = result.bot
    const nameSaved = name === undefined || (result.nameProtected === true && saved?.displayName.trim() === name)
    const avatarSaved = !character || (saved !== undefined && sameAvatar(saved.avatar, toHubAvatar(character)))
    if (nameSaved && name !== undefined) await renameMatchingDms(routeKey, opened.displayName.trim(), name)
    await store().syncActiveHub().catch(() => undefined)
    return saved && nameSaved && avatarSaved
      ? { status: 'saved', bot: saved }
      : { status: 'error', reason: 'unconfirmed' }
  } catch (error) {
    if (isVersionConflict(error)) {
      await store().syncActiveHub().catch(() => undefined)
      const current = findOwnLocalHubBot(routeKey)
      if (current) return { status: 'conflict', current }
    }
    return {
      status: 'error',
      reason: 'failed',
      ...(error instanceof HubClientError ? { message: error.friendlyMessage } : {})
    }
  }
}

/** Apply the user's answer to a conflict shown in Bot details. */
export async function resolveBotSettingsConflict(input: {
  readonly scopeKey: string
  readonly bot: Bot
  readonly hubBot: HubBotDirectoryItem
  readonly field: 'name' | 'avatar'
  readonly keep: 'hub' | 'mine'
}): Promise<SaveBotSettingsResult> {
  const { scopeKey, bot, hubBot, field, keep } = input
  const { name, avatar } = compareBotSettings(bot, hubBot, getBotSettingsBaseline(scopeKey, hubBot.routeKey))
  const chosen = field === 'name' ? name : avatar
  if (keep === 'hub') {
    if (field === 'name') adoptName(bot, chosen.hub!)
    else adoptAvatar(bot, chosen.hub!)
    setBotSettingsBaseline(scopeKey, hubBot.routeKey, { [field]: chosen.hub, configVersion: hubBot.configVersion })
    return { status: 'saved', bot: hubBot }
  }
  const result = await saveHubBotSettings({
    routeKey: hubBot.routeKey,
    opened: hubBot,
    ...(field === 'name' ? { name: chosen.local } : { character: decodeCharacter(chosen.local!) })
  })
  if (result.status === 'saved' && isActiveHubScope(scopeKey)) {
    setBotSettingsBaseline(scopeKey, hubBot.routeKey, { [field]: chosen.local, configVersion: result.bot.configVersion })
  }
  return result
}
