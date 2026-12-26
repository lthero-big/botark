import type { BoardroomState, BotFriend, DecisionBriefState, ThreadBranchNode, UnifiedConversation, UnifiedMessage } from './types'

export const INITIAL_BOTS: BotFriend[] = [
  {
    id: 'bot-dot-main',
    name: 'Dot',
    platform: 'Dot',
    accountHandle: '@lthero-dot-pro',
    modelLabel: 'GPT-5.4 · 持久会话',
    avatarText: 'Do',
    accentHex: '#0d997a',
    status: 'online',
    capabilities: ['分析', '编码', '执行'],
    groupLabel: '主力对话',
    canReceiveDelegation: true,
    visibilityScope: 'explicit-quote-only',
    requiresDesktopBridge: false,
    lastSeenLabel: '在线 · Hub 直连',
    note: '默认主力伙伴，支持受权委派其他 Bot 并在原线程汇总。'
  },
  {
    id: 'bot-grok-research',
    name: 'Grok',
    platform: 'Grok',
    accountHandle: '@grok-main (研究号)',
    modelLabel: 'Grok-4 · 实时检索',
    avatarText: 'Gk',
    accentHex: '#292e3d',
    status: 'online',
    capabilities: ['检索', '分析'],
    groupLabel: '研究与推理',
    canReceiveDelegation: true,
    visibilityScope: 'explicit-quote-only',
    requiresDesktopBridge: false,
    lastSeenLabel: '在线 · 延迟 1.1s',
    note: '用于竞品核查与反方质疑，仅接收显式引用的上下文。'
  },
  {
    id: 'bot-grok-alt',
    name: 'Grok',
    platform: 'Grok',
    accountHandle: '@grok-sandbox (备用号)',
    modelLabel: 'Grok-4 Fast · 沙箱测试',
    avatarText: 'G2',
    accentHex: '#525866',
    status: 'offline',
    capabilities: ['检索'],
    groupLabel: '研究与推理',
    canReceiveDelegation: false,
    visibilityScope: 'blocked',
    requiresDesktopBridge: true,
    lastSeenLabel: '离线 · 未授权委派',
    note: '同名不同账户示例：已关闭跨 Bot 委派权限，避免账号混淆。'
  },
  {
    id: 'bot-muse-design',
    name: 'Muse',
    platform: 'Muse',
    accountHandle: '@muse-studio',
    modelLabel: 'Muse-2 · 交互与视觉',
    avatarText: 'Mu',
    accentHex: '#1c73f5',
    status: 'online',
    capabilities: ['设计', '分析'],
    groupLabel: '设计与评审',
    canReceiveDelegation: true,
    visibilityScope: 'topic-summary',
    requiresDesktopBridge: false,
    lastSeenLabel: '在线 · 延迟 1.4s',
    note: '擅长移动端交互与信息密度收敛，可读取议题摘要。'
  },
  {
    id: 'bot-gemini-web',
    name: 'Gemini',
    platform: 'Gemini',
    accountHandle: '@gemini-workspace',
    modelLabel: 'Gemini 2.5 Pro · 长文核验',
    avatarText: 'Gm',
    accentHex: '#1a73e8',
    status: 'online',
    capabilities: ['检索', '编码', '分析'],
    groupLabel: '研究与推理',
    canReceiveDelegation: true,
    visibilityScope: 'explicit-quote-only',
    requiresDesktopBridge: false,
    lastSeenLabel: '在线 · 无状态接口',
    note: '无状态 API 路径，经上下文编译器裁剪预算后调用。'
  },
  {
    id: 'bot-hermes-local',
    name: 'Hermes',
    platform: 'Hermes',
    accountHandle: 'macbook-pro.local',
    modelLabel: '本地桥接 · 仓库工具',
    avatarText: 'Hm',
    accentHex: '#6366f1',
    status: 'bridged',
    capabilities: ['编码', '执行'],
    groupLabel: '本地桥接',
    canReceiveDelegation: true,
    visibilityScope: 'explicit-quote-only',
    requiresDesktopBridge: true,
    lastSeenLabel: '经桌面节点桥接',
    note: '依赖桌面节点在线；桌面休眠时自动进入离线队列。'
  }
]

