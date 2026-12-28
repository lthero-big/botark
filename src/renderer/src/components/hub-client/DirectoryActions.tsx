import { useState } from 'react'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { getOfficialHttpsUrl } from '@/lib/platformCapabilities'
import { directoryStatus, relayReady } from '@/lib/workspaceDirectory'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

export function DirectoryActions({ bot }: { bot: HubBotDirectoryItem }) {
  const scope = useHubConnectionStore(s => s.getActiveScopedData())
  const change = useHubConnectionStore(s => s.changeLocalGrant)
  const [notice, setNotice] = useState('')
  if (!scope || bot.locality !== 'desktop_local_node') return null
  const ws = scope.workspaceList?.workspaces.find(w => w.isActive && w.workspaceId === scope.policy?.workspaceId)
  const privateOnly = bot.visibilityScope === 'owner_only'
  const url = ['hermes','gemini','qwen','doubao'].includes(bot.providerId) ? null : getOfficialHttpsUrl(bot.providerId)
  const update = (kind: 'scope' | 'revoke') => {
    setNotice('更新中…')
    const keys = [bot.routeKey]
    void change(kind === 'revoke' ? { kind, keys } : { kind, keys, workspaceId: privateOnly ? ws?.workspaceId : undefined })
      .then(() => setNotice('')).catch(() => setNotice('请检查连接和授权后重试'))
  }
  return <div className="flex flex-wrap items-center gap-3 text-xs text-ink-secondary">
    {url && <a className="underline" href={url} target="_blank" rel="noopener noreferrer">打开官网手工咨询 ↗</a>}
    {scope.accountId === bot.route.accountId && <>
      {(!privateOnly || ws) && <button type="button" onClick={() => update('scope')}>
        {privateOnly ? '共享到 ' + ws?.name : '改为仅本人'}
      </button>}
      <button type="button" onClick={() => update('revoke')}>撤回同步</button>
    </>}
    <span role="status">{notice}</span>
  </div>
}

export function SyncedBots({ query }: { query: string }) {
  const scope = useHubConnectionStore(s => s.getActiveScopedData())
  const connected = useHubConnectionStore(s => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected')
  const open = useUnifiedSurfaceStore(s => s.setNewHubConversationOpen)
  if (!scope) return null
  const bots = scope.bots.filter(b => b.route.accountId === scope.accountId && b.locality === 'desktop_local_node' &&
    (b.displayName + b.providerId).toLowerCase().includes(query.toLowerCase()))
  if (!bots.length) return null
  return <section className="space-y-1 px-2 py-2 text-xs text-ink-secondary" aria-label="我的跨端 Bot">
    <h3 className="font-medium">我的跨端 Bot · {bots.length}</h3>
    {bots.map(b => {
      const status = directoryStatus(b, scope.nodes, connected)
      return <details key={b.routeKey} className="rounded-lg p-2 open:bg-surface">
        <summary className="cursor-pointer break-words text-ink">
          {b.displayName} · {b.providerId}
          <span className="block text-[11px] text-ink-muted">{status.node} · {status.connector}</span>
          <span className="block break-all text-[11px]">{status.execution} · {status.visibility}</span>
        </summary>
        <p className="my-2 break-all">{b.accountAlias} · {b.route.accountId} · {b.route.botId.slice(-8)}</p>
        {relayReady(b, scope.nodes, connected) && <button type="button" className="mb-2 underline"
          onClick={() => open(true, b.routeKey)}>发起私聊或群聊</button>}
        <DirectoryActions bot={b} />
      </details>
    })}
  </section>
}
