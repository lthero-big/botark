import { useState, type ReactNode } from 'react'
import { ArrowLeft, ExternalLink, MessageSquare, Share2, Trash2 } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { requiresMainSessionForDirectDm } from '@shared/hub/botAvailability'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import { CAPABILITY_LABEL } from '@/components/hub/BotDirectoryPanel'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { CollapsibleSection } from '@/components/ui/CollapsibleSection'
import { useBotSettingsBaselineVersion } from '@/lib/botSettingsBaseline'
import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { providerDisplayLabel, summarizeHubBotAvailability } from '@/lib/botRouteMapping'
import { getHubBotAppearance, useHubBotAppearanceVersion } from '@/lib/hubBotAppearance'
import { getOfficialHttpsUrl } from '@/lib/platformCapabilities'
import { directoryStatus } from '@/lib/workspaceDirectory'
import { useAccountSyncSettingsStore } from '@/services/accountSyncSettings'
import { botNameFits, findBotSettingsConflicts, resolveBotSettingsConflict } from '@/services/botSettingsSync'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import type { Bot, BotAccount } from '@/types'
import { HubBotSettingsEditor, saveErrorText, useCanRenameHubBots } from './HubBotSettingsEditor'

/** These run on an API key or a gateway, so the model is not chosen in an official client. */
const API_PLATFORMS: readonly string[] = ['gemini', 'qwen', 'doubao', 'hermes', 'ds-bot']

const CAPABILITY_EN_LABEL: Record<string, string> = {
  search: 'Search',
  design: 'Design',
  coding: 'Coding',
  analysis: 'Analysis',
  execution: 'Execution',
  reasoning: 'Reasoning',
  writing: 'Writing',
  multimodal: 'Multimodal',
  planning: 'Planning'
}

function localizeDirectoryHealth(health?: string): string | undefined {
  switch (health) {
    case '节点待确认':
      return desktopCopy('节点待确认', 'Node unconfirmed')
    case '节点在线 · 心跳正常':
      return desktopCopy('节点在线 · 心跳正常', 'Online · heartbeat OK')
    case '心跳超时':
      return desktopCopy('心跳超时', 'Heartbeat timed out')
    case '节点离线':
      return desktopCopy('节点离线', 'Offline')
    default:
      return health
  }
}

function localizeDirectoryConnector(connector?: string): string | undefined {
  switch (connector) {
    case '已登录就绪':
      return desktopCopy('已登录就绪', 'Signed in & ready')
    case '请在桌面登录':
      return desktopCopy('请在桌面登录', 'Sign in on desktop')
    case '登录过期':
      return desktopCopy('登录过期', 'Session expired')
    case '连接异常':
      return desktopCopy('连接异常', 'Connection error')
    case '登录未知':
      return desktopCopy('登录未知', 'Status unknown')
    case '云端直连':
      return desktopCopy('云端直连', 'Cloud direct')
    case '私有网关':
      return desktopCopy('私有网关', 'Private gateway')
    default:
      return connector
  }
}

function localizeDirectoryExecution(execution: string): string {
  switch (execution) {
    case '可私聊（原主会话）':
      return desktopCopy('可私聊（原主会话）', 'Direct DM (main session)')
    case '不可执行 · 节点离线或未就绪':
      return desktopCopy('不可执行 · 节点离线或未就绪', 'Unavailable · node offline or not ready')
    case '未开启主会话跨端直聊':
      return desktopCopy('未开启主会话跨端直聊', 'Main-session direct DM disabled')
    case '仅目录可见 · 官方 MCP 或手工桥接':
      return desktopCopy('仅目录可见 · 官方 MCP 或手工桥接', 'Directory only · official MCP or manual bridge')
    case '可远程执行':
      return desktopCopy('可远程执行', 'Remote execution available')
    case '支持跨端直聊':
      return desktopCopy('支持跨端直聊', 'Cross-device direct DM available')
    case '不可执行 · 请检查连接与授权':
      return desktopCopy('不可执行 · 请检查连接与授权', 'Unavailable · check connection and permissions')
    default:
      return execution
  }
}

