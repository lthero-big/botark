import {
  directoryNode,
  freshNode,
  localDirectDmRelayReady,
  localRelayReady,
  requiresMainSessionForDirectDm,
  supportsLocalAutoCollabRelay,
  supportsLocalDirectDmRelay
} from '@shared/hub/botAvailability'
import type { HubBotDirectoryItem, HubAccountCollaborationPolicy, HubExecutionNodeStatus } from '@shared/hub/types'
import { formatBotRouteKey } from '@shared/hub/types'

/**
 * Bots this account may see. An account without a policy record counts as isolated, as on the Hub:
 * it sees its own Bots only. A policy for another Hub, tenant or account hides everything.
 */
export function workspaceDirectory(bots: readonly HubBotDirectoryItem[], policy: HubAccountCollaborationPolicy | null,
  hubId: string, accountId: string, tenantId: string) {
  const unique = new Map<string, HubBotDirectoryItem>()
  if (policy && (policy.hubId !== hubId || policy.tenantId !== tenantId || policy.accountId !== accountId)) return []
  for (const bot of bots) {
    if (!bot.enabled || bot.route.hubId !== hubId || bot.tenantId !== tenantId ||
        bot.route.providerId !== bot.providerId || formatBotRouteKey(bot.route) !== bot.routeKey) continue
    const shared = policy?.workspaceMode === 'shared_workspace' && policy.workspaceId &&
      bot.workspaceId === policy.workspaceId && bot.collaborationMode === 'shared_workspace'
    const own = bot.route.accountId === accountId
    const privateBot = own && bot.visibilityScope === 'owner_only' && !bot.workspaceId
    // Rust cloud connectors inherit workspace visibility unless explicitly private.
    const visibleShared = shared && (bot.locality === 'cloud_bot'
      ? bot.visibilityScope !== 'owner_only'
      : bot.visibilityScope === 'shared_workspace')
    if (!own && !visibleShared) continue
    if (bot.locality === 'desktop_local_node' && (!bot.executionNodeId || (!privateBot && !visibleShared))) continue
    unique.set(bot.routeKey, bot)
  }
  return [...unique.values()]
}

function lacksIsolation(bot: HubBotDirectoryItem) {
  return bot.availability?.closedPlatformCollabCapability?.targetSupport?.isolatedSessionMode === 'none' ||
    ['dot','calpico','orca','today','cue','ds-bot'].includes(bot.providerId)
}

/** Orthogonal capability check for human-initiated Direct DM (`gemini-web`, `grok`, `meta-muse` + cloud bots). */
export function directDmReady(bot: HubBotDirectoryItem, nodes: readonly HubExecutionNodeStatus[], connected: boolean) {
  if (!connected || !bot.enabled) return false
  if (bot.locality === 'cloud_bot') {
    return (!bot.executionCapability || ['cloud_direct', 'private_gateway'].includes(bot.executionCapability)) &&
      bot.onlineStatus === 'online' && bot.availability?.isAvailable !== false
  }
  return localDirectDmRelayReady(bot, nodes)
}

/** Conservative capability check for group chat relay & autonomous friend collaboration (`gemini-web`, `grok`, `meta-muse` with explicit `acceptsDelegation` + `exposedBotKeys`). */
export function relayReady(bot: HubBotDirectoryItem, nodes: readonly HubExecutionNodeStatus[], connected: boolean) {
  const cap = bot.availability?.closedPlatformCollabCapability
  if (!connected || !bot.enabled || bot.acceptsDelegation === false || lacksIsolation(bot) || cap?.uiBadgeMode === 'manual_bridge_or_deeplink') return false
  if (bot.locality === 'cloud_bot') return (!bot.executionCapability || ['cloud_direct','private_gateway'].includes(bot.executionCapability)) &&
    bot.onlineStatus === 'online' && bot.availability?.isAvailable !== false
  return localRelayReady(bot, nodes)
}

export function compatibleMembers(bots: readonly HubBotDirectoryItem[], accountId: string) {
  return !bots.some(b => b.route.accountId !== accountId) ||
    !bots.some(b => b.locality === 'desktop_local_node' && b.visibilityScope !== 'shared_workspace')
}

export function directoryStatus(bot: HubBotDirectoryItem, nodes: readonly HubExecutionNodeStatus[], connected: boolean) {
  const node = directoryNode(bot, nodes)
  const local = bot.locality === 'desktop_local_node'
  const health = !connected || !node ? '节点待确认' : freshNode(node) ? '节点在线 · 心跳正常' :
    node.status === 'online' ? '心跳超时' : '节点离线'
  const login = { ready: '已登录就绪', login_required: '请在桌面登录', auth_expired: '登录过期', error: '连接异常', unknown: '登录未知' }
  const mainSessionPlatform = local && requiresMainSessionForDirectDm(bot.providerId)
  const manualCollab = local ? !supportsLocalAutoCollabRelay(bot.providerId) || bot.executionCapability !== 'remote_isolated_relay' : lacksIsolation(bot)
  const manualDirect = local
    ? !supportsLocalDirectDmRelay(bot.providerId) ||
      (!mainSessionPlatform &&
        bot.directDmCapability !== 'remote_isolated_relay' &&
        bot.executionCapability !== 'remote_isolated_relay')
    : false
  const shared = bot.visibilityScope === 'shared_workspace' || (bot.locality === 'cloud_bot' &&
    bot.visibilityScope !== 'owner_only' && bot.collaborationMode === 'shared_workspace' && !!bot.workspaceId)
  return {
    nodeName: local ? node?.displayName ?? bot.nodeDisplayName : undefined,
    health: local ? health : undefined,
    node: local ? [node?.displayName ?? '桌面', bot.executionNodeId?.slice(-6), health].filter(Boolean).join(' · ') : undefined,
    connector: local ? login[bot.connectorState ?? 'unknown'] :
      bot.executionCapability === 'private_gateway' || bot.effectiveLocality === 'hub_private_gateway' ? '私有网关' : '云端直连',
    execution: mainSessionPlatform
      ? directDmReady(bot, nodes, connected)
        ? '可私聊（原主会话）'
        : bot.mainSessionDirectDmAuthorized && bot.visibilityScope === 'owner_only'
          ? '不可执行 · 节点离线或未就绪'
          : '未开启主会话跨端直聊'
      : manualCollab && manualDirect ? '仅目录可见 · 官方 MCP 或手工桥接' :
        relayReady(bot, nodes, connected) ? '可远程执行' :
        directDmReady(bot, nodes, connected) ? '支持跨端直聊' : '不可执行 · 请检查连接与授权',
    visibility: shared ? (bot.workspaceId ? '已共享 · ' + bot.workspaceId : '已共享') : '仅本人跨端私有'
  }
}

export function directoryLabel(bot: HubBotDirectoryItem, nodes: readonly HubExecutionNodeStatus[], connected: boolean) {
  const { node, connector, execution, visibility } = directoryStatus(bot, nodes, connected)
  return [bot.accountAlias, bot.providerId, bot.route.accountId, bot.route.botId.slice(-8),
    node, connector, execution, visibility].filter(Boolean).join(' · ')
}
