import { desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { RefreshCw, Settings2 } from 'lucide-react'
import {
  GEMINI_BASE_URL,
  GEMINI_MODEL,
  type GeminiConfig,
  type GeminiDraft,
  type GeminiModel,
  type GeminiSession
} from '@shared/gemini'
import { Section } from '@/components/info/Section'
import { Button } from '@/components/ui/Button'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import {
  fetchHubProviderModels,
  HubClientError,
  listHubCloudConnectors,
  updateHubCloudConnectorConfig,
  type HubCloudConnectorView
} from '@/services/hubClient'
import { ConnectorConflictNotice } from '@/components/add-bot/ConnectorConflictNotice'
import {
  connectorValue,
  DELETED_CONNECTOR_MESSAGE,
  saveConnectorConfig,
  type ConnectorChanges,
  type ConnectorConflict
} from '@/services/connectorConfigSave'
import { QWEN_MODEL } from '@shared/qwen'
import { DOUBAO_MODEL, DOUBAO_MODELS } from '@shared/doubao'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import type { Bot } from '@/types'
import { geminiField } from './GeminiConnectForm'

type DraftField = 'systemInstruction' | 'model' | 'temperature'
/** Unsaved input, with the connector as it was when the input began. */
type Drafts = Partial<Record<DraftField, { readonly value: string; readonly opened: HubCloudConnectorView }>>

/**
 * Reusable Hub-backed Gemini per-Bot inspector panel (works in Web AND Desktop
 * when inspecting a Hub DM or Hub Group Gemini bot). Restores full original
 * Desktop Gemini inspector controls:
 * - Real live model refresh (`POST /api/hub/v1/connectors/:id/models`)
 * - Real `<Select>` model switching (`PATCH /api/hub/v1/connectors/:id/config`)
 * - `enableSearchGrounding` & `showThinking` toggles
 * - Per-Bot `systemInstruction` multiline editing & saving
 * - Zero API key exposure
 */
export function HubGeminiConfigSection({
  providerId = 'gemini',
  botId,
  accountId,
  botName,
  compact = false
}: {
  providerId?: 'gemini' | 'qwen' | 'doubao'
  botId?: string
  accountId?: string
  botName?: string
  compact?: boolean
}) {
  const t = useT()
  const isGemini = providerId === 'gemini'
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const scoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const syncActiveHub = useHubConnectionStore((s) => s.syncActiveHub)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)

  const [connectors, setConnectors] = useState<HubCloudConnectorView[]>([])
  const [models, setModels] = useState<GeminiModel[]>(() =>
    providerId === 'doubao'
      ? DOUBAO_MODELS.map((m) => ({ id: m.id, label: m.label, thinking: true }))
      : []
  )
  const [drafts, setDrafts] = useState<Drafts>({})
  const [pending, setPending] = useState<{ conflict: ConnectorConflict; changes: ConnectorChanges } | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshingModels, setRefreshingModels] = useState(false)
  const [error, setError] = useState('')
  const [statusMsg, setStatusMsg] = useState('')

  const auth = useMemo(() => {
    if (!profile?.hubId || !session) return null
    return {
      endpointUrl: profile.endpointUrl,
      accessToken: session.accessToken,
      clockOffsetMs: profile.clockOffsetMs
    }
  }, [profile?.hubId, profile?.endpointUrl, profile?.clockOffsetMs, session?.accessToken])

  const allProviderConnectors = useMemo(() => {
    const merged = new Map<string, HubCloudConnectorView>()
    for (const c of connectors) {
      merged.set(c.connectorId, c)
    }
    for (const sc of scoped?.connectors ?? []) {
      const existing = merged.get(sc.connectorId)
      if (!existing) {
        merged.set(sc.connectorId, sc)
        continue
      }
      const scVer = sc.configVersion ?? 0
      const exVer = existing.configVersion ?? 0
      const scUpd = sc.updatedAtMs ?? 0
      const exUpd = existing.updatedAtMs ?? 0
      // Prefer whichever connector snapshot is strictly newer; on equal version+timestamp merge with store precedence
      if (scVer === exVer && (existing.configReadVersion ?? 0) > (sc.configReadVersion ?? 0)) {
        continue // A live event raised the store's version without carrying every field.
      }
      if (scVer > exVer || (scVer === exVer && scUpd > exUpd)) {
        merged.set(sc.connectorId, sc)
      } else if (scVer === exVer && scUpd === exUpd) {
        merged.set(sc.connectorId, {
          ...existing,
          ...sc,
          config: {
            ...(existing.config ?? {}),
            ...(sc.config ?? {})
          }
        })
      }
    }
    return [...merged.values()].filter((c) => c.providerId === providerId && !c.revoked)
  }, [connectors, scoped?.connectors, providerId])

  const connector = useMemo(() => {
    if (allProviderConnectors.length === 0) return null
    if (botId) {
      const exact = allProviderConnectors.find((c) => c.botId === botId)
      if (exact) return exact
    }
    if (accountId) {
      const byAccount = allProviderConnectors.find((c) => c.accountId === accountId)
      if (byAccount) return byAccount
    }
    return allProviderConnectors[0] ?? null
  }, [allProviderConnectors, botId, accountId])

  const loadConnectors = useCallback(async () => {
    if (!auth) return
    try {
      const list = await listHubCloudConnectors(auth, false)
      setConnectors(list)
    } catch {
      /* ignore optional network hiccup; store connectors remain available */
    }
  }, [auth])

  useEffect(() => {
    void loadConnectors()
  }, [loadConnectors])

  const savedModels = connector?.config?.models
  useEffect(() => {
    if (savedModels && savedModels.length > 0) setModels([...savedModels])
  }, [connector?.connectorId, savedModels])

  const draftOf = (field: DraftField) =>
    drafts[field]?.opened.connectorId === connector?.connectorId ? drafts[field] : undefined

  /** Unsaved input stays, and stays based on what was shown when it began, whatever else changes. */
  const edit = (field: DraftField, value: string) => {
    if (!connector) return
    const opened = draftOf(field)?.opened ?? connector
    const untouched = value === String(connectorValue(opened, field) ?? '')
    setDrafts((prev) => ({ ...prev, [field]: untouched ? undefined : { value, opened } }))
  }

  const dropDrafts = (changes: ConnectorChanges) =>
    setDrafts((prev) => Object.fromEntries(
      Object.entries(prev).filter(([field]) => !(field in changes))
    ))

  const remember = (next: HubCloudConnectorView) =>
    setConnectors((prev) =>
      prev.some((c) => c.connectorId === next.connectorId)
        ? prev.map((c) => (c.connectorId === next.connectorId ? next : c))
        : [next, ...prev]
    )

  const save = async (changes: ConnectorChanges, opened = connector) => {
    if (!auth || !opened) return
    const scopeKey = useHubConnectionStore.getState().getActiveScopeKey()
    setBusy(true)
    setError('')
    setStatusMsg('')
    try {
      const result = await saveConnectorConfig({
        opened,
        changes,
        send: (patch) => updateHubCloudConnectorConfig(auth, opened.connectorId, patch),
        read: () => listHubCloudConnectors(auth, false)
      })
      if (useHubConnectionStore.getState().getActiveScopeKey() !== scopeKey) return
      if (result.status === 'missing') {
        setError(DELETED_CONNECTOR_MESSAGE)
        return
      }
      if (result.status === 'conflict') {
        remember(result.conflict.current)
        setPending({ conflict: result.conflict, changes })
        return
      }
      remember(result.connector)
      dropDrafts(changes)
      setStatusMsg(result.merged ? '已保存，另一台设备的其他修改已保留' : '已保存并生效于下次真实请求')
      void syncActiveHub()
    } catch (err) {
      setError(
        err instanceof HubClientError
          ? err.friendlyMessage
          : err instanceof Error
            ? err.message
            : String(err)
      )
    } finally {
      setBusy(false)
    }
  }

  const resolveConflict = (keepMine: boolean) => {
    if (!pending) return
    setPending(null)
    if (keepMine) {
      void save(pending.changes, pending.conflict.current)
    } else {
      dropDrafts(pending.changes)
      setStatusMsg('已采用云端的配置')
    }
  }

  const handleRefreshModels = async () => {
    if (!auth || !connector || refreshingModels) return
    setRefreshingModels(true)
    setError('')
    setStatusMsg('')
    try {
      const res = await fetchHubProviderModels(auth, {
        providerId,
        connectorId: connector.connectorId
      })
      setModels([...res.models])
      setStatusMsg(
        res.notice ?? `已实时拉取 ${res.models.length} 个可用模型`
      )
      await loadConnectors()
    } catch (err) {
      setError(
        err instanceof HubClientError
          ? err.friendlyMessage
          : err instanceof Error
            ? err.message
            : String(err)
      )
    } finally {
      setRefreshingModels(false)
    }
  }

  const defaultModel =
    providerId === 'gemini' ? GEMINI_MODEL : providerId === 'qwen' ? QWEN_MODEL : DOUBAO_MODEL
  const currentModel = connector?.config?.model || defaultModel
  const modelOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; description: string }>()
    for (const m of models) {
      map.set(m.id, {
        value: m.id,
        label: isGemini && m.thinking ? `${m.label} · Thinking` : m.label,
        description: m.id
      })
    }
    if (currentModel && !map.has(currentModel)) {
      map.set(currentModel, {
        value: currentModel,
        label: currentModel,
        description: currentModel
      })
    }
    return [...map.values()]
  }, [models, currentModel, isGemini])

  if (!auth) {
    return (
      <p className="text-xs text-ink-muted">连接中央服务器后可配置模型与系统提示词。</p>
    )
  }

  if (!connector) {
    return (
      <div
        data-testid={`hub-${providerId}-unconfigured-${botId ?? 'default'}`}
        className="space-y-2 rounded-xl border border-dashed border-line bg-canvas/70 p-2.5 text-xs"
      >
        <p className="text-ink-secondary">
          当前服务器尚未为此 Bot 配置生效的 {providerId.toUpperCase()} API 连接器。
        </p>
        <Button size="sm" variant="primary" onClick={() => setAddBotOpen(true, providerId)}>
          <Settings2 className="size-3" aria-hidden />
          配置 API Key 与模型
        </Button>
      </div>
    )
  }

  const instruction = draftOf('systemInstruction')?.value ?? connector.config?.systemInstruction ?? ''
  const manualModel = draftOf('model')?.value ?? connector.config?.model ?? ''
  const temperatureInput = draftOf('temperature')?.value ?? String(connector.config?.temperature ?? '')
  const saveDraft = (field: DraftField, value: string | number) => {
    const draft = draftOf(field)
    if (draft) void save({ [field]: value }, draft.opened)
  }
  const saveTemperature = () => {
    const parsed = Number(temperatureInput)
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2) saveDraft('temperature', parsed)
  }
  const openConflict = pending?.conflict.current.connectorId === connector.connectorId ? pending : null
  const currentThinkingLevel = connector.config?.thinkingLevel ?? 'default'

  return (
    <div className="min-w-0 space-y-2">
    {openConflict && (
      <ConnectorConflictNotice
        conflict={openConflict.conflict}
        changes={openConflict.changes}
        busy={busy}
        onKeepMine={() => resolveConflict(true)}
        onUseCloud={() => resolveConflict(false)}
      />
    )}
    <fieldset
      disabled={busy || openConflict !== null}
      data-testid={`hub-gemini-inspector-${connector.connectorId}`}
      className={compact ? 'min-w-0 space-y-2 overflow-hidden rounded-xl border border-line bg-canvas/60 p-2.5 text-xs' : 'min-w-0 space-y-2.5 overflow-hidden text-xs'}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
        <div className="min-w-0 flex-1 overflow-hidden">
          <p className="truncate font-semibold text-ink">
            {botName || connector.alias || providerId}
          </p>
          <p className="truncate font-mono text-[10.5px] text-ink-muted">
            {isGemini ? connector.config?.baseUrl || GEMINI_BASE_URL : providerId}
            {connector.keyFingerprint ? ` · 指纹 ${connector.keyFingerprint}` : ''}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={refreshingModels || busy}
          data-testid={`inspector-refresh-gemini-models-${connector.connectorId}`}
          onClick={() => void handleRefreshModels()}
        >
          <RefreshCw className={`size-3 ${refreshingModels ? 'animate-spin' : ''}`} aria-hidden />
          {refreshingModels ? '拉取中…' : providerId === 'doubao' ? '验证 Key' : '刷新模型列表'}
        </Button>
      </div>

      <Select
        aria-label={t('Model')}
        value={currentModel}
        onValueChange={(nextModel) => void save({ model: nextModel })}
        options={modelOptions}
      />

      {!isGemini && (
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={manualModel}
            onChange={(e) => edit('model', e.target.value)}
            placeholder="或手填模型 / 接入点 ID"
            className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 font-mono text-[11px] text-ink"
          />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy || !manualModel.trim() || manualModel.trim() === currentModel}
            onClick={() => saveDraft('model', manualModel.trim())}
          >
            应用
          </Button>
        </div>
      )}

      {isGemini && (
        <>
          <label className="flex items-center gap-2 text-ink">
            <input
              type="checkbox"
              checked={connector.config?.enableSearchGrounding === true}
              onChange={(e) => void save({ enableSearchGrounding: e.target.checked })}
              data-testid={`inspector-gemini-search-${connector.connectorId}`}
            />
            {t('Ground answers with Google Search')}
          </label>

          <label className="flex items-center gap-2 text-ink">
            <input
              type="checkbox"
              checked={connector.config?.showThinking === true}
              onChange={(e) => void save({ showThinking: e.target.checked })}
              data-testid={`inspector-gemini-thinking-${connector.connectorId}`}
            />
            {t('Show thought summaries')}
          </label>

          <label className="flex items-center justify-between gap-2 text-ink">
            <span>思考强度</span>
            <select
              value={currentThinkingLevel}
              onChange={(e) => {
                const v = e.target.value as 'default' | 'low' | 'medium' | 'high'
                void save({ thinkingLevel: v === 'default' ? null : v })
              }}
              data-testid={`inspector-gemini-thinking-level-${connector.connectorId}`}
              className="h-7 rounded-lg border border-line bg-surface px-2 text-[11px] text-ink outline-none focus:border-accent-500"
            >
              <option value="default">模型默认</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </label>
        </>
      )}

      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2 text-ink-secondary">
          <span>温度 (Temperature)</span>
          <span className="font-mono text-[10.5px] text-ink-muted">
            {temperatureInput !== '' ? temperatureInput : '模型默认'}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <input
            type="range"
            min={0}
            max={2}
            step={0.1}
            aria-label="Temperature"
            data-testid={`inspector-provider-temperature-${connector.connectorId}`}
            value={temperatureInput !== '' ? Number(temperatureInput) : 1}
            onChange={(e) => edit('temperature', e.target.value)}
            onMouseUp={saveTemperature}
            onTouchEnd={saveTemperature}
            onKeyUp={saveTemperature}
            className="h-1.5 min-w-0 flex-1 accent-accent-600"
          />
          {temperatureInput !== '' && (
            <button
              type="button"
              onClick={() => void save({ temperature: null }, draftOf('temperature')?.opened)}
              className="shrink-0 rounded border border-line bg-surface px-1.5 py-0.5 text-[10.5px] text-ink-muted hover:bg-hover hover:text-ink"
            >
              默认
            </button>
          )}
        </div>
      </div>

      <label className="block">
        <span className="text-ink-secondary">{t('System instruction')}</span>
        <textarea
          rows={compact ? 2 : 3}
          className={geminiField}
          value={instruction}
          data-testid={`inspector-gemini-system-prompt-${connector.connectorId}`}
          placeholder="为该 Bot 单独设定系统提示词…"
          onChange={(e) => edit('systemInstruction', e.target.value)}
        />
      </label>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={busy || !draftOf('systemInstruction')}
          data-testid={`inspector-gemini-save-prompt-${connector.connectorId}`}
          onClick={() => saveDraft('systemInstruction', instruction)}
        >
          {t('Save')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setAddBotOpen(true, providerId)}
        >
          管理密钥 / 配置
        </Button>
      </div>

      {statusMsg && (
        <p role="status" className="text-[11px] text-ink-secondary">
          {statusMsg}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[11px] text-status-error">
          {desktopNotice(error)}
        </p>
      )}
    </fieldset>
    </div>
  )
}

