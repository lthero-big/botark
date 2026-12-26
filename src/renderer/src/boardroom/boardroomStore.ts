import type {
  BoardroomState,
  BotFriend,
  InboxFilter,
  MessageQuote,
  MobileNavTab,
  ThreadBranchNode,
  UnifiedConversation,
  UnifiedMessage
} from './types'

let seqCounter = 1000
function nextId(prefix: string): string {
  seqCounter += 1
  return `${prefix}-${seqCounter}`
}

export function resetBoardroomSeqForTests(): void {
  seqCounter = 1000
}

export function formatNowClock(): string {
  return '14:32'
}

export function filterConversations(
  conversations: UnifiedConversation[],
  filter: InboxFilter,
  query: string
): UnifiedConversation[] {
  const needle = query.trim().toLowerCase()
  return conversations
    .filter((conv) => {
      if (filter === 'dm' && conv.kind !== 'dm') return false
      if (filter === 'group' && conv.kind === 'dm') return false
      if (filter === 'delegation' && !conv.hasActiveDelegation && !conv.hasMulticaCard) return false
      if (!needle) return true
      return (
        conv.title.toLowerCase().includes(needle) ||
        conv.subtitle.toLowerCase().includes(needle) ||
        conv.lastPreview.toLowerCase().includes(needle)
      )
    })
    .sort((a, b) => Number(b.pinned) - Number(a.pinned))
}

export function visibleMessagesForConversation(
  state: BoardroomState,
  conversationId: string
): UnifiedMessage[] {
  const conv = state.conversations.find((c) => c.id === conversationId)
  const list = state.messagesByConversation[conversationId] ?? []
  const topicFiltered =
    conv && conv.topics.length > 0 && conv.activeTopicId !== 'topic-all'
      ? list.filter((m) => !m.topicId || m.topicId === conv.activeTopicId)
      : list
  const needle = state.inChatQuery.trim().toLowerCase()
  if (!needle) return topicFiltered
  return topicFiltered.filter(
    (m) =>
      m.text.toLowerCase().includes(needle) ||
      m.senderName.toLowerCase().includes(needle) ||
      (m.quote?.excerpt.toLowerCase().includes(needle) ?? false)
  )
}

export function selectConversation(state: BoardroomState, conversationId: string): BoardroomState {
  if (!state.conversations.some((c) => c.id === conversationId)) return state
  return {
    ...state,
    activeConversationId: conversationId,
    mobileTab: 'chats',
    mobileScreen: 'chat',
    replyTarget: null,
    editingMessageId: null,
    actionSheetMessageId: null,
    inChatSearchOpen: false,
    inChatQuery: '',
    conversations: state.conversations.map((c) =>
      c.id === conversationId ? { ...c, unreadCount: 0 } : c
    )
  }
}

export function setMobileScreen(state: BoardroomState, screen: 'list' | 'chat'): BoardroomState {
  return {
    ...state,
    mobileScreen: screen,
    actionSheetMessageId: null
  }
}

export function setMobileTab(state: BoardroomState, tab: MobileNavTab): BoardroomState {
  return {
    ...state,
    mobileTab: tab,
    mobileScreen: tab === 'chats' ? 'list' : state.mobileScreen,
    actionSheetMessageId: null
  }
}

export function setTopic(state: BoardroomState, conversationId: string, topicId: string): BoardroomState {
  return {
    ...state,
    conversations: state.conversations.map((c) => {
      if (c.id !== conversationId) return c
      return {
        ...c,
        activeTopicId: topicId,
        topics: c.topics.map((t) => (t.id === topicId ? { ...t, unreadCount: 0 } : t))
      }
    })
  }
}

