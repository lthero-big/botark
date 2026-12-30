import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { HarkBrowserCard } from '../hark/HarkBrowserCard'
import { MuseBrowserCard } from '../muse/MuseBrowserCard'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { AttachmentMeta, PlatformId } from '@adapters/types'
import { createId } from '@shared/id'
import {
  OUTBOX_MAX_ATTACHMENTS,
  OUTBOX_MAX_ATTACHMENT_APPROX_MB,
  checkOutboxAttachmentLimits,
  validateOutboxEnqueueDraft
} from '@shared/outbox'
import type { RichMessagePlatformId } from '@shared/richMessage'
import { ArkDrawerToggleSvg } from '@/components/ui/ArkGlyphs'
import { BotOutboxPanel } from '@/components/outbox/OutboxPanel'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { getPlatformInspector } from '@/components/info/platformInspector'
import { ContextInspectorDrawer } from '@/components/hub/ContextInspectorDrawer'
import { DelegationTraceCard } from '@/components/hub/DelegationTraceCard'
import type { BotContextInspection } from '@/components/hub/types'
import { FriendDelegationBar } from '@/components/hub-client/FriendDelegationBar'
import { toDelegationTraceView } from '@/lib/botFriendNetwork'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import { platformDisplayName } from '@/lib/conversationExport'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
const OnboardingStage = lazy(() =>
  import('@/components/onboarding/OnboardingGuide').then(({ OnboardingStage }) => ({ default: OnboardingStage }))
)
import { getBotAccounts } from '@/lib/selectors'
import { DEFAULT_LOCAL_HUB_ID, useAccountIdentityStore } from '@/store/accountIdentityStore'
import { formatMuseNewSessionError, useBotStore } from '@/store/botStore'
import { useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import { useOutboxStore } from '@/store/outboxStore'
import { useRichActionStore } from '@/store/richActionStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { ChatHeader } from './ChatHeader'
import {
  buildChatAreaRouteMappingSignature,
  resolveChatAreaHubBinding
} from './chatAreaHubBinding'
import { Composer } from './Composer'
import { ContinueInSyncedDm } from './ContinueInSyncedDm'
import { createComposerDraftStore, type ComposerDraftStore } from './composerDraftStore'
import { TranscriptSearchBar } from './TranscriptSearchBar'
import { focusChatMessage, MessageList } from './MessageList'
import { WebSessionPane } from './WebSessionPane'
import { DocumentCanvasPane } from './NativeDocumentDialog'
import { ShareConversationDialog } from './ShareConversationDialog'
import { t } from '@/lib/i18n'
import { ChatApprovals, type ApprovalCapablePlatformId } from './ApprovalCard'

const APPROVAL_PLATFORMS: ReadonlySet<PlatformId> = new Set<ApprovalCapablePlatformId>([
  'meta-muse',
  'grok',
  'hermes',
  'cue',
  'ds-bot',
  'antigravity'
])

function OfflineRichActionsBar({
  bot,
  accountId,
  canSend
}: {
  bot: Bot
  accountId: string
  canSend: boolean
}) {
  useDesktopLocale()
  const hubId = useAccountIdentityStore((s) => s.entries[accountId]?.hubId ?? DEFAULT_LOCAL_HUB_ID)
  const pendingDraftIds = useRichActionStore((s) => s.pendingDraftIds)
  const listOfflineForScope = useRichActionStore((s) => s.listOfflineForScope)
  const flushOfflineForScope = useRichActionStore((s) => s.flushOfflineForScope)
  const [flushing, setFlushing] = useState(false)

  // Depend on pendingDraftIds so the bar stays reactive when drafts are queued/edited/revoked
  const pendingCount = Object.keys(pendingDraftIds).length
  const drafts = pendingCount > 0
    ? listOfflineForScope({
        hubId,
        accountId,
        providerId: bot.platformId as RichMessagePlatformId,
        botId: bot.id
      })
    : []

  if (!drafts.length) return null

  const flushNow = () => {
    if (flushing) return
    setFlushing(true)
    void flushOfflineForScope({
      authorizedHubId: hubId,
      authorizedAccountId: accountId,
      authorizedProviderId: bot.platformId as RichMessagePlatformId,
      authorizedBotId: bot.id,
      networkStatus: 'online'
    }).finally(() => setFlushing(false))
  }

  return (
    <div
      data-chat-offline-rich-bar
      className="mx-auto mb-2 flex w-full max-w-[720px] flex-wrap items-center justify-between gap-2 rounded-xl border border-status-attention/35 bg-status-attention/8 px-3.5 py-2 text-[12px] text-status-attention-ink"
    >
      <span>
        {desktopCopy(
          '当前有 {0} 项离线待发的富交互操作（可在原卡片修改或撤销）',
          '{0} offline interactive action(s) pending (edit or revoke on the card)',
          [drafts.length]
        )}
      </span>
      <Button
        size="sm"
        variant="primary"
        disabled={!canSend || flushing}
        onClick={flushNow}
      >
        {flushing
          ? desktopCopy('同步发送中…', 'Flushing…')
          : desktopCopy('重连并同步发送', 'Flush pending actions')}
      </Button>
    </div>
  )
}

const NO_MESSAGES: ChatMessage[] = []
const NO_ACCOUNTS: BotAccount[] = []
const ChatComposer = memo(Composer)
const ChatWebSession = memo(WebSessionPane)
const MUSE_BROWSER_HINT = /浏览器|云电脑|(?:^|[_\W])(?:browser|computer|open[_ ]url|navigate|screenshot)(?=$|[_\W])/i

const STARTERS = [
  t('What can you help me with?'),
  t('Draft a short status update for the team'),
  t('Brainstorm five names for a side project')
]

const PLATFORM_LOGIN_LABELS: Record<PlatformId, string> = {
  'meta-muse': '使用 Muse 登录',
  grok: '使用 Grok Bot 登录',
  hark: '使用 Hark 登录',
  dot: '使用 ChatGPT Dot 登录',
  gemini: '配置 Gemini API Key 连接',
  qwen: '配置 Qwen API Key 连接',
  doubao: '配置 Doubao API Key 连接',
  'gemini-web': '登录 Gemini 网页版',
  hermes: '配置 Hermes 连接',
  antigravity: '使用 Antigravity 登录',
  cue: '使用 Cue 登录',
  'ds-bot': '配置 DS Bot 连接',
  orca: '配置 Orca 连接',
  today: '使用 Today 登录'
}

function ConversationIntro({
  bot,
  canSend,
  needsPlatformLogin,
  onPick,
  onPlatformLogin,
  onOpenInspector
}: {
  bot: Bot
  canSend: boolean
  needsPlatformLogin: boolean
  onPick: (text: string) => void
  onPlatformLogin?: () => void
  onOpenInspector?: () => void
}) {
  useDesktopLocale()
  return (
    <div className="flex min-h-0 flex-1 animate-veil-in flex-col items-center justify-center gap-5 px-8 pb-6 text-center">
      <div className="flex flex-col items-center gap-3">
        <BotAvatar
          emoji={bot.emoji}
          seed={bot.id}
          avatar={bot.avatar}
          avatarShape={bot.avatarShape}
          avatarColor={bot.avatarColor}
          platformId={bot.platformId}
          followPointer
          size="lg"
        />
        <h2 className="text-[17px] leading-6 font-medium tracking-tight text-ink">{bot.name}</h2>
      </div>
      {needsPlatformLogin && onPlatformLogin ? (
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="primary" size="lg" onClick={onPlatformLogin}>
            {desktopNotice(t(PLATFORM_LOGIN_LABELS[bot.platformId]))}
          </Button>
          {bot.platformId !== 'meta-muse' && onOpenInspector && (
            <Button variant="secondary" size="lg" onClick={onOpenInspector}>
              <ArkDrawerToggleSvg side="right" className="size-4" />
              {t('Import token in right panel')}
            </Button>
          )}
        </div>
      ) : (
        <div className="flex max-w-xl flex-wrap justify-center gap-2">
          {STARTERS.map((starter) => (
            <Button key={starter} size="sm" disabled={!canSend} onClick={() => onPick(starter)} className="h-8 text-[13px] font-normal">
              {starter}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}

export function ChatArea() {
  useDesktopLocale()
  const bot = useBotStore((s) => s.bots.find((b) => b.id === s.selectedBotId))
  const sessionError = useBotStore((s) => s.selectedBotId ? s.hermesSessionErrors[s.selectedBotId] : undefined)
  const chatActionError = useBotStore((s) => s.selectedBotId ? s.chatActionErrors[s.selectedBotId] : undefined)
  const museNewSessionError = useBotStore((s) => s.selectedBotId ? s.museNewSessionErrors[s.selectedBotId] : undefined)
  const accounts = useBotStore(useShallow((s) => bot ? getBotAccounts(bot, s.accounts) : NO_ACCOUNTS))
  const messages = useBotStore((s) => (s.selectedBotId ? s.messages[s.selectedBotId] : undefined) ?? NO_MESSAGES)
  const typing = useBotStore((s) => (s.selectedBotId ? s.typing[s.selectedBotId] === true : false))
  const activity = useBotStore((s) => (bot ? s.activity[bot.activeAccountId] : undefined))
  const sendMessage = useBotStore((s) => s.sendMessage)
  const retryMessage = useBotStore((s) => s.retryMessage)
  const cancelGeneration = useBotStore((s) => s.cancelGeneration)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const openMuseLogin = useBotStore((s) => s.openMuseLogin)
  const openGrokLogin = useBotStore((s) => s.openGrokLogin)
  const openHarkLogin = useBotStore((s) => s.openHarkLogin)
  const openDotLogin = useBotStore((s) => s.openDotLogin)
  const openAntigravityLogin = useBotStore((s) => s.openAntigravityLogin)
  const openCueLogin = useBotStore((s) => s.openCueLogin)
  const webSessionOpen = useBotStore((s) => s.webSessionOpen)
  const hasBots = useBotStore((s) => s.bots.length > 0)
  const infoPanelOpen = useBotStore((s) => s.infoPanelOpen)
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const activeDocument = useBotStore((s) => s.activeDocument)
  const setActiveDocument = useBotStore((s) => s.setActiveDocument)
  const contextInspectorOpen = useUnifiedSurfaceStore((s) => s.contextInspectorOpen)
  const setContextInspectorOpen = useUnifiedSurfaceStore((s) => s.setContextInspectorOpen)
  const hubProfile = useHubConnectionStore((s) => s.getActiveProfile())
  const hubSession = useHubConnectionStore((s) => s.getActiveSession())
  const hubScoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const createHubDelegation = useHubConnectionStore((s) => s.createDelegation)
  const [followUpFriendKey, setFollowUpFriendKey] = useState<string | null>(null)
  const replyQuoteForBot = useBotStore((s) => (s.selectedBotId ? s.replyingTo[s.selectedBotId]?.quote : undefined))
  const hasPendingDsBotSecrets = useDsBotSecretsStore((s) => {
    if (bot?.platformId !== 'ds-bot' || !bot.activeAccountId || (bot.selectedAgentId ?? '').startsWith('room:')) return false
    const view = s.byAccount[bot.activeAccountId]
    return Boolean(
      view?.requests.some(
        (r) => r.status === 'pending' && r.roomId === undefined && (!bot.selectedAgentId || r.agentId === bot.selectedAgentId)
      )
    )
  })

  const activeAccount = accounts.find((account) => account.id === bot?.activeAccountId)
  const botId = bot?.id
  const allBots = useBotStore((s) => s.bots)
  const allAccounts = useBotStore((s) => s.accounts)
  const composerDraftsRef = useRef<ComposerDraftStore | null>(null)
  if (!composerDraftsRef.current) composerDraftsRef.current = createComposerDraftStore()
  const composerDrafts = composerDraftsRef.current

  useEffect(() => {
    composerDrafts.prune({
      botIds: new Set(allBots.map((b) => b.id)),
      accountIds: new Set(Object.keys(allAccounts))
    })
  }, [allBots, allAccounts, composerDrafts])

  const onSend = useCallback(
    (text: string, attachments: AttachmentMeta[] = []) => {
      if (botId) void sendMessage(botId, text, attachments)
    },
    [botId, sendMessage]
  )
  const onQueue = useCallback(
    async (text: string, attachments: AttachmentMeta[] = []): Promise<{ ok: boolean; error?: string }> => {
      const state = useBotStore.getState()
      const current = botId ? state.bots.find((b) => b.id === botId) : undefined
      if (!current || (!text.trim() && attachments.length === 0)) return { ok: false }
      const violation = checkOutboxAttachmentLimits(attachments)
      if (violation === 'count') {
        return {
          ok: false,
          error: t(
            'Queued follow-ups support up to {max} attachments. Remove some attachments or send directly when online.',
            { max: OUTBOX_MAX_ATTACHMENTS }
          )
        }
      }
      if (violation === 'size') {
        return {
          ok: false,
          error: t(
            'Attachments are too large to queue (max {maxMb} MB total). Send directly when online or attach smaller files.',
            { maxMb: OUTBOX_MAX_ATTACHMENT_APPROX_MB }
          )
        }
      }
      const replyTarget = state.replyingTo[current.id]
      if (replyTarget?.selection) return { ok: false, error: '精确引用需要在线发送，请连接后重试' }
      const validated = validateOutboxEnqueueDraft({
        id: createId('out'),
        target: {
          kind: 'bot',
          botId: current.id,
          accountId: current.activeAccountId,
          ...(current.activeSessionId ? { sessionId: current.activeSessionId } : {}),
          ...(current.selectedAgentId ? { agentId: current.selectedAgentId } : {}),
          ...(current.hermesSessionKey ? { hermesSessionKey: current.hermesSessionKey } : {})
        },
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(replyTarget ? { replyToId: replyTarget.entryId, replyQuote: replyTarget.quote } : {})
      })
      if (!validated.ok) {
        return { ok: false, error: t('Could not queue follow-up: {reason}', { reason: validated.error }) }
      }
      try {
        await useOutboxStore
          .getState()
          .enqueue(validated.value, { draftEpoch: state.getConversationEpoch(current.id) })
        useBotStore.getState().setReplyTarget(current.id, null)
        return { ok: true }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return { ok: false, error: t('Could not queue follow-up: {reason}', { reason }) }
      }
    },
    [botId]
  )
  const onRetry = useCallback(
    (messageId: string) => {
      if (botId) void retryMessage(botId, messageId)
    },
    [botId, retryMessage]
  )
  const startNewMuseSession = useBotStore((s) => s.startNewMuseSession)
  const [retryingNewSession, setRetryingNewSession] = useState(false)
  const onRetryNewSession = useCallback(() => {
    if (!botId) return
    setRetryingNewSession(true)
    void startNewMuseSession(botId).finally(() => setRetryingNewSession(false))
  }, [botId, startNewMuseSession])
  const onCancel = useCallback(() => {
    if (botId) void cancelGeneration(botId).catch((error: unknown) => console.error('[bothub] Could not stop generation', error))
  }, [botId, cancelGeneration])
  const onConnect = useCallback((accountId: string) => void connectAccount(accountId), [connectAccount])
  const onMuseLogin = useCallback((accountId: string) => void openMuseLogin(accountId), [openMuseLogin])
  const onGrokLogin = useCallback((accountId: string) => void openGrokLogin(accountId), [openGrokLogin])
  const onHarkLogin = useCallback((accountId: string) => void openHarkLogin(accountId), [openHarkLogin])
  const onDotLogin = useCallback((accountId: string) => void openDotLogin(accountId), [openDotLogin])
  const onAntigravityLogin = useCallback(
    (accountId: string) => void openAntigravityLogin(accountId),
    [openAntigravityLogin]
  )
  const onCueLogin = useCallback(
    (accountId: string) => void openCueLogin(accountId, false),
    [openCueLogin]
  )

  const contextInspection = useMemo<BotContextInspection | null>(() => {
    if (!contextInspectorOpen || !bot) return null
    const recent = messages.slice(-20)
    const includedItems = recent.map((m) => ({
      id: m.id,
      kind: (m.replyQuote ? 'quote' : 'raw_message') as 'quote' | 'raw_message',
      title: m.role === 'user' ? '用户消息' : `${bot.name} 回复`,
      author: m.role === 'user' ? 'You' : bot.name,
      preview: m.text.slice(0, 140),
      chars: m.text.length,
      estimatedTokens: Math.max(1, Math.ceil(m.text.length / 3)),
      sourceMessageIds: [m.id]
    }))
    const totalChars = includedItems.reduce((sum, item) => sum + item.chars, 0)
    const estimatedTokens = includedItems.reduce((sum, item) => sum + item.estimatedTokens, 0)
    return {
      turnId: `turn_${bot.id}_${messages.length}`,
      botId: bot.id,
      botName: bot.name,
      platformId: bot.platformId,
      platformName: platformDisplayName(bot.platformId),
      accountLabel: activeAccount?.displayName ?? activeAccount?.handle ?? bot.activeAccountId,
      compiledAt: Date.now(),
      estimatedTokens,
      tokenBudget: 128_000,
      totalChars,
      duplicateBytes: 0,
      duplicateRate: 0,
      compiledPrompt: recent.map((m) => `[${m.role}] ${m.text}`).join('\n\n'),
      cursor: {
        mode: 'stateful',
        providerSessionId: bot.activeSessionId,
        cursorPosition: messages.length,
        totalMessages: messages.length
      },
      includedItems,
      excludedItems: [],
      sensitivityAlerts: []
    }
  }, [contextInspectorOpen, bot, messages, activeAccount])

  const hubId = hubProfile?.hubId ?? null
  const hubAccountId = hubSession?.accountId ?? null
  const hubDeviceId = hubSession?.deviceId ?? null
  const botPlatformId = bot?.platformId ?? null
  const botActiveAccountId = bot?.activeAccountId ?? null
  const routeMappingSignature = useMemo(
    () =>
      buildChatAreaRouteMappingSignature({
        hubId,
        hubAccountId,
        hubDeviceId,
        botId,
        botPlatformId,
        botActiveAccountId
      }),
    [hubId, hubAccountId, hubDeviceId, botId, botPlatformId, botActiveAccountId]
  )
  const botForRouteRef = useRef(bot)
  botForRouteRef.current = bot
  const activeAccountForRouteRef = useRef(activeAccount)
  activeAccountForRouteRef.current = activeAccount
  const [resolvedBotRoute, setResolvedBotRoute] = useState<{
    readonly signature: string
    readonly routeKey: string | null
  } | null>(null)

  useEffect(() => {
    const currentBot = botForRouteRef.current
    if (!routeMappingSignature || !currentBot || !hubId || !hubAccountId || !hubDeviceId) {
      setResolvedBotRoute(null)
      return
    }
    let cancelled = false
    const currentAccount = activeAccountForRouteRef.current
    const accountMap = currentAccount ? { [currentAccount.id]: currentAccount } : {}
    void buildLocalRouteMapping(hubId, hubAccountId, hubDeviceId, [currentBot], accountMap)
      .then((res) => {
        if (cancelled) return
        setResolvedBotRoute({
          signature: routeMappingSignature,
          routeKey: res.localBotIdToRouteKey.get(currentBot.id) ?? null
        })
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedBotRoute({ signature: routeMappingSignature, routeKey: null })
        }
      })
    return () => {
      cancelled = true
    }
  }, [routeMappingSignature, hubId, hubAccountId, hubDeviceId])

  const mappedBotRouteKey =
    routeMappingSignature && resolvedBotRoute?.signature === routeMappingSignature
      ? resolvedBotRoute.routeKey
      : null

  const {
    sourceConversationId: hubDelegationSourceConvId,
    currentBotRouteKey
  } = useMemo(
    () =>
      resolveChatAreaHubBinding({
        bot,
        hubId,
        hubAccountId,
        hubScoped,
        mappedBotRouteKey
      }),
    [bot, hubId, hubAccountId, hubScoped, mappedBotRouteKey]
  )

  useEffect(() => {
    setFollowUpFriendKey(null)
  }, [botId, hubDelegationSourceConvId])

  const dmDelegations = useMemo(() => {
    if (!hubScoped || !hubSession || !hubDelegationSourceConvId) return []
    const initiator = {
      id: hubSession.ownerId,
      name: hubSession.user?.displayName ?? hubSession.accountId
    }
    return hubScoped.delegations
      .filter((d) => d.sourceConversationId === hubDelegationSourceConvId)
      .slice(0, 3)
      .map((d) => ({
        raw: d,
        trace: toDelegationTraceView(d, initiator)
      }))
  }, [hubScoped, hubSession, hubDelegationSourceConvId])

  if (!bot) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="drag-region h-[52px] shrink-0" />
        {hasBots ? (
          <div className="flex flex-1 animate-veil-in flex-col items-center justify-center gap-4 pb-[52px]">
            <p className="text-[13px] text-ink-muted">{t('Select a bot')}</p>
          </div>
        ) : (
          <Suspense fallback={null}>
            <OnboardingStage />
          </Suspense>
        )}
      </div>
    )
  }

  // Signed-out accounts on all 4 platforms offer direct partition login; errors and approvals surface as themselves.
  const needsPlatformLogin = !!activeAccount && activeAccount.status === 'offline'

  const triggerActiveAccountLogin = () => {
    if (!activeAccount) return
    switch (bot.platformId) {
      case 'meta-muse':
        return onMuseLogin(activeAccount.id)
      case 'grok':
        return onGrokLogin(activeAccount.id)
      case 'hark':
        return onHarkLogin(activeAccount.id)
      case 'dot':
        return onDotLogin(activeAccount.id)
      case 'gemini':
        useBotStore.getState().setSettingsOpen(true, 'gemini-accounts')
        return
      case 'qwen':
        useBotStore.getState().setSettingsOpen(true, 'qwen-accounts')
        return
      case 'doubao':
        useBotStore.getState().setSettingsOpen(true, 'doubao-accounts')
        return
      case 'hermes':
        useBotStore.getState().setSettingsOpen(true, 'hermes-accounts')
        return
      case 'antigravity':
        return onAntigravityLogin(activeAccount.id)
      case 'gemini-web':
        return useBotStore.getState().openGeminiWebLogin(activeAccount.id)
      case 'cue':
        return onCueLogin(activeAccount.id)
      case 'ds-bot':
        useBotStore.getState().setSettingsOpen(true, 'ds-bot-accounts')
        return
      case 'orca':
        useBotStore.getState().setSettingsOpen(true, 'orca-accounts')
        return
      case 'today':
        useBotStore.getState().setSettingsOpen(true, 'today-accounts')
        return
    }
  }

  const canSend =
    activeAccount?.status === 'online' ||
    activeAccount?.status === 'busy' ||
    activeAccount?.status === 'attention'
  const showWebSession =
    webSessionOpen && !!activeAccount && getPlatformInspector(bot.platformId).supportsWebSession
  const conversationKey = JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId, bot.hermesSessionKey, bot.selectedAgentId])
  const draftTarget = composerDrafts.resolveDraftTarget({ bot, messages, typing })
  const latestMuseReply = bot.platformId === 'meta-muse'
    ? messages.findLast((message) => message.role === 'bot' && message.accountId === activeAccount?.id)
    : undefined
  const latestMessage = messages.at(-1)
  const museBrowserHint = Boolean(latestMessage && latestMessage.accountId === activeAccount?.id && (
    latestMessage.richWidgets?.some((widget) => widget.kind === 'session_card' && widget.cardType !== 'vault') ||
    latestMessage.tools?.some((tool) => MUSE_BROWSER_HINT.test(`${tool.name} ${tool.toolType ?? ''}`)) ||
    MUSE_BROWSER_HINT.test(latestMessage.text)
  ))

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ChatHeader key={JSON.stringify([bot.id, bot.activeAccountId])} bot={bot} showTranscriptSearch={!showWebSession} />
        {sessionError && (
          <p role="alert" className="mx-6 my-2 text-[13px] text-status-error">
            {t('Could not start a new conversation. {reason}', { reason: sessionError })}
          </p>
        )}
        {chatActionError && (
          <div role="alert" className="mx-6 my-2 flex items-center justify-between gap-3 text-[13px] text-status-error">
            <p className="min-w-0 flex-1">
              {museNewSessionError
                ? formatMuseNewSessionError(museNewSessionError)
                : desktopNotice(chatActionError)}
            </p>
            {museNewSessionError && bot.platformId === 'meta-muse' && (
              <Button size="sm" variant="secondary" disabled={retryingNewSession} onClick={onRetryNewSession}>
                {t('Retry')}
              </Button>
            )}
          </div>
        )}
        {showWebSession && activeAccount ? (
          <ChatWebSession key={`${bot.id}:${activeAccount.id}`} bot={bot} account={activeAccount} />
        ) : (
          <>
            <TranscriptSearchBar key={conversationKey}
              conversationId={bot.id} messages={messages} focusMessage={focusChatMessage} />
            {bot.platformId === 'hark' && activeAccount && canSend && (
              <HarkBrowserCard key={JSON.stringify([activeAccount.id, bot.activeSessionId])}
                accountId={activeAccount.id} sessionId={bot.activeSessionId} />
            )}
            {bot.platformId === 'meta-muse' && activeAccount && canSend && (
              <MuseBrowserCard accountId={activeAccount.id} sessionId={bot.activeSessionId}
                replyId={latestMuseReply?.id} typing={typing} activeHint={museBrowserHint} />
            )}
            {messages.length === 0 && !typing && !hasPendingDsBotSecrets ? (
              <ConversationIntro
                bot={bot}
                canSend={canSend}
                needsPlatformLogin={needsPlatformLogin}
                onPick={(text) => onSend(text)}
                onPlatformLogin={activeAccount ? triggerActiveAccountLogin : undefined}
                onOpenInspector={() => {
                  if (!infoPanelOpen) toggleInfoPanel()
                }}
              />
            ) : (
              <MessageList bot={bot} messages={messages} accounts={accounts} typing={typing} onRetry={onRetry} />
            )}
            {APPROVAL_PLATFORMS.has(bot.platformId) && activeAccount && (
              <ChatApprovals
                botId={bot.id}
                accountId={activeAccount.id}
                platformId={bot.platformId as ApprovalCapablePlatformId}
                agentId={bot.selectedAgentId}
              />
            )}
            {activeAccount && (
              <OfflineRichActionsBar bot={bot} accountId={activeAccount.id} canSend={canSend} />
            )}
            {dmDelegations.length > 0 && (
              <div className="mx-auto mb-2 w-full max-w-[720px] space-y-2 px-4" data-testid="dm-delegation-traces">
                {dmDelegations.map(({ raw, trace }) => (
                  <DelegationTraceCard
                    key={trace.requestId}
                    trace={trace}
                    defaultExpandedTargetIds={raw.replyText ? [raw.targetRoute.botId] : undefined}
                    onFollowUp={() => setFollowUpFriendKey(raw.targetRouteKey)}
                    onRetry={() => {
                      void createHubDelegation({
                        sourceConversationId: raw.sourceConversationId,
                        targetRoute: raw.targetRoute,
                        instruction: raw.instruction
                      })
                    }}
                  />
                ))}
              </div>
            )}
          </>
        )}
        <div className={showWebSession && activeAccount ? 'hidden' : 'contents'}>
          <BotOutboxPanel botId={bot.id} accountId={bot.activeAccountId} />
          {hubDelegationSourceConvId && (
            <div className="px-4">
              <FriendDelegationBar
                compact
                sourceConversationId={hubDelegationSourceConvId}
                currentBotRouteKey={currentBotRouteKey}
                quotedSnippet={replyQuoteForBot ?? null}
                preselectedTargetKey={followUpFriendKey}
                onClearPreselected={() => setFollowUpFriendKey(null)}
              />
            </div>
          )}
          {bot.platformId === 'grok' && (
            <div className="px-4">
              <ContinueInSyncedDm key={bot.id} botId={bot.id} mappedBotRouteKey={mappedBotRouteKey} />
            </div>
          )}
          <ChatComposer
            key={draftTarget.instanceKey}
            draftKey={draftTarget.draftKey}
            draftStore={composerDrafts}
            bot={bot}
            account={activeAccount}
            typing={typing}
            busy={typing || Boolean(activity?.busy) || activeAccount?.status === 'busy'}
            onSend={onSend}
            onQueue={onQueue}
            onCancel={onCancel}
            onConnect={onConnect}
            onMuseLogin={onMuseLogin}
            onGrokLogin={onGrokLogin}
            onHarkLogin={onHarkLogin}
            onDotLogin={onDotLogin}
            onAntigravityLogin={onAntigravityLogin}
            onCueLogin={onCueLogin}
            hideNotice={needsPlatformLogin && messages.length === 0 && !typing}
          />
        </div>
      </div>
      {activeDocument && !showWebSession && (
        <DocumentCanvasPane
          target={activeDocument}
          onClose={() => setActiveDocument(null)}
          onOpenNestedDoc={(next) => setActiveDocument(next)}
        />
      )}
      <ShareConversationDialog bot={bot} messages={messages} />
      {contextInspectorOpen && (
        <ContextInspectorDrawer
          open={contextInspectorOpen}
          inspection={contextInspection}
          onClose={() => setContextInspectorOpen(false)}
          onJumpToMessage={(msgId) => {
            setContextInspectorOpen(false)
            focusChatMessage(bot.id, msgId)
          }}
        />
      )}
    </div>
  )
}