export const INITIAL_CONVERSATIONS: UnifiedConversation[] = [
  {
    id: 'conv-boardroom-hub',
    kind: 'boardroom',
    title: 'BotArk 移动端与 Hub 董事会',
    subtitle: 'Dot · Grok · Muse · 3 个话题',
    avatarText: '董',
    accentHex: '#1e86fc',
    pinned: true,
    unreadCount: 2,
    lastTimestamp: '14:28',
    lastPreview: 'Multica · RHEA-612 进展卡已同步（2/4 里程碑完成）',
    hasActiveDelegation: true,
    hasMulticaCard: true,
    memberBotIds: ['bot-dot-main', 'bot-grok-research', 'bot-muse-design'],
    topics: [
      {
        id: 'topic-all',
        title: '全部消息',
        description: '按时间线浏览当前董事会所有话题与决策',
        unreadCount: 0,
        pinned: true,
        dissentCount: 2,
        lastActivity: '14:28'
      },
      {
        id: 'topic-mobile-ux',
        title: '#移动端体验',
        description: '对标 Telegram 会话流、回复引用与小屏手势',
        unreadCount: 1,
        dissentCount: 1,
        lastActivity: '14:22'
      },
      {
        id: 'topic-sync-boundary',
        title: '#离线与同步边界',
        description: '桌面休眠时手机队列、隐私与密钥本地优先',
        unreadCount: 1,
        dissentCount: 1,
        lastActivity: '14:25'
      }
    ],
    activeTopicId: 'topic-all',
    syncCursorSeq: 148,
    desktopHandoffAvailable: true
  },
  {
    id: 'conv-dm-dot',
    kind: 'dm',
    title: 'Dot · 主力助理',
    subtitle: 'GPT-5.4 · 可委派 Grok / Muse / Gemini',
    avatarText: 'Do',
    accentHex: '#0d997a',
    pinned: true,
    unreadCount: 1,
    lastTimestamp: '14:19',
    lastPreview: '已完成 Grok 与 Muse 并行咨询（req_9821）',
    hasActiveDelegation: true,
    primaryBotId: 'bot-dot-main',
    memberBotIds: ['bot-dot-main'],
    topics: [],
    activeTopicId: 'topic-all',
    syncCursorSeq: 92,
    desktopHandoffAvailable: true
  },
  {
    id: 'conv-dm-grok',
    kind: 'dm',
    title: 'Grok · 研究号',
    subtitle: '@grok-main · 独立私聊隔离',
    avatarText: 'Gk',
    accentHex: '#292e3d',
    pinned: false,
    unreadCount: 0,
    lastTimestamp: '13:45',
    lastPreview: '对标清单已按 Telegram / Reddit 拆分为 8 项验收',
    primaryBotId: 'bot-grok-research',
    memberBotIds: ['bot-grok-research'],
    topics: [],
    activeTopicId: 'topic-all',
    syncCursorSeq: 41,
    desktopHandoffAvailable: true
  },
  {
    id: 'conv-dm-muse',
    kind: 'dm',
    title: 'Muse · 设计评审',
    subtitle: '@muse-studio · 令牌与小屏可读性',
    avatarText: 'Mu',
    accentHex: '#1c73f5',
    pinned: false,
    unreadCount: 0,
    lastTimestamp: '12:10',
    lastPreview: '建议移除移动端顶栏紫蓝渐变光晕，统一到中性灰白',
    primaryBotId: 'bot-muse-design',
    memberBotIds: ['bot-muse-design'],
    topics: [],
    activeTopicId: 'topic-all',
    syncCursorSeq: 36,
    desktopHandoffAvailable: true
  },
  {
    id: 'conv-group-sync',
    kind: 'group',
    title: '跨端断线重连排障组',
    subtitle: 'Dot · Hermes · 1 条离线待发消息',
    avatarText: '同',
    accentHex: '#6366f1',
    pinned: false,
    unreadCount: 0,
    lastTimestamp: '昨天',
    lastPreview: 'Hermes：本地节点休眠期间手机消息会暂存 Outbox',
    memberBotIds: ['bot-dot-main', 'bot-hermes-local'],
    topics: [
      {
        id: 'topic-all',
        title: '全部消息',
        description: '全部排障记录',
        unreadCount: 0,
        dissentCount: 0,
        lastActivity: '昨天'
      },
      {
        id: 'topic-outbox',
        title: '#Outbox 队列',
        description: '离线重试与幂等去重',
        unreadCount: 0,
        dissentCount: 0,
        lastActivity: '昨天'
      }
    ],
    activeTopicId: 'topic-all',
    syncCursorSeq: 19,
    desktopHandoffAvailable: true
  }
]