function localizeCloudShortReason(reason?: string): string | undefined {
  switch (reason) {
    case '已撤回':
      return desktopCopy('已撤回', 'Revoked')
    case '等待连接':
      return desktopCopy('等待连接', 'Waiting to connect')
    case '未连接':
      return desktopCopy('未连接', 'Disconnected')
    case '连接异常':
      return desktopCopy('连接异常', 'Connection error')
    case '暂不支持协作':
      return desktopCopy('暂不支持协作', 'Collaboration unsupported')
    default:
      return desktopNotice(reason)
  }
}

function localizeDirectoryVisibility(visibility: string): string {
  if (visibility === '仅本人跨端私有') {
    return desktopCopy('仅本人跨端私有', 'Private (owner only)')
  }
  if (visibility === '已共享') {
    return desktopCopy('已共享', 'Shared')
  }
  if (visibility.startsWith('已共享 · ')) {
    const workspaceId = visibility.slice('已共享 · '.length)
    return desktopCopy(`已共享 · ${workspaceId}`, `Shared · ${workspaceId}`)
  }
  return visibility
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <dt className="shrink-0 text-ink-muted">{label}</dt>
      <dd className="min-w-0 break-words text-right text-ink">{children}</dd>
    </div>
  )
}

function TechnicalRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1.5">
      <dt className="shrink-0 text-ink-muted">{label}</dt>
      <dd className="min-w-0 break-all text-right font-mono text-[11px] text-ink-secondary">{value}</dd>
    </div>
  )
}

export interface BotDetailOverviewProps {
  readonly hubBot?: HubBotDirectoryItem
  readonly platformId: PlatformId
  readonly nodes?: readonly HubExecutionNodeStatus[]
  readonly connected?: boolean
  readonly hasLocalBot?: boolean
  readonly testId?: string
  readonly className?: string
}

/**
 * Shared directory overview list reused by both `BotDetailDrawer` and Web `InfoPanel`.
 * Only displays facts present in directory/connector state — never fabricates missing fields
 * and never exposes raw `hubId` / `accountId` identifiers.
 */
