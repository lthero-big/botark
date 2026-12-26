import { beforeEach, describe, expect, it } from 'vitest'
import {
  addBranchReply,
  addHubProfile,
  confirmHubSwitch,
  deleteHubProfile,
  filterConversations,
  launchDelegationFromContact,
  listBotsByFilter,
  openOrStartDmWithBot,
  recallMessage,
  requestHubSwitch,
  resetBoardroomSeqForTests,
  resolveMulticaBlocker,
  saveDecisionBriefDraft,
  selectConversation,
  sendBranchConclusionToMain,
  sendMessage,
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
import { createInitialBoardroomState } from './mockData'

describe('boardroomStore (RHEA-616 mobile-first unified messaging & boardroom)', () => {
  beforeEach(() => {
    resetBoardroomSeqForTests()
  })

  it('filters unified inbox by category and search query while keeping pinned chats first', () => {
    const state = createInitialBoardroomState()
    const all = filterConversations(state.conversations, 'all', '')
    expect(all.length).toBe(5)
    expect(all[0]?.pinned).toBe(true)
    expect(all[1]?.pinned).toBe(true)

    const dms = filterConversations(state.conversations, 'dm', '')
    expect(dms.every((c) => c.kind === 'dm')).toBe(true)
    expect(dms.length).toBe(3)

    const groups = filterConversations(state.conversations, 'group', '')
    expect(groups.every((c) => c.kind !== 'dm')).toBe(true)
    expect(groups.length).toBe(2)

    const delegationConvs = filterConversations(state.conversations, 'delegation', '')
    expect(delegationConvs.map((c) => c.id)).toEqual(['conv-boardroom-hub', 'conv-dm-dot'])

    const matched = filterConversations(state.conversations, 'all', 'Outbox')
    expect(matched.map((c) => c.id)).toEqual(['conv-group-sync'])
  })

  it('supports Telegram-style message lifecycle: quote reply, edit, pin, reaction, and auditable recall', () => {
    let state = createInitialBoardroomState()
    state = selectConversation(state, 'conv-boardroom-hub')
    expect(state.mobileScreen).toBe('chat')

    // Quote reply
    state = startReply(state, {
      messageId: 'msg-b2',
      authorName: 'Muse',
      excerpt: '建议采用单手友好的 3 Tab 底栏'
    })
    state = sendMessage(state, '同意 3 Tab 方案，请补充离线队列入口。')
    const msgs = state.messagesByConversation['conv-boardroom-hub']!
    const created = msgs[msgs.length - 1]!
    expect(created.quote?.messageId).toBe('msg-b2')
    expect(created.delivery).toBe('delivered')

    // Edit in-place with editedAt marker
    state = startEditMessage(state, created.id)
    state = sendMessage(state, '同意 3 Tab 方案，并确认顶部衔接条常驻。')
    const edited = state.messagesByConversation['conv-boardroom-hub']!.find((m) => m.id === created.id)!
    expect(edited.text).toBe('同意 3 Tab 方案，并确认顶部衔接条常驻。')
    expect(edited.editedAt).toBeTruthy()

    // Pin & reaction
    state = togglePinMessage(state, 'conv-boardroom-hub', created.id)
    expect(
      state.messagesByConversation['conv-boardroom-hub']!.find((m) => m.id === created.id)?.pinned
    ).toBe(true)

    state = toggleReaction(state, 'conv-boardroom-hub', created.id, '认同')
    expect(
      state.messagesByConversation['conv-boardroom-hub']!.find((m) => m.id === created.id)?.reactions
    ).toEqual([{ label: '认同', count: 1, reactedByMe: true }])

    // Recall keeps audit metadata and clears pin
    state = recallMessage(state, 'conv-boardroom-hub', created.id)
    const recalled = state.messagesByConversation['conv-boardroom-hub']!.find((m) => m.id === created.id)!
    expect(recalled.recalled).toBe(true)
    expect(recalled.pinned).toBe(false)
    expect(recalled.recalledAuditNote).toContain(created.id)
  })

  it('filters group messages by Forum Topic and supports Reddit-style branch collapse, reply, and conclusion handback', () => {
    let state = createInitialBoardroomState()
    state = setTopic(state, 'conv-boardroom-hub', 'topic-sync-boundary')
    const topicMsgs = visibleMessagesForConversation(state, 'conv-boardroom-hub')
    expect(topicMsgs.every((m) => m.topicId === 'topic-sync-boundary')).toBe(true)
    expect(topicMsgs.length).toBeGreaterThan(0)

    // Collapse subtree
    state = toggleBranchCollapse(state, 'branch-mobile-nav', 'br-1')
    expect(state.branchesById['branch-mobile-nav']![0]?.collapsed).toBe(true)

    // Add reply to branch and verify reply counter updates on parent message
    state = addBranchReply(state, 'branch-mobile-nav', 'br-3', 'evidence', '已用 390px 实机验证可读性。')
    expect(state.branchesById['branch-mobile-nav']!.length).toBe(4)
    const parentMsg = state.messagesByConversation['conv-boardroom-hub']!.find((m) => m.id === 'msg-b2')
    expect(parentMsg?.branchReplyCount).toBe(4)

    // Send branch conclusion back to main thread
    const beforeCount = state.messagesByConversation['conv-boardroom-hub']!.length
    state = sendBranchConclusionToMain(state, 'branch-mobile-nav', 'br-3')
    const afterList = state.messagesByConversation['conv-boardroom-hub']!
    expect(afterList.length).toBe(beforeCount + 1)
    expect(afterList[afterList.length - 1]?.text).toContain('分支收敛')
  })

  it('distinguishes same-name Bot accounts in Directory, enforces delegation auth, and handles approval/cancel/retry/followup', () => {
    let state = createInitialBoardroomState()
    const groks = listBotsByFilter(state.bots, 'Grok', 'all')
    expect(groks.length).toBe(2)
    expect(groks[0]?.accountHandle).not.toBe(groks[1]?.accountHandle)
    expect(groks[1]?.canReceiveDelegation).toBe(false)

    // Blocked bot cannot be delegated until explicitly authorized
    const beforeDmCount = state.messagesByConversation['conv-boardroom-hub']!.length
    state = launchDelegationFromContact(state, 'bot-grok-alt', '核查并发边界')
    expect(state.messagesByConversation['conv-boardroom-hub']!.length).toBe(beforeDmCount)
    expect(state.toastMessage).toContain('未开启委派授权')

    // Enable auth then launch delegation (offline target -> failed + retryable)
    state = toggleBotDelegationAuth(state, 'bot-grok-alt')
    state = launchDelegationFromContact(state, 'bot-grok-alt', '核查并发边界')
    const listAfter = state.messagesByConversation['conv-boardroom-hub']!
    const delegatedMsg = listAfter[listAfter.length - 1]!
    expect(delegatedMsg.delegation?.status).toBe('failed')

    // Idempotent retry recovers failed delegation
    state = updateDelegationAction(state, 'conv-boardroom-hub', delegatedMsg.id, 'retry')
    const retried = state.messagesByConversation['conv-boardroom-hub']!.find((m) => m.id === delegatedMsg.id)!
    expect(retried.delegation?.status).toBe('completed')

    // Approve pending Gemini delegation in Dot DM
    state = updateDelegationAction(state, 'conv-dm-dot', 'msg-d3', 'approve')
    const approved = state.messagesByConversation['conv-dm-dot']!.find((m) => m.id === 'msg-d3')!
    expect(approved.delegation?.status).toBe('completed')
    expect(approved.delegation?.requiresApprovalReason).toBeUndefined()

    // Follow-up turns delegation into quoted reply target
    state = updateDelegationAction(state, 'conv-dm-dot', 'msg-d2', 'followup')
    expect(state.replyTarget?.messageId).toBe('msg-d2')

    // Starting DM with new bot creates isolated DM conversation
    const beforeConvs = state.conversations.length
    state = openOrStartDmWithBot(state, 'bot-gemini-web')
    expect(state.conversations.length).toBe(beforeConvs + 1)
    expect(state.mobileScreen).toBe('chat')
  })

  it('versions Decision Brief, enforces privacy checkbox & idempotent Multica submission, and resolves blockers', () => {
    let state = createInitialBoardroomState()
    const briefId = 'brief-mobile-hub-v2'

    // Edit creates v3 while preserving v1 and v2
    state = saveDecisionBriefDraft(state, briefId, {
      title: 'BotArk 移动端 v3 定稿',
      goal: '补齐手机 Telegram 体验并验证 390px 屏幕',
      scopeText: '统一收件箱\n引用回复\n离线队列',
      acceptanceText: '390px 截图\nVitest 全绿'
    })
    expect(state.decisionBriefs[briefId]?.activeVersion).toBe(3)
    expect(state.decisionBriefs[briefId]?.versions.length).toBe(3)

    // Cannot submit before privacy confirmation
    state = submitDecisionBriefToMultica(state, briefId)
    expect(state.decisionBriefs[briefId]?.submittedTaskId).toBeNull()

    // Confirm privacy then submit once
    state = {
      ...state,
      decisionBriefs: {
        ...state.decisionBriefs,
        [briefId]: { ...state.decisionBriefs[briefId]!, privacyConfirmed: true }
      }
    }
    const beforeMsgs = state.messagesByConversation['conv-boardroom-hub']!.length
    state = submitDecisionBriefToMultica(state, briefId)
    expect(state.decisionBriefs[briefId]?.submittedTaskId).toBe('RHEA-616')
    expect(state.messagesByConversation['conv-boardroom-hub']!.length).toBe(beforeMsgs + 1)

    // Second submit is idempotently blocked (no duplicate task card)
    const countAfterFirst = state.messagesByConversation['conv-boardroom-hub']!.length
    state = submitDecisionBriefToMultica(state, briefId)
    expect(state.messagesByConversation['conv-boardroom-hub']!.length).toBe(countAfterFirst)
    expect(state.toastMessage).toContain('幂等拦截')

    // Resolve blocker on existing Multica card
    state = resolveMulticaBlocker(state, 'conv-boardroom-hub', 'msg-b5')
    const cardMsg = state.messagesByConversation['conv-boardroom-hub']!.find((m) => m.id === 'msg-b5')!
    expect(cardMsg.multicaTask?.blocker?.resolved).toBe(true)
  })

  it('queues local-bridge messages offline when desktop sleeps, flushes on reconnect, and emits desktop handoff anchor', () => {
    let state = createInitialBoardroomState()
    state = selectConversation(state, 'conv-group-sync')

    // Simulate desktop node sleeping
    state = toggleDesktopNodeSimulation(state)
    expect(state.continuity.desktopNodeOnline).toBe(false)

    // Sending to group with local Hermes bot queues offline instead of blocking input
    state = sendMessage(state, '@Hermes 检查本地构建缓存')
    const msgs = state.messagesByConversation['conv-group-sync']!
    const queued = msgs[msgs.length - 1]!
    expect(queued.delivery).toBe('queued-offline')
    expect(state.continuity.offlineQueueCount).toBe(2)

    // Reconnect desktop -> queued messages flush to delivered
    state = toggleDesktopNodeSimulation(state)
    expect(state.continuity.desktopNodeOnline).toBe(true)
    expect(state.continuity.offlineQueueCount).toBe(0)
    expect(
      state.messagesByConversation['conv-group-sync']!.every((m) => m.delivery !== 'queued-offline')
    ).toBe(true)

    // Trigger mobile -> desktop handoff
    state = triggerDesktopHandoff(state)
    expect(state.continuity.activeHandoffBanner).toContain('跨端断线重连排障组')
    expect(state.continuity.activeHandoffBanner).toContain('seq #')
  })

  it('Flow 9: manages multi-Hub profiles, enforces fail-closed TLS/protocol checks, and isolates switch without migrating old outbox', () => {
    let state = createInitialBoardroomState()
    expect(state.activeHubId).toBe('hub-alpha')

    // Add a valid HTTPS Hub profile
    state = addHubProfile(state, {
      displayName: 'Hub-Gamma · 团队域',
      endpointUrl: 'https://hub-gamma.example.invalid',
      connectionMode: 'standalone_hub'
    })
    expect(state.hubProfiles.length).toBe(4)
    const added = state.hubProfiles[state.hubProfiles.length - 1]!
    expect(added.tlsVerified).toBe(true)

    // Test connection on incompatible legacy LAN profile fails closed
    state = testHubConnection(state, 'hub-lan-legacy')
    expect(state.toastMessage).toContain('协议不兼容拦截')

    // Request switch to incompatible LAN Hub is blocked
    state = requestHubSwitch(state, 'hub-lan-legacy')
    expect(state.pendingSwitchHubId).toBeNull()
    expect(state.activeHubId).toBe('hub-alpha')

    // Request switch to verified Hub-Beta opens pre-switch confirmation gate first
    state = requestHubSwitch(state, 'hub-beta')
    expect(state.pendingSwitchHubId).toBe('hub-beta')
    expect(state.activeHubId).toBe('hub-alpha')

    // Confirm switch: activates Hub-Beta without migrating Hub-Alpha's unsynced outbox (1 -> 0)
    state = confirmHubSwitch(state, 'hub-beta')
    expect(state.activeHubId).toBe('hub-beta')
    expect(state.pendingSwitchHubId).toBeNull()
    expect(state.continuity.offlineQueueCount).toBe(0)
    expect(state.toastMessage).toContain('严格隔离未迁移')

    // Deleting active Hub is refused; deleting inactive added Hub succeeds
    state = deleteHubProfile(state, 'hub-beta')
    expect(state.hubProfiles.some((h) => h.hubId === 'hub-beta')).toBe(true)
    state = deleteHubProfile(state, added.hubId)
    expect(state.hubProfiles.some((h) => h.hubId === added.hubId)).toBe(false)
  })

  it('Flow 10: handles auto-update check, download/fail/retry, Android vs iOS honest install guidance, Hub mismatch guard, and security settings', () => {
    let state = createInitialBoardroomState()

    // Simulate download failure -> retry -> ready
    state = updateAppUpdateAction(state, 'fail')
    expect(state.appUpdate.status).toBe('failed')
    expect(state.appUpdate.downloadProgress).toBe(42)

    state = updateAppUpdateAction(state, 'retry')
    expect(state.appUpdate.status).toBe('ready')
    expect(state.appUpdate.downloadProgress).toBe(100)

    // Switch to iOS platform mode -> download gives honest TestFlight/App Store guidance
    state = updateAppUpdateAction(state, 'toggle-platform')
    expect(state.appUpdate.platformMode).toBe('ios')
    state = updateAppUpdateAction(state, 'download')
    expect(state.toastMessage).toContain('TestFlight / App Store')

    // Hub min version mismatch guard
    state = updateAppUpdateAction(state, 'toggle-hub-mismatch')
    expect(state.appUpdate.hubIncompatible).toBe(true)
    expect(state.appUpdate.hubMinRequiredVersion).toBe('0.28.0')

    // Biometric lock & offline cache TTL
    state = updateSecuritySettings(state, { biometricLockEnabled: false, offlineCacheTtlHours: 24 })
    expect(state.securitySettings.biometricLockEnabled).toBe(false)
    expect(state.securitySettings.offlineCacheTtlHours).toBe(24)
  })
})
