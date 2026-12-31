import { useCallback, useEffect, useMemo, useState } from 'react'
import { Section } from '@/components/info/Section'
import { ManageItemList } from '@/components/info/ManageItemList'
import { manageTime, manageTypeLabel } from '@/components/info/manageCopyText'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { getBridge } from '@/lib/bridge'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { fetchHubAuthDevices, type HubManagedDevice } from '@/services/hubClient'
import { localGrant, localRoutes } from '@/services/localNodeAccess'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import type { Bot } from '@/types'
import {
  MANAGE_DATA_TYPES,
  type ManageReadState,
  type ManageShareBlock,
  type ManageSharePreview,
  type ManageShareRef,
  type ManageShareResult,
  type ManageShareState,
  type ManageSharingBridge
} from '@shared/manageSync'

/** Names the bot the way the Hub knows it. Undefined while it is not connected there. */
function useShareRef(bot: Bot): ManageShareRef | undefined {
  const hubId = useHubConnectionStore((s) => s.getActiveProfile()?.hubId)
  const accountId = useHubConnectionStore((s) => s.getActiveSession()?.accountId)
  const deviceId = useHubConnectionStore((s) => s.getActiveSession()?.deviceId)
  const known = useHubConnectionStore((s) => s.getActiveScopedData()?.bots)
  const [routeKey, setRouteKey] = useState<string>()
  const { id, activeAccountId, name, platformId, selectedAgentId } = bot
  useEffect(() => {
    let active = true
    setRouteKey(undefined)
    if (!hubId || !accountId || !deviceId || !activeAccountId) return
    void localRoutes(hubId, accountId, deviceId, [localGrant({ id, activeAccountId, name, platformId } as Bot)])
      .then(({ routes }) => { if (active) setRouteKey(routes[0]?.routeKey) })
      .catch(() => undefined)
    return () => { active = false }
  }, [hubId, accountId, deviceId, id, activeAccountId, name, platformId])
  const listed = known?.some((entry) => entry.routeKey === routeKey) === true
  return useMemo(
    () => hubId && accountId && routeKey && listed && selectedAgentId
      ? { hubId, accountId, bot: routeKey, localAccountId: activeAccountId, agentId: selectedAgentId }
      : undefined,
    [hubId, accountId, routeKey, listed, activeAccountId, selectedAgentId])
}

export function shareBlockText(block: ManageShareBlock): string {
  switch (block) {
    case 'relogin':
      return desktopCopy(
        '请在 Mac 上重新登录 BotArk：退出当前账号再登录一次，之后就能开启。',
        'Sign in to BotArk again on this Mac: sign out, sign in, and then turn this on.')
    case 'locked':
      return desktopCopy(
        '服务器恢复过数据。请在 Mac 上重新登录并确认授权。',
        'The server was restored from a backup. Sign in again on this Mac and confirm the permission.')
    case 'awaiting_confirmation':
      return desktopCopy(
        '服务器刚重启，等待管理员确认后恢复。聊天不受影响。',
        'The server just restarted. This returns once an administrator confirms. Chat is not affected.')
    default:
      return desktopCopy('现在连不上服务器。', 'The server cannot be reached right now.')
  }
}

function readText(state: ManageReadState): string {
  if (state === 'login_required') return desktopCopy('Grok 需要重新登录。', 'Grok needs a new sign-in.')
  if (state === 'format_unknown') return desktopCopy('Grok 返回的内容无法识别。', 'Grok answered in an unknown format.')
  if (state === 'withheld') {
    return desktopCopy(
      '最新内容里疑似有密钥，没有上传。其他设备看到的仍是之前的内容。',
      'The latest content seems to contain a secret and was not uploaded. Other devices still see what was there before.')
  }
  return desktopCopy('没有读取成功，请重试。', 'Reading failed. Try again.')
}

function resultText(result: ManageShareResult): string | undefined {
  if (result.ok) return undefined
  if (result.code === 'login_required') return readText('login_required')
  if (result.code === 'preview_required') return desktopCopy('请先重新预览。', 'Preview again first.')
  if (result.code === 'failed' || result.code === 'invalid_request') {
    return desktopCopy('没有成功，请重试。', 'That did not work. Try again.')
  }
  return shareBlockText(result.code)
}

const usable = (device: HubManagedDevice): boolean =>
  !device.isCurrent && !device.archived && !device.revokedAtMs && device.status !== 'revoked'

