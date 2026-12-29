import { LEGACY_PROMPT_BACKUP_KEY, LEGACY_PROMPT_STORAGE_KEY, usePromptStore } from '@/store/promptStore'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { BookOpen, Download, FolderPlus, RefreshCw, ShieldAlert, ShieldCheck, Sparkles, Trash2 } from 'lucide-react'
import { listGrokAuthAccountIds } from '@adapters/grokbot/tokenStore'
import { adapterRegistry } from '@adapters/registry'
import { SecurityVaultCenter } from '@/components/info/SecurityVaultCard'
import { NotificationSettingsCard } from '@/components/settings/NotificationSettingsCard'
import { Button } from '@/components/ui/Button'
import { CollapsibleSection } from '@/components/ui/CollapsibleSection'
import { SwitchPill } from '@/components/ui/Controls'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { desktopCopy } from '@/lib/desktopCopy'
import { useT, t } from '@/lib/i18n'
import {
  checkWebBuildUpdate,
  formatBuildTimestamp,
  getClientWebBuildInfo,
  persistAllClientStateBeforeReload,
  type WebBuildInfo
} from '@/lib/webBuildUpdate'
import {
  AUTO_COLLAPSE_THRESHOLD_PRESETS,
  resolveLongMessageAlignment,
  type LongMessageAlignment,
  type ReadingFontSize,
  type ReadingWidth
} from '@/lib/longMessageReading'
import { clearVaultCredentials } from '@/lib/vaultClient'
import { clearRoomPersistence, stopRoom, useRooms } from '@/rooms/roomStore'
import { GroupDeleteConfirm } from '@/components/sidebar/GroupDeleteConfirm'
import { addBotGroup, renameBotGroup, useBotGroupCounts, useBotGroups } from '@/services/botGroups'
import { clearWorkspacePersistence, useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePrefsStore, type Locale, type ThemePref } from '@/store/prefsStore'
import { useReadingPrefsStore } from '@/store/readingPrefsStore'
import { errorMessage, PLATFORM_LABELS } from './PlatformAccountsSection'
import { formatSessionGroupName } from './settingsTabs'
import type { SettingsActivity } from './SettingsView'

const PURGED_VAULT_STORES = new Set([
  'proxy',
  'proxy-pool',
  'grok-tokens',
  'dot-tokens',
  'cue-tokens',
  'hermes-accounts',
  'dsbot-accounts',
  'secrets-vault',
  'credential-vault',
  'credential-bitwarden',
  'credential-policies',
  'credential-audit',
  'mini-apps'
])