export function BotDetailOverview({
  hubBot,
  platformId,
  nodes = [],
  connected = false,
  hasLocalBot = false,
  testId = 'bot-detail-overview',
  className
}: BotDetailOverviewProps) {
  useDesktopLocale()
  const scope = useHubConnectionStore((s) => s.getActiveScopedData())
  const diag = hubBot ? directoryStatus(hubBot, nodes, connected) : null
  const summary = hubBot ? summarizeHubBotAvailability(hubBot, nodes, connected, 'directory') : null
  const isCloud = hubBot?.locality === 'cloud_bot'
  const abilities = (hubBot?.capabilities ?? []).flatMap((tag) => {
    const zh = CAPABILITY_LABEL[tag]
    if (!zh) return []
    const en = CAPABILITY_EN_LABEL[tag] ?? tag
    return [desktopCopy(zh, en)]
  })
  const actions = [
    summary?.canDirectDm && desktopCopy('可私聊', 'Direct DM'),
    summary?.canAutoCollab && desktopCopy('可委派', 'Delegation')
  ]
    .filter(Boolean)
    .join(desktopCopy('、', ', '))
  // Only this account's own connectors are known here; for anyone else's Bot the model is left out.
  const connector = isCloud
    ? scope?.connectors?.find(
        (c) =>
          !c.revoked &&
          c.providerId === hubBot.providerId &&
          c.accountId === hubBot.route.accountId &&
          c.botId === hubBot.route.botId
      )
    : undefined
  const model = isCloud
    ? connector && (connector.config?.model?.trim() || desktopCopy('未提供', 'Not provided'))
    : !hubBot && !hasLocalBot
      ? undefined
      : API_PLATFORMS.includes(platformId)
        ? undefined
        : desktopCopy('由官方客户端决定', 'Chosen by official client')
  const isOwnerLocal = Boolean(
    hubBot &&
      scope &&
      hubBot.locality === 'desktop_local_node' &&
      hubBot.route.accountId === scope.accountId
  )
  const isPrivateOnly = hubBot?.visibilityScope === 'owner_only'
  const isMainSessionPlatform = Boolean(
    hubBot && isOwnerLocal && requiresMainSessionForDirectDm(hubBot.providerId)
  )
  const isDesktopRuntime = Boolean(
    typeof window !== 'undefined' && window.botark?.executionNode?.beginMainSessionGrant
  )
  const isLocallyPendingMainRevoke = Boolean(
    hubBot && scope?.pendingMainSessionRevokeByRouteKey?.[hubBot.routeKey]
  )
  const isMainSessionAuthorized = Boolean(
    hubBot?.mainSessionDirectDmAuthorized && isPrivateOnly && !isLocallyPendingMainRevoke
  )
  const matchedNodeOnline = Boolean(
    hubBot &&
      connected &&
      nodes.some((n) => n.nodeId === hubBot.executionNodeId && n.status === 'online')
  )
  const localizedConnector = localizeDirectoryConnector(diag?.connector)
  const localizedHealth = localizeDirectoryHealth(diag?.health)
  const executionNodeLabel = diag
    ? isCloud
      ? (localizedConnector ?? '')
      : [diag.nodeName, localizedHealth].filter(Boolean).join(' · ')
    : ''

  return (
    <dl
      data-testid={testId}
      className={
        className ??
        'divide-y divide-line/70 rounded-xl border border-line bg-canvas/70 px-3 text-[12px]'
      }
    >
      <DetailRow label={desktopCopy('平台', 'Platform')}>{providerDisplayLabel(platformId)}</DetailRow>
      {model && <DetailRow label={desktopCopy('模型', 'Model')}>{model}</DetailRow>}
      {abilities.length > 0 && (
        <DetailRow label={desktopCopy('擅长', 'Strengths')}>
          {abilities.join(desktopCopy('、', ', '))}
        </DetailRow>
      )}
      {isMainSessionPlatform && (
        <>
          <DetailRow label={desktopCopy('主会话跨端直聊', 'Main-session direct DM')}>
            {isLocallyPendingMainRevoke
              ? desktopCopy('本机已停止（服务器待同步）', 'Stopped on this device (pending sync)')
              : isMainSessionAuthorized
                ? matchedNodeOnline
                  ? desktopCopy('已开启（原主会话）', 'Enabled (main session)')
                  : desktopCopy('已开启（节点离线）', 'Enabled (node offline)')
                : isDesktopRuntime
                  ? desktopCopy('未开启', 'Disabled')
                  : desktopCopy('未开启（需在 Mac 桌面端开启）', 'Disabled (enable on Mac desktop)')}
          </DetailRow>
          <DetailRow label={desktopCopy('独立隔离会话', 'Isolated session')}>
            {desktopCopy(
              '平台暂不支持（不用于群聊与自动协作）',
              'Not supported by platform (not used in groups or auto-collab)'
            )}
          </DetailRow>
        </>
      )}
      {diag && summary && (
        <>
          <DetailRow label={desktopCopy('执行能力', 'Capabilities')}>
            {actions || localizeDirectoryExecution(diag.execution)}
          </DetailRow>
          {executionNodeLabel && (
            <DetailRow label={desktopCopy('执行节点', 'Execution node')}>
              {executionNodeLabel}
            </DetailRow>
          )}
          <DetailRow label={desktopCopy('连接状态', 'Connection')}>
            {isCloud
              ? summary.isHealthyNormal
                ? desktopCopy('正常', 'Healthy')
                : localizeCloudShortReason(summary.shortReason)
              : localizedConnector}
          </DetailRow>
          <DetailRow label={desktopCopy('可见范围', 'Visibility')}>
            {localizeDirectoryVisibility(diag.visibility)}
          </DetailRow>
        </>
      )}
    </dl>
  )
}

