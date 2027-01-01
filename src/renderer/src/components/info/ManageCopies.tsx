import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { ChevronLeft, ChevronRight, CloudOff, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { desktopCopy } from '@/lib/desktopCopy'
import {
  askManageRefresh,
  disableManagedBot,
  fetchManageCopies,
  fetchManageStatus,
  fetchSharedScopes,
  onManageNotice,
  readManageCopy
} from '@/services/manageClient'
import { ManageCopyViewer, type ManageCopyView } from '@/services/manageCopyViewer'
import type { HubAuthParams } from '@/services/hubClient'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { MANAGE_CAPABILITY, MANAGE_DATA_TYPES, type ManageDataType } from '@shared/manageSync'
import { ManageItemList } from './ManageItemList'
import { manageAccessMessage, manageSectionMessage, manageTypeLabel, type ManageMessage } from './manageCopyText'
import { Section } from './Section'

export type ManageTab = 'overview' | ManageDataType
export type ManageCopies = { readonly supported: false } | {
  readonly supported: true
  readonly view: ManageCopyView
  readonly viewer: ManageCopyViewer
}

function createViewer(scopeKey: string, bot: string, nodeId?: string): ManageCopyViewer {
  const call = <T,>(request: (auth: HubAuthParams) => Promise<T>): Promise<T> => {
    const { callHub, getActiveScopeKey } = useHubConnectionStore.getState()
    return getActiveScopeKey() === scopeKey ? callHub(request) : Promise.reject(new Error('scope_changed'))
  }
  return new ManageCopyViewer({
    bot,
    nodeId,
    api: {
      status: () => call(fetchManageStatus),
      copies: () => call(fetchManageCopies),
      sharedScopes: () => call(fetchSharedScopes),
      read: (scope) => call((auth) => readManageCopy(auth, scope)),
      refresh: (scope) => call((auth) => askManageRefresh(auth, scope)),
      disable: (route) => call((auth) => disableManagedBot(auth, route))
    }
  })
}

const NOTHING: ManageCopyView = { access: 'loading', sections: {} }

/** Null when the Hub does not offer it or the bot is not the user's own: the page stays as it was. */
export function useManageCopies(bot: HubBotDirectoryItem | undefined): ManageCopies | null {
  const scopeKey = useHubConnectionStore((s) => s.getActiveScopeKey())
  const accountId = useHubConnectionStore((s) => s.activeAccountId)
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const offered = useHubConnectionStore(
    (s) => s.getActiveProfile()?.capabilities?.includes(MANAGE_CAPABILITY) === true
  )
  const own = offered && scopeKey && bot?.locality === 'desktop_local_node' && bot.route.accountId === accountId
  const route = own && bot.providerId === 'grok' ? bot.routeKey : undefined
  const nodeId = bot?.executionNodeId ?? undefined
  const viewer = useMemo(
    () => (route && scopeKey ? createViewer(scopeKey, route, nodeId) : null), [scopeKey, route, nodeId])

  useEffect(() => {
    if (!viewer) return
    const visible = (): void => {
      if (document.visibilityState === 'visible') viewer.resume()
    }
    viewer.start()
    const off = onManageNotice((notice) => viewer.notice(notice))
    document.addEventListener('visibilitychange', visible)
    return () => {
      viewer.stop()
      off()
      document.removeEventListener('visibilitychange', visible)
    }
  }, [viewer])

  // Notices may have been missed while the connection was down.
  useEffect(() => {
    if (wsStatus === 'connected') viewer?.resume()
    if (wsStatus === 'revoked') viewer?.notice('manage.revoked')
  }, [viewer, wsStatus])

  const view = useSyncExternalStore(viewer?.subscribe ?? (() => () => undefined), viewer?.getView ?? (() => NOTHING), () => NOTHING)
  if (viewer) return view.access === 'unavailable' ? null : { supported: true, view, viewer }
  return own ? { supported: false } : null
}

function Message({ message, onRetry }: { message: ManageMessage; onRetry?: () => void }) {
  const warning = message.tone === 'warning'
  return (
    <div
      role="status"
      data-testid="manage-message"
      className={cn(
        'mb-2.5 flex items-center gap-2 rounded-lg px-3 py-2 text-[12px] leading-relaxed',
        warning ? 'bg-status-attention/10 text-ink' : 'bg-sunken/70 text-ink-secondary'
      )}
    >
      {warning && <CloudOff className="size-4 shrink-0 text-status-attention" aria-hidden />}
      <span className="min-w-0 flex-1">{message.text}</span>
      {message.retry && onRetry && (
        <Button size="sm" className="min-h-11 min-w-11" onClick={onRetry}>
          <RefreshCw aria-hidden />
          {desktopCopy('重试', 'Retry')}
        </Button>
      )}
    </div>
  )
}

/** Wide screens: beside the overview. */
export function ManageTabs({ tab, onChange }: { tab: ManageTab; onChange: (tab: ManageTab) => void }) {
  const tabs: readonly ManageTab[] = ['overview', ...MANAGE_DATA_TYPES]
  return (
    <div
      role="tablist"
      aria-label={desktopCopy('Bot 详情', 'Bot details')}
      className="mx-4 flex rounded-[10px] bg-hover p-0.5"
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const next = tabs[(tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]!
        onChange(next)
        event.currentTarget.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus()
      }}
    >
      {tabs.map((id) => (
        <button
          key={id}
          type="button"
          role="tab"
          data-tab={id}
          aria-selected={tab === id}
          tabIndex={tab === id ? 0 : -1}
          onClick={() => onChange(id)}
          className={cn(
            'press h-11 min-w-0 flex-1 rounded-lg px-1 text-[13px] whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ink/20',
            tab === id ? 'bg-surface text-ink shadow-float' : 'text-ink-secondary hover:text-ink'
          )}
        >
          {id === 'overview' ? desktopCopy('概览', 'Overview') : manageTypeLabel(id)}
        </button>
      ))}
    </div>
  )
}