export function sendMessage(
  state: BoardroomState,
  rawText: string
): BoardroomState {
  const text = rawText.trim()
  if (!text) return state
  const conv = state.conversations.find((c) => c.id === state.activeConversationId)
  if (!conv) return state

  // Edit existing message in-place with audit marker
  if (state.editingMessageId) {
    const targetId = state.editingMessageId
    const now = formatNowClock()
    const current = state.messagesByConversation[conv.id] ?? []
    const updated = current.map((m) =>
      m.id === targetId && !m.recalled ? { ...m, text, editedAt: now } : m
    )
    return {
      ...state,
      editingMessageId: null,
      messagesByConversation: {
        ...state.messagesByConversation,
        [conv.id]: updated
      },
      toastMessage: '消息已更新并记录编辑时间戳'
    }
  }

  const requiresLocalNode = conv.memberBotIds.some(
    (id) => state.bots.find((b) => b.id === id)?.requiresDesktopBridge
  )
  const queuedOffline = !state.continuity.desktopNodeOnline && requiresLocalNode
  const topicId =
    conv.topics.length > 0 && conv.activeTopicId !== 'topic-all'
      ? conv.activeTopicId
      : conv.topics[1]?.id

  const msg: UnifiedMessage = {
    id: nextId('msg'),
    conversationId: conv.id,
    topicId,
    senderId: 'human-lthero',
    senderName: 'Lthero',
    senderRole: 'human',
    text,
    timestamp: formatNowClock(),
    delivery: queuedOffline ? 'queued-offline' : 'delivered',
    quote: state.replyTarget ?? undefined,
    reactions: []
  }

  const nextSeq = state.continuity.syncedCursorSeq + 1
  const nextQueueCount = queuedOffline
    ? state.continuity.offlineQueueCount + 1
    : state.continuity.offlineQueueCount

  return {
    ...state,
    replyTarget: null,
    messagesByConversation: {
      ...state.messagesByConversation,
      [conv.id]: [...(state.messagesByConversation[conv.id] ?? []), msg]
    },
    conversations: state.conversations.map((c) =>
      c.id === conv.id
        ? {
            ...c,
            lastTimestamp: msg.timestamp,
            lastPreview: queuedOffline ? `[离线待发] ${text}` : text,
            syncCursorSeq: nextSeq
          }
        : c
    ),
    continuity: {
      ...state.continuity,
      syncedCursorSeq: nextSeq,
      offlineQueueCount: nextQueueCount,
      lastSyncedAt: '刚刚'
    },
    toastMessage: queuedOffline
      ? '桌面节点休眠中，已存入离线队列等待自动补发（原型演示）'
      : '消息已发送到原型会话流（未调用真实模型）'
  }
}

export function recallMessage(state: BoardroomState, conversationId: string, messageId: string): BoardroomState {
  const list = state.messagesByConversation[conversationId] ?? []
  const target = list.find((m) => m.id === messageId)
  if (!target || target.recalled) return state

  return {
    ...state,
    actionSheetMessageId: null,
    editingMessageId: state.editingMessageId === messageId ? null : state.editingMessageId,
    messagesByConversation: {
      ...state.messagesByConversation,
      [conversationId]: list.map((m) =>
        m.id === messageId
          ? {
              ...m,
              recalled: true,
              text: '该消息已撤回',
              recalledAuditNote: `已保留审计元信息（原消息 ID: ${m.id}，撤回于 ${formatNowClock()}）`,
              pinned: false
            }
          : m
      )
    },
    toastMessage: '已撤回消息内容并保留审计占位'
  }
}

export function togglePinMessage(state: BoardroomState, conversationId: string, messageId: string): BoardroomState {
  const list = state.messagesByConversation[conversationId] ?? []
  const target = list.find((m) => m.id === messageId)
  if (!target || target.recalled) return state
  const nextPinned = !target.pinned
  return {
    ...state,
    actionSheetMessageId: null,
    messagesByConversation: {
      ...state.messagesByConversation,
      [conversationId]: list.map((m) =>
        m.id === messageId ? { ...m, pinned: nextPinned } : m
      )
    },
    toastMessage: nextPinned ? '已置顶到会话顶部跳转条' : '已取消消息置顶'
  }
}

export function toggleReaction(
  state: BoardroomState,
  conversationId: string,
  messageId: string,
  label: string
): BoardroomState {
  const list = state.messagesByConversation[conversationId] ?? []
  return {
    ...state,
    actionSheetMessageId: null,
    messagesByConversation: {
      ...state.messagesByConversation,
      [conversationId]: list.map((m) => {
        if (m.id !== messageId) return m
        const exists = m.reactions.find((r) => r.label === label)
        if (!exists) {
          return {
            ...m,
            reactions: [...m.reactions, { label, count: 1, reactedByMe: true }]
          }
        }
        const nextReactions = m.reactions
          .map((r) =>
            r.label === label
              ? {
                  ...r,
                  count: r.reactedByMe ? r.count - 1 : r.count + 1,
                  reactedByMe: !r.reactedByMe
                }
              : r
          )
          .filter((r) => r.count > 0)
        return { ...m, reactions: nextReactions }
      })
    }
  }
}

export function startReply(state: BoardroomState, quote: MessageQuote): BoardroomState {
  return {
    ...state,
    replyTarget: quote,
    editingMessageId: null,
    actionSheetMessageId: null
  }
}