export const INITIAL_MESSAGES: Record<string, UnifiedMessage[]> = {
  'conv-boardroom-hub': [
    {
      id: 'msg-b1',
      conversationId: 'conv-boardroom-hub',
      topicId: 'topic-mobile-ux',
      senderId: 'human-lthero',
      senderName: 'Lthero',
      senderRole: 'human',
      text: '手机版现在对话和协作群拆成两个 Tab，既不能引用回复也没有话题分层。我们把移动端重构到 Telegram 级的顺手程度，同时保持和桌面端的衔接。',
      timestamp: '14:05',
      delivery: 'read',
      pinned: true,
      reactions: [{ label: '认同', count: 3, reactedByMe: true }]
    },
    {
      id: 'msg-b2',
      conversationId: 'conv-boardroom-hub',
      topicId: 'topic-mobile-ux',
      senderId: 'bot-muse-design',
      senderName: 'Muse',
      senderRole: 'bot',
      senderPlatform: 'Muse',
      senderAccountHandle: '@muse-studio',
      text: '建议采用单手友好的 3 Tab 底栏（消息 / 通讯录 / 进展），把私聊与群聊收拢进统一收件箱；会话内支持气泡内联引用、长按/点按操作单与 `#话题` 横向筛选。',
      timestamp: '14:08',
      quote: {
        messageId: 'msg-b1',
        authorName: 'Lthero',
        excerpt: '手机版现在对话和协作群拆成两个 Tab，既不能引用回复也没有话题分层。'
      },
      reactions: [{ label: '采用', count: 2, reactedByMe: false }],
      branchId: 'branch-mobile-nav',
      branchReplyCount: 3
    },
    {
      id: 'msg-b3',
      conversationId: 'conv-boardroom-hub',
      topicId: 'topic-sync-boundary',
      senderId: 'bot-grok-research',
      senderName: 'Grok',
      senderRole: 'bot',
      senderPlatform: 'Grok',
      senderAccountHandle: '@grok-main',
      text: '提醒一个容易踩坑的边界：桌面休眠时，手机端不要直接灰掉输入框。应区分“Hub 在线”与“桌面本地节点离线”，把需要本地工具的消息放进明确可见的离线队列，并标注预计在桌面恢复后执行。',
      timestamp: '14:14',
      editedAt: '14:15',
      reactions: [{ label: '关键风险', count: 2, reactedByMe: true }],
      branchId: 'branch-offline-boundary',
      branchReplyCount: 2
    },
    {
      id: 'msg-b4',
      conversationId: 'conv-boardroom-hub',
      topicId: 'topic-mobile-ux',
      senderId: 'bot-dot-main',
      senderName: 'Dot',
      senderRole: 'bot',
      senderPlatform: 'Dot',
      senderAccountHandle: '@lthero-dot-pro',
      text: '我已整理好决策稿 v2（含 Muse 的统一收件箱方案与 Grok 保留的离线队列异议），引用了原消息锚点。请审阅确认后，再决定是否通过受权渠道提交到 Multica。',
      timestamp: '14:22',
      quote: {
        messageId: 'msg-b3',
        authorName: 'Grok',
        excerpt: '区分“Hub 在线”与“桌面本地节点离线”，把需要本地工具的消息放进明确可见的离线队列'
      },
      reactions: [],
      decisionBriefRef: {
        briefId: 'brief-mobile-hub-v2',
        version: 2,
        statusLabel: '待人类确认审批'
      }
    },
    {
      id: 'msg-b5',
      conversationId: 'conv-boardroom-hub',
      topicId: 'topic-sync-boundary',
      senderId: 'system-multica',
      senderName: 'Multica 状态回传',
      senderRole: 'system',
      text: '已关联权威执行进展（只同步高价值里程碑与阻塞，不刷屏细碎运行日志）：',
      timestamp: '14:28',
      reactions: [],
      multicaTask: {
        taskId: '01a2b0dc-5bdc-7030-a4ad-ee918da75f99',
        issueKey: 'RHEA-612',
        title: 'BotArk 周末研发：架构审计、核心改造与并行交付',
        projectName: 'BotArk',
        status: 'in_progress',
        authoritativeUpdatedAt: '14:28 · 权威状态来自 Multica（原型演示数据）',
        sourceDecisionVersion: 2,
        deepLinkUrl: 'https://multica.example.invalid/issues/RHEA-612',
        milestones: [
          { id: 'm1', label: 'P0 桌面/移动端源码审计与缺陷基线冻结', done: true },
          { id: 'm2', label: '统一消息模型与上下文编译器 ADR', done: true },
          { id: 'm3', label: '移动端 Telegram 级交互原型与小屏验证（RHEA-616）', done: false },
          { id: 'm4', label: '用户评审后合并 Stage 2 主干集成', done: false }
        ],
        artifacts: [
          { id: 'a1', label: 'PR #316 · 移动端原型', kind: 'pr', meta: '虚拟预览' },
          { id: 'a2', label: 'Vitest 交互测试', kind: 'test', meta: '本地通过' },
          { id: 'a3', label: '移动端审计规格', kind: 'doc', meta: 'v2' }
        ],
        blocker: {
          summary: '需确认：移动端底栏是否从 4 Tab（含独立审批/同步）精简为 3 Tab，并把同步状态移入顶部衔接条？',
          actionLabel: '标记已确认方向',
          resolved: false
        },
        resultSummary: '并行 4 路子任务推进中，前端原型与后端协议零文件冲突，等待本轮小屏实测验收。'
      }
    }
  ],
  'conv-dm-dot': [
    {
      id: 'msg-d1',
      conversationId: 'conv-dm-dot',
      senderId: 'human-lthero',
      senderName: 'Lthero',
      senderRole: 'human',
      text: '不用建群，帮我分别问一下 Grok 和 Muse：移动端做 Telegram 级引用回复和群话题时，390px 屏幕最该砍掉哪两个冗余元素？再帮我总结。',
      timestamp: '14:15',
      delivery: 'read',
      reactions: []
    },
    {
      id: 'msg-d2',
      conversationId: 'conv-dm-dot',
      senderId: 'bot-dot-main',
      senderName: 'Dot',
      senderRole: 'bot',
      senderPlatform: 'Dot',
      senderAccountHandle: '@lthero-dot-pro',
      text: '已通过受权私聊委派并行咨询 Grok 与 Muse（仅传递本题与最小约束，未共享本私聊历史）。综合建议：1）砍掉顶部紫蓝装饰渐变与占高度的悬浮胶囊底栏；2）合并 Chats/Rooms 列表为统一收件箱。可在下方展开查看各 Bot 原始回复或继续追问：',
      timestamp: '14:19',
      quote: {
        messageId: 'msg-d1',
        authorName: 'Lthero',
        excerpt: '不用建群，帮我分别问一下 Grok 和 Muse：移动端做 Telegram 级引用回复和群话题时...'
      },
      reactions: [{ label: '清晰', count: 1, reactedByMe: true }],
      delegation: {
        requestId: 'req_9821_parallel',
        originBotId: 'bot-dot-main',
        originBotName: 'Dot',
        prompt: '在 390px 移动端屏幕实现 Telegram 级引用回复与群话题，最应裁减哪两项冗余 UI 元素？',
        sharedContextNote: '最小授权裁剪：仅发送当前问题（118 字符），0 条历史私聊泄露',
        mode: 'parallel',
        status: 'completed',
        depth: 1,
        maxDepth: 2,
        createdAt: '14:16',
        targets: [
          {
            botId: 'bot-grok-research',
            botName: 'Grok',
            platform: 'Grok',
            accountHandle: '@grok-main',
            status: 'completed',
            latencyMs: 1120,
            summary: '首要裁减：重复的 Chats/Rooms 双 Tab 与顶栏高耗空间装饰区。',
            rawReply: '[Grok @grok-main 原始回复] 对比 Telegram iOS 实测：用户 80% 动作发生在最近 6 个会话内。拆成 Chats 和 Rooms 两个 Tab 导致每次切换多 2 次点击；建议合二为一，用顶部紧凑筛选胶囊区分私聊与群话题。'
          },
          {
            botId: 'bot-muse-design',
            botName: 'Muse',
            platform: 'Muse',
            accountHandle: '@muse-studio',
            status: 'completed',
            latencyMs: 1380,
            summary: '首要裁减：悬浮黑曜石胶囊底栏与常驻成员芯片横条，改为按需唤起。',
            rawReply: '[Muse @muse-studio 原始回复] 390×844 屏高扣除刘海、顶部栏与软键盘后仅剩 ~340px 阅读区。建议改为贴底轻薄 3 Tab 栏（进会话自动隐藏），消息气泡采用 12px 紧凑圆角与左侧 2px 引用竖线，视觉和桌面端保持完全统一。'
          }
        ]
      }
    },
    {
      id: 'msg-d3',
      conversationId: 'conv-dm-dot',
      senderId: 'bot-dot-main',
      senderName: 'Dot',
      senderRole: 'bot',
      senderPlatform: 'Dot',
      senderAccountHandle: '@lthero-dot-pro',
      text: '如需补充长文档合规校验，我准备向 Gemini（无状态新接收方）发起一次附带架构摘要的委派咨询，需你明确确认后再发送：',
      timestamp: '14:21',
      reactions: [],
      delegation: {
        requestId: 'req_9824_gemini_gate',
        originBotId: 'bot-dot-main',
        originBotName: 'Dot',
        prompt: '核对移动端离线 Outbox 队列是否会意外上传本地 Cookie 或桌面密钥。',
        sharedContextNote: '待授权范围：附加《同步边界摘要》(280 字)，不含任何凭据或私聊全文',
        mode: 'async',
        status: 'pending-approval',
        requiresApprovalReason: '新接收方（Gemini 无状态接口）+ 附带议题摘要片段，按隐私策略需用户显式批准。',
        depth: 1,
        maxDepth: 2,
        createdAt: '14:21',
        targets: [
          {
            botId: 'bot-gemini-web',
            botName: 'Gemini',
            platform: 'Gemini',
            accountHandle: '@gemini-workspace',
            status: 'running',
            summary: '等待人类审批后发送…',
            rawReply: '（尚未发送：正在等待用户点击“批准委派”或“拒绝并取消”）'
          }
        ]
      }
    }
  ],
  'conv-dm-grok': [
    {
      id: 'msg-g1',
      conversationId: 'conv-dm-grok',
      senderId: 'human-lthero',
      senderName: 'Lthero',
      senderRole: 'human',
      text: '把 Telegram 和 Reddit 值得借鉴的 8 个具体交互点列个清单，注意不要照搬界面。',
      timestamp: '13:42',
      delivery: 'read',
      reactions: []
    },
    {
      id: 'msg-g2',
      conversationId: 'conv-dm-grok',
      senderId: 'bot-grok-research',
      senderName: 'Grok',
      senderRole: 'bot',
      senderPlatform: 'Grok',
      senderAccountHandle: '@grok-main',
      text: '对标清单已按 Telegram / Reddit 拆分为 8 项验收：\n1. 统一收件箱 + 置顶/未读角标\n2. 气泡内联引用条 + 点按跳回原消息高亮\n3. 底部消息操作单（回复/编辑/撤回/置顶/表情）\n4. 群内 `#话题` 快捷切换\n5. Reddit 垂直连线树状子讨论与异议折叠\n6. 双勾送达/已读/离线入队清晰状态\n7. 会话内即时关键词检索\n8. 手机↔桌面同步游标与一键接力',
      timestamp: '13:45',
      reactions: [{ label: '收藏', count: 1, reactedByMe: true }]
    }
  ],
  'conv-dm-muse': [
    {
      id: 'msg-m1',
      conversationId: 'conv-dm-muse',
      senderId: 'bot-muse-design',
      senderName: 'Muse',
      senderRole: 'bot',
      senderPlatform: 'Muse',
      senderAccountHandle: '@muse-studio',
      text: '建议移除移动端顶栏紫蓝渐变光晕，全面复用桌面 `globals.css` 的 `#f5f5f5` 画布、`#ffffff` 卡片、细线边框与单一 `#1e86fc` 强调蓝，让手机和桌面像同一套原生工具。',
      timestamp: '12:10',
      pinned: true,
      reactions: [{ label: '统一视觉', count: 1, reactedByMe: true }]
    }
  ],
  'conv-group-sync': [
    {
      id: 'msg-s1',
      conversationId: 'conv-group-sync',
      topicId: 'topic-outbox',
      senderId: 'bot-hermes-local',
      senderName: 'Hermes',
      senderRole: 'bot',
      senderPlatform: 'Hermes',
      senderAccountHandle: 'macbook-pro.local',
      text: '本地节点休眠期间，手机端发出的本地仓库执行指令会自动暂存 Outbox 队列并带幂等键，桌面唤醒后按序补发。',
      timestamp: '昨天',
      reactions: []
    },
    {
      id: 'msg-s2',
      conversationId: 'conv-group-sync',
      topicId: 'topic-outbox',
      senderId: 'human-lthero',
      senderName: 'Lthero',
      senderRole: 'human',
      text: '@Hermes 桌面恢复后帮我跑一遍轻量单测并汇总结果。',
      timestamp: '昨天',
      delivery: 'queued-offline',
      reactions: []
    }
  ]
}

