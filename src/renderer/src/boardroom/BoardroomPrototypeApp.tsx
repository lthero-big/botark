import { useEffect, useMemo, useState } from 'react'
import {
  FileText,
  Layers,
  MessageSquare,
  Monitor,
  Moon,
  Smartphone,
  Sun,
  Users
} from 'lucide-react'
import { cn } from '@/lib/cn'
import {
  addBranchReply,
  addHubProfile,
  confirmHubSwitch,
  deleteHubProfile,
  filterConversations,
  launchDelegationFromContact,
  openOrStartDmWithBot,
  recallMessage,
  requestHubSwitch,
  resolveMulticaBlocker,
  saveDecisionBriefDraft,
  selectConversation,
  sendBranchConclusionToMain,
  sendMessage,
  setMobileScreen,
  setMobileTab,
  setTopic,
  startEditMessage,
  startReply,
  submitDecisionBriefToMultica,
  testHubConnection,
  toggleBotDelegationAuth,
  toggleBranchCollapse,
  toggleDesktopNodeSimulation,
  togglePinMessage,
  toggleReaction,
  triggerDesktopHandoff,
  updateAppUpdateAction,
  updateDelegationAction,
  updateSecuritySettings,
  visibleMessagesForConversation
} from './boardroomStore'
import { BotDirectorySheet } from './components/BotDirectorySheet'
import { ContinuityBar, ContinuitySheet, type SheetTab } from './components/ContinuityBar'
import { DecisionBriefSheet } from './components/DecisionBriefSheet'
import { DelegationCard } from './components/DelegationCard'
import { MulticaProgressCard } from './components/MulticaProgressCard'
import { TelegramChatView } from './components/TelegramChatView'
import { ThreadBranchDrawer } from './components/ThreadBranchDrawer'
import { UnifiedSessionList } from './components/UnifiedSessionList'
import { createInitialBoardroomState } from './mockData'
import type { BoardroomState, MobileNavTab } from './types'

export interface BoardroomPrototypeAppProps {
  initialState?: BoardroomState
  initialTheme?: 'light' | 'dark'
  /** Allow desktop reviewers to preview the exact 390x844 mobile viewport in-page. */
  initialPreviewMode?: 'responsive' | 'mobile-frame'
}