export function startEditMessage(state: BoardroomState, messageId: string): BoardroomState {
  return {
    ...state,
    editingMessageId: messageId,
    replyTarget: null,
    actionSheetMessageId: null
  }
}

export function toggleBranchCollapse(state: BoardroomState, branchId: string, nodeId: string): BoardroomState {
  const nodes = state.branchesById[branchId]
  if (!nodes) return state
  return {
    ...state,
    branchesById: {
      ...state.branchesById,
      [branchId]: nodes.map((n) => (n.id === nodeId ? { ...n, collapsed: !n.collapsed } : n))
    }
  }
}

export function addBranchReply(
  state: BoardroomState,
  branchId: string,
  parentId: string | null,
  stance: ThreadBranchNode['stance'],
  rawText: string
): BoardroomState {
  const text = rawText.trim()
  if (!text) return state
  const nodes = state.branchesById[branchId] ?? []
  const topicId = nodes[0]?.topicId ?? 'topic-mobile-ux'
  const newNode: ThreadBranchNode = {
    id: nextId('br'),
    parentId,
    topicId,
    authorId: 'human-lthero',
    authorName: 'Lthero',
    authorPlatform: 'Human',
    stance,
    text,
    timestamp: formatNowClock()
  }
  const nextNodes = [...nodes, newNode]

  // Update branchReplyCount on parent message
  const nextMessagesByConv: Record<string, UnifiedMessage[]> = {}
  for (const [cid, list] of Object.entries(state.messagesByConversation)) {
    nextMessagesByConv[cid] = list.map((m) =>
      m.branchId === branchId ? { ...m, branchReplyCount: nextNodes.length } : m
    )
  }

  return {
    ...state,
    branchesById: {
      ...state.branchesById,
      [branchId]: nextNodes
    },
    messagesByConversation: nextMessagesByConv,
    toastMessage: '已回复到树状分支'
  }
}

export function sendBranchConclusionToMain(
  state: BoardroomState,
  branchId: string,
  nodeId: string
): BoardroomState {
  const nodes = state.branchesById[branchId] ?? []
  const chosen = nodes.find((n) => n.id === nodeId)
  if (!chosen) return state
  const convId = state.activeConversationId
  const list = state.messagesByConversation[convId] ?? []
  const conclusionMsg: UnifiedMessage = {
    id: nextId('msg'),
    conversationId: convId,
    topicId: chosen.topicId,
    senderId: 'system-branch',
    senderName: '分支结论回传',
    senderRole: 'system',
    text: `【分支收敛 · 来自 ${chosen.authorName}】${chosen.text}`,
    timestamp: formatNowClock(),
    reactions: []
  }

  return {
    ...state,
    activeBranchId: null,
    branchesById: {
      ...state.branchesById,
      [branchId]: nodes.map((n) => (n.id === nodeId ? { ...n, sentToMain: true } : n))
    },
    messagesByConversation: {
      ...state.messagesByConversation,
      [convId]: [...list, conclusionMsg]
    },
    toastMessage: '已将分支结论带溯源回传至主话题'
  }
}

export function toggleBotDelegationAuth(state: BoardroomState, botId: string): BoardroomState {
  return {
    ...state,
    bots: state.bots.map((bot) => {
      if (bot.id !== botId) return bot
      const nextAllowed = !bot.canReceiveDelegation
      return {
        ...bot,
        canReceiveDelegation: nextAllowed,
        visibilityScope: nextAllowed ? 'explicit-quote-only' : 'blocked'
      }
    }),
    toastMessage: '已更新 Bot 好友委派授权范围'
  }
}