async function purgeCredentials() {
  const state = useBotStore.getState()
  const bridge = getBridge()
  const accounts = Object.values(state.accounts)
  const failures: string[] = []
  const attempt = async (step: string, action: () => unknown | Promise<unknown>) => {
    try {
      await action()
      return true
    } catch (error) {
      failures.push(`${step} — ${errorMessage(error)}`)
      return false
    }
  }

  // Stop room turns before clearing their accounts and persisted transcript.
  const rooms = useRooms.getState().rooms
  await Promise.all(rooms.map((room) => attempt(room.title, () => stopRoom(room.id))))
  await attempt(t('Collaboration rooms'), () => {
    useRooms.setState({ rooms: [], speakers: {}, turnProgress: {}, errors: {}, externalAudiences: {} })
    clearRoomPersistence()
    if (localStorage.getItem('botark-collaboration-rooms') !== null) {
      throw new Error(t('Could not remove the saved collaboration rooms'))
    }
  })
  useBotStore.setState((current) => ({
    activeDocument: null,
    webSessionOpen: false,
    webSessionByBot: {},
    webSessionTargetUrl: null,
    ...(rooms.some((room) => room.id === current.selectedBotId) ? { selectedBotId: null } : {})
  }))

  const partitionIds = new Set(accounts.map((account) => account.id))
  const proxyIds = new Set(partitionIds)
  const muse = bridge?.muse
  if (muse?.listProxyPool) {
    await attempt(t('Proxy pool'), async () => {
      for (const item of await muse.listProxyPool()) {
        if (item.assignedAccountId) {
          proxyIds.add(item.assignedAccountId)
          partitionIds.add(item.assignedAccountId)
        }
      }
    })
  }

  const authBridges = {
    grok: bridge?.grok,
    dot: bridge?.dot,
    hark: bridge?.hark,
    gemini: bridge?.gemini,
    qwen: bridge?.qwen,
    doubao: bridge?.doubao,
    'gemini-web': bridge?.geminiWeb,
    hermes: bridge?.hermes,
    antigravity: bridge?.antigravity,
    cue: bridge?.cue,
    'ds-bot': bridge?.dsBot,
    orca: bridge?.orca,
    today: bridge?.today
  }
  const grokSessionIds = listGrokAuthAccountIds()
  for (const id of grokSessionIds) {
    partitionIds.add(id)
    proxyIds.add(id)
  }

  // The store drains account connections and invalidates their pending work.
  // Verify the cleanup through the bridge because the store only reports
  // per-account failures via UI state.
  await Promise.all(accounts.map(({ id, platformId }) =>
    attempt(`${PLATFORM_LABELS[platformId]} (${id})`, () => state.signOutAccount(id))
  ))
  const grokAdapter = adapterRegistry.get('grok') as { clearAuth?: (accountId: string) => void } | undefined
  await Promise.all(grokSessionIds.map((id) =>
    attempt(`Grok Bot (${id})`, () => grokAdapter?.clearAuth?.(id))
  ))

  const signedOutIds = new Set<string>()
  await Promise.all(accounts.map(async (account) => {
    const { id, platformId } = account
    const label = `${PLATFORM_LABELS[platformId]} (${id})`
    const cleared = await attempt(label, async () => {
      if (!bridge) return
      if (platformId === 'meta-muse' && muse?.signOut) {
        await muse.signOut(id)
        partitionIds.delete(id)
        return
      }
      const auth = platformId === 'meta-muse' ? undefined : authBridges[platformId]
      if (!auth?.clearAuth) throw new Error(t('Desktop credential cleanup is unavailable'))
      const status = await auth.clearAuth(id)
      if (status?.signedIn) throw new Error(t('The account is still signed in'))
    })
    if (platformId === 'hermes' || platformId === 'ds-bot' || platformId === 'orca') partitionIds.delete(id)
    if (cleared) signedOutIds.add(id)
  }))

  if (bridge) {
    await Promise.all([...partitionIds].map((id) => attempt(t('Browser session for {account}', { account: id }), async () => {
      if (!bridge.webViews?.clearPartition) throw new Error(t('Desktop credential cleanup is unavailable'))
      await bridge.webViews.clearPartition(id)
    })))
    // Include retained pool assignments and platform records outside the current Bot list.
    await Promise.all((['dot', 'grok', 'cue', 'gemini', 'qwen', 'doubao', 'gemini-web', 'hermes', 'ds-bot', 'orca', 'today'] as const).map(async (platform) => {
      const auth = authBridges[platform]
      if (!auth?.clearAuth) return
      await attempt(PLATFORM_LABELS[platform], async () => {
        if ((await auth.clearAuth('*')).signedIn) throw new Error(t('The account is still signed in'))
      })
    }))
    if (muse?.setProxy) {
      await Promise.all([...proxyIds].map((id) => attempt(t('Proxy for {account}', { account: id }), async () => {
        const proxy = await muse.setProxy(id, { mode: 'direct' })
        if (proxy.mode !== 'direct' || proxy.hasPassword) throw new Error(t('Proxy credentials are still present'))
      })))
    }
    await attempt(t('Proxy pool'), async () => {
      if (!muse?.clearProxyPool) throw new Error(t('Desktop credential cleanup is unavailable'))
      if ((await muse.clearProxyPool()).length) throw new Error(t('Proxy credentials are still present'))
    })
  }

  await attempt(t('Password Vault'), async () => {
    const credentialVault = bridge?.credentialVault
    if (!credentialVault) return
    const result = await credentialVault.request({ op: 'purge' })
    if (!result.operationResult?.ok) {
      throw new Error(result.operationResult?.message || t('Could not clear the security vault'))
    }
    if (result.lockState !== 'unconfigured' || result.entries.length > 0 || result.bitwarden.configured) {
      throw new Error(t('Could not clear the security vault'))
    }
  })
  await attempt(t('Mini apps'), async () => {
    const dispatchMcp = bridge?.dispatchMcp
    if (!dispatchMcp) return
    const result = await dispatchMcp.request({ op: 'purgeMiniApps' })
    if ((result.miniApps?.length ?? 0) > 0) {
      throw new Error(t('Could not clear registered mini apps'))
    }
  })
  await attempt(t('Security vault'), clearVaultCredentials)
  const vault = bridge?.vault
  if (vault?.status) {
    await attempt(t('Security vault'), async () => {
      const { stores } = await vault.status()
      for (const store of stores) {
        if (PURGED_VAULT_STORES.has(store.id) && (store.entryCount > 0 || (store.exists && store.modeOctal === null))) {
          failures.push(t('Could not verify that {file} is empty', { file: store.fileName }))
        }
      }
    })
  }
  if (signedOutIds.size) {
    useBotStore.setState((current) => {
      const accounts = { ...current.accounts }
      for (const id of signedOutIds) {
        const account = accounts[id]
        if (account) accounts[id] = { ...account, status: 'offline', statusDetail: 'Signed out', unread: 0 }
      }
      return { accounts }
    })
  }
  if (failures.length) throw new Error(t('Cleanup completed with errors') + '\n' + failures.join('\n'))
}