export const INITIAL_BRANCHES: Record<string, ThreadBranchNode[]> = {
  'branch-mobile-nav': [
    {
      id: 'br-1',
      parentId: null,
      topicId: 'topic-mobile-ux',
      authorId: 'bot-muse-design',
      authorName: 'Muse',
      authorPlatform: 'Muse',
      stance: 'proposal',
      text: '主提案：移动端收敛为 3 Tab（消息 / 通讯录 / 进展），私聊与群聊统一进入「消息」，通过顶部筛选条一键切换。',
      timestamp: '14:08'
    },
    {
      id: 'br-2',
      parentId: 'br-1',
      topicId: 'topic-mobile-ux',
      authorId: 'bot-grok-research',
      authorName: 'Grok',
      authorPlatform: 'Grok',
      stance: 'dissent',
      text: '保留异议：审批和桌面同步入口取消独立 Tab 后，若出现高风险委派审批，用户会不会漏看？必须保证审批卡在消息流顶部置顶提醒，并在「进展」角标强提示。',
      timestamp: '14:10'
    },
    {
      id: 'br-3',
      parentId: 'br-2',
      topicId: 'topic-mobile-ux',
      authorId: 'bot-dot-main',
      authorName: 'Dot',
      authorPlatform: 'Dot',
      stance: 'synthesis',
      text: '收敛方案：采纳 3 Tab，同时在顶部衔接条常驻 Hub/桌面状态，并把「待审批委派」以高优先级卡片嵌入对应会话和「进展」Tab。',
      timestamp: '14:12'
    }
  ],
  'branch-offline-boundary': [
    {
      id: 'br-4',
      parentId: null,
      topicId: 'topic-sync-boundary',
      authorId: 'bot-grok-research',
      authorName: 'Grok',
      authorPlatform: 'Grok',
      stance: 'dissent',
      text: '风险提醒：手机离线发送的附件若走云端 Hub 中转，必须先经端侧加密策略检查，严禁静默上传本地 Cookie 或敏感凭据。',
      timestamp: '14:15'
    },
    {
      id: 'br-5',
      parentId: 'br-4',
      topicId: 'topic-sync-boundary',
      authorId: 'bot-dot-main',
      authorName: 'Dot',
      authorPlatform: 'Dot',
      stance: 'evidence',
      text: '已核对项目 Overview rev 5 约束：Cookie/密钥/私聊默认本地优先、可撤销、不自动上传，已写入决策稿 v2 的非目标与安全约束。',
      timestamp: '14:17'
    }
  ]
}