export function openOrStartDmWithBot(state: BoardroomState, botId: string): BoardroomState {
  const bot = state.bots.find((b) => b.id === botId)
  if (!bot) return state
  const existing = state.conversations.find((c) => c.kind === 'dm' && c.primaryBotId === botId)
  if (existing) {
    return selectConversation(state, existing.id)
  }
  const convId = nextId('conv-dm')
  const newConv: UnifiedConversation = {
    id: convId,
    kind: 'dm',
    title: `${bot.name} · ${bot.accountHandle}`,
    subtitle: `${bot.modelLabel} · 独立私聊隔离`,
    avatarText: bot.avatarText,
    accentHex: bot.accentHex,
    pinned: false,
    unreadCount: 0,
    lastTimestamp: formatNowClock(),
    lastPreview: '已开启独立私聊会话（原型虚拟数据）',
    primaryBotId: bot.id,
    memberBotIds: [bot.id],
    topics: [],
    activeTopicId: 'topic-all',
    syncCursorSeq: state.continuity.syncedCursorSeq + 1,
    desktopHandoffAvailable: true
  }
  return {
    ...state,
    conversations: [newConv, ...state.conversations],
    messagesByConversation: {
      ...state.messagesByConversation,
      [convId]: [
        {
          id: nextId('msg'),
          conversationId: convId,
          senderId: 'system-init',
          senderName: '会话隔离提示',
          senderRole: 'system',
          text: `已建立与 ${bot.name}（${bot.accountHandle}）的独立私聊；默认不读取其他房间历史。`,
          timestamp: formatNowClock(),
          reactions: []
        }
      ]
    },
    activeConversationId: convId,
    mobileTab: 'chats',
    mobileScreen: 'chat',
    toastMessage: `已切换到 ${bot.name}（${bot.accountHandle}）私聊`
  }
}

export function launchDelegationFromContact(
  state: BoardroomState,
  targetBotId: string,
  prompt: string
): BoardroomState {
  const target = state.bots.find((b) => b.id === targetBotId)
  if (!target) return state
  if (!target.canReceiveDelegation) {
    return {
      ...state,
      toastMessage: `${target.name}（${target.accountHandle}）未开启委派授权，请先在通讯录授权`
    }
  }
  const convId = state.activeConversationId
  const conv = state.conversations.find((c) => c.id === convId)
  if (!conv) return state
  const originBot =
    state.bots.find((b) => b.id === conv.primaryBotId) ?? state.bots[0]!
  const reqId = `req_${nextId('del')}`

  const msg: UnifiedMessage = {
    id: nextId('msg'),
    conversationId: convId,
    topicId: conv.topics.length > 0 && conv.activeTopicId !== 'topic-all' ? conv.activeTopicId : undefined,
    senderId: originBot.id,
    senderName: originBot.name,
    senderRole: 'bot',
    senderPlatform: originBot.platform,
    senderAccountHandle: originBot.accountHandle,
    text: `已向 ${target.name}（${target.accountHandle}）发起独立委派咨询，来源将严格归属目标 Bot：`,
    timestamp: formatNowClock(),
    reactions: [],
    delegation: {
      requestId: reqId,
      originBotId: originBot.id,
      originBotName: originBot.name,
      prompt: prompt.trim() || `请从 ${target.capabilities.join('/')} 角度复核当前议题，仅基于本问题回答。`,
      sharedContextNote: '最小授权传递：仅发送当前咨询指令，未转发其他私聊记录',
      mode: 'async',
      status: target.status === 'offline' ? 'failed' : 'completed',
      depth: 1,
      maxDepth: 2,
      createdAt: formatNowClock(),
      targets: [
        {
          botId: target.id,
          botName: target.name,
          platform: target.platform,
          accountHandle: target.accountHandle,
          status: target.status === 'offline' ? 'failed' : 'completed',
          latencyMs: target.status === 'offline' ? undefined : 940,
          summary:
            target.status === 'offline'
              ? '目标 Bot 当前离线，已记录失败并支持一键重试。'
              : `[原型虚拟回复] ${target.name} 已完成独立评估，建议保留最小上下文授权与来源溯源。`,
          rawReply:
            target.status === 'offline'
              ? '目标节点不可达（模拟离线状态），未消耗重复配额。'
              : `[${target.name} ${target.accountHandle} 虚拟原始回复] 已在独立会话中处理请求 ${reqId}，未读取宿主私聊历史。结论：建议按 Telegram 引用模式展示来源并保留追问入口。`,
          errorReason: target.status === 'offline' ? '目标账号离线' : undefined
        }
      ]
    }
  }

  return {
    ...state,
    mobileTab: 'chats',
    mobileScreen: 'chat',
    messagesByConversation: {
      ...state.messagesByConversation,
      [convId]: [...(state.messagesByConversation[convId] ?? []), msg]
    },
    conversations: state.conversations.map((c) =>
      c.id === convId
        ? {
            ...c,
            hasActiveDelegation: true,
            lastTimestamp: msg.timestamp,
            lastPreview: `委派 ${target.name}（${reqId}）`
          }
        : c
    ),
    toastMessage: `已发起向 ${target.name} 的委派（${reqId}，虚拟演示）`
  }
}