interface GeneralSettingsSectionProps {
  active: boolean
  navigationRevision: number
  activity: SettingsActivity
  cleaning: RefObject<boolean>
  onCleanupStart: () => void
  onCleanupSuccess: () => void
  onCleanupFinish: () => void
}

export function GeneralSettingsSection({
  active, navigationRevision, activity, cleaning, onCleanupStart, onCleanupSuccess, onCleanupFinish
}: GeneralSettingsSectionProps) {
  const tr = useT()
  const { busy, setBusy, setError, setHint } = activity
  const setOnboardingOpen = useBotStore((s) => s.setOnboardingOpen)
  const groupsView = useBotGroups()
  const { groups } = groupsView
  const groupCounts = useBotGroupCounts(groupsView)
  const [deletingGroupId, setDeletingGroupId] = useState<string | null>(null)
  const bots = useBotStore((s) => s.bots)

  const theme = usePrefsStore((s) => s.theme)
  const setTheme = usePrefsStore((s) => s.setTheme)
  const locale = usePrefsStore((s) => s.locale)
  const setLocale = usePrefsStore((s) => s.setLocale)
  const readingPrefs = useReadingPrefsStore((s) => s.global)
  const setGlobalReadingPrefs = useReadingPrefsStore((s) => s.setGlobalPrefs)

  const [newGroupName, setNewGroupName] = useState('')
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [editingGroupName, setEditingGroupName] = useState('')
  const cancelGroupRename = useRef(false)
  const composingGroupRename = useRef(false)

  const [confirmWipeCreds, setConfirmWipeCreds] = useState(false)
  const [confirmResetAll, setConfirmResetAll] = useState(false)

  const [version, setVersion] = useState('')
  const activeHubProfile = useHubConnectionStore((s) => s.getActiveProfile())
  const clientBuild = getClientWebBuildInfo()
  const [webUpdateAvailable, setWebUpdateAvailable] = useState<WebBuildInfo | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const checking = useRef(false)

  useLayoutEffect(() => {
    setConfirmWipeCreds(false)
    setConfirmResetAll(false)
  }, [navigationRevision])

  useEffect(() => {
    const updates = getBridge()?.updates
    if (updates?.version) void updates.version().then(setVersion, () => {})
  }, [])

  if (!active) return null

  const handleCheckForUpdates = async () => {
    if (checking.current) return
    const updates = getBridge()?.updates
    setHint(undefined)
    setError(undefined)
    checking.current = true
    setCheckingUpdate(true)
    try {
      if (updates?.check) {
        if (!(await updates.check()).ok) throw new Error(tr('Something went wrong.'))
        return
      }
      const res = await checkWebBuildUpdate()
      if (!res.checked) {
        setError(`无法获取部署版本信息：${res.error ?? '未知错误'}`)
        return
      }
      if (res.hasUpdate && res.remote) {
        setWebUpdateAvailable(res.remote)
        setHint(`发现新部署的前端版本 ${res.remote.appVersion} (${res.remote.buildCommit})，点击刷新即可更新。`)
      } else {
        setWebUpdateAvailable(null)
        setHint(`当前 Web 前端已是最新构建（${res.current.buildCommit}）。`)
      }
    } catch (err) {
      setError(tr('Could not check for updates: {reason}', { reason: errorMessage(err) }))
    } finally {
      checking.current = false
      setCheckingUpdate(false)
    }
  }

  const hubRuntimeLabel =
    activeHubProfile?.hubRuntime === 'rust'
      ? 'Rust Hub'
      : activeHubProfile?.hubRuntime === 'ts'
        ? 'TS Hub'
        : activeHubProfile?.hubRuntime
          ? `${activeHubProfile.hubRuntime} Hub`
          : '未上报引擎'

  const handleExportSanitizedConfig = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      version: version || clientBuild.appVersion,
      sanitized: true,
      groups: groups.map(({ id, name }) => ({ id, name })),
      bots: bots.map((b) => ({
        id: b.id,
        name: b.name,
        platformId: b.platformId,
        emoji: b.emoji,
        groupId: b.groupId,
        pinned: Boolean(b.pinned)
      })),
      accounts: Object.values(useBotStore.getState().accounts).map((a) => ({
        id: a.id,
        platformId: a.platformId,
        displayName: a.displayName,
        status: a.status
      }))
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `botark-workspace-sanitized-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
    setHint(tr('Exported a workspace file without tokens, cookies, or passwords'))
  }

  const handleWipeAllCredentials = async () => {
    if (!confirmWipeCreds) {
      setConfirmWipeCreds(true)
      return
    }
    setConfirmWipeCreds(false)
    await handleCleanup(false)
  }

  const handleFactoryReset = async () => {
    if (!confirmResetAll) {
      setConfirmResetAll(true)
      return
    }
    setConfirmResetAll(false)
    await handleCleanup(true)
  }

  const handleCleanup = async (factoryReset: boolean) => {
    if (cleaning.current) return
    cleaning.current = true
    setBusy(true)
    setHint(undefined)
    setError(undefined)
    onCleanupStart()
    try {
      await purgeCredentials()
      if (factoryReset) {
        const workspace = useBotStore.getState()
        await workspace.resetWorkspace()
        clearWorkspacePersistence()
        if (localStorage.getItem('bothub-workspace-v1') !== null) {
          throw new Error(tr('Could not remove the saved workspace'))
        }
        await usePromptStore.getState().wipeAll()
        if (
          localStorage.getItem(LEGACY_PROMPT_STORAGE_KEY) !== null ||
          localStorage.getItem(LEGACY_PROMPT_BACKUP_KEY) !== null ||
          usePromptStore.getState().templates.length > 0
        ) {
          throw new Error(tr('Could not remove the saved prompt templates'))
        }
        const vault = getBridge()?.vault
        if (vault?.status) {
          const { stores } = await vault.status()
          const promptStore = stores.find((store) => store.id === 'prompt-templates')
          if (promptStore && (promptStore.entryCount > 0 || (promptStore.exists && promptStore.modeOctal === null))) {
            throw new Error(tr('Could not remove the saved prompt templates'))
          }
        }
      }
      onCleanupSuccess()
      setHint(factoryReset
        ? tr('Workspace, collaboration rooms, and saved credentials cleared')
        : tr('Saved account credentials, browser sessions, proxies, and collaboration rooms cleared'))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      cleaning.current = false
      onCleanupFinish()
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5 animate-veil-in">
      <div>
        <h2 className="text-[17px] font-semibold tracking-tight text-ink">{tr('General & Security')}</h2>
        <p className="mt-1 text-[13px] text-ink-secondary">
          {tr('Adjust the appearance, manage sidebar groups, and clear local credentials.')}
        </p>
      </div>

      {/* Appearance & Version */}
      <CollapsibleSection
        id="settings:appearance-version"
        title={desktopCopy('外观与版本信息', 'Appearance & Version')}
        defaultOpen
        exceptionSummary={
          webUpdateAvailable ? (
            <span className="rounded-full bg-status-attention/15 px-2 py-0.5 text-[10.5px] font-medium text-status-attention-ink">
              发现新版 {webUpdateAvailable.buildCommit}
            </span>
          ) : undefined
        }
        bodyClassName="divide-y divide-line"
      >
        <div className="flex items-center justify-between px-4 py-3.5">
          <div>
            <p className="text-[14px] font-medium text-ink">{tr('Appearance')}</p>
            <p className="text-[12px] text-ink-muted">{tr('Grok Bot Sand Light and Sand Dark themes')}</p>
          </div>
          <SegmentedControl<ThemePref>
            size="sm"
            value={theme}
            onValueChange={(id) => setTheme(id)}
            options={[
              { value: 'system', label: tr('Match system') },
              { value: 'light', label: tr('Light') },
              { value: 'dark', label: tr('Dark') }
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <div>
            <p className="text-[14px] font-medium text-ink">{tr('Language')}</p>
            <p className="text-[12px] text-ink-muted">{tr('Choose the display language')}</p>
          </div>
          <SegmentedControl<Locale>
            size="sm"
            value={locale}
            onValueChange={setLocale}
            options={[
              { value: 'zh', label: '简体中文' },
              { value: 'en', label: 'English' },
              { value: 'ja', label: '日本語' },
              { value: 'es', label: 'Español' },
              { value: 'ko', label: '한국어' },
              { value: 'ca', label: 'Català' }
            ]}
          />
        </div>

        <div className="space-y-2.5 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[14px] font-medium text-ink">{tr('Current version')}</p>
              <p className="font-mono text-[12px] text-ink-muted" data-testid="settings-build-commit">
                {getBridge() ? 'Desktop' : 'Web'} {version || clientBuild.appVersion} ({clientBuild.buildCommit})
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              {webUpdateAvailable && (
                <Button
                  size="sm"
                  data-testid="settings-reload-new-build-btn"
                  onClick={() => {
                    persistAllClientStateBeforeReload()
                    window.location.reload()
                  }}
                >
                  立即刷新（保留草稿与位置）
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                disabled={checkingUpdate}
                data-testid="settings-check-update-btn"
                onClick={() => void handleCheckForUpdates()}
              >
                <RefreshCw className={cn('size-3.5', checkingUpdate && 'animate-spin motion-reduce:animate-none')} />
                {tr('Check for updates')}
              </Button>
            </div>
          </div>

          <div className="grid gap-2 rounded-xl bg-sunken/70 p-3 text-[12px] sm:grid-cols-2">
            <div data-testid="settings-web-build-info" className="space-y-0.5">
              <span className="block text-[11px] font-medium text-ink-muted">前端构建（Web / Renderer）</span>
              <p className="font-mono text-[12px] text-ink">
                v{version || clientBuild.appVersion} · SHA {clientBuild.buildCommit}
              </p>
              <p className="text-[11px] tabular-nums text-ink-muted">
                构建时间：{formatBuildTimestamp(clientBuild.builtAt)}
              </p>
            </div>
            <div data-testid="settings-hub-build-info" className="space-y-0.5">
              <span className="block text-[11px] font-medium text-ink-muted">Hub 服务端引擎</span>
              {activeHubProfile ? (
                <>
                  <p className="font-mono text-[12px] text-ink">
                    {hubRuntimeLabel} · v{activeHubProfile.hubVersion ?? '未上报'}
                    {activeHubProfile.buildCommit ? ` · SHA ${activeHubProfile.buildCommit}` : ''}
                  </p>
                  <p className="text-[11px] tabular-nums text-ink-muted">
                    更新时间：{formatBuildTimestamp(activeHubProfile.hubUpdatedAt)}
                  </p>
                </>
              ) : (
                <p className="text-[12px] text-ink-muted">未连接 Hub 服务器</p>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between px-4 py-3.5">
          <p className="text-[14px] font-medium text-ink">{tr('Prompt library')}</p>
          <Button size="sm" variant="secondary" onClick={() => usePromptStore.getState().setLibraryOpen(true)}>
            {tr('Manage prompt templates…')}
          </Button>
        </div>

        <div className="flex items-center justify-between px-4 py-3.5">
          <div>
            <p className="text-[14px] font-medium text-ink">{tr('BotArk guide')}</p>
            <p className="text-[12px] text-ink-muted">
              {tr('Learn how BotArk connects accounts, runs collaboration rooms, and uses MCP tools.')}
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setOnboardingOpen(true)}
          >
            <Sparkles className="size-3.5 text-accent-600" />
            {tr('Open the onboarding guide')}
          </Button>
        </div>
      </CollapsibleSection>

      {/* Long-Message Inline Reading Preferences (AC-8B · unified Local & Hub) */}
      <CollapsibleSection
        id="settings:reading-prefs"
        title={desktopCopy('阅读与消息显示（本地与云端会话共用）', 'Reading & message display (all chats)')}
        subtitle={desktopCopy(
          '统一作用于本地会话与服务器会话的普通消息与长文阅读（Canvas 保持可选）。',
          'Applies to both local and server conversations (Canvas stays optional).'
        )}
        leading={
          <span className="grid size-7 place-items-center rounded-full bg-accent-50 text-accent-600">
            <BookOpen className="size-3.5" aria-hidden />
          </span>
        }
        defaultOpen
        dataAttributes={{ 'data-settings-section': 'reading-prefs' }}
        bodyClassName="divide-y divide-line"
      >
        <div
          data-testid="setting-long-message-alignment"
          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
        >
          <p className="text-[13.5px] font-medium text-ink">
            {desktopCopy('长文对齐', 'Long-message alignment')}
          </p>
          <SegmentedControl<LongMessageAlignment>
            size="sm"
            aria-label={desktopCopy('长文对齐', 'Long-message alignment')}
            value={resolveLongMessageAlignment(readingPrefs.longMessageAlignment)}
            onValueChange={(longMessageAlignment) =>
              setGlobalReadingPrefs({ longMessageAlignment })
            }
            options={[
              { value: 'left', label: desktopCopy('左对齐', 'Left') },
              { value: 'center', label: desktopCopy('居中', 'Centered') }
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0">
            <p className="text-[13.5px] font-medium text-ink">
              {desktopCopy('超长消息自动折叠', 'Auto-collapse very long replies')}
            </p>
            <p className="text-[12px] text-ink-muted">
              {readingPrefs.autoCollapseEnabled
                ? desktopCopy('超过设定阈值时默认折叠，可单条或按会话覆盖。', 'Collapses replies above threshold; override per chat or message.')
                : desktopCopy('当前关闭：长文章与长新闻默认完整内联展开。', 'Off by default: long replies expand inline in full.')}
            </p>
          </div>
          <SwitchPill
            checked={readingPrefs.autoCollapseEnabled}
            aria-label={desktopCopy('超长消息自动折叠', 'Auto-collapse very long replies')}
            onCheckedChange={(checked) => setGlobalReadingPrefs({ autoCollapseEnabled: checked })}
          />
        </div>

        {readingPrefs.autoCollapseEnabled && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div>
              <p className="text-[13.5px] font-medium text-ink">
                {desktopCopy('自动折叠阈值', 'Auto-collapse threshold')}
              </p>
              <p className="text-[12px] text-ink-muted">
                {desktopCopy('超过该字数时自动折叠预览', 'Collapse when message exceeds this length')}
              </p>
            </div>
            <SegmentedControl<string>
              size="sm"
              value={String(readingPrefs.autoCollapseThreshold)}
              onValueChange={(value) => setGlobalReadingPrefs({ autoCollapseThreshold: Number(value) })}
              options={AUTO_COLLAPSE_THRESHOLD_PRESETS.map((n) => ({
                value: String(n),
                label: `${n}`
              }))}
            />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div>
            <p className="text-[13.5px] font-medium text-ink">{desktopCopy('正文字号', 'Reading font size')}</p>
            <p className="text-[12px] text-ink-muted">{desktopCopy('调整对话与长文阅读字号', 'Adjust transcript and article font size')}</p>
          </div>
          <SegmentedControl<ReadingFontSize>
            size="sm"
            value={readingPrefs.fontSize}
            onValueChange={(fontSize) => setGlobalReadingPrefs({ fontSize })}
            options={[
              { value: 'compact', label: desktopCopy('紧凑', 'Compact') },
              { value: 'comfortable', label: desktopCopy('舒适', 'Comfortable') },
              { value: 'large', label: desktopCopy('大号', 'Large') }
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div>
            <p className="text-[13.5px] font-medium text-ink">{desktopCopy('阅读栏宽', 'Reading width')}</p>
            <p className="text-[12px] text-ink-muted">{desktopCopy('参考 ChatGPT 舒适行宽或宽屏排布', 'Comfortable measure or wider layout')}</p>
          </div>
          <SegmentedControl<ReadingWidth>
            size="sm"
            value={readingPrefs.readingWidth}
            onValueChange={(readingWidth) => setGlobalReadingPrefs({ readingWidth })}
            options={[
              { value: 'standard', label: desktopCopy('标准', 'Standard') },
              { value: 'wide', label: desktopCopy('宽屏', 'Wide') },
              { value: 'full', label: desktopCopy('全宽', 'Full') }
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0">
            <p className="text-[13.5px] font-medium text-ink">{desktopCopy('长文标题目录', 'Inline heading table of contents')}</p>
            <p className="text-[12px] text-ink-muted">
              {desktopCopy('长文含 2 个及以上标题时提供可折叠目录与快速跳转', 'Show collapsible section outline when an article has 2+ headings')}
            </p>
          </div>
          <SwitchPill
            size="sm"
            checked={readingPrefs.showInlineToc}
            aria-label={desktopCopy('长文标题目录', 'Inline heading table of contents')}
            onCheckedChange={(checked) => setGlobalReadingPrefs({ showInlineToc: checked })}
          />
        </div>

        <div className="flex items-start gap-2 bg-sunken/30 px-4 py-2.5 text-[11.5px] text-ink-secondary">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-status-online-ink" aria-hidden />
          <span>
            {desktopCopy(
              '安全门禁已启用：未授权外链媒体/附件不自动加载，含疑似私钥/令牌/Cookie 的敏感片段默认保护折叠。',
              'Security gates active: unauthorized external media is never auto-loaded, and sensitive credential blocks stay collapsed until confirmed.'
            )}
          </span>
        </div>
      </CollapsibleSection>

      <NotificationSettingsCard />

      {/* Sidebar Section / Group Management */}
      <CollapsibleSection
        id="settings:sidebar-groups"
        title={desktopCopy('会话分组管理（{0}）', 'Session groups ({0})', [groups.length])}
        defaultOpen
      >
        <div className="flex items-center justify-end border-b border-line bg-sunken/40 px-4 py-2.5">
          <form
            className="flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault()
              if (!newGroupName.trim()) return
              void addBotGroup(newGroupName.trim())
              setNewGroupName('')
            }}
          >
            <input
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              placeholder={tr('New group name…')}
              className="h-7 rounded-lg border border-line bg-canvas px-2.5 text-[12px] text-ink outline-none focus:border-accent-600"
            />
            <Button size="sm" variant="secondary" type="submit" disabled={!newGroupName.trim()}>
              <FolderPlus className="size-3.5" /> {tr('Create group')}
            </Button>
          </form>
        </div>
        <ul className="divide-y divide-line">
          {groups.map((g) => {
            const count = groupCounts.get(g.id) ?? 0
            const isEditing = editingGroupId === g.id
            if (deletingGroupId === g.id && groups.length > 1) {
              return (
                <li key={g.id} className="px-4 py-2.5">
                  <GroupDeleteConfirm view={groupsView} groupId={g.id} count={count} onDone={() => setDeletingGroupId(null)} />
                </li>
              )
            }
            return (
              <li key={g.id} className="flex items-center justify-between px-4 py-2.5 text-[13px]">
                <div className="flex items-center gap-2">
                  {isEditing ? (
                    <input
                      autoFocus
                      value={editingGroupName}
                      onChange={(e) => setEditingGroupName(e.target.value)}
                      onCompositionStart={() => { composingGroupRename.current = true }}
                      onCompositionEnd={() => { composingGroupRename.current = false }}
                      onBlur={() => {
                        if (!cancelGroupRename.current && editingGroupName.trim() && editingGroupName.trim() !== g.name) void renameBotGroup(g.id, editingGroupName)
                        cancelGroupRename.current = true
                        setEditingGroupId(null)
                      }}
                      onKeyDown={(e) => {
                        if (composingGroupRename.current || e.nativeEvent.isComposing || e.keyCode === 229) return
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          cancelGroupRename.current = true
                          setEditingGroupId(null)
                          return
                        }
                        if (e.key === 'Enter') {
                          e.currentTarget.blur()
                        }
                      }}
                      className="h-7 rounded border border-accent-600 bg-canvas px-2 text-[13px] text-ink outline-none"
                    />
                  ) : (
                    <span className="font-medium text-ink">{formatSessionGroupName(g.name)}</span>
                  )}
                  <span className="rounded-full bg-sunken px-2 py-0.5 text-[11px] text-ink-muted">
                    {tr('{count} bots', { count })}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      cancelGroupRename.current = false
                      composingGroupRename.current = false
                      setEditingGroupId(g.id)
                      setEditingGroupName(g.name)
                    }}
                  >
                    {tr('Rename')}
                  </Button>
                  {groups.length > 1 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setDeletingGroupId(g.id)}
                      title={tr('Delete section')}
                      aria-label={tr('Delete section')}
                    >
                      <Trash2 className="size-3.5 text-status-error" />
                    </Button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      </CollapsibleSection>

      {/* Live OS Keychain & Security Vault Audit */}
      <SecurityVaultCenter />

      {/* Security & Sanitization Center */}
      <CollapsibleSection
        id="settings:credential-security"
        title={tr('Credential security')}
        subtitle={tr('BotArk encrypts OAuth tokens, refresh tokens, and proxy passwords using system secure storage.')}
        leading={<ShieldAlert className="size-4 text-status-error" aria-hidden />}
        defaultOpen
        className="border-status-error/25"
        bodyClassName="divide-y divide-line"
      >
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <div>
              <p className="text-[13.5px] font-medium text-ink">{tr('Export sanitized workspace metadata')}</p>
              <p className="text-[12px] text-ink-muted">
                {tr('The export contains group, bot, and account metadata.')}
              </p>
            </div>
            <Button size="sm" variant="secondary" onClick={handleExportSanitizedConfig}>
              <Download className="size-3.5" /> {tr('Export sanitized JSON')}
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <div>
              <p className="text-[13.5px] font-medium text-ink">{tr('Clear saved credentials')}</p>
              <p className="text-[12px] text-ink-muted">
                {tr('Sign out of all accounts and clear saved credentials, browser sessions, proxies, and collaboration rooms.')}
              </p>
            </div>
            <Button
              size="sm"
              variant={confirmWipeCreds ? 'primary' : 'secondary'}
              disabled={busy}
              onClick={() => void handleWipeAllCredentials()}
              className={cn(confirmWipeCreds && 'bg-status-error text-white hover:bg-status-error/90')}
            >
              <Trash2 className="size-3.5" />
              {tr(confirmWipeCreds ? 'Confirm credential cleanup' : 'Clear saved credentials')}
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <div>
              <p className="text-[13.5px] font-medium text-ink">{tr('Factory reset')}</p>
              <p className="text-[12px] text-ink-muted">
                {tr('Delete local bots, accounts, chat history, collaboration rooms, prompt templates, and saved credentials.')}
              </p>
            </div>
            <Button
              size="sm"
              variant={confirmResetAll ? 'primary' : 'secondary'}
              disabled={busy}
              onClick={() => void handleFactoryReset()}
              className={cn(confirmResetAll && 'bg-status-error text-white hover:bg-status-error/90')}
            >
              <Trash2 className="size-3.5" />
              {tr(confirmResetAll ? 'Confirm factory reset' : 'Factory reset')}
            </Button>
          </div>
      </CollapsibleSection>
    </div>
  )
}
