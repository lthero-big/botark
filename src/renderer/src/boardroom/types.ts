export type ConversationKind = 'dm' | 'group' | 'boardroom'

export type InboxFilter = 'all' | 'dm' | 'group' | 'delegation'

export type MobileNavTab = 'chats' | 'contacts' | 'progress'

export type BotCapability = '检索' | '设计' | '编码' | '分析' | '执行'

export type BotOnlineStatus = 'online' | 'bridged' | 'busy' | 'offline'

export type DeliveryStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'queued-offline' | 'failed'

export type DelegationStatus = 'pending-approval' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled'

export type MulticaTaskStatus = 'in_progress' | 'in_review' | 'blocked' | 'done'

export interface BotFriend {
  id: string
  name: string
  platform: 'Dot' | 'Grok' | 'Muse' | 'Gemini' | 'Hermes'
  accountHandle: string
  modelLabel: string
  avatarText: string
  accentHex: string
  status: BotOnlineStatus
  capabilities: BotCapability[]
  groupLabel: '主力对话' | '研究与推理' | '设计与评审' | '本地桥接'
  canReceiveDelegation: boolean
  visibilityScope: 'explicit-quote-only' | 'topic-summary' | 'blocked'
  requiresDesktopBridge: boolean
  lastSeenLabel: string
  note: string
}

export interface ForumTopic {
  id: string
  title: string
  description: string
  unreadCount: number
  pinned?: boolean
  dissentCount: number
  lastActivity: string
}

export interface MessageQuote {
  messageId: string
  authorName: string
  excerpt: string
}

export interface MessageReaction {
  label: string
  count: number
  reactedByMe: boolean
}

export interface DelegationTargetResult {
  botId: string
  botName: string
  platform: BotFriend['platform']
  accountHandle: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  latencyMs?: number
  summary: string
  rawReply: string
  errorReason?: string
}

export interface DelegationRecord {
  requestId: string
  originBotId: string
  originBotName: string
  prompt: string
  sharedContextNote: string
  mode: 'sync' | 'async' | 'parallel'
  status: DelegationStatus
  requiresApprovalReason?: string
  depth: number
  maxDepth: number
  targets: DelegationTargetResult[]
  createdAt: string
}

export interface DecisionCitation {
  messageId: string
  authorName: string
  topicTitle: string
  excerpt: string
}

export interface DecisionBriefVersion {
  version: number
  updatedAt: string
  updatedBy: string
  title: string
  goal: string
  scope: string[]
  nonGoals: string[]
  constraints: string[]
  acceptanceCriteria: string[]
  preservedDissents: Array<{
    authorName: string
    summary: string
    citationMessageId: string
  }>
  citations: DecisionCitation[]
}

export interface DecisionBriefState {
  id: string
  conversationId: string
  activeVersion: number
  versions: DecisionBriefVersion[]
  approvedByHuman: boolean
  privacyConfirmed: boolean
  submittedTaskId: string | null
  idempotencyKey: string
}

export interface MulticaTaskProgress {
  taskId: string
  issueKey: string
  title: string
  projectName: string
  status: MulticaTaskStatus
  authoritativeUpdatedAt: string
  sourceDecisionVersion: number
  deepLinkUrl: string
  milestones: Array<{
    id: string
    label: string
    done: boolean
  }>
  artifacts: Array<{
    id: string
    label: string
    kind: 'pr' | 'test' | 'doc'
    meta: string
  }>
  blocker?: {
    summary: string
    actionLabel: string
    resolved: boolean
  }
  resultSummary: string
}

export interface ThreadBranchNode {
  id: string
  parentId: string | null
  topicId: string
  authorId: string
  authorName: string
  authorPlatform?: BotFriend['platform'] | 'Human'
  stance: 'proposal' | 'dissent' | 'evidence' | 'synthesis'
  text: string
  timestamp: string
  collapsed?: boolean
  sentToMain?: boolean
}

export interface UnifiedMessage {
  id: string
  conversationId: string
  topicId?: string
  senderId: string
  senderName: string
  senderRole: 'human' | 'bot' | 'system'
  senderPlatform?: BotFriend['platform']
  senderAccountHandle?: string
  text: string
  timestamp: string
  delivery?: DeliveryStatus
  quote?: MessageQuote
  editedAt?: string
  recalled?: boolean
  recalledAuditNote?: string
  pinned?: boolean
  reactions: MessageReaction[]
  branchId?: string
  branchReplyCount?: number
  delegation?: DelegationRecord
  multicaTask?: MulticaTaskProgress
  decisionBriefRef?: {
    briefId: string
    version: number
    statusLabel: string
  }
}

export interface UnifiedConversation {
  id: string
  kind: ConversationKind
  title: string
  subtitle: string
  avatarText: string
  accentHex: string
  pinned: boolean
  unreadCount: number
  lastTimestamp: string
  lastPreview: string
  hasActiveDelegation?: boolean
  hasMulticaCard?: boolean
  primaryBotId?: string
  memberBotIds: string[]
  topics: ForumTopic[]
  activeTopicId: string
  syncCursorSeq: number
  desktopHandoffAvailable: boolean
}

export type HubConnectionMode = 'standalone_hub' | 'overlay' | 'lan_pair'

export interface HubProfile {
  hubId: string
  displayName: string
  endpointUrl: string
  connectionMode: HubConnectionMode
  protocolVersion: string
  minAppVersion: string
  latencyMs: number | null
  status: 'connected' | 'reachable' | 'offline' | 'incompatible'
  accountId: string
  unsyncedOutboxCount: number
  tlsVerified: boolean
}

export interface AppUpdateState {
  currentVersion: string
  latestVersion: string
  channel: 'stable' | 'beta'
  platformMode: 'android' | 'ios'
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'failed' | 'dismissed'
  downloadProgress: number
  releaseNotes: string[]
  hubMinRequiredVersion: string
  hubIncompatible: boolean
}

export interface MobileSecuritySettings {
  biometricLockEnabled: boolean
  offlineCacheTtlHours: number
  pushBoundaryNote: string
}

export interface ContinuityStatus {
  hubOnline: boolean
  desktopNodeOnline: boolean
  desktopNodeName: string
  syncedCursorSeq: number
  offlineQueueCount: number
  lastSyncedAt: string
  activeHandoffBanner: string | null
}

export interface BoardroomState {
  conversations: UnifiedConversation[]
  activeConversationId: string
  mobileScreen: 'list' | 'chat'
  mobileTab: MobileNavTab
  inboxFilter: InboxFilter
  inboxQuery: string
  inChatQuery: string
  inChatSearchOpen: boolean
  bots: BotFriend[]
  messagesByConversation: Record<string, UnifiedMessage[]>
  branchesById: Record<string, ThreadBranchNode[]>
  decisionBriefs: Record<string, DecisionBriefState>
  continuity: ContinuityStatus
  hubProfiles: HubProfile[]
  activeHubId: string
  pendingSwitchHubId: string | null
  appUpdate: AppUpdateState
  securitySettings: MobileSecuritySettings
  replyTarget: MessageQuote | null
  editingMessageId: string | null
  highlightedMessageId: string | null
  activeBranchId: string | null
  activeDecisionBriefId: string | null
  handoffSheetOpen: boolean
  actionSheetMessageId: string | null
  toastMessage: string | null
}