export function updateDelegationAction(
  state: BoardroomState,
  conversationId: string,
  messageId: string,
  action: 'approve' | 'cancel' | 'retry' | 'followup'
): BoardroomState {
  const list = state.messagesByConversation[conversationId] ?? []
  const targetMsg = list.find((m) => m.id === messageId && m.delegation)
  if (!targetMsg || !targetMsg.delegation) return state

  if (action === 'followup') {
    return startReply(state, {
      messageId,
      authorName: `${targetMsg.delegation.originBotName} · 委派 ${targetMsg.delegation.requestId}`,
      excerpt: targetMsg.delegation.prompt
    })
  }

  const nextMessages = list.map((m) => {
    if (m.id !== messageId || !m.delegation) return m
    const d = m.delegation
    if (action === 'approve') {
      return {
        ...m,
        delegation: {
          ...d,
          status: 'completed' as const,
          requiresApprovalReason: undefined,
          targets: d.targets.map((t) => ({
            ...t,
            status: 'completed' as const,
            latencyMs: 1260,
            summary: '[原型虚拟核验] 已确认 Outbox 仅存文本与引用 ID，未包含本地 Cookie 或私钥。',
            rawReply: `[${t.botName} ${t.accountHandle} 虚拟原始回复] 已在经批准的最小摘要范围内完成核验：本地凭据与云端 Hub 同步边界清晰，可进入下一阶段。`
          }))
        }
      }
    }
    if (action === 'cancel') {
      return {
        ...m,
        delegation: {
          ...d,
          status: 'cancelled' as const,
          requiresApprovalReason: undefined,
          targets: d.targets.map((t) => ({
            ...t,
            status: 'cancelled' as const,
            summary: '已由用户手动取消，未继续发送或扣费。'
          }))
        }
      }
    }
    // retry
    return {
      ...m,
      delegation: {
        ...d,
        status: 'completed' as const,
        targets: d.targets.map((t) => ({
          ...t,
          status: 'completed' as const,
          latencyMs: 890,
          errorReason: undefined,
          summary: '[原型重试成功] 已通过原幂等 request_id 恢复结果，消息仅发送一次。',
          rawReply: `[${t.botName} ${t.accountHandle} 重试虚拟回复] 幂等键 ${d.requestId} 生效，未重复投递历史上下文。`
        }))
      }
    }
  })

  const toastByAction: Record<'approve' | 'cancel' | 'retry', string> = {
    approve: '已批准委派并收到虚拟核验结果（未真实联网）',
    cancel: '已取消委派请求',
    retry: '已按原 request_id 幂等重试完成（虚拟数据）'
  }

  return {
    ...state,
    messagesByConversation: {
      ...state.messagesByConversation,
      [conversationId]: nextMessages
    },
    toastMessage: toastByAction[action]
  }
}

export function saveDecisionBriefDraft(
  state: BoardroomState,
  briefId: string,
  patch: { title: string; goal: string; scopeText: string; acceptanceText: string }
): BoardroomState {
  const brief = state.decisionBriefs[briefId]
  if (!brief) return state
  const latest = brief.versions[brief.versions.length - 1]
  if (!latest) return state
  const nextVerNum = latest.version + 1
  const nextVer = {
    ...latest,
    version: nextVerNum,
    updatedAt: formatNowClock(),
    updatedBy: 'Lthero（人工修订）',
    title: patch.title.trim() || latest.title,
    goal: patch.goal.trim() || latest.goal,
    scope: patch.scopeText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean),
    acceptanceCriteria: patch.acceptanceText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
  }

  return {
    ...state,
    decisionBriefs: {
      ...state.decisionBriefs,
      [briefId]: {
        ...brief,
        activeVersion: nextVerNum,
        versions: [...brief.versions, nextVer],
        approvedByHuman: false
      }
    },
    toastMessage: `已保存决策稿 v${nextVerNum}（原 v${latest.version} 保留可追溯）`
  }
}

