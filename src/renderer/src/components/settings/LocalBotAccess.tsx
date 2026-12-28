import { useEffect, useState } from 'react'
import type { DesktopExecutionNodeStatusView } from '@shared/desktopServerBridge'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useBotStore } from '@/store/botStore'
import { localGrant, localRoutes } from '@/services/localNodeAccess'
import { directoryLabel } from '@/lib/workspaceDirectory'
import { Button } from '@/components/ui/Button'
import { DirectoryActions } from '@/components/hub-client/DirectoryActions'

export function LocalBotAccess() {
  const bridge = globalThis.window?.botark?.executionNode
  const bots = useBotStore(s => s.bots)
  const accounts = useBotStore(s => s.accounts)
  const session = useHubConnectionStore(s => s.getActiveSession())
  const scope = useHubConnectionStore(s => s.getActiveScopedData())
  const connected = useHubConnectionStore(s => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected')
  const change = useHubConnectionStore(s => s.changeLocalGrant)
  const sync = useHubConnectionStore(s => s.syncActiveHub)
  const [node, setNode] = useState<DesktopExecutionNodeStatusView>()
  const [selected, select] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [routes, setRoutes] = useState<Record<string, string>>({})
  const grants = bots.map(b => localGrant(b, accounts[b.activeAccountId]))
  const identity = (g: typeof grants[number]) => JSON.stringify([g.botId, g.localAccountId, g.providerId])
  const signature = JSON.stringify(grants.map(identity))
  useEffect(() => {
    if (!bridge) return
    void bridge.getStatus().then(setNode).catch(() => setNotice('无法读取执行节点'))
    return bridge.onStatusChanged(setNode)
  }, [bridge])
  useEffect(() => {
    select([])
    setNotice('')
    setRoutes({})
    if (!bridge || !scope || !session) return
    let stale = false
    void localRoutes(scope.hubId, scope.accountId, session.deviceId, grants).then(result => {
      if (!stale) setRoutes(Object.fromEntries(result.routes.map(r => [identity(r.grant), r.routeKey])))
    }).catch(() => setNotice('无法匹配本机目录'))
    return () => { stale = true }
  }, [bridge, scope?.hubId, session?.deviceId, scope?.accountId, scope?.policy?.workspaceId, signature])
  if (!scope || !session) return <p>请先登录 Hub，再选择跨端同步的本机 Bot。</p>
  const workspace = scope.workspaceList?.workspaces.find(w => w.isActive && w.workspaceId === scope.policy?.workspaceId)
  const current = node && node.hubId === scope.hubId && node.accountId === scope.accountId ? node : undefined
  const mine = scope.bots.filter(b => b.locality === 'desktop_local_node' && b.route.accountId === scope.accountId)
  const checked = grants.filter(g => selected.includes(identity(g)))
  const keys = mine.filter(b => checked.some(g => routes[identity(g)] === b.routeKey)).map(b => b.routeKey)
  const run = async (action: () => Promise<unknown>, success: string) => {
    setBusy(true)
    setNotice('正在更新…')
    try {
      await action()
      select([])
      setNotice(success)
    } catch { setNotice('操作未确认。请检查登录、节点与工作区权限，刷新后重试。') }
    finally { setBusy(false) }
  }
  const disabled = busy || !connected || !checked.length
  return <section className="space-y-3 rounded-2xl border border-line bg-surface p-4 text-xs text-ink-secondary">
    <h3 className="text-sm font-semibold text-ink">本机 Bot 跨端目录与授权</h3>
    <p>仅同步名称、平台、不透明标识、节点与连接器状态。不上传 Cookie、Token 或原私聊。就绪的 Gemini Web 可在授权范围内独立执行，其他平台仅供手工桥接。</p>
    {!connected && <p>等待 Hub 实时连接，在线状态待确认。</p>}
    {bridge && <>
      <label><input type="checkbox" checked={!!grants.length && checked.length === grants.length}
        onChange={e => select(e.target.checked ? grants.map(identity) : [])} /> 全选本机 Bot · 已选 {checked.length}</label>
      <div className="max-h-72 overflow-y-auto divide-y divide-line">
        {grants.map(g => {
          const id = identity(g)
          const item = mine.find(b => b.routeKey === routes[id])
          return <label key={id} className="flex items-start gap-2 py-2">
            <input type="checkbox" checked={selected.includes(id)} onChange={e =>
              select(e.target.checked ? [...selected, id] : selected.filter(k => k !== id))} />
            <span className="break-all">{g.displayName} · {g.providerId} · {accounts[g.localAccountId]?.displayName}
              <small className="block">{item ? directoryLabel(item, scope.nodes, connected) :
                '仅本机 · ' + (g.connectorState === 'ready' ? '已登录' : '未就绪')}</small></span>
          </label>
        })}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={disabled} onClick={() => void run(() => change({ kind: 'publish', grants: checked }), '已同步到本人设备')}>仅同步到本人设备</Button>
        {workspace ? <Button size="sm" disabled={disabled} onClick={() => void run(() =>
          change({ kind: 'publish', grants: checked, workspaceId: workspace.workspaceId }), '已共享')}>共享到 {workspace.name}</Button> :
          <span>跨账号共享请先在通讯录选择工作区。</span>}
        <Button size="sm" disabled={disabled || !keys.length} onClick={() => void run(() => change({ kind: 'revoke', keys }), '已撤回，保留本机私聊与登录')}>撤回同步 ({keys.length})</Button>
      </div>
      {current && <div className="flex flex-wrap items-center gap-2">
        <span>{current.displayName} · 目录 {current.catalogBotKeys?.length ?? 0} · 中继 {current.exposedBotKeys.length}</span>
        <Button size="sm" disabled={busy || !connected || current.status === 'offline'} onClick={() => void run(async () => {
          if ((await bridge.heartbeatNow()).status !== 'online') throw new Error()
          await sync()
        }, '心跳已确认')}>检查心跳</Button>
        <Button size="sm" disabled={busy || current.status === 'offline'} onClick={() => void run(async () => {
          const res = await bridge.setOffline('user_offline')
          await sync()
          if (res.lastErrorCode) throw new Error()
        }, '节点已下线，重新选择同步可上线')}>下线</Button>
      </div>}
    </>}
    {mine.map(b => <div key={b.routeKey} className="space-y-1 break-all">
      {b.displayName} · {directoryLabel(b, scope.nodes, connected)}
      <DirectoryActions bot={b} />
    </div>)}
    <p role="status">{notice}</p>
  </section>
}
