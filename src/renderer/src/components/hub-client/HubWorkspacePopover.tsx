import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Cloud,
  FolderLock,
  HardDrive,
  Lock,
  MonitorOff,
  RefreshCw,
  ShieldCheck,
  X
} from 'lucide-react'
import { cn } from '@/lib/cn'
import { isElectron } from '@/lib/bridge'
import type { ConversationWorkspacesView } from '@/services/hubClient'
import { useHubConnectionStore } from '@/store/hubConnectionStore'

export interface HubWorkspaceBoundaryContentProps {
  readonly conversationId: string
  readonly compact?: boolean
}

export function HubWorkspaceBoundaryContent({
  conversationId,
  compact = false
}: HubWorkspaceBoundaryContentProps) {
  const loadConversationWorkspaces = useHubConnectionStore((s) => s.loadConversationWorkspaces)
  const [data, setData] = useState<ConversationWorkspacesView | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    const res = await loadConversationWorkspaces(conversationId)
    if (res.ok) {
      setData(res.data)
    } else {
      setError(res.error)
    }
    setLoading(false)
  }, [conversationId, loadConversationWorkspaces])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const localList = data?.localWorkspaces ?? []
  const remoteList = data?.remoteWorkspaces ?? []

  return (
    <div className={cn('space-y-3', compact ? 'text-[11.5px]' : 'text-[12px]')} data-testid="hub-workspace-boundary-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-ink">工作区与来源边界</span>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          aria-label="刷新工作区状态"
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40"
        >
          <RefreshCw className={cn('size-3', loading && 'animate-spin motion-reduce:animate-none')} aria-hidden />
          刷新
        </button>
      </div>

      {error && (
        <p role="alert" className="rounded-lg border border-status-error/30 bg-status-error/8 px-2.5 py-1.5 text-[11px] text-status-error-ink">
          {error}
        </p>
      )}

      {/* Local Authorized Node Workspaces (Strict Fail-Closed) */}
      <div className="space-y-1.5" data-testid="hub-local-workspaces-section">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-ink-secondary">
          <HardDrive className="size-3.5 text-ink-muted" aria-hidden />
          <span>本地授权工作区（仅已授权本地节点）</span>
        </div>

        {localList.length === 0 ? (
          <div
            data-testid="hub-local-workspace-empty"
            className="rounded-xl border border-dashed border-line bg-sunken/40 px-2.5 py-2 text-[11px] leading-relaxed text-ink-muted"
          >
            <p className="flex items-center gap-1.5 font-medium text-ink-secondary">
              <MonitorOff className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
              当前会话无已授权在线本地目录
            </p>
            <p className="mt-1">
              {isElectron
                ? '请在桌面端显式绑定并授权目标目录；未授权或节点离线时默认拒绝（fail-closed），绝不扫描宿主文件系统。'
                : 'Web / 移动端仅可通过已授权且在线的桌面执行节点访问显式授权目录，当前已 fail-closed 降级。'}
            </p>
          </div>
        ) : (
          <ul className="space-y-1.5">
            {localList.map((ws) => (
              <li
                key={`${ws.nodeId}::${ws.workspaceId}`}
                data-testid={`local-workspace-${ws.workspaceId}`}
                data-node-online={ws.nodeOnline ? 'true' : 'false'}
                className={cn(
                  'rounded-xl border px-2.5 py-2',
                  ws.nodeOnline
                    ? 'border-line bg-main'
                    : 'border-status-error/25 bg-status-error/5'
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 font-medium text-ink">
                    <span
                      aria-hidden
                      className={cn(
                        'size-2 shrink-0 rounded-full',
                        ws.nodeOnline ? 'bg-emerald-500' : 'bg-ink-faint'
                      )}
                    />
                    <span className="truncate">{ws.label}</span>
                  </span>
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-1.5 py-0.2 text-[10px] font-medium',
                      ws.accessMode === 'read_write'
                        ? 'bg-status-attention/15 text-status-attention-ink'
                        : 'bg-sunken text-ink-secondary'
                    )}
                  >
                    {ws.accessMode === 'read_write' ? '读写授权' : '只读授权'}
                  </span>
                </div>
                <p className="mt-0.5 truncate font-mono text-[10.5px] text-ink-muted">
                  {ws.nodeDisplayName} ({ws.nodePlatform}) · {ws.rootDisplayHint}
                </p>
                {!ws.nodeOnline && (
                  <p className="mt-1 text-[10.5px] text-status-error-ink">
                    节点离线（fail-closed）：{ws.nodeOfflineReason ?? '本地执行节点不可达'}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Remote Workspaces (Hub Artifact Store & Provider Sandboxes) */}
      <div className="space-y-1.5" data-testid="hub-remote-workspaces-section">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-ink-secondary">
          <Cloud className="size-3.5 text-ink-muted" aria-hidden />
          <span>远端工作区与产物来源</span>
        </div>

        {remoteList.length === 0 ? (
          <p className="text-[11px] text-ink-muted">暂无远端工作区来源</p>
        ) : (
          <ul className="space-y-1.5">
            {remoteList.map((rw) => (
              <li
                key={rw.workspaceId}
                data-testid={`remote-workspace-${rw.workspaceId}`}
                data-source-kind={rw.sourceKind}
                className="rounded-xl border border-line bg-surface px-2.5 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-ink">{rw.label}</span>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sunken px-1.5 py-0.2 text-[10px] text-ink-secondary">
                    <Lock className="size-2.5" aria-hidden />
                    {rw.accessMode === 'read_write' ? '远端读写' : '远端只读'}
                  </span>
                </div>
                <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-ink-muted">
                  <span>
                    来源：{rw.sourceKind === 'remote_hub_artifact' ? 'Hub 服务端' : 'Provider 远端沙箱'}
                  </span>
                  {typeof rw.attachmentCount === 'number' && (
                    <span>· 已存附件 {rw.attachmentCount}</span>
                  )}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="flex items-center gap-1.5 text-[10.5px] text-ink-faint">
        <ShieldCheck className="size-3 shrink-0" aria-hidden />
        本地目录与远端来源严格隔离，Hub 不直接访问宿主机文件系统。
      </p>
    </div>
  )
}

export function HubWorkspacePopover({ conversationId }: { readonly conversationId: string }) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label="工作区与来源边界"
        title="工作区与来源边界（本地授权节点 / 远端来源）"
        data-testid="composer-workspace-btn"
        className={cn(
          'press-icon grid size-8 shrink-0 place-items-center rounded-xl text-ink-muted hover:bg-hover hover:text-ink',
          open && 'bg-hover text-ink'
        )}
      >
        <FolderLock className="size-4" aria-hidden />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="工作区与来源边界"
          data-testid="composer-workspace-popover"
          className="absolute bottom-full left-0 z-40 mb-2 w-[min(22rem,calc(100vw-2rem))] rounded-2xl border border-line-strong bg-main p-3 shadow-float"
        >
          <div className="mb-1 flex items-center justify-end">
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="关闭工作区面板"
              className="grid size-6 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
          <HubWorkspaceBoundaryContent conversationId={conversationId} compact />
        </div>
      )}
    </div>
  )
}