export function submitDecisionBriefToMultica(
  state: BoardroomState,
  briefId: string
): BoardroomState {
  const brief = state.decisionBriefs[briefId]
  if (!brief) return state
  if (!brief.privacyConfirmed) {
    return {
      ...state,
      toastMessage: '请先勾选确认“仅提交决策稿，不附带完整私聊记录”'
    }
  }
  if (brief.submittedTaskId) {
    return {
      ...state,
      toastMessage: `幂等拦截：该决策稿已关联 Multica 任务 ${brief.submittedTaskId}，不会重复建单`
    }
  }

  const activeVer =
    brief.versions.find((v) => v.version === brief.activeVersion) ??
    brief.versions[brief.versions.length - 1]!
  const convId = brief.conversationId
  const list = state.messagesByConversation[convId] ?? []
  const newIssueKey = 'RHEA-616'

  const progressMsg: UnifiedMessage = {
    id: nextId('msg'),
    conversationId: convId,
    topicId: 'topic-mobile-ux',
    senderId: 'system-multica',
    senderName: 'Multica 权威提交确认',
    senderRole: 'system',
    text: `已按决策稿 v${activeVer.version}（幂等键 ${brief.idempotencyKey}）生成模拟任务回执：`,
    timestamp: formatNowClock(),
    reactions: [],
    multicaTask: {
      taskId: '01a2b0df-cadb-7bc7-abee-f1a79921633c',
      issueKey: newIssueKey,
      title: activeVer.title,
      projectName: 'BotArk',
      status: 'in_review',
      authoritativeUpdatedAt: `${formatNowClock()} · 模拟提交（原型演示，未调用真实 MCP）`,
      sourceDecisionVersion: activeVer.version,
      deepLinkUrl: `https://multica.example.invalid/issues/${newIssueKey}`,
      milestones: [
        { id: 'ms-1', label: `接收决策稿 v${activeVer.version} 单一需求源`, done: true },
        { id: 'ms-2', label: '拆分前端/移动端交付与验收标准', done: true },
        { id: 'ms-3', label: '等待人类验收与代码合并', done: false }
      ],
      artifacts: [
        { id: 'ar-1', label: `Brief v${activeVer.version}`, kind: 'doc', meta: '已锁定' },
        { id: 'ar-2', label: '原型演示回执', kind: 'test', meta: '幂等提交' }
      ],
      resultSummary: '已回到原聊天流展示权威状态卡，点击深链接可按需跳转 Multica 查看完整开发细节。'
    }
  }

  return {
    ...state,
    activeDecisionBriefId: null,
    decisionBriefs: {
      ...state.decisionBriefs,
      [briefId]: {
        ...brief,
        approvedByHuman: true,
        submittedTaskId: newIssueKey
      }
    },
    messagesByConversation: {
      ...state.messagesByConversation,
      [convId]: [...list, progressMsg]
    },
    conversations: state.conversations.map((c) =>
      c.id === convId
        ? {
            ...c,
            hasMulticaCard: true,
            lastTimestamp: formatNowClock(),
            lastPreview: `Multica · ${newIssueKey} 已关联决策稿 v${activeVer.version}`
          }
        : c
    ),
    toastMessage: `已模拟提交决策稿 v${activeVer.version} → ${newIssueKey}（原型数据）`
  }
}

export function resolveMulticaBlocker(
  state: BoardroomState,
  conversationId: string,
  messageId: string
): BoardroomState {
  const list = state.messagesByConversation[conversationId] ?? []
  return {
    ...state,
    messagesByConversation: {
      ...state.messagesByConversation,
      [conversationId]: list.map((m) =>
        m.id === messageId && m.multicaTask?.blocker
          ? {
              ...m,
              multicaTask: {
                ...m.multicaTask,
                blocker: { ...m.multicaTask.blocker, resolved: true }
              }
            }
          : m
      )
    },
    toastMessage: '已记录人类决策确认（原型演示状态）'
  }
}

export function toggleDesktopNodeSimulation(state: BoardroomState): BoardroomState {
  const nextOnline = !state.continuity.desktopNodeOnline
  // When desktop comes back online, flush queued-offline messages to delivered
  const nextMessagesByConv: Record<string, UnifiedMessage[]> = {}
  let flushedCount = 0
  for (const [cid, list] of Object.entries(state.messagesByConversation)) {
    nextMessagesByConv[cid] = list.map((m) => {
      if (nextOnline && m.delivery === 'queued-offline') {
        flushedCount += 1
        return { ...m, delivery: 'delivered' as const }
      }
      return m
    })
  }

  return {
    ...state,
    messagesByConversation: nextMessagesByConv,
    bots: state.bots.map((b) =>
      b.requiresDesktopBridge
        ? {
            ...b,
            status: nextOnline ? 'bridged' : 'offline',
            lastSeenLabel: nextOnline ? '经桌面节点桥接' : '桌面节点休眠 · 支持离线排队'
          }
        : b
    ),
    continuity: {
      ...state.continuity,
      desktopNodeOnline: nextOnline,
      offlineQueueCount: nextOnline ? 0 : state.continuity.offlineQueueCount,
      lastSyncedAt: '刚刚'
    },
    toastMessage: nextOnline
      ? `桌面节点已恢复在线，${flushedCount} 条离线队列消息已按序补发`
      : '已切换为“桌面节点休眠”模拟：Hub 云端会话照常可用，本地工具消息自动入队'
  }
}