function ShareDialog({ shareRef, sharing, state, onClose }: {
  shareRef: ManageShareRef
  sharing: ManageSharingBridge
  state: ManageShareState
  onClose: () => void
}) {
  const [devices, setDevices] = useState<readonly HubManagedDevice[] | 'failed'>()
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set(state.grantees))
  const [preview, setPreview] = useState<ManageSharePreview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const load = useCallback(() => {
    let active = true
    setPreview(undefined)
    setDevices(undefined)
    setError(undefined)
    useHubConnectionStore.getState().callHub((auth) => fetchHubAuthDevices(auth, { limit: 50 }))
      .then((result) => { if (active) setDevices(result.devices.filter(usable)) })
      .catch(() => { if (active) setDevices('failed') })
    const failed = { state: 'read_failed' } as const
    sharing.preview(shareRef)
      .catch((): ManageSharePreview => ({ tasks: failed, automations: failed }))
      .then((result) => { if (active) setPreview(result) })
    return () => { active = false }
  }, [sharing, shareRef])
  useEffect(load, [load])

  const list = Array.isArray(devices) ? (devices as readonly HubManagedDevice[]) : []
  const selected = list.filter((device) => chosen.has(device.deviceId)).map((device) => device.deviceId)
  const previewId = preview?.previewId
  const allow = async (): Promise<void> => {
    if (!previewId) return
    setBusy(true)
    const result = await sharing.allow(shareRef, selected, previewId).catch(() => ({ ok: false, code: 'failed' }) as const)
    setBusy(false)
    const text = !result.ok && result.code === 'failed' && state.shared
      ? desktopCopy(
          '更改没有完成，部分设备可能已经不能查看。请重新预览后再试。',
          'The change was not completed, and some devices may already have lost access. Preview again and retry.')
      : resultText(result)
    setError(text)
    if (!text) onClose()
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      title={desktopCopy('允许其他设备查看', 'Let other devices look')}
      footer={
        <>
          <Button onClick={onClose}>{desktopCopy('取消', 'Cancel')}</Button>
          <Button
            variant="primary"
            disabled={busy || !previewId || selected.length === 0}
            onClick={() => void allow()}
          >
            {busy ? desktopCopy('正在保存…', 'Saving…') : desktopCopy('允许并开始同步', 'Allow and start syncing')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 text-[13px]" data-testid="grok-sharing-dialog">
        <p className="leading-relaxed text-ink-secondary">
          {desktopCopy(
            '下面的标题和名称会加密保存到你的 BotArk 服务器，之后有变化也会同步。选中的设备在 Mac 关机时也能看到。指令正文、记忆和会话不会上传。',
            'The titles and names below are stored encrypted on your BotArk server, and so are later changes. The chosen devices can see them even while this Mac is off. Prompts, memories and chats are not uploaded.')}
        </p>
        <fieldset>
          <legend className="mb-1.5 font-medium text-ink">{desktopCopy('允许哪些设备', 'Allowed devices')}</legend>
          {devices === undefined && <p className="text-ink-muted">{desktopCopy('正在加载…', 'Loading…')}</p>}
          {devices === 'failed' && <p className="text-status-error">{shareBlockText('offline')}</p>}
          {Array.isArray(devices) && list.length === 0 && (
            <p className="text-ink-muted">
              {desktopCopy('还没有其他设备登录。请先在网页或手机上登录同一账号。', 'No other device is signed in. Sign in with the same account in a browser or on a phone first.')}
            </p>
          )}
          {list.map((device) => (
            <label key={device.deviceId} className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg px-2 hover:bg-hover">
              <input
                type="checkbox"
                checked={chosen.has(device.deviceId)}
                onChange={(event) => {
                  const next = new Set(chosen)
                  if (event.target.checked) next.add(device.deviceId)
                  else next.delete(device.deviceId)
                  setChosen(next)
                }}
              />
              <span className="min-w-0 flex-1 truncate text-ink">{device.deviceName}</span>
              <span className="shrink-0 text-[12px] text-ink-muted">
                {device.platform} · {desktopCopy('登录于 {0}', 'signed in {0}', [manageTime(device.createdAtMs)])}
              </span>
            </label>
          ))}
        </fieldset>
        <section>
          <h3 className="mb-1.5 font-medium text-ink">{desktopCopy('将要上传的内容', 'What will be uploaded')}</h3>
          {!preview && <p className="text-ink-muted">{desktopCopy('正在读取…', 'Reading…')}</p>}
          {preview && MANAGE_DATA_TYPES.map((type) => {
            const { state: read, content } = preview[type]
            return (
              <div key={type} className="mb-3">
                <h4 className="mb-1 text-[12px] text-ink-muted">{manageTypeLabel(type)}</h4>
                {read === 'ok' && content
                  ? <ManageItemList type={type} content={content} />
                  : <p className="text-status-error">{readText(read)}</p>}
              </div>
            )
          })}
          {preview && !busy && (!previewId || error) && (
            <Button size="sm" onClick={load}>{desktopCopy('重新预览', 'Preview again')}</Button>
          )}
        </section>
        {error && <p role="alert" className="text-status-error">{error}</p>}
      </div>
    </Dialog>
  )
}

/** On the Mac behind the bot: off until the user picks devices and has seen what is uploaded. */
export function GrokSharingSection({ bot }: { bot: Bot }) {
  const sharing = getBridge()?.manageSharing
  const shareRef = useShareRef(bot)
  return sharing && shareRef
    ? <Sharing key={JSON.stringify(shareRef)} sharing={sharing} shareRef={shareRef} />
    : null
}

function Sharing({ sharing, shareRef }: { sharing: ManageSharingBridge; shareRef: ManageShareRef }) {
  useDesktopLocale()
  const [state, setState] = useState<ManageShareState>()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const refresh = useCallback(() => {
    sharing.getState(shareRef).then(setState, () => undefined)
  }, [sharing, shareRef])
  useEffect(() => {
    refresh()
    return sharing.onChanged(refresh)
  }, [sharing, refresh])

  if (!state || (state.block === 'unavailable' && !state.shared && !state.pendingRevocation)) return null
  return (
    <SharingView
      state={state}
      busy={busy}
      failed={failed}
      onChoose={() => setOpen(true)}
      onStop={() => {
        setBusy(true)
        setFailed(false)
        void sharing.disable(shareRef).catch(() => setFailed(true)).finally(() => {
          setBusy(false)
          refresh()
        })
      }}
    >
      {open && (
        <ShareDialog sharing={sharing} shareRef={shareRef} state={state} onClose={() => { setOpen(false); refresh() }} />
      )}
    </SharingView>
  )
}

export function SharingView({ state, busy, failed, onChoose, onStop, children }: {
  state: ManageShareState
  busy: boolean
  /** Stopping could not even be saved here. */
  failed?: boolean
  onChoose: () => void
  onStop: () => void
  children?: React.ReactNode
}) {
  const { block, shared, incomplete, pendingRevocation, grantees, lastRead, lastSyncAtMs } = state
  return (
    <Section title={desktopCopy('在其他设备上查看', 'Look from other devices')}>
      <div className="flex flex-col gap-2 text-[12px] leading-relaxed" data-testid="grok-sharing">
        <p className="text-ink-secondary">
          {shared
            ? desktopCopy('已允许 {0} 台设备查看任务和自动化。', '{0} devices may look at tasks and automations.', [grantees.length])
            : desktopCopy(
                '未开启。开启后，选中的设备可以查看任务和自动化，Mac 关机时也能看。',
                'Off. When on, the chosen devices can see tasks and automations, even while this Mac is off.')}
        </p>
        {shared && lastSyncAtMs !== undefined && (
          <p className="text-ink-muted">{desktopCopy('最后同步 {0}', 'Last synced {0}', [manageTime(lastSyncAtMs)])}</p>
        )}
        {shared && lastRead && lastRead !== 'ok' && <p className="text-status-error">{readText(lastRead)}</p>}
        {pendingRevocation && (
          <p role="status" className="text-status-attention">
            {desktopCopy(
              '已停止同步。服务器上的副本会在这台 Mac 连上服务器后删除，在那之前其他设备仍可能看到。',
              'Syncing has stopped. The copies on the server are deleted once this Mac reaches it. Until then other devices may still see them.')}
          </p>
        )}
        {shared && incomplete && (
          <p role="status" className="text-status-attention">
            {desktopCopy(
              '上次更改设备没有完成，现在只允许上面这些数量的设备。请点“更改设备”重新选择。',
              'The last change of devices was not completed; only the number above is allowed now. Choose the devices again.')}
          </p>
        )}
        {shared && block === 'unavailable' && (
          <p role="status" className="text-status-attention">
            {desktopCopy(
              '服务器暂不支持这个功能，已暂停同步。仍可以停用并清除副本。',
              'The server does not support this at the moment, so syncing is paused. You can still stop and delete the copies.')}
          </p>
        )}
        {block && block !== 'unavailable' && (
          <p role="status" data-testid="grok-sharing-block" className="text-status-attention">{shareBlockText(block)}</p>
        )}
        {failed && (
          <p role="alert" className="text-status-error">
            {desktopCopy(
              '没有停用：这台 Mac 保存不了设置，仍在同步。请检查磁盘空间后重试。',
              'Not stopped: this Mac could not save the setting and is still syncing. Check the disk space and try again.')}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy || Boolean(block)} onClick={onChoose}>
            {shared ? desktopCopy('更改设备…', 'Change devices…') : desktopCopy('选择设备并预览…', 'Choose devices and preview…')}
          </Button>
          {shared && (
            <Button size="sm" variant="danger" disabled={busy} onClick={onStop}>
              {desktopCopy('停用并清除副本', 'Stop and delete copies')}
            </Button>
          )}
        </div>
      </div>
      {children}
    </Section>
  )
}
