import { useState } from 'react'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import type { WorkspaceAction } from '@/services/hubClient'

export function WorkspaceManager() {
  const scope = useHubConnectionStore(s => s.getActiveScopedData())
  const manage = useHubConnectionStore(s => s.workspaceAction)
  const switchMode = useHubConnectionStore(s => s.switchCollaborationMode)
  const [selected, select] = useState('')
  const [name, setName] = useState('')
  const [username, setUsername] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const list = scope?.workspaceList
  const spaces = list?.workspaces ?? []
  const ws = spaces.find(w => w.workspaceId === selected) ?? spaces.find(w => w.isActive) ?? spaces[0]
  const admin = ws?.myRole === 'admin' || ws?.myRole === 'owner'
  const run = async (action: WorkspaceAction | 'activate' | 'isolate') => {
    setBusy(true)
    setNotice('')
    try {
      if (typeof action === 'string') {
        const result = action === 'isolate' ? await switchMode('isolated_account') :
          ws && await switchMode('shared_workspace', ws.workspaceId)
        if (!result?.ok) throw new Error()
      } else {
        await manage(action)
        setName('')
        setUsername('')
      }
      setNotice('已提交，请查看当前授权状态。')
    } catch { setNotice('操作失败，请检查成员权限、邀请有效期和网络后重试。') }
    finally { setBusy(false) }
  }
  return <fieldset disabled={busy} className="mt-3 min-w-0 space-y-2 break-all text-xs [&_button]:rounded-lg [&_button]:border [&_button]:border-line [&_button]:px-2 [&_button]:py-2 [&_button:disabled]:opacity-50">
    <legend className="font-semibold">共享协作空间 · {spaces.find(w => w.isActive)?.name ?? '未激活'}</legend>
    {!list && <p>工作区列表暂不可用，请刷新同步。</p>}
    <div className="flex gap-2">
      <input className="min-w-0 flex-1 rounded-lg bg-canvas p-2" aria-label="工作区名称" placeholder="新工作区名称"
        value={name} onChange={e => setName(e.target.value)} />
      <button disabled={!name.trim()} onClick={() => void run({ kind: 'create', name: name.trim() })}>创建</button>
    </div>
    <select className="w-full rounded-lg bg-canvas p-2" aria-label="已授权工作区" value={ws?.workspaceId ?? ''}
      onChange={e => { select(e.target.value); setUsername('') }}>
      {!ws && <option value="">暂无已授权工作区</option>}
      {spaces.map(w => <option key={w.workspaceId} value={w.workspaceId}>
        {w.name} · {w.myRole} · {w.workspaceId.slice(-6)} {w.isActive ? '当前' : ''}
      </option>)}
    </select>
    <div className="flex flex-wrap gap-2">
      <button data-testid="mode-shared-workspace-btn" disabled={!ws || ws.isActive} onClick={() => void run('activate')}>激活所选空间</button>
      <button data-testid="mode-isolated-account-btn" disabled={scope?.policy?.workspaceMode !== 'shared_workspace'}
        onClick={() => void run('isolate')}>切回隔离撤权</button>
      {ws && ws.myRole !== 'owner' && <button onClick={() => void run({ kind: 'leave', workspaceId: ws.workspaceId })}>退出所选空间</button>}
    </div>
    {ws && admin && <div className="flex gap-2">
      <input className="min-w-0 flex-1 rounded-lg bg-canvas p-2" aria-label="受邀用户名" placeholder="同租户用户名"
        value={username} onChange={e => setUsername(e.target.value)} />
      <button disabled={!username.trim()} onClick={() => void run({ kind: 'invite', workspaceId: ws.workspaceId, targetUsername: username.trim() })}>邀请成员</button>
    </div>}
    {ws?.members.map(m => <div key={m.accountId} className="flex items-center justify-between gap-2">
      {m.username ?? m.accountId.slice(-6)} · {m.role}
      {admin && m.accountId !== scope?.accountId && (m.role === 'member' || (m.role === 'admin' && ws.myRole === 'owner')) &&
        <button onClick={() => void run({ kind: 'remove', workspaceId: ws.workspaceId, accountId: m.accountId })}>移除成员</button>}
    </div>)}
    {ws?.pendingInvites.map(i => <div key={i.inviteId}>
      待接受 · {i.targetUsername ?? '一次性邀请'} <button onClick={() => void run({ kind: 'revoke', inviteId: i.inviteId })}>撤回邀请</button>
    </div>)}
    {list?.pendingInvites.map(i => <div key={i.inviteId} className="space-x-2">
      {i.inviterDisplayName} 邀请你加入 {i.workspaceName} · {new Date(i.expiresAtMs).toLocaleDateString()} 到期
      <button onClick={() => void run({ kind: 'accept', inviteId: i.inviteId })}>接受</button>
      <button onClick={() => void run({ kind: 'decline', inviteId: i.inviteId })}>拒绝</button>
    </div>)}
    <p role="status">{notice}</p>
  </fieldset>
}