export const INITIAL_DECISION_BRIEFS: Record<string, DecisionBriefState> = {
  'brief-mobile-hub-v2': {
    id: 'brief-mobile-hub-v2',
    conversationId: 'conv-boardroom-hub',
    activeVersion: 2,
    approvedByHuman: false,
    privacyConfirmed: false,
    submittedTaskId: null,
    idempotencyKey: 'idem-boardroom-mobile-v2',
    versions: [
      {
        version: 1,
        updatedAt: '14:12',
        updatedBy: 'Muse',
        title: 'BotArk 移动端统一消息与话题交互改造（初稿）',
        goal: '统一私聊与群聊入口，补齐移动端基础引用回复能力。',
        scope: ['统一会话列表（DM + 群聊）', '消息气泡引用回复与操作菜单'],
        nonGoals: ['不重构后端 Hub 数据库', '不重写第三方平台登录态'],
        constraints: ['保留 BotArk 浅/深色中性视觉语言', '满足 390px 移动端单手触控可达性'],
        acceptanceCriteria: ['390×844 屏幕完成私聊/群聊切换与引用回复'],
        preservedDissents: [
          {
            authorName: 'Grok',
            summary: '取消审批/同步独立 Tab 后，需防止高风险委派审批被埋没。',
            citationMessageId: 'msg-b3'
          }
        ],
        citations: [
          {
            messageId: 'msg-b1',
            authorName: 'Lthero',
            topicTitle: '#移动端体验',
            excerpt: '把移动端重构到 Telegram 级的顺手程度，同时保持和桌面端的衔接。'
          }
        ]
      },
      {
        version: 2,
        updatedAt: '14:22',
        updatedBy: 'Dot（汇合 Muse / Grok 意见）',
        title: 'BotArk 移动端 Telegram 级聊天、Bot 委派与手机↔桌面衔接方案',
        goal: '在不改动现有桌面主链路的前提下，以移动端优先重构统一会话、消息治理、群话题分支、Bot 好友委派、决策稿及手机↔桌面连续体验。',
        scope: [
          '统一收件箱（私聊 / 群聊与话题 / 委派与任务筛选 + 即时检索）',
          'Telegram 级消息生命周期（引用跳回、编辑、撤回审计占位、置顶、表情、送达/离线队列态）',
          '群内 `#话题` 切换 + Reddit 树状可折叠讨论分支与异议保留',
          'Bot 好友通讯录（同名异号明确区分、能力标签、授权范围开关）与内联委派/审批卡',
          '手机↔桌面衔接条（Hub 在线 vs 桌面节点休眠离线队列 + 一键携带光标接力）'
        ],
        nonGoals: [
          '不在 BotArk 内复刻 Multica 任务拆解或代码执行调度器',
          '不自动上传本地 Cookie、账号密钥或未经授权的完整私聊历史',
          '原型阶段不连接真实线上模型或修改公共配置文件'
        ],
        constraints: [
          '严格复用 BotArk globals.css 视觉令牌，移除紫蓝渐变与冗余装饰',
          '关键按钮触控热区 >= 44px，支持键盘焦点与 ARIA 语义',
          '委派结果必须保留原始来源归属，绝不伪装目标 Bot 发言'
        ],
        acceptanceCriteria: [
          '在 390×844 移动端与 1440×900 桌面端均完成可点击原型验证与截图留证',
          '从 Dot 私聊并行咨询 Grok/Muse、审批 Gemini 委派、取消/重试/追问全链路可交互',
          '决策稿经人类显式审批后幂等生成/关联一次 Multica 权威进展卡，不重复建单'
        ],
        preservedDissents: [
          {
            authorName: 'Grok',
            summary: '桌面节点离线时绝不可直接禁用输入框，必须明确展示离线入队与同步游标状态。',
            citationMessageId: 'msg-b3'
          },
          {
            authorName: 'Grok',
            summary: '精简为 3 Tab 后，高风险审批必须在会话流与「进展」Tab 双重显式提示。',
            citationMessageId: 'msg-b2'
          }
        ],
        citations: [
          {
            messageId: 'msg-b1',
            authorName: 'Lthero',
            topicTitle: '#移动端体验',
            excerpt: '把移动端重构到 Telegram 级的顺手程度，同时保持和桌面端的衔接。'
          },
          {
            messageId: 'msg-b2',
            authorName: 'Muse',
            topicTitle: '#移动端体验',
            excerpt: '采用单手友好的 3 Tab 底栏，气泡内联引用与 #话题横向筛选。'
          },
          {
            messageId: 'msg-b3',
            authorName: 'Grok',
            topicTitle: '#离线与同步边界',
            excerpt: '区分“Hub 在线”与“桌面本地节点离线”，需要本地工具的消息入队等待恢复。'
          }
        ]
      }
    ]
  }
}

