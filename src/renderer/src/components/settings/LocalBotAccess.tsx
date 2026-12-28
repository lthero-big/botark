import { useEffect, useState } from 'react'
import type { DesktopExecutionNodeStatusView } from '@shared/desktopServerBridge'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { useAccountSyncSettingsStore } from '@/services/accountSyncSettings'
import { localGrant } from '@/services/localNodeAccess'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'

/**
 * Compact Cross-Device Sync & Execution Node control bar (`RHEA-768 P0-4 / P1-3`).
 *
 * Strictly contains NO Bot lists (all Bots are managed in the single unified
 * `UnifiedBotRow` list directly below inside "Bot 与账号").
 * - Per-`(hubId, accountId)` cross-device sync toggle defaults strictly to `false`.
 * - Independent legacy local DM history migration toggle defaults strictly to `false`.
 * - Preserves existing synced directory bots without silent upload or accidental deletion.
 */
export function LocalBotAccess() {
  const bridge = globalThis.window?.botark?.executionNode
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const scope = useHubConnectionStore((s) => s.getActiveScopedData())
  const connected = useHubConnectionStore(
    (s) => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected'
  )
  const changeLocalGrant = useHubConnectionStore((s) => s.changeLocalGrant)
  const syncActiveHub = useHubConnectionStore((s) => s.syncActiveHub)

  const syncPref = useAccountSyncSettingsStore((s) =>
    s.getPreference(scope?.hubId, scope?.accountId)
  )
  const setCrossDeviceSyncEnabled = useAccountSyncSettingsStore((s) => s.setCrossDeviceSyncEnabled)
  const setLegacyHistoryMigrationEnabled = useAccountSyncSettingsStore(
    (s) => s.setLegacyHistoryMigrationEnabled
  )

  const [node, setNode] = useState<DesktopExecutionNodeStatusView>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  useEffect(() => {
    if (!bridge) return
    void bridge.getStatus().then(setNode).catch(() => setNotice('无法读取本机执行节点状态'))
    return bridge.onStatusChanged(setNode)
  }, [bridge])

  if (!scope || !session) return null

  const currentNode =
    node && node.hubId === scope.hubId && node.accountId === scope.accountId ? node : undefined
  const existingSyncedLocalCount = scope.bots.filter(
    (b) => b.locality === 'desktop_local_node' && b.route.accountId === scope.accountId && b.enabled
  ).length

  const runAction = async (fn: () => Promise<void>, okMessage: string) => {
    setBusy(true)
    setNotice('')
    try {
      await fn()
      setNotice(okMessage)
    } catch {
      setNotice('操作未完成，请检查服务器连接与节点状态后重试')
    } finally {
      setBusy(false)
    }
  }

  const handleToggleCrossDeviceSync = (nextEnabled: boolean) => {
    setCrossDeviceSyncEnabled(scope.hubId, scope.accountId, nextEnabled)
    if (nextEnabled && bridge && connected && bots.length > 0) {
      const grants = bots.map((b) => localGrant(b, accounts[b.activeAccountId]))
      void runAction(
        () => changeLocalGrant({ kind: 'publish', grants }),
        '已启用本人账号跨端同步，后续改动自动增量同步'
      )
    } else if (!nextEnabled) {
      setNotice('已关闭自动增量同步，既有已同步目录保持不变')
    }
  }

  const nodeOffline = Boolean(currentNode && currentNode.status !== 'online')

  return (
    <section
      data-testid="account-sync-control-bar"
      className="divide-y divide-line rounded-2xl border border-line bg-surface text-[12.5px] shadow-hairline"
    >
      {/* 1. Account Cross-Device Sync Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="font-medium text-ink">本人账号跨端同步</span>
            {!connected && (
              <span className="rounded-md bg-status-attention/15 px-1.5 py-0.2 text-[11px] font-medium text-status-attention-ink">
                等待连接
              </span>
            )}
          </div>
          {!syncPref.crossDeviceSyncEnabled && existingSyncedLocalCount > 0 ? (
            <p className="mt-0.5 text-[11.5px] text-ink-muted">
              当前账号已保留 {existingSyncedLocalCount} 个已同步 Bot；开启后将自动增量同步新增、改名与分组（凭据留在本地）。
            </p>
          ) : (
            <p className="mt-0.5 text-[11.5px] text-ink-muted">
              凭据留在本地设备，仅同步名称、平台、分组与受控直聊状态。
            </p>
          )}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={syncPref.crossDeviceSyncEnabled}
          aria-label="本人账号跨端同步"
          data-testid="toggle-account-cross-device-sync"
          disabled={busy}
          onClick={() => handleToggleCrossDeviceSync(!syncPref.crossDeviceSyncEnabled)}
          className={cn(
            'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors',
            syncPref.crossDeviceSyncEnabled ? 'bg-ink' : 'bg-line-strong'
          )}
        >
          <span
            className={cn(
              'inline-block size-4.5 rounded-full bg-canvas transition-transform',
              syncPref.crossDeviceSyncEnabled ? 'translate-x-5.5' : 'translate-x-1'
            )}
          />
        </button>
      </div>

      {/* 2. Independent Legacy Local History Migration Toggle (default OFF) */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-0 flex-1">
          <span className="font-medium text-ink">旧本机私聊历史迁移</span>
          <p className="mt-0.5 text-[11.5px] text-ink-muted">
            默认关闭，旧本机私聊记录仅保存在当前设备，不会自动上传。
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={syncPref.legacyHistoryMigrationEnabled}
          aria-label="旧本机私聊历史迁移"
          data-testid="toggle-legacy-history-migration"
          disabled={busy}
          onClick={() =>
            setLegacyHistoryMigrationEnabled(
              scope.hubId,
              scope.accountId,
              !syncPref.legacyHistoryMigrationEnabled
            )
          }
          className={cn(
            'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors',
            syncPref.legacyHistoryMigrationEnabled ? 'bg-ink' : 'bg-line-strong'
          )}
        >
          <span
            className={cn(
              'inline-block size-4.5 rounded-full bg-canvas transition-transform',
              syncPref.legacyHistoryMigrationEnabled ? 'translate-x-5.5' : 'translate-x-1'
            )}
          />
        </button>
      </div>

      {/* 3. Local Execution Node Health Strip */}
      {bridge && (
        <div
          data-testid="local-execution-node-strip"
          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[12px]"
        >
          <div className="flex min-w-0 items-center gap-2 text-ink-secondary">
            <span className="truncate font-medium text-ink">
              {currentNode?.displayName ?? '本机执行节点'}
            </span>
            <span className="text-ink-muted">
              {currentNode
                ? nodeOffline
                  ? ''
                  : '在线'
                : '未启用'}
            </span>
            {nodeOffline && (
              <span className="rounded-md bg-status-attention/15 px-1.5 py-0.2 text-[11px] font-medium text-status-attention-ink">
                节点离线
              </span>
            )}
          </div>
          {currentNode && (
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || !connected || nodeOffline}
                onClick={() =>
                  void runAction(async () => {
                    const res = await bridge.heartbeatNow()
                    if (res.status !== 'online') throw new Error('offline')
                    await syncActiveHub()
                  }, '节点心跳正常')
                }
              >
                检查心跳
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || nodeOffline}
                onClick={() =>
                  void runAction(async () => {
                    const res = await bridge.setOffline('user_offline')
                    await syncActiveHub()
                    if (res.lastErrorCode) throw new Error(res.lastErrorCode)
                  }, '本机执行节点已下线')
                }
              >
                下线
              </Button>
            </div>
          )}
        </div>
      )}

      {notice && (
        <p role="status" className="px-4 py-2 text-[11.5px] text-ink-secondary">
          {notice}
        </p>
      )}
    </section>
  )
}
