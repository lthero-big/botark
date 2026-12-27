import { useEffect, useState } from 'react'
import { resolveLocalAccountStatus } from '@shared/hub/localAccountStatus'
import type { DesktopExecutionNodeStatusView } from '@shared/desktopServerBridge'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useBotStore } from '@/store/botStore'
import { directoryLabel } from '@/lib/workspaceDirectory'
import { Button } from '@/components/ui/Button'

export function LocalBotAccess() {
  const bridge = globalThis.window?.botark?.executionNode
  const bots = useBotStore(s => s.bots)
  const accounts = useBotStore(s => s.accounts)
  const profile = useHubConnectionStore(s => s.getActiveProfile())
  const scope = useHubConnectionStore(s => s.getActiveScopedData())
  const ws = useHubConnectionStore(s => s.wsStatus)
  const change = useHubConnectionStore(s => s.changeLocalGrant)
  const sync = useHubConnectionStore(s => s.syncActiveHub)
  const [node, setNode] = useState<DesktopExecutionNodeStatusView>()
  const [selected, select] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!bridge) return
    void bridge.getStatus().then(setNode).catch(() => setNotice('无法读取执行节点'))
    return bridge.onStatusChanged(setNode)
  }, [bridge])
  useEffect(() => { select(''); setNotice('') }, [scope?.hubId, scope?.accountId, scope?.policy?.workspaceId])
  if (!bridge) return null
  const workspaceId = scope?.policy?.workspaceMode === 'shared_workspace' ? scope.policy.workspaceId : undefined
  const connected = profile?.connectionState === 'connected' && ws === 'connected'
  const bot = bots.find(b => b.id === selected)
  const account = bot && accounts[bot.activeAccountId]
  const ready = account && resolveLocalAccountStatus(account).isReady
  const current = node && node.hubId === scope?.hubId && node.accountId === scope?.accountId ? node : undefined
  const run = async (action: () => Promise<unknown>, success: string) => {
    setBusy(true)
    setNotice('正在更新授权…')
    try {
      await action()
      setNotice(success)
    } catch {
      setNotice('操作未确认。请检查登录、节点与工作区权限，刷新后重试。')
    } finally { setBusy(false) }
  }
  return <section className="space-y-2 rounded-2xl border border-line bg-surface p-4 text-xs text-ink-secondary">
    <h3 className="text-sm font-semibold text-ink">共享本机 Bot</h3>
    <p>仅向当前工作区公开名称、路由、节点和文本能力。成员可发起独立会话，不同步原私聊或凭据。</p>
    <p className="break-all">{profile?.displayName ?? '请先连接服务器'} · {scope?.hubId} · {scope?.accountId} · {workspaceId ?? '请先在通讯录加入工作区'} · WS {ws}</p>
    {scope && workspaceId && <div className="flex flex-wrap items-center gap-2">
      <select aria-label="选择本机 Bot" className="max-w-full rounded-lg border border-line bg-canvas p-2" value={selected} onChange={e => select(e.target.value)}>
        <option value="">选择本机 Bot</option>
        {bots.map(b => <option key={b.id} value={b.id}>{b.name} · {b.platformId} · {b.activeAccountId}</option>)}
      </select>
      {bot && bot.platformId !== 'gemini-web' ? <span>此适配器尚无已验证的独立执行通道。Dot / Calpico 请使用官方 MCP 或手工桥接。</span> :
        bot && account && <Button size="sm" disabled={busy || !ready || !connected} onClick={() => void run(() => change({
          hubId: scope.hubId, accountId: scope.accountId, workspaceId, localAccountId: account.id, botId: bot.id, displayName: bot.name
        }), '已注册，请查看下方目录和节点状态')}>{ready ? '授权并上线' : '请先登录本机账号'}</Button>}
    </div>}
    {current && <div className="flex flex-wrap items-center gap-2">
      <span>{current.displayName} · {current.status === 'online' && (!connected || !current.relayActive || Math.abs(Date.now() - (current.lastHeartbeatAtMs ?? 0)) > 90000) ? '执行待确认' : current.status} · {current.exposedBotKeys.length} 项授权</span>
      <Button size="sm" disabled={busy || !current.enabled || current.status === 'offline' || !connected} onClick={() => void run(async () => {
        if ((await bridge.heartbeatNow()).status !== 'online') throw new Error()
        await sync()
      }, '心跳已确认')}>检查心跳</Button>
      <Button size="sm" disabled={busy || current.status === 'offline'} onClick={() => void run(async () => {
        const res = await bridge.setOffline('user_offline')
        await sync()
        if (res.lastErrorCode) throw new Error()
      }, '节点已下线')}>下线</Button>
    </div>}
    {scope?.bots.filter(b => b.locality === 'desktop_local_node' && b.route.accountId === scope.accountId).map(b =>
      <div key={b.routeKey} className="flex items-center gap-2">
        <span className="min-w-0 flex-1 break-all">{b.displayName} · {directoryLabel(b, scope.nodes, connected)}</span>
        <Button size="sm" disabled={busy} onClick={() => void run(() => change(b), '已撤权，本机私聊与登录保留')}>撤权</Button>
      </div>)}
    <p role="status">{notice}</p>
  </section>
}