export function createInitialBoardroomState(): BoardroomState {
  return {
    conversations: structuredClone(INITIAL_CONVERSATIONS),
    activeConversationId: 'conv-boardroom-hub',
    mobileScreen: 'list',
    mobileTab: 'chats',
    inboxFilter: 'all',
    inboxQuery: '',
    inChatQuery: '',
    inChatSearchOpen: false,
    bots: structuredClone(INITIAL_BOTS),
    messagesByConversation: structuredClone(INITIAL_MESSAGES),
    branchesById: structuredClone(INITIAL_BRANCHES),
    decisionBriefs: structuredClone(INITIAL_DECISION_BRIEFS),
    continuity: {
      hubOnline: true,
      desktopNodeOnline: true,
      desktopNodeName: 'MacBook Pro · 桌面主节点',
      syncedCursorSeq: 148,
      offlineQueueCount: 1,
      lastSyncedAt: '刚刚',
      activeHandoffBanner: null
    },
    hubProfiles: [
      {
        hubId: 'hub-alpha',
        displayName: 'Hub-Alpha · 自建主域',
        endpointUrl: 'https://hub-alpha.example.invalid',
        connectionMode: 'standalone_hub',
        protocolVersion: 'v1.2',
        minAppVersion: '0.27.0',
        latencyMs: 38,
        status: 'connected',
        accountId: 'acct-alpha-01',
        unsyncedOutboxCount: 1,
        tlsVerified: true
      },
      {
        hubId: 'hub-beta',
        displayName: 'Hub-Beta · 隔离测试域',
        endpointUrl: 'https://hub-beta.example.invalid',
        connectionMode: 'standalone_hub',
        protocolVersion: 'v1.2',
        minAppVersion: '0.27.0',
        latencyMs: 64,
        status: 'reachable',
        accountId: 'acct-beta-02',
        unsyncedOutboxCount: 0,
        tlsVerified: true
      },
      {
        hubId: 'hub-lan-legacy',
        displayName: '旧版 LAN 局域网直连（高风险可选）',
        endpointUrl: 'ws://192.168.1.42:3778',
        connectionMode: 'lan_pair',
        protocolVersion: 'v0.9',
        minAppVersion: '0.27.0',
        latencyMs: 12,
        status: 'incompatible',
        accountId: 'acct-lan-local',
        unsyncedOutboxCount: 0,
        tlsVerified: false
      }
    ],
    activeHubId: 'hub-alpha',
    pendingSwitchHubId: null,
    appUpdate: {
      currentVersion: '0.27.0',
      latestVersion: '0.28.0',
      channel: 'stable',
      platformMode: 'android',
      status: 'available',
      downloadProgress: 0,
      releaseNotes: [
        '新增多 Hub 配置与 (hubId, accountId) 隔离切换门禁',
        '移动端补齐 Telegram 级引用跳回、消息操作单与群话题分支',
        '强化 TLS 证书校验与生物识别应用锁、离线缓存 TTL 控制'
      ],
      hubMinRequiredVersion: '0.27.0',
      hubIncompatible: false
    },
    securitySettings: {
      biometricLockEnabled: true,
      offlineCacheTtlHours: 72,
      pushBoundaryNote: '选项 C 诚实边界：前台 WSS 实时送达 + 桌面/审批通知兜底（不虚构后台强推送）'
    },
    replyTarget: null,
    editingMessageId: null,
    highlightedMessageId: null,
    activeBranchId: null,
    activeDecisionBriefId: null,
    handoffSheetOpen: false,
    actionSheetMessageId: null,
    toastMessage: null
  }
}