export function triggerDesktopHandoff(state: BoardroomState): BoardroomState {
  const conv = state.conversations.find((c) => c.id === state.activeConversationId)
  if (!conv) return state
  const topic = conv.topics.find((t) => t.id === conv.activeTopicId)
  const label = `已向「${state.continuity.desktopNodeName}」发送接力锚点：${conv.title}${
    topic ? ` / ${topic.title}` : ''
  } · 游标 seq #${conv.syncCursorSeq}`
  return {
    ...state,
    handoffSheetOpen: false,
    continuity: {
      ...state.continuity,
      activeHandoffBanner: label
    },
    toastMessage: '桌面接力链接已生成（原型演示）'
  }
}

export function listBotsByFilter(
  bots: BotFriend[],
  query: string,
  capability: BotFriend['capabilities'][number] | 'all'
): BotFriend[] {
  const needle = query.trim().toLowerCase()
  return bots.filter((bot) => {
    if (capability !== 'all' && !bot.capabilities.includes(capability)) return false
    if (!needle) return true
    return (
      bot.name.toLowerCase().includes(needle) ||
      bot.accountHandle.toLowerCase().includes(needle) ||
      bot.platform.toLowerCase().includes(needle) ||
      bot.modelLabel.toLowerCase().includes(needle)
    )
  })
}

export function addHubProfile(
  state: BoardroomState,
  draft: {
    displayName: string
    endpointUrl: string
    connectionMode: 'standalone_hub' | 'overlay' | 'lan_pair'
  }
): BoardroomState {
  const url = draft.endpointUrl.trim()
  const name = draft.displayName.trim()
  if (!url || !name) {
    return { ...state, toastMessage: '请填写 Hub 名称与完整地址' }
  }
  const tlsVerified = url.startsWith('https://') || url.startsWith('wss://')
  const hubId = nextId('hub')
  const newProfile = {
    hubId,
    displayName: name,
    endpointUrl: url,
    connectionMode: draft.connectionMode,
    protocolVersion: 'v1.2',
    minAppVersion: '0.27.0',
    latencyMs: 52,
    status: tlsVerified ? ('reachable' as const) : ('incompatible' as const),
    accountId: `acct-${hubId}`,
    unsyncedOutboxCount: 0,
    tlsVerified
  }
  return {
    ...state,
    hubProfiles: [...state.hubProfiles, newProfile],
    toastMessage: tlsVerified
      ? `已新增 Hub 配置「${name}」（按新分区独立存储，不继承旧凭据）`
      : `已保存「${name}」，但非 HTTPS/WSS 连接将被 fail-closed 拦截`
  }
}

export function deleteHubProfile(state: BoardroomState, hubId: string): BoardroomState {
  if (hubId === state.activeHubId) {
    return { ...state, toastMessage: '请先切换到其他 Hub 后再删除当前连接配置' }
  }
  return {
    ...state,
    hubProfiles: state.hubProfiles.filter((h) => h.hubId !== hubId),
    pendingSwitchHubId: state.pendingSwitchHubId === hubId ? null : state.pendingSwitchHubId,
    toastMessage: '已删除该 Hub 配置及其本地分区元数据'
  }
}

export function testHubConnection(state: BoardroomState, hubId: string): BoardroomState {
  const target = state.hubProfiles.find((h) => h.hubId === hubId)
  if (!target) return state
  if (!target.tlsVerified && target.connectionMode !== 'lan_pair') {
    return {
      ...state,
      toastMessage: `连接测试失败（fail-closed）：${target.endpointUrl} 未通过 TLS 证书校验`
    }
  }
  if (target.protocolVersion === 'v0.9') {
    return {
      ...state,
      toastMessage: `协议不兼容拦截：${target.displayName} 为 v0.9，低于最低协议要求 v1.0`
    }
  }
  return {
    ...state,
    hubProfiles: state.hubProfiles.map((h) =>
      h.hubId === hubId
        ? {
            ...h,
            latencyMs: h.hubId === state.activeHubId ? 34 : 58,
            status: h.hubId === state.activeHubId ? 'connected' : 'reachable'
          }
        : h
    ),
    toastMessage: `连接测试通过（原型模拟）：${target.displayName} · ${target.protocolVersion} · TLS 有效`
  }
}