export interface BotDetailDrawerProps {
  readonly hubBot?: HubBotDirectoryItem
  readonly localBot?: Bot
  readonly localAccount?: BotAccount
  readonly nodes?: readonly HubExecutionNodeStatus[]
  readonly connected?: boolean
  readonly onClose: () => void
  readonly onOpenChat?: () => void
  readonly onEditLocalBot?: (bot: Bot) => void
  readonly onDeleteLocalBot?: (bot: Bot) => void
}

/**
 * Same-layer diagnostic detail view (`unslop-ui` #3: zero nested modals).
 * All internal IDs, route keys, execution node details, heartbeat freshness, and
 * technical capability policies live exclusively here — never cluttering normal list rows.
 */
export function BotDetailDrawer({
  hubBot,
  localBot,
  localAccount,
  nodes = [],
  connected = false,
  onClose,
  onOpenChat,
  onEditLocalBot,
  onDeleteLocalBot
}: BotDetailDrawerProps) {
  const scope = useHubConnectionStore((s) => s.getActiveScopedData())
  const changeLocalGrant = useHubConnectionStore((s) => s.changeLocalGrant)
  const setMainSessionDirectDmAuth = useHubConnectionStore((s) => s.setMainSessionDirectDmAuth)
  const openDirectDm = useHubConnectionStore((s) => s.openDirectDm)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)
  const [busy, setBusy] = useState(false)
  const [statusNotice, setStatusNotice] = useState('')
  const [confirmingMainAuth, setConfirmingMainAuth] = useState(false)

  const [editingKey, setEditingKey] = useState<string>()
  const scopeKey = useHubConnectionStore((s) => s.getActiveScopeKey())
  const canRename = useCanRenameHubBots()
  const syncEnabled = useAccountSyncSettingsStore(
    (s) => s.getPreference(scope?.hubId, scope?.accountId).crossDeviceSyncEnabled
  )
  useBotSettingsBaselineVersion()
  useHubBotAppearanceVersion()
  const appearance = getHubBotAppearance(scopeKey, hubBot?.routeKey)

  const displayName = localBot?.name ?? hubBot?.displayName ?? 'Bot'
  const platformId = (hubBot?.providerId ?? localBot?.platformId ?? 'grok') as PlatformId
  const seed = hubBot?.routeKey ?? localBot?.id ?? displayName
  const officialUrl =
    ['hermes', 'gemini', 'qwen', 'doubao'].includes(platformId) ? null : getOfficialHttpsUrl(platformId)
  const activeWorkspace = scope?.workspaceList?.workspaces.find(
    (w) => w.isActive && w.workspaceId === scope.policy?.workspaceId
  )
  const isOwnerLocal =
    Boolean(hubBot && scope && hubBot.locality === 'desktop_local_node' && hubBot.route.accountId === scope.accountId)
  const isPrivateOnly = hubBot?.visibilityScope === 'owner_only'
  const isMainSessionPlatform = Boolean(hubBot && isOwnerLocal && requiresMainSessionForDirectDm(hubBot.providerId))
  const isDesktopRuntime = Boolean(typeof window !== 'undefined' && window.botark?.executionNode?.beginMainSessionGrant)
  const isLocallyPendingMainRevoke = Boolean(
    hubBot && scope?.pendingMainSessionRevokeByRouteKey?.[hubBot.routeKey]
  )
  const isMainSessionAuthorized = Boolean(
    hubBot?.mainSessionDirectDmAuthorized && isPrivateOnly && !isLocallyPendingMainRevoke
  )

  // `localBot` is paired with `hubBot` by exact route key only (`buildLocalRouteMapping`).
  const syncedPair = isOwnerLocal && syncEnabled && scopeKey && hubBot && localBot ? { scopeKey, hubBot, bot: localBot } : null
  const conflicts = syncedPair ? findBotSettingsConflicts(syncedPair.scopeKey, syncedPair.bot, syncedPair.hubBot) : {}

  const resolveConflict = async (field: 'name' | 'avatar', keep: 'hub' | 'mine') => {
    if (!syncedPair) return
    setBusy(true)
    setStatusNotice('')
    const result = await resolveBotSettingsConflict({ ...syncedPair, field, keep })
    setBusy(false)
    setStatusNotice(
      result.status === 'saved' ? '已保存你的选择'
        : result.status === 'conflict' ? '云端刚刚又有变化，请重新选择'
          : saveErrorText(result)
    )
  }

  const runAction = async (fn: () => Promise<void>, okText: string) => {
    setBusy(true)
    setStatusNotice('')
    try {
      await fn()
      setStatusNotice(okText)
    } catch {
      setStatusNotice('操作失败，请检查连接与权限后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside
      data-testid="bot-detail-drawer"
      aria-label={`${displayName} 详情`}
      className="flex flex-col gap-4 rounded-2xl border border-line bg-surface p-4 text-[12.5px] shadow-soft"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line pb-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onClose}
            aria-label="返回列表"
            className="grid size-7 shrink-0 place-items-center rounded-lg text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <ArrowLeft className="size-4" aria-hidden />
          </button>
          <BotAvatar
            emoji=""
            seed={seed}
            avatar={localBot ? localBot.avatar : appearance?.avatar}
            avatarShape={localBot ? localBot.avatarShape : appearance?.avatarShape}
            avatarColor={localBot ? localBot.avatarColor : appearance?.avatarColor}
            platformId={platformId}
            size="sm"
          />
          <div className="min-w-0">
            <h3 className="truncate text-[14px] font-semibold text-ink">{displayName}</h3>
            <p className="truncate text-[11.5px] text-ink-muted">
              {providerDisplayLabel(platformId)}
              {hubBot?.accountAlias && hubBot.accountAlias !== hubBot.route.accountId ? ` · ${hubBot.accountAlias}` : localAccount?.displayName ? ` · ${localAccount.displayName}` : ''}
            </p>
          </div>
        </div>
      </div>

      {(conflicts.name || conflicts.avatar) && (
        <div data-testid="bot-settings-conflict" className="flex flex-col gap-3 rounded-xl border border-line bg-canvas/70 p-3 text-[12px]">
          {(['name', 'avatar'] as const).map((field) => {
            if (!conflicts[field]) return null
            return (
              <div key={field} className="flex flex-col gap-2">
                <p className="font-medium text-ink">
                  {field === 'name' ? '这台电脑和云端的名称不同' : '这台电脑和云端的头像不同'}
                </p>
                <dl className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1.5 text-ink-secondary">
                  {(['hub', 'mine'] as const).map((side) => (
                    <div key={side} className="contents">
                      <dt className="text-ink-muted">{side === 'hub' ? '云端' : '这台电脑'}</dt>
                      <dd className="min-w-0 truncate text-ink">
                        {field === 'name' ? conflicts.name![side] : (
                          <BotAvatar
                            emoji=""
                            seed={seed}
                            avatarShape={conflicts.avatar![side].shape}
                            avatarColor={conflicts.avatar![side].color}
                            platformId={platformId}
                            size="sm"
                          />
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={busy}
                    data-testid={`bot-settings-conflict-${field}-hub`}
                    onClick={() => void resolveConflict(field, 'hub')}
                  >
                    用云端的
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy || !connected || (field === 'name' && !canRename)}
                    data-testid={`bot-settings-conflict-${field}-mine`}
                    onClick={() => void resolveConflict(field, 'mine')}
                  >
                    用这台电脑的
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {syncedPair && !botNameFits(syncedPair.bot.name) && (
        <p role="status" className="text-[12px] text-ink-secondary">
          名称超过约 40 个汉字，只保存在这台电脑，未同步到其他设备。
        </p>
      )}

      {isOwnerLocal && hubBot && !localBot && editingKey === hubBot.routeKey && (
        <HubBotSettingsEditor
          key={hubBot.routeKey}
          hubBot={hubBot}
          connected={connected}
          onClose={(saved) => {
            setEditingKey(undefined)
            setStatusNotice(saved ? '已保存' : '')
          }}
        />
      )}

      {/* Primary actions */}
      <div className="flex flex-wrap items-center gap-2">
        {hubBot ? (
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => {
              if (onOpenChat) {
                onOpenChat()
                return
              }
              void runAction(async () => {
                const res = await openDirectDm({
                  targetRoute: hubBot.route,
                  targetRouteKey: hubBot.routeKey
                })
                if (res.ok) {
                  setActiveSurface('hub-conversation')
                  onClose()
                }
              }, '已打开直聊')
            }}
          >
            <MessageSquare className="size-3.5" aria-hidden />
            发起私聊
          </Button>
        ) : onOpenChat ? (
          <Button size="sm" variant="primary" onClick={onOpenChat}>
            <MessageSquare className="size-3.5" aria-hidden />
            打开对话
          </Button>
        ) : null}

        {isOwnerLocal && hubBot && !localBot && editingKey !== hubBot.routeKey && (
          <Button
            size="sm"
            variant="secondary"
            data-testid="bot-detail-edit-hub-bot"
            onClick={() => {
              setStatusNotice('')
              setEditingKey(hubBot.routeKey)
            }}
          >
            {canRename ? '编辑名称和头像' : '编辑头像'}
          </Button>
        )}

        {officialUrl && (
          <a
            href={officialUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-line bg-canvas px-3 text-[12px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <ExternalLink className="size-3.5" aria-hidden />
            打开官网
          </a>
        )}
      </div>

      <BotDetailOverview
        hubBot={hubBot}
        platformId={platformId}
        nodes={nodes}
        connected={connected}
        hasLocalBot={Boolean(localBot)}
      />

      {isMainSessionPlatform && hubBot && (
        <div
          data-testid="main-session-auth-section"
          className="flex flex-col gap-2.5 rounded-xl border border-line bg-canvas/70 p-3 text-[12px]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-ink">主会话跨端直聊</span>
            {isLocallyPendingMainRevoke ? (
              <span data-testid="main-session-auth-pending-revoke" className="text-[11.5px] text-ink-muted">
                本机已停止，服务器撤权待同步
              </span>
            ) : isMainSessionAuthorized ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || (!connected && !isDesktopRuntime)}
                data-testid="main-session-auth-revoke-btn"
                onClick={() => {
                  void (async () => {
                    setBusy(true)
                    setStatusNotice('')
                    try {
                      const res = await setMainSessionDirectDmAuth(hubBot.routeKey, false)
                      setConfirmingMainAuth(false)
                      setStatusNotice(
                        res.ok
                          ? res.notice || '已关闭主会话跨端直聊'
                          : res.error || '撤销失败，请重试'
                      )
                    } finally {
                      setBusy(false)
                    }
                  })()
                }}
              >
                关闭主会话跨端直聊
              </Button>
            ) : !isPrivateOnly ? (
              <span data-testid="main-session-auth-scope-hint" className="text-[11.5px] text-ink-muted">
                仅「仅本人」可见的 Bot 可开启
              </span>
            ) : isDesktopRuntime ? (
              !confirmingMainAuth && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy || !connected || !localBot?.selectedAgentId}
                  data-testid="main-session-auth-enable-btn"
                  onClick={() => {
                    setStatusNotice('')
                    setConfirmingMainAuth(true)
                  }}
                >
                  开启主会话跨端直聊
                </Button>
              )
            ) : (
              <span data-testid="main-session-auth-web-hint" className="text-[11.5px] text-ink-muted">
                请到 Mac 桌面端开启
              </span>
            )}
          </div>

          {confirmingMainAuth && !isMainSessionAuthorized && isDesktopRuntime && isPrivateOnly && (
            <div data-testid="main-session-auth-confirm" className="space-y-2 border-t border-line/70 pt-2.5 text-ink-secondary">
              <p className="leading-relaxed">
                开启后，消息会进入该 Bot 的官方主会话；已有本机历史不会上传；仅限本人手动发送，不开放给群聊或后台协作。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || !connected || !localBot?.selectedAgentId}
                  data-testid="main-session-auth-confirm-btn"
                  onClick={() => {
                    void (async () => {
                      setBusy(true)
                      setStatusNotice('')
                      try {
                        const res = await setMainSessionDirectDmAuth(hubBot.routeKey, true, {
                          localAccountId: localBot?.activeAccountId,
                          selectedAgentId: localBot?.selectedAgentId
                        })
                        if (res.ok) {
                          setConfirmingMainAuth(false)
                          setStatusNotice('已开启主会话跨端直聊')
                        } else {
                          setStatusNotice(res.error || '开启失败，请重试')
                        }
                      } finally {
                        setBusy(false)
                      }
                    })()
                  }}
                >
                  确认开启
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  data-testid="main-session-auth-cancel-btn"
                  onClick={() => setConfirmingMainAuth(false)}
                >
                  取消
                </Button>
              </div>
            </div>
          )}

          {isDesktopRuntime && !isMainSessionAuthorized && isPrivateOnly && !localBot?.selectedAgentId && (
            <p className="text-[11.5px] text-ink-muted">
              当前 Bot 尚未绑定具体 Grok Agent，无法开启主会话直聊。
            </p>
          )}
        </div>
      )}

      {(hubBot || localBot) && (
        <CollapsibleSection
          id="bot-detail-technical"
          testId="bot-detail-technical"
          headerTestId="bot-detail-technical-toggle"
          title="技术信息"
          variant="inline"
          defaultOpen={false}
          keepMounted={false}
        >
          <dl className="text-[12px]">
            {hubBot && <TechnicalRow label="账号标识" value={hubBot.route.accountId} />}
            {hubBot && <TechnicalRow label="规范路由" value={hubBot.routeKey} />}
            {hubBot?.executionNodeId && <TechnicalRow label="节点标识" value={hubBot.executionNodeId} />}
            {localBot && <TechnicalRow label="本地标识" value={localBot.id} />}
          </dl>
        </CollapsibleSection>
      )}

      {/* Secondary governance & lifecycle actions */}
      {(isOwnerLocal || (localBot && (onEditLocalBot || onDeleteLocalBot))) && (
        <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
          {isOwnerLocal && hubBot && (!isPrivateOnly || activeWorkspace) && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () =>
                    changeLocalGrant({
                      kind: 'scope',
                      keys: [hubBot.routeKey],
                      workspaceId: isPrivateOnly ? activeWorkspace?.workspaceId : undefined
                    }),
                  isPrivateOnly ? '已共享到当前工作区' : '已切换为仅本人可见'
                )
              }
            >
              <Share2 className="size-3.5" aria-hidden />
              {isPrivateOnly ? `共享到 ${activeWorkspace?.name}` : '改为仅本人'}
            </Button>
          )}
          {isOwnerLocal && hubBot && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => changeLocalGrant({ kind: 'revoke', keys: [hubBot.routeKey] }),
                  '已撤回跨端同步（本机登录与私聊保留）'
                )
              }
            >
              撤回跨端同步
            </Button>
          )}
          {localBot && onEditLocalBot && (
            <Button size="sm" variant="secondary" onClick={() => onEditLocalBot(localBot)}>
              编辑名称
            </Button>
          )}
          {localBot && onDeleteLocalBot && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => onDeleteLocalBot(localBot)}
              className="text-status-error hover:text-status-error"
            >
              <Trash2 className="size-3.5" aria-hidden />
              删除 Bot
            </Button>
          )}
        </div>
      )}

      {statusNotice && (
        <p role="status" className="text-[11.5px] text-ink-secondary">
          {statusNotice}
        </p>
      )}
    </aside>
  )
}