export function GeminiInfoSections({ bot }: { bot: Bot }) {
  useDesktopLocale()
  const t = useT()
  const api = getBridge()?.gemini
  const accountId = bot.activeAccountId
  const status = useBotStore((s) => s.accounts[accountId]?.status)
  const typing = useBotStore((s) => s.typing[bot.id])
  const [config, setConfig] = useState<GeminiConfig | null>(null)
  const [sessions, setSessions] = useState<GeminiSession[]>([])
  const [instruction, setInstruction] = useState('')
  const [editingTitle, setEditingTitle] = useState<{ id: string; title: string } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, refresh] = useState(0)

  useEffect(() => {
    if (!api) return
    let active = true
    api.config(accountId).then((value) => {
      if (active) { setConfig(value); setInstruction(value?.systemInstruction ?? '') }
    }).catch((e) => { if (active) setError(String(e)) })
    return () => { active = false }
  }, [api, accountId])

  useEffect(() => {
    if (!api) return
    let active = true
    api.listSessions(accountId).then((items) => { if (active) setSessions(items) })
      .catch((e) => { if (active) setError(String(e)) })
    return () => { active = false }
  }, [api, accountId, bot.activeSessionId, typing, status, revision])

  // Web mode (or Hub-synced Gemini bot without desktop IPC): use Hub Cloud Connector backend
  if (!api) {
    return (
      <Section title="Google Gemini">
        <HubGeminiConfigSection botId={bot.id} accountId={accountId} botName={bot.name} />
      </Section>
    )
  }

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await action(); refresh((v) => v + 1) }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  const save = (patch: GeminiDraft) => void run(async () => { if (api) setConfig(await api.configure(accountId, patch)) })
  const refreshModelsDesktop = () =>
    void run(async () => {
      if (!api || !config) return
      const latest = await api.verifyAndListModels(accountId, { baseUrl: config.baseUrl })
      setConfig({ ...config, models: latest })
    })
  const usage = sessions.find((s) => s.id === bot.activeSessionId)?.usage
  return <>
    <Section title="Google Gemini">
      {config && <fieldset disabled={busy} className="space-y-2 text-xs">
        <div className="flex items-center justify-end">
          <Button size="sm" variant="secondary" disabled={busy} onClick={refreshModelsDesktop}>
            <RefreshCw className="size-3" aria-hidden />
            刷新模型列表
          </Button>
        </div>
        <Select aria-label={t('Model')} value={config.model} onValueChange={(model) => save({ model })}
          options={config.models.map((m) => ({ value: m.id, label: m.label, description: m.id }))} />
        <label className="flex items-center gap-2"><input type="checkbox" checked={config.enableSearchGrounding}
          onChange={(e) => save({ enableSearchGrounding: e.target.checked })} />{t('Ground answers with Google Search')}</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={config.showThinking}
          onChange={(e) => save({ showThinking: e.target.checked })} />{t('Show thought summaries')}</label>
        <label className="block">{t('System instruction')}
          <textarea className={geminiField} value={instruction} onChange={(e) => setInstruction(e.target.value)} />
        </label>
        <Button size="sm" disabled={busy || instruction === config.systemInstruction}
          onClick={() => save({ systemInstruction: instruction })}>{t('Save')}</Button>
      </fieldset>}
      {usage && <p className="mt-2 text-xs text-ink-secondary">
        {t('Latest turn tokens')} · {t('Input')} {usage.promptTokenCount ?? '—'} · {t('Output')} {usage.candidatesTokenCount ?? '—'}
        {' · '}{t('Thinking')} {usage.thoughtsTokenCount ?? '—'} · {t('Total')} {usage.totalTokenCount ?? '—'}
      </p>}
      {error && <p role="alert" className="text-xs text-status-error">{desktopNotice(error)}</p>}
    </Section>
    <Section title={t('Conversations')} count={sessions.length}>
      <ul className="space-y-1 text-xs">
        {sessions.map((session) => <li key={session.id} className="flex items-center gap-1">
          {editingTitle?.id === session.id ? <form className="flex min-w-0 flex-1 gap-1" onSubmit={(event) => {
            event.preventDefault()
            if (!api) return
            void run(async () => {
              await api.renameSession(accountId, session.id, editingTitle.title)
              setEditingTitle(null)
            })
          }}>
            <input autoFocus aria-label={t('Conversation title')} className={geminiField} value={editingTitle.title}
              onChange={(e) => setEditingTitle({ id: session.id, title: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Escape') setEditingTitle(null) }} />
            <Button size="sm" type="submit" disabled={busy || !editingTitle.title.trim()}>{t('Save')}</Button>
          </form> : <>
          <button className="min-w-0 flex-1 truncate rounded px-2 py-1 text-left hover:bg-hover aria-current:font-semibold"
            aria-current={session.id === bot.activeSessionId} disabled={busy || typing} title={session.title}
            onClick={() => void run(() => useBotStore.getState().switchGeminiSession(bot.id, session.id))}>{session.title}</button>
          <Button size="sm" disabled={busy} onClick={() => setEditingTitle({ id: session.id, title: session.title })}>
            {t('Rename')}
          </Button>
          </>}
          <Button size="sm" variant="danger" disabled={busy || typing} onClick={() => {
            if (!api || !window.confirm(t('Delete this conversation?'))) return
            void run(() => useBotStore.getState().deleteGeminiSession(bot.id, session.id))
          }}>{t('Delete')}</Button>
        </li>)}
      </ul>
    </Section>
  </>
}