/** Phones: the sections come first, each opens as its own page. */
export function ManageNavRows({ view, onOpen }: { view: ManageCopyView; onOpen: (tab: ManageDataType) => void }) {
  return (
    <nav aria-label={desktopCopy('任务与自动化', 'Tasks and automations')} className="px-3 pt-2.5">
      <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
        {MANAGE_DATA_TYPES.map((type) => (
          <li key={type}>
            <button
              type="button"
              data-testid={`manage-open-${type}`}
              onClick={() => onOpen(type)}
              className="press flex min-h-12 w-full items-center gap-2 px-3 text-left text-[14px] text-ink hover:bg-hover"
            >
              <span className="flex-1">{manageTypeLabel(type)}</span>
              {view.sections[type]?.content && (
                <span className="text-[13px] text-ink-muted">{view.sections[type].content.items.length}</span>
              )}
              <ChevronRight className="size-4 text-ink-faint" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
    </nav>
  )
}

export function ManageUnsupported() {
  return (
    <Section title={desktopCopy('任务与自动化', 'Tasks and automations')}>
      <p className="text-[12px] text-ink-muted">
        {desktopCopy('暂不支持在这里查看该平台的任务和自动化。', 'Tasks and automations of this platform cannot be shown here yet.')}
      </p>
    </Section>
  )
}

function StopSharing({ viewer }: { viewer: ManageCopyViewer }) {
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const stop = async (): Promise<void> => {
    setBusy(true)
    setFailed(false)
    try {
      await viewer.disable()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mt-4 border-t border-line pt-3" data-testid="manage-stop">
      {asking ? (
        <>
          <p className="text-[12px] leading-relaxed text-ink-secondary">
            {desktopCopy(
              '将删除 Hub 上的副本并停止同步，所有设备都不能再查看。重新开启需要在 Mac 上操作。',
              'This deletes the copies on the Hub and stops syncing for every device. Turning it on again is done on the Mac.')}
          </p>
          {failed && (
            <p role="alert" className="mt-1.5 text-[12px] text-status-error">
              {desktopCopy('没有成功，请重试。', 'That did not work. Try again.')}
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button variant="danger-confirm" className="min-h-11 min-w-11" disabled={busy} onClick={() => void stop()}>
              {busy ? desktopCopy('正在清除…', 'Deleting…') : desktopCopy('停用并清除', 'Stop and delete')}
            </Button>
            <Button className="min-h-11 min-w-11" disabled={busy} onClick={() => setAsking(false)}>
              {desktopCopy('取消', 'Cancel')}
            </Button>
          </div>
        </>
      ) : (
        <Button variant="danger" className="-ml-4 min-h-11" onClick={() => setAsking(true)}>
          {desktopCopy('停用并清除副本', 'Stop and delete copies')}
        </Button>
      )}
    </div>
  )
}

export function ManageCopyDetail({ view, viewer, type, onBack }: {
  view: ManageCopyView
  viewer: ManageCopyViewer
  type: ManageDataType
  /** Given on phones, where this is a page of its own. */
  onBack?: () => void
}) {
  const access = manageAccessMessage(view)
  const content = view.sections[type]?.content
  return (
    <section className="px-4 pt-3" data-testid={`manage-detail-${type}`} data-access={view.access}>
      {onBack ? (
        <button
          type="button"
          onClick={onBack}
          aria-label={desktopCopy('返回', 'Back')}
          className="press -ml-2 mb-2 flex min-h-11 items-center gap-1 rounded-lg px-1 text-[16px] font-semibold text-ink"
        >
          <ChevronLeft className="size-5" aria-hidden />
          {manageTypeLabel(type)}
        </button>
      ) : (
        <h3 className="sr-only">{manageTypeLabel(type)}</h3>
      )}
      <Message message={access ?? manageSectionMessage(view, type)} onRetry={() => viewer.retry(type)} />
      {!access && content && <ManageItemList type={type} content={content} />}
      {(view.access === 'granted' || view.access === 'not_granted') && <StopSharing viewer={viewer} />}
    </section>
  )
}