export function BoardroomPrototypeApp(props: BoardroomPrototypeAppProps) {
  const {
    initialState,
    initialTheme = 'light',
    initialPreviewMode = 'responsive'
  } = props
  const [state, setState] = useState<BoardroomState>(() => initialState ?? createInitialBoardroomState())
  const [theme, setTheme] = useState<'light' | 'dark'>(initialTheme)
  const [previewMode, setPreviewMode] = useState<'responsive' | 'mobile-frame'>(initialPreviewMode)
  const [desktopRightTab, setDesktopRightTab] = useState<'contacts' | 'progress'>('contacts')
  const [continuitySheetTab, setContinuitySheetTab] = useState<SheetTab>('hubs')

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.dataset.theme = theme
  }, [theme])

  useEffect(() => {
    if (!state.toastMessage) return
    const timer = setTimeout(() => {
      setState((prev) => ({ ...prev, toastMessage: null }))
    }, 3200)
    return () => clearTimeout(timer)
  }, [state.toastMessage])

  useEffect(() => {
    if (!state.highlightedMessageId) return
    if (typeof document !== 'undefined') {
      const el = document.getElementById(`boardroom-msg-${state.highlightedMessageId}`)
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
    const timer = setTimeout(() => {
      setState((prev) => ({ ...prev, highlightedMessageId: null }))
    }, 2000)
    return () => clearTimeout(timer)
  }, [state.highlightedMessageId])

  const filteredConversations = useMemo(
    () => filterConversations(state.conversations, state.inboxFilter, state.inboxQuery),
    [state.conversations, state.inboxFilter, state.inboxQuery]
  )

  const activeConversation =
    state.conversations.find((c) => c.id === state.activeConversationId) ?? state.conversations[0]!
  const allMessagesInActive = state.messagesByConversation[activeConversation.id] ?? []
  const visibleMessages = useMemo(
    () => visibleMessagesForConversation(state, activeConversation.id),
    [state, activeConversation.id]
  )

  // Aggregate pending approvals, delegations & Multica cards for the Progress hub
  const progressFeed = useMemo(() => {
    const delegations: Array<{ convId: string; convTitle: string; msgId: string; msg: (typeof allMessagesInActive)[number] }> = []
    const multicaCards: Array<{ convId: string; convTitle: string; msgId: string; msg: (typeof allMessagesInActive)[number] }> = []
    for (const conv of state.conversations) {
      for (const msg of state.messagesByConversation[conv.id] ?? []) {
        if (msg.delegation) {
          delegations.push({ convId: conv.id, convTitle: conv.title, msgId: msg.id, msg })
        }
        if (msg.multicaTask) {
          multicaCards.push({ convId: conv.id, convTitle: conv.title, msgId: msg.id, msg })
        }
      }
    }
    return { delegations, multicaCards }
  }, [state.conversations, state.messagesByConversation])

  const pendingAttentionCount = useMemo(() => {
    let count = 0
    for (const item of progressFeed.delegations) {
      if (item.msg.delegation?.status === 'pending-approval') count += 1
    }
    for (const item of progressFeed.multicaCards) {
      if (item.msg.multicaTask?.blocker && !item.msg.multicaTask.blocker.resolved) count += 1
    }
    return count
  }, [progressFeed])

  const totalUnreadChats = useMemo(
    () => state.conversations.reduce((sum, c) => sum + c.unreadCount, 0),
    [state.conversations]
  )

  const handleJumpToMessage = (messageId: string) => {
    setState((prev) => ({
      ...prev,
      activeDecisionBriefId: null,
      conversations: prev.conversations.map((c) =>
        c.id === prev.activeConversationId ? { ...c, activeTopicId: 'topic-all' } : c
      ),
      highlightedMessageId: messageId
    }))
  }

  const handleOpenDeepLink = (url: string, issueKey: string) => {
    setState((prev) => ({
      ...prev,
      toastMessage: `原型演示深链接（未真实跳转）：${issueKey} → ${url}`
    }))
  }

  const renderProgressPanel = () => (
    <section aria-label="决策稿、审批与 Multica 进展" className="flex h-full min-h-0 flex-col bg-canvas">
      <div className="shrink-0 border-b border-line bg-canvas px-3 pt-3 pb-2.5">
        <h2 className="text-[15px] font-semibold text-ink">决策 · 审批 · Multica 进展</h2>
        <p className="mt-0.5 text-[11.5px] text-ink-muted">
          汇总高价值待审批委派、版本化决策稿与权威任务进展，不刷屏细碎日志
        </p>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {/* Decision brief entry */}
        {Object.values(state.decisionBriefs).map((brief) => {
          const ver =
            brief.versions.find((v) => v.version === brief.activeVersion) ??
            brief.versions[brief.versions.length - 1]!
          return (
            <div
              key={brief.id}
              className="rounded-xl border border-line bg-main p-3 shadow-soft"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-ink">
                  <FileText className="size-3.5 text-accent-600" aria-hidden />
                  决策稿 v{ver.version}
                </span>
                <span className="rounded-full bg-accent-50 px-2 py-0.5 text-[10.5px] font-medium text-accent-700">
                  {brief.submittedTaskId ? `已关联 ${brief.submittedTaskId}` : '待人类审批'}
                </span>
              </div>
              <p className="mt-1 text-[12.5px] font-medium text-ink">{ver.title}</p>
              <p className="mt-0.5 text-[11.5px] text-ink-muted">
                保留 {ver.preservedDissents.length} 条异议 · {ver.citations.length} 处原消息溯源
              </p>
              <button
                type="button"
                onClick={() => setState((prev) => ({ ...prev, activeDecisionBriefId: brief.id }))}
                className="press mt-2.5 inline-flex min-h-[34px] items-center rounded-lg bg-ink px-3 text-[12px] font-medium text-main"
              >
                打开审阅与编辑
              </button>
            </div>
          )
        })}

        {/* Pending & active delegations */}
        {progressFeed.delegations.map((item) => (
          <div key={item.msgId} className="rounded-xl border border-line bg-main p-2.5">
            <div className="flex items-center justify-between gap-2 px-0.5 text-[11px] text-ink-muted">
              <span>所属会话：{item.convTitle}</span>
              <button
                type="button"
                onClick={() => setState((prev) => selectConversation(prev, item.convId))}
                className="font-medium text-accent-600 hover:underline"
              >
                进入原对话
              </button>
            </div>
            <DelegationCard
              delegation={item.msg.delegation!}
              onAction={(act) =>
                setState((prev) => updateDelegationAction(prev, item.convId, item.msgId, act))
              }
            />
          </div>
        ))}

        {/* Authoritative Multica Progress Cards */}
        {progressFeed.multicaCards.map((item) => (
          <div key={item.msgId} className="rounded-xl border border-line bg-main p-2.5">
            <div className="flex items-center justify-between gap-2 px-0.5 text-[11px] text-ink-muted">
              <span>回传会话：{item.convTitle}</span>
              <button
                type="button"
                onClick={() => setState((prev) => selectConversation(prev, item.convId))}
                className="font-medium text-accent-600 hover:underline"
              >
                查看上下文
              </button>
            </div>
            <MulticaProgressCard
              task={item.msg.multicaTask!}
              onResolveBlocker={() =>
                setState((prev) => resolveMulticaBlocker(prev, item.convId, item.msgId))
              }
              onOpenDeepLink={handleOpenDeepLink}
            />
          </div>
        ))}
      </div>
    </section>
  )

  const isForcedMobileFrame = previewMode === 'mobile-frame'
  const showMobileBottomNav =
    state.mobileTab !== 'chats' || state.mobileScreen === 'list'

  const renderMobileBottomBar = () => (
    <nav
      aria-label="移动端主导航"
      className="flex shrink-0 items-center justify-around border-t border-line bg-main px-2 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))]"
    >
      {(
        [
          { id: 'chats', label: '消息', icon: MessageSquare, badge: totalUnreadChats },
          { id: 'contacts', label: '通讯录', icon: Users, badge: 0 },
          { id: 'progress', label: '进展', icon: Layers, badge: pendingAttentionCount }
        ] as Array<{ id: MobileNavTab; label: string; icon: typeof MessageSquare; badge: number }>
      ).map((item) => {
        const Icon = item.icon
        const active = state.mobileTab === item.id
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => setState((prev) => setMobileTab(prev, item.id))}
            aria-current={active ? 'page' : undefined}
            data-testid={`mobile-tab-${item.id}`}
            className={cn(
              'press relative flex min-h-[44px] min-w-[72px] flex-col items-center justify-center gap-0.5 rounded-xl px-3 text-[11px] font-medium',
              active ? 'text-accent-600' : 'text-ink-muted hover:text-ink'
            )}
          >
            <span className="relative">
              <Icon className="size-5" aria-hidden />
              {item.badge > 0 && (
                <span className="absolute -top-1.5 -right-2.5 grid min-w-[16px] place-items-center rounded-full bg-accent-500 px-1 text-[9.5px] font-semibold tabular-nums text-white">
                  {item.badge}
                </span>
              )}
            </span>
            <span>{item.label}</span>
          </button>
        )
      })}
    </nav>
  )

  const chatViewElement = (
    <TelegramChatView
      conversation={activeConversation}
      messages={visibleMessages}
      allMessagesInConversation={allMessagesInActive}
      continuity={state.continuity}
      inChatSearchOpen={state.inChatSearchOpen}
      inChatQuery={state.inChatQuery}
      replyTarget={state.replyTarget}
      editingMessageId={state.editingMessageId}
      highlightedMessageId={state.highlightedMessageId}
      actionSheetMessageId={state.actionSheetMessageId}
      onBackMobile={() => setState((prev) => setMobileScreen(prev, 'list'))}
      onSelectTopic={(topicId) =>
        setState((prev) => setTopic(prev, activeConversation.id, topicId))
      }
      onToggleSearch={() =>
        setState((prev) => ({
          ...prev,
          inChatSearchOpen: !prev.inChatSearchOpen,
          inChatQuery: prev.inChatSearchOpen ? '' : prev.inChatQuery
        }))
      }
      onSearchQueryChange={(q) => setState((prev) => ({ ...prev, inChatQuery: q }))}
      onJumpToMessage={handleJumpToMessage}
      onOpenActionSheet={(messageId) =>
        setState((prev) => ({ ...prev, actionSheetMessageId: messageId }))
      }
      onStartReply={(quote) => setState((prev) => startReply(prev, quote))}
      onStartEdit={(messageId) => setState((prev) => startEditMessage(prev, messageId))}
      onCancelReplyOrEdit={() =>
        setState((prev) => ({ ...prev, replyTarget: null, editingMessageId: null }))
      }
      onSendMessage={(text) => setState((prev) => sendMessage(prev, text))}
      onRecallMessage={(messageId) =>
        setState((prev) => recallMessage(prev, activeConversation.id, messageId))
      }
      onTogglePinMessage={(messageId) =>
        setState((prev) => togglePinMessage(prev, activeConversation.id, messageId))
      }
      onToggleReaction={(messageId, label) =>
        setState((prev) => toggleReaction(prev, activeConversation.id, messageId, label))
      }
      onOpenBranch={(branchId) =>
        setState((prev) => ({ ...prev, activeBranchId: branchId }))
      }
      onOpenDecisionBrief={(briefId) =>
        setState((prev) => ({ ...prev, activeDecisionBriefId: briefId }))
      }
      onDelegationAction={(messageId, act) =>
        setState((prev) => updateDelegationAction(prev, activeConversation.id, messageId, act))
      }
      onResolveBlocker={(messageId) =>
        setState((prev) => resolveMulticaBlocker(prev, activeConversation.id, messageId))
      }
      onOpenDeepLink={handleOpenDeepLink}
      onOpenBotDirectory={() => {
        setDesktopRightTab('contacts')
        setState((prev) => setMobileTab(prev, 'contacts'))
      }}
      onCopyText={(text) => {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text).catch(() => undefined)
        }
        setState((prev) => ({ ...prev, toastMessage: '已复制消息内容到剪贴板' }))
      }}
    />
  )

  const sessionListElement = (
    <UnifiedSessionList
      conversations={filteredConversations}
      activeConversationId={activeConversation.id}
      filter={state.inboxFilter}
      query={state.inboxQuery}
      onFilterChange={(inboxFilter) => setState((prev) => ({ ...prev, inboxFilter }))}
      onQueryChange={(inboxQuery) => setState((prev) => ({ ...prev, inboxQuery }))}
      onSelectConversation={(id) => setState((prev) => selectConversation(prev, id))}
    />
  )

  const contactsElement = (
    <BotDirectorySheet
      bots={state.bots}
      activeConversationTitle={activeConversation.title}
      onToggleAuth={(botId) => setState((prev) => toggleBotDelegationAuth(prev, botId))}
      onStartDm={(botId) => setState((prev) => openOrStartDmWithBot(prev, botId))}
      onDelegate={(botId, prompt) =>
        setState((prev) => launchDelegationFromContact(prev, botId, prompt))
      }
    />
  )

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-canvas text-ink">
      {/* Mandatory prototype disclaimer & viewport/theme controls */}
      <div
        role="banner"
        data-testid="prototype-disclaimer-banner"
        className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-[#1c1c1c] px-3 py-1.5 text-[11.5px] text-[#f5f5f5] dark:bg-[#1f1f1f]"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 rounded bg-accent-500 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
            RHEA-616 原型
          </span>
          <span className="truncate opacity-90">
            移动端统一聊天与董事会 · 虚拟合成数据（未接入真实模型或网络）
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div className="hidden items-center rounded-full bg-white/10 p-0.5 md:flex">
            <button
              type="button"
              onClick={() => setPreviewMode('responsive')}
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium',
                previewMode === 'responsive' ? 'bg-white text-[#1c1c1c]' : 'text-white/80 hover:text-white'
              )}
            >
              <Monitor className="size-3" aria-hidden />
              桌面三栏
            </button>
            <button
              type="button"
              onClick={() => setPreviewMode('mobile-frame')}
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium',
                previewMode === 'mobile-frame' ? 'bg-white text-[#1c1c1c]' : 'text-white/80 hover:text-white'
              )}
            >
              <Smartphone className="size-3" aria-hidden />
              手机 390px
            </button>
          </div>

          <button
            type="button"
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            aria-label={theme === 'light' ? '切换深色主题' : '切换浅色主题'}
            className="press-icon inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-white/15 px-2 text-[11px] text-white hover:bg-white/25"
          >
            {theme === 'light' ? (
              <>
                <Moon className="size-3" aria-hidden />
                深色
              </>
            ) : (
              <>
                <Sun className="size-3" aria-hidden />
                浅色
              </>
            )}
          </button>
        </div>
      </div>

      {/* Main viewport: real mobile <768px OR forced 390px mobile preview frame vs Desktop 3-pane */}
      <div
        className={cn(
          'flex min-h-0 flex-1 overflow-hidden',
          isForcedMobileFrame && 'items-center justify-center bg-sunken p-4'
        )}
      >
        <div
          className={cn(
            'flex h-full min-h-0 w-full flex-col overflow-hidden bg-main',
            isForcedMobileFrame &&
              'max-h-[844px] max-w-[390px] rounded-[28px] border border-line-strong shadow-dialog'
          )}
        >
          {/* Phone <-> Desktop Continuity Bar */}
          <ContinuityBar
            continuity={state.continuity}
            activeHub={state.hubProfiles.find((h) => h.hubId === state.activeHubId)}
            appUpdate={state.appUpdate}
            activeConversation={activeConversation}
            onOpenSheet={(tab) => {
              if (tab) setContinuitySheetTab(tab)
              setState((prev) => ({ ...prev, handoffSheetOpen: true }))
            }}
            onToggleDesktopNode={() => setState((prev) => toggleDesktopNodeSimulation(prev))}
            onDismissBanner={() =>
              setState((prev) => ({
                ...prev,
                continuity: { ...prev.continuity, activeHandoffBanner: null }
              }))
            }
          />

          {/* Responsive Shell */}
          {isForcedMobileFrame ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="min-h-0 flex-1 overflow-hidden">
                {state.mobileTab === 'chats' &&
                  (state.mobileScreen === 'list' ? sessionListElement : chatViewElement)}
                {state.mobileTab === 'contacts' && contactsElement}
                {state.mobileTab === 'progress' && renderProgressPanel()}
              </div>
              {showMobileBottomNav && renderMobileBottomBar()}
            </div>
          ) : (
            <>
              {/* Real Mobile (< md) */}
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:hidden">
                <div className="min-h-0 flex-1 overflow-hidden">
                  {state.mobileTab === 'chats' &&
                    (state.mobileScreen === 'list' ? sessionListElement : chatViewElement)}
                  {state.mobileTab === 'contacts' && contactsElement}
                  {state.mobileTab === 'progress' && renderProgressPanel()}
                </div>
                {showMobileBottomNav && renderMobileBottomBar()}
              </div>

              {/* Desktop (>= md): Unified 3-pane layout aligned with BotArk AppShell */}
              <div className="hidden min-h-0 flex-1 overflow-hidden md:flex">
                <div className="w-[310px] shrink-0 border-r border-line">{sessionListElement}</div>
                <main className="min-w-0 flex-1">{chatViewElement}</main>
                <aside
                  aria-label="好友通讯录与 Multica 进展栏"
                  className="flex w-[340px] shrink-0 flex-col border-l border-line bg-canvas"
                >
                  <div
                    className="flex shrink-0 gap-1 border-b border-line bg-main p-2"
                    role="tablist"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={desktopRightTab === 'contacts'}
                      onClick={() => setDesktopRightTab('contacts')}
                      className={cn(
                        'press flex min-h-[34px] flex-1 items-center justify-center gap-1.5 rounded-lg text-[12px] font-medium',
                        desktopRightTab === 'contacts'
                          ? 'bg-ink text-main'
                          : 'text-ink-secondary hover:bg-hover hover:text-ink'
                      )}
                    >
                      <Users className="size-3.5" aria-hidden />
                      Bot 好友通讯录
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={desktopRightTab === 'progress'}
                      onClick={() => setDesktopRightTab('progress')}
                      className={cn(
                        'press flex min-h-[34px] flex-1 items-center justify-center gap-1.5 rounded-lg text-[12px] font-medium',
                        desktopRightTab === 'progress'
                          ? 'bg-ink text-main'
                          : 'text-ink-secondary hover:bg-hover hover:text-ink'
                      )}
                    >
                      <Layers className="size-3.5" aria-hidden />
                      决策与进展
                      {pendingAttentionCount > 0 && (
                        <span className="rounded-full bg-accent-500 px-1.5 text-[10px] tabular-nums text-white">
                          {pendingAttentionCount}
                        </span>
                      )}
                    </button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-hidden">
                    {desktopRightTab === 'contacts' ? contactsElement : renderProgressPanel()}
                  </div>
                </aside>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Reddit-style Thread Branch Drawer */}
      <ThreadBranchDrawer
        open={Boolean(state.activeBranchId)}
        branchId={state.activeBranchId}
        nodes={state.activeBranchId ? state.branchesById[state.activeBranchId] ?? [] : []}
        onClose={() => setState((prev) => ({ ...prev, activeBranchId: null }))}
        onToggleCollapse={(nodeId) =>
          setState((prev) =>
            prev.activeBranchId ? toggleBranchCollapse(prev, prev.activeBranchId, nodeId) : prev
          )
        }
        onAddReply={(parentId, stance, text) =>
          setState((prev) =>
            prev.activeBranchId
              ? addBranchReply(prev, prev.activeBranchId, parentId, stance, text)
              : prev
          )
        }
        onSendConclusion={(nodeId) =>
          setState((prev) =>
            prev.activeBranchId
              ? sendBranchConclusionToMain(prev, prev.activeBranchId, nodeId)
              : prev
          )
        }
      />

      {/* Versioned Decision Brief Modal / Bottom Sheet */}
      <DecisionBriefSheet
        open={Boolean(state.activeDecisionBriefId)}
        brief={
          state.activeDecisionBriefId
            ? state.decisionBriefs[state.activeDecisionBriefId] ?? null
            : null
        }
        onClose={() => setState((prev) => ({ ...prev, activeDecisionBriefId: null }))}
        onSelectVersion={(version) =>
          setState((prev) => {
            const id = prev.activeDecisionBriefId
            if (!id || !prev.decisionBriefs[id]) return prev
            return {
              ...prev,
              decisionBriefs: {
                ...prev.decisionBriefs,
                [id]: { ...prev.decisionBriefs[id], activeVersion: version }
              }
            }
          })
        }
        onTogglePrivacyConfirmed={(confirmed) =>
          setState((prev) => {
            const id = prev.activeDecisionBriefId
            if (!id || !prev.decisionBriefs[id]) return prev
            return {
              ...prev,
              decisionBriefs: {
                ...prev.decisionBriefs,
                [id]: { ...prev.decisionBriefs[id], privacyConfirmed: confirmed }
              }
            }
          })
        }
        onSaveDraft={(patch) =>
          setState((prev) =>
            prev.activeDecisionBriefId
              ? saveDecisionBriefDraft(prev, prev.activeDecisionBriefId, patch)
              : prev
          )
        }
        onSubmitToMultica={() =>
          setState((prev) =>
            prev.activeDecisionBriefId
              ? submitDecisionBriefToMultica(prev, prev.activeDecisionBriefId)
              : prev
          )
        }
        onJumpToCitation={handleJumpToMessage}
      />

      {/* Continuity, Multi-Hub, Update/Security, Pairing, Quota & Onboarding Sheet */}
      <ContinuitySheet
        key={continuitySheetTab}
        open={state.handoffSheetOpen}
        initialTab={continuitySheetTab}
        continuity={state.continuity}
        hubProfiles={state.hubProfiles}
        activeHubId={state.activeHubId}
        pendingSwitchHubId={state.pendingSwitchHubId}
        appUpdate={state.appUpdate}
        securitySettings={state.securitySettings}
        activeConversation={activeConversation}
        onClose={() =>
          setState((prev) => ({ ...prev, handoffSheetOpen: false, pendingSwitchHubId: null }))
        }
        onTriggerHandoff={() => setState((prev) => triggerDesktopHandoff(prev))}
        onToggleDesktopNode={() => setState((prev) => toggleDesktopNodeSimulation(prev))}
        onAddHub={(draft) => setState((prev) => addHubProfile(prev, draft))}
        onDeleteHub={(hubId) => setState((prev) => deleteHubProfile(prev, hubId))}
        onTestHub={(hubId) => setState((prev) => testHubConnection(prev, hubId))}
        onRequestHubSwitch={(hubId) => setState((prev) => requestHubSwitch(prev, hubId))}
        onConfirmHubSwitch={(hubId) => setState((prev) => confirmHubSwitch(prev, hubId))}
        onCancelHubSwitch={() => setState((prev) => ({ ...prev, pendingSwitchHubId: null }))}
        onAppUpdateAction={(act) => setState((prev) => updateAppUpdateAction(prev, act))}
        onUpdateSecurity={(patch) => setState((prev) => updateSecuritySettings(prev, patch))}
        onNotify={(toastMessage) => setState((prev) => ({ ...prev, toastMessage }))}
      />

      {/* Accessible live toast */}
      {state.toastMessage && (
        <div
          role="status"
          aria-live="polite"
          data-testid="boardroom-toast"
          className="fixed bottom-16 left-1/2 z-[60] max-w-[90vw] -translate-x-1/2 rounded-full bg-ink px-4 py-2 text-[12px] font-medium text-main shadow-toast md:bottom-6"
        >
          {state.toastMessage}
        </div>
      )}
    </div>
  )
}
