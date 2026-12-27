import type { DesktopExecutionNodeBridge } from '@shared/desktopServerBridge'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { formatBotRouteKey } from '@shared/hub/types'
import { registerLocalBot, revokeLocalBot, type HubAuthParams } from './hubClient'

export interface LocalGrant {
  hubId: string
  accountId: string
  workspaceId: string
  localAccountId: string
  botId: string
  displayName: string
}

async function opaqueId(parts: string[]) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)))
  return 'desktop-' + Array.from(new Uint8Array(bytes).slice(0, 16), n => n.toString(16).padStart(2, '0')).join('')
}

export async function publishLocalBot(bridge: DesktopExecutionNodeBridge, auth: HubAuthParams, grant: LocalGrant,
  deviceId: string, stillActive: () => boolean) {
  const { hubId, accountId, workspaceId, displayName, localAccountId } = grant
  const nodeId = await opaqueId([hubId, accountId, deviceId])
  const botId = await opaqueId([nodeId, localAccountId, grant.botId])
  const routeKey = formatBotRouteKey({ hubId, accountId, botId, providerId: 'gemini-web' })
  const current = await bridge.getStatus()
  const keys = current.hubId === hubId && current.accountId === accountId && current.nodeId === nodeId && current.status === 'online'
    ? current.exposedBotKeys : []
  const config = { hubId, accountId, nodeId, displayName: 'BotArk Desktop', exposedBotKeys: keys }
  if (!stillActive()) throw new Error('Scope changed')
  if (current.nodeId !== nodeId || current.status !== 'online') {
    const node = await bridge.configure(config)
    if (node.status !== 'online' || node.nodeId !== nodeId || !stillActive()) throw new Error('Node offline')
  }
  const bot = await registerLocalBot(auth, { botId, displayName, workspaceId, executionNodeId: nodeId })
  if (!stillActive() || bot.routeKey !== routeKey || bot.executionNodeId !== nodeId || bot.workspaceId !== workspaceId ||
      bot.visibilityScope !== 'shared_workspace' || bot.locality !== 'desktop_local_node') throw new Error('Registration mismatch')
  const result = await bridge.configure({ ...config, exposedBotKeys: [...new Set([...keys, routeKey])],
    localBinding: { routeKey, localAccountId } })
  if (result.status !== 'online' || !result.relayActive || !result.exposedBotKeys.includes(routeKey)) throw new Error('Relay offline')
}

export async function pruneLocalNode(bridge: DesktopExecutionNodeBridge, hubId: string, accountId: string, remove: (key: string) => boolean) {
  const node = await bridge.getStatus()
  if (node.hubId !== hubId || node.accountId !== accountId) return
  const exposedBotKeys = node.exposedBotKeys.filter(k => !remove(k))
  if (exposedBotKeys.length === node.exposedBotKeys.length) return
  await bridge.configure({ hubId, accountId, exposedBotKeys, enabled: node.status === 'online' && exposedBotKeys.length > 0 })
}

export async function withdrawLocalBot(bridge: DesktopExecutionNodeBridge, auth: HubAuthParams, bot: HubBotDirectoryItem) {
  await Promise.all([pruneLocalNode(bridge, bot.route.hubId, bot.route.accountId, k => k === bot.routeKey),
    revokeLocalBot(auth, bot.routeKey)])
}