export function requestHubSwitch(state: BoardroomState, targetHubId: string): BoardroomState {
  if (targetHubId === state.activeHubId) return state
  const target = state.hubProfiles.find((h) => h.hubId === targetHubId)
  if (!target) return state
  if (!target.tlsVerified || target.status === 'incompatible') {
    return {
      ...state,
      toastMessage: `已拦截不安全/不兼容切换：${target.displayName}（TLS 未校验或协议版本不匹配）`
    }
  }
  return {
    ...state,
    pendingSwitchHubId: targetHubId
  }
}

export function confirmHubSwitch(state: BoardroomState, targetHubId: string): BoardroomState {
  const target = state.hubProfiles.find((h) => h.hubId === targetHubId)
  if (!target || !target.tlsVerified || target.status === 'incompatible') return state
  const previous = state.hubProfiles.find((h) => h.hubId === state.activeHubId)

  return {
    ...state,
    activeHubId: targetHubId,
    pendingSwitchHubId: null,
    hubProfiles: state.hubProfiles.map((h) => {
      if (h.hubId === targetHubId) return { ...h, status: 'connected' as const }
      if (h.hubId === state.activeHubId) return { ...h, status: 'reachable' as const }
      return h
    }),
    continuity: {
      ...state.continuity,
      offlineQueueCount: target.unsyncedOutboxCount,
      lastSyncedAt: '刚刚'
    },
    toastMessage: `已切换至 ${target.displayName}（分区 ${target.hubId}/${target.accountId}）；原 ${previous?.displayName ?? '旧 Hub'} 队列与凭据严格隔离未迁移`
  }
}

export function updateAppUpdateAction(
  state: BoardroomState,
  action: 'check' | 'download' | 'fail' | 'retry' | 'dismiss' | 'toggle-platform' | 'toggle-hub-mismatch'
): BoardroomState {
  const u = state.appUpdate
  switch (action) {
    case 'check':
      return {
        ...state,
        appUpdate: { ...u, status: 'available', downloadProgress: 0 },
        toastMessage: `已检测到新版本 v${u.latestVersion}（${u.channel} · 原型模拟）`
      }
    case 'download':
      return {
        ...state,
        appUpdate: { ...u, status: 'ready', downloadProgress: 100 },
        toastMessage:
          u.platformMode === 'android'
            ? 'APK 已完成模拟下载与 SHA-256 验签，等待系统安装器确认'
            : 'iOS 不支持静默自更新，请点击跳转 TestFlight / App Store'
      }
    case 'fail':
      return {
        ...state,
        appUpdate: { ...u, status: 'failed', downloadProgress: 42 },
        toastMessage: '模拟下载中断（网络抖动），保留断点并可一键重试'
      }
    case 'retry':
      return {
        ...state,
        appUpdate: { ...u, status: 'ready', downloadProgress: 100 },
        toastMessage: '断点重试完成并通过完整性校验（原型模拟）'
      }
    case 'dismiss':
      return {
        ...state,
        appUpdate: { ...u, status: 'dismissed' },
        toastMessage: '已暂缓更新提醒，可随时在「更新与安全」手动检查'
      }
    case 'toggle-platform': {
      const nextPlatform = u.platformMode === 'android' ? 'ios' : 'android'
      return {
        ...state,
        appUpdate: { ...u, platformMode: nextPlatform }
      }
    }
    case 'toggle-hub-mismatch': {
      const nextMismatch = !u.hubIncompatible
      return {
        ...state,
        appUpdate: {
          ...u,
          hubIncompatible: nextMismatch,
          hubMinRequiredVersion: nextMismatch ? '0.28.0' : '0.27.0'
        },
        toastMessage: nextMismatch
          ? '已模拟 Hub 最低兼容版本不匹配（需升级至 0.28.0，本地缓存只读保护不丢失）'
          : '已恢复 Hub 版本兼容状态'
      }
    }
  }
}

export function updateSecuritySettings(
  state: BoardroomState,
  patch: Partial<Pick<BoardroomState['securitySettings'], 'biometricLockEnabled' | 'offlineCacheTtlHours'>>
): BoardroomState {
  return {
    ...state,
    securitySettings: {
      ...state.securitySettings,
      ...patch
    },
    toastMessage: '已更新移动端安全策略（原型演示）'
  }
}
