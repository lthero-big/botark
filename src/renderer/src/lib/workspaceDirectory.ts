import type { HubBotDirectoryItem, HubAccountCollaborationPolicy, HubExecutionNodeStatus } from '@shared/hub/types'
import { formatBotRouteKey } from '@shared/hub/types'

export function workspaceDirectory(bots: readonly HubBotDirectoryItem[], policy: HubAccountCollaborationPolicy | null,
  hubId: string, accountId: string, tenantId: string) {
  const unique = new Map<string, HubBotDirectoryItem>()
  if (!policy || policy.hubId !== hubId || policy.tenantId !== tenantId || policy.accountId !== accountId) return []
  for (const bot of bots) {
    if (!bot.enabled || bot.route.hubId !== hubId || bot.tenantId !== tenantId ||
        bot.route.providerId !== bot.providerId || formatBotRouteKey(bot.route) !== bot.routeKey) continue
    const shared = policy.workspaceMode === 'shared_workspace' && policy.workspaceId &&
      bot.workspaceId === policy.workspaceId && bot.collaborationMode === 'shared_workspace'
    if (bot.locality === 'desktop_local_node' && (!shared || bot.visibilityScope !== 'shared_workspace' || !bot.executionNodeId)) continue
    if (bot.route.accountId !== accountId && (!shared || bot.visibilityScope === 'owner_only')) continue
    unique.set(bot.routeKey, bot)
  }
  return [...unique.values()]
}

function lacksIsolation(bot: HubBotDirectoryItem) {
  return bot.availability?.closedPlatformCollabCapability?.targetSupport?.isolatedSessionMode === 'none' ||
    ['dot','calpico','orca','today','cue','ds-bot'].includes(bot.providerId)
}

export function relayReady(bot: HubBotDirectoryItem, nodes: readonly HubExecutionNodeStatus[], connected: boolean) {
  const cap = bot.availability?.closedPlatformCollabCapability
  if (!connected || !bot.enabled || lacksIsolation(bot) || cap?.uiBadgeMode === 'manual_bridge_or_deeplink') return false
  if (bot.locality === 'cloud_bot') return bot.onlineStatus === 'online' && bot.availability?.isAvailable !== false
  return bot.onlineStatus === 'online' && bot.availability?.isAvailable === true &&
    nodes.some(n => n.nodeId === bot.executionNodeId && n.accountId === bot.route.accountId &&
      n.tenantId === bot.tenantId && n.hubId === bot.route.hubId && n.status === 'online' &&
      n.exposedBotKeys.includes(bot.routeKey) && Math.abs(Date.now() - n.lastHeartbeatAtMs) <= 90000)
}

export function directoryLabel(bot: HubBotDirectoryItem, nodes: readonly HubExecutionNodeStatus[], connected: boolean) {
  const local = bot.locality === 'desktop_local_node'
  const location = local ? '本地 ' + (bot.nodeDisplayName ?? '') + ' ' + bot.executionNodeId :
    bot.effectiveLocality === 'hub_private_gateway' ? '私有网关' : '云端连接器'
  const restricted = lacksIsolation(bot)
  const status = restricted ? '无独立会话 · 请用官方 MCP 或手工桥接' : !connected ? '连接待确认' :
    relayReady(bot, nodes, connected) ? '在线' : local ? '不可用，请检查节点心跳和登录' : '不可用'
  return [bot.accountAlias, bot.routeKey, location, status, bot.workspaceId ?? '仅本人',
    bot.acceptsDelegation ? '允许委派' : '禁止委派', ...bot.capabilities].join(' · ')
}
