import { useState } from 'react'
import { ArrowLeft, ExternalLink, MessageSquare, Share2, Trash2 } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { providerDisplayLabel } from '@/lib/botRouteMapping'
import { getOfficialHttpsUrl } from '@/lib/platformCapabilities'
import { directoryStatus } from '@/lib/workspaceDirectory'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import type { Bot, BotAccount } from '@/types'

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
  const openDirectDm = useHubConnectionStore((s) => s.openDirectDm)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)
  const [busy, setBusy] = useState(false)
  const [statusNotice, setStatusNotice] = useState('')

  const displayName = hubBot?.displayName ?? localBot?.name ?? 'Bot'
  const platformId = (hubBot?.providerId ?? localBot?.platformId ?? 'grok') as PlatformId
  const seed = hubBot?.routeKey ?? localBot?.id ?? displayName
  const officialUrl =
    ['hermes', 'gemini', 'qwen', 'doubao'].includes(platformId) ? null : getOfficialHttpsUrl(platformId)
  const diag = hubBot ? directoryStatus(hubBot, nodes, connected) : null
  const activeWorkspace = scope?.workspaceList?.workspaces.find(
    (w) => w.isActive && w.workspaceId === scope.policy?.workspaceId
  )
  const isOwnerLocal =
    Boolean(hubBot && scope && hubBot.locality === 'desktop_local_node' && hubBot.route.accountId === scope.accountId)
  const isPrivateOnly = hubBot?.visibilityScope === 'owner_only'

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
          <BotAvatar emoji="" seed={seed} platformId={platformId} size="sm" />
          <div className="min-w-0">
            <h3 className="truncate text-[14px] font-semibold text-ink">{displayName}</h3>
            <p className="truncate text-[11.5px] text-ink-muted">
              {providerDisplayLabel(platformId)}
              {hubBot?.accountAlias ? ` · ${hubBot.accountAlias}` : localAccount?.displayName ? ` · ${localAccount.displayName}` : ''}
            </p>
          </div>
        </div>
      </div>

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
                  targetRouteKey: hubBot.routeKey,
                  title: hubBot.displayName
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

      {/* Diagnostic metadata (explicitly kept out of list rows) */}
      <dl className="divide-y divide-line/70 rounded-xl border border-line bg-canvas/70 px-3 text-[12px]">
        <div className="flex items-center justify-between gap-3 py-2">
          <dt className="text-ink-muted">平台</dt>
          <dd className="font-medium text-ink">{providerDisplayLabel(platformId)}</dd>
        </div>
        {diag && (
          <>
            <div className="flex items-center justify-between gap-3 py-2">
              <dt className="text-ink-muted">执行能力</dt>
              <dd className="text-right font-medium text-ink">{diag.execution}</dd>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <dt className="text-ink-muted">连接状态</dt>
              <dd className="text-right text-ink">{diag.connector}</dd>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <dt className="text-ink-muted">可见范围</dt>
              <dd className="text-right text-ink">{diag.visibility}</dd>
            </div>
            {diag.node && (
              <div className="flex items-center justify-between gap-3 py-2">
                <dt className="text-ink-muted">执行节点</dt>
                <dd className="text-right text-ink">{diag.node}</dd>
              </div>
            )}
          </>
        )}
        {hubBot && (
          <>
            <div className="flex items-center justify-between gap-3 py-2">
              <dt className="text-ink-muted">账号标识</dt>
              <dd className="truncate font-mono text-[11px] text-ink-secondary">{hubBot.route.accountId}</dd>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <dt className="text-ink-muted">规范路由</dt>
              <dd className="max-w-[220px] truncate font-mono text-[11px] text-ink-secondary" title={hubBot.routeKey}>
                {hubBot.route.botId}
              </dd>
            </div>
          </>
        )}
        {localBot && !hubBot && (
          <div className="flex items-center justify-between gap-3 py-2">
            <dt className="text-ink-muted">本地标识</dt>
            <dd className="truncate font-mono text-[11px] text-ink-secondary">{localBot.id}</dd>
          </div>
        )}
      </dl>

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
