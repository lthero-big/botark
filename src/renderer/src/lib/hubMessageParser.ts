import {
  COLLAB_MEDIA_DELIVERY_STATUSES,
  type CollabMediaDeliveryStatus
} from '@shared/hub/friendCollab'
import type {
  InteractiveActionRequest,
  RichMessageEnvelope
} from '@shared/richMessage'
import type { ExternalAttachmentPreview } from '@/components/rich/LongMessageInlineView'

export interface HubRichActionReceipt {
  readonly kind: 'botark-rich-receipt'
  readonly envelopeId: string
  readonly actionId: string
  readonly idempotencyKey: string
  readonly routeKey: string
  readonly summary: string
  readonly respondedAtMs: number
  readonly actorDeviceId: string
}

export type HubCollaborationEventStatus =
  | 'running'
  | 'queued'
  | 'completed'
  | 'failed'
  | 'revoked'

export interface HubCollaborationEventData {
  readonly kind: 'collaboration_event'
  readonly protocolKind: string
  readonly callerDisplayName?: string
  readonly callerProviderId?: string
  readonly callerRouteKey?: string
  readonly targetDisplayName: string
  readonly targetAccountAlias?: string
  readonly targetProviderId?: string
  readonly targetAccountId?: string
  readonly targetBotId?: string
  readonly targetRouteKey?: string
  readonly status: HubCollaborationEventStatus
  readonly question?: string
  readonly rawReply?: string
  readonly errorReason?: string
  readonly delegationId?: string
  readonly delegationConversationId?: string
  readonly collabRunId?: string
  readonly collabThreadId?: string
  readonly topicKey?: string
  readonly topicLabel?: string
  readonly turnIndex?: number
  readonly requestId?: string
  readonly correlationId?: string
  readonly auditId?: string
  readonly forwardedAttachmentCount?: number
  readonly outputArtifactCount?: number
  readonly mediaDeliveryStatus?: CollabMediaDeliveryStatus
  readonly unsupportedMediaReason?: string
}

export type ParsedHubMessageContent =
  | {
      readonly kind: 'rich_card'
      readonly envelope: RichMessageEnvelope
      readonly leadText: string
    }
  | {
      readonly kind: 'rich_receipt'
      readonly receipt: HubRichActionReceipt
    }
  | {
      readonly kind: 'collaboration_event'
      readonly event: HubCollaborationEventData
    }
  | {
      readonly kind: 'long_markdown'
      readonly markdown: string
      readonly externalAttachments: readonly ExternalAttachmentPreview[]
    }
  | {
      readonly kind: 'text'
      readonly text: string
      readonly externalAttachments: readonly ExternalAttachmentPreview[]
    }

const RICH_BLOCK_RE = /```botark-rich\s*\n([\s\S]*?)\n```/
const RECEIPT_BLOCK_RE = /```botark-rich-receipt\s*\n([\s\S]*?)\n```/
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g

const FRIEND_DM_DIRECTIVE_TAG_RE =
  /\[\[BOTARK_FRIEND_DM\]\]\s*([\s\S]*?)\s*\[\[\/BOTARK_FRIEND_DM\]\]/i
const FRIEND_DM_FENCE_RE = /```botark_friend_dm\s*\n?([\s\S]*?)\n?```/i
const DELEGATION_PREFIX_RE = /^\[Delegation\s*[·:]\s*([^\]]+)\]\s*([\s\S]*)$/i
const DELEGATED_REPLY_FRAME_RE = /<<<DELEGATED_REPLY[^>]*>>>([\s\S]*?)<<<\/DELEGATED_REPLY>>>/i

const COLLAB_METADATA_KINDS = new Set([
  'delegation_result',
  'delegation_request',
  'friend_dm_reply',
  'friend_dm_request',
  'friend_collab_request',
  'friend_collab_reply',
  'parallel_delegation_batch',
  'collaboration_protocol'
])

function readNum(meta: Record<string, unknown> | undefined, key: string): number | undefined {
  const val = meta?.[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined
}

function readStr(meta: Record<string, unknown> | undefined, key: string): string | undefined {
  const val = meta?.[key]
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined
}

function readMediaDeliveryStatus(
  meta: Record<string, unknown> | undefined
): CollabMediaDeliveryStatus | undefined {
  const raw = readStr(meta, 'mediaDeliveryStatus')
  if (!raw) return undefined
  return (COLLAB_MEDIA_DELIVERY_STATUSES as readonly string[]).includes(raw)
    ? (raw as CollabMediaDeliveryStatus)
    : undefined
}

function normalizeCollabStatus(raw: string | undefined, fallback: HubCollaborationEventStatus): HubCollaborationEventStatus {
  const s = (raw ?? '').trim().toLowerCase()
  if (s === 'completed' || s === 'done' || s === 'ok') return 'completed'
  if (s === 'running' || s === 'in_progress' || s === 'consulting') return 'running'
  if (s === 'queued' || s === 'pending') return 'queued'
  if (s === 'revoked' || s === 'denied') return 'revoked'
  if (s === 'failed' || s === 'error' || s === 'timeout' || s === 'cancelled') return 'failed'
  return fallback
}

function stripDelegatedReplyFraming(text: string): string {
  const framed = DELEGATED_REPLY_FRAME_RE.exec(text)
  if (framed && framed[1]) return framed[1].trim()
  return text.trim()
}

export function parseCollaborationProtocolMessage(
  rawText: string,
  metadata?: Record<string, unknown>
): HubCollaborationEventData | null {
  const trimmed = rawText.trim()
  const metaKind = readStr(metadata, 'kind')

  // 1. Structured `[[BOTARK_FRIEND_DM]]` or ```botark_friend_dm directive bubble
  const directiveMatch = FRIEND_DM_DIRECTIVE_TAG_RE.exec(trimmed) ?? FRIEND_DM_FENCE_RE.exec(trimmed)
  if (directiveMatch) {
    let targets: string[] = []
    let question = ''
    try {
      const parsed = JSON.parse(directiveMatch[1] ?? '{}') as {
        targets?: unknown
        target?: unknown
        question?: unknown
        instruction?: unknown
      }
      if (Array.isArray(parsed.targets)) {
        targets = parsed.targets.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      } else if (typeof parsed.target === 'string' && parsed.target.trim()) {
        targets = [parsed.target.trim()]
      }
      if (typeof parsed.question === 'string') question = parsed.question.trim()
      else if (typeof parsed.instruction === 'string') question = parsed.instruction.trim()
    } catch {
      /* keep raw directive safe & hidden */
    }
    return {
      kind: 'collaboration_event',
      protocolKind: metaKind ?? 'friend_dm_request',
      callerDisplayName: readStr(metadata, 'callerDisplayName'),
      callerProviderId: readStr(metadata, 'callerProviderId'),
      callerRouteKey: readStr(metadata, 'callerRouteKey'),
      targetDisplayName:
        readStr(metadata, 'targetDisplayName') ?? (targets.length > 0 ? targets.join('、') : '好友 Bot'),
      targetAccountAlias: readStr(metadata, 'targetAccountAlias'),
      targetProviderId: readStr(metadata, 'targetProviderId'),
      targetAccountId: readStr(metadata, 'targetAccountId'),
      targetBotId: readStr(metadata, 'targetBotId'),
      targetRouteKey: readStr(metadata, 'targetRouteKey'),
      status: normalizeCollabStatus(readStr(metadata, 'status'), 'running'),
      question: question || readStr(metadata, 'instruction') || readStr(metadata, 'question'),
      delegationId: readStr(metadata, 'delegationId'),
      delegationConversationId: readStr(metadata, 'delegationConversationId'),
      collabRunId: readStr(metadata, 'collabRunId') ?? readStr(metadata, 'runId'),
      collabThreadId: readStr(metadata, 'collabThreadId'),
      topicKey: readStr(metadata, 'topicKey'),
      topicLabel: readStr(metadata, 'topicLabel'),
      turnIndex: readNum(metadata, 'turnIndex'),
      requestId: readStr(metadata, 'requestId'),
      correlationId: readStr(metadata, 'correlationId'),
      auditId: readStr(metadata, 'auditId'),
      forwardedAttachmentCount: readNum(metadata, 'forwardedAttachmentCount'),
      outputArtifactCount: readNum(metadata, 'outputArtifactCount'),
      mediaDeliveryStatus: readMediaDeliveryStatus(metadata),
      unsupportedMediaReason: readStr(metadata, 'unsupportedMediaReason')
    }
  }

  // 2. Metadata-tagged collaboration protocol message or `[Delegation · ...]` / `<<<DELEGATED_REPLY` message
  const delegationPrefixMatch = DELEGATION_PREFIX_RE.exec(trimmed)
  const hasDelegatedFrame = DELEGATED_REPLY_FRAME_RE.test(trimmed)
  const isTaggedCollab = Boolean(metaKind && COLLAB_METADATA_KINDS.has(metaKind))

  if (isTaggedCollab || delegationPrefixMatch || hasDelegatedFrame) {
    const rawHeaderTarget = delegationPrefixMatch?.[1]?.trim()
    let targetDisplayName =
      readStr(metadata, 'targetDisplayName') ?? rawHeaderTarget ?? readStr(metadata, 'targetBotId') ?? '协作好友'
    let targetAccountAlias = readStr(metadata, 'targetAccountAlias')

    if (!targetAccountAlias && rawHeaderTarget) {
      const parenMatch = /^(.+?)\s*[（(]([^）)]+)[）)]$/.exec(rawHeaderTarget)
      if (parenMatch) {
        if (!readStr(metadata, 'targetDisplayName')) targetDisplayName = parenMatch[1]!.trim()
        targetAccountAlias = parenMatch[2]!.trim()
      }
    }

    const strippedBody = delegationPrefixMatch
      ? stripDelegatedReplyFraming(delegationPrefixMatch[2] ?? '')
      : stripDelegatedReplyFraming(trimmed)

    const isRequestOnly = metaKind === 'delegation_request' || metaKind === 'friend_dm_request'
    const fallbackStatus: HubCollaborationEventStatus = isRequestOnly ? 'running' : 'completed'

    return {
      kind: 'collaboration_event',
      protocolKind: metaKind ?? (delegationPrefixMatch ? 'delegation_result' : 'collaboration_protocol'),
      callerDisplayName: readStr(metadata, 'callerDisplayName'),
      callerProviderId: readStr(metadata, 'callerProviderId'),
      callerRouteKey: readStr(metadata, 'callerRouteKey'),
      targetDisplayName,
      targetAccountAlias,
      targetProviderId: readStr(metadata, 'targetProviderId') ?? readStr(metadata, 'providerId'),
      targetAccountId: readStr(metadata, 'targetAccountId'),
      targetBotId: readStr(metadata, 'targetBotId') ?? readStr(metadata, 'botId'),
      targetRouteKey: readStr(metadata, 'targetRouteKey'),
      status: normalizeCollabStatus(readStr(metadata, 'status'), fallbackStatus),
      question: readStr(metadata, 'instruction') ?? readStr(metadata, 'question') ?? (isRequestOnly ? strippedBody : undefined),
      rawReply: isRequestOnly ? undefined : (readStr(metadata, 'replyText') ?? (strippedBody || undefined)),
      errorReason: readStr(metadata, 'errorMessage') ?? readStr(metadata, 'revokedReason'),
      delegationId: readStr(metadata, 'delegationId'),
      delegationConversationId: readStr(metadata, 'delegationConversationId'),
      collabRunId: readStr(metadata, 'collabRunId') ?? readStr(metadata, 'runId'),
      collabThreadId: readStr(metadata, 'collabThreadId'),
      topicKey: readStr(metadata, 'topicKey'),
      topicLabel: readStr(metadata, 'topicLabel'),
      turnIndex: readNum(metadata, 'turnIndex'),
      requestId: readStr(metadata, 'requestId'),
      correlationId: readStr(metadata, 'correlationId'),
      auditId: readStr(metadata, 'auditId'),
      forwardedAttachmentCount: readNum(metadata, 'forwardedAttachmentCount'),
      outputArtifactCount: readNum(metadata, 'outputArtifactCount'),
      mediaDeliveryStatus: readMediaDeliveryStatus(metadata),
      unsupportedMediaReason: readStr(metadata, 'unsupportedMediaReason')
    }
  }

  return null
}

export function extractExternalAttachments(markdown: string): {
  readonly cleanedMarkdown: string
  readonly attachments: readonly ExternalAttachmentPreview[]
} {
  const attachments: ExternalAttachmentPreview[] = []
  let index = 0
  const cleanedMarkdown = markdown.replace(MARKDOWN_IMAGE_RE, (_match, alt: string, url: string) => {
    index += 1
    attachments.push({
      id: `ext-img-${index}`,
      name: alt.trim() || `外链图片 #${index}`,
      url,
      kind: 'image',
      authorized: false
    })
    return `> [外链媒体已按隐私策略默认拦截：${alt.trim() || url}]`
  })
  return { cleanedMarkdown, attachments }
}

export function isLongReadableMarkdown(text: string): boolean {
  if (text.length >= 420) return true
  const headingCount = (text.match(/^#{1,4}\s+/gm) ?? []).length
  const hasTable = /\|.+\|\s*\n\s*\|?[\s:-]+\|/.test(text)
  const hasCodeBlock = /```[\s\S]+?```/.test(text)
  return headingCount >= 2 || (headingCount >= 1 && (hasTable || hasCodeBlock))
}

export function formatRichReceiptMessage(receipt: HubRichActionReceipt): string {
  return `\`\`\`botark-rich-receipt\n${JSON.stringify(receipt, null, 2)}\n\`\`\``
}

export function buildRichReceiptSummary(request: InteractiveActionRequest): string {
  const p = request.payload
  switch (p.kind) {
    case 'choice_select':
      return `已选择：${p.selectedText}`
    case 'multi_choice_select':
      return `已多选：${p.optionIds.join('、')}`
    case 'approval_decide':
      return p.decision.startsWith('deny') ? '已拒绝/暂缓该审批请求' : `已批准（${p.decision}）`
    case 'button_click':
      return `已触发动作：${p.buttonActionId}`
    case 'form_submit':
      return `已提交表单（${Object.keys(p.values).length} 项）`
    case 'open_native_session':
      return '已跳转至原生平台会话'
    default:
      return '已完成交互操作'
  }
}

export function formatConversationPreviewText(rawText: string | undefined): string {
  if (!rawText) return '点击查看会话详情'
  const trimmed = rawText.trim()
  if (trimmed.startsWith('```botark-rich-receipt')) {
    const parsed = parseHubMessageContent(trimmed)
    if (parsed.kind === 'rich_receipt') {
      return `[已回传交互] ${parsed.receipt.summary}`
    }
    return '[已回传富交互卡片]'
  }
  if (trimmed.startsWith('```botark-rich')) {
    const titleMatch = /"title"\s*:\s*"([^"]+)"/.exec(trimmed)
    return titleMatch ? `[富交互卡片] ${titleMatch[1]}` : '[富交互卡片]'
  }
  const collab = parseCollaborationProtocolMessage(trimmed)
  if (collab) {
    const statusText =
      collab.status === 'completed'
        ? '已完成'
        : collab.status === 'failed'
          ? '失败'
          : collab.status === 'revoked'
            ? '已撤权'
            : '咨询中'
    return `[协作] ${collab.targetDisplayName} · ${statusText}`
  }
  return trimmed.replace(/^#+\s*/gm, '').replace(/\s+/g, ' ').slice(0, 96)
}

export function parseHubMessageContent(
  rawText: string,
  metadata?: Record<string, unknown>
): ParsedHubMessageContent {
  const receiptMatch = RECEIPT_BLOCK_RE.exec(rawText)
  if (receiptMatch) {
    try {
      const parsed = JSON.parse(receiptMatch[1]!) as Partial<HubRichActionReceipt>
      if (
        parsed.kind === 'botark-rich-receipt' &&
        typeof parsed.envelopeId === 'string' &&
        typeof parsed.summary === 'string'
      ) {
        return {
          kind: 'rich_receipt',
          receipt: {
            kind: 'botark-rich-receipt',
            envelopeId: parsed.envelopeId,
            actionId: parsed.actionId ?? 'action',
            idempotencyKey: parsed.idempotencyKey ?? '',
            routeKey: parsed.routeKey ?? '',
            summary: parsed.summary,
            respondedAtMs: typeof parsed.respondedAtMs === 'number' ? parsed.respondedAtMs : Date.now(),
            actorDeviceId: parsed.actorDeviceId ?? 'web'
          }
        }
      }
    } catch {
      /* fall through */
    }
  }

  const richMatch = RICH_BLOCK_RE.exec(rawText)
  if (richMatch) {
    try {
      const parsed = JSON.parse(richMatch[1]!) as Partial<RichMessageEnvelope>
      if (
        parsed &&
        typeof parsed.envelopeId === 'string' &&
        typeof parsed.hubId === 'string' &&
        typeof parsed.providerId === 'string' &&
        typeof parsed.accountId === 'string' &&
        typeof parsed.botId === 'string' &&
        parsed.component &&
        typeof parsed.component.kind === 'string'
      ) {
        const leadText = rawText.replace(RICH_BLOCK_RE, '').trim()
        return {
          kind: 'rich_card',
          envelope: parsed as RichMessageEnvelope,
          leadText
        }
      }
    } catch {
      /* fall through */
    }
  }

  const collabEvent = parseCollaborationProtocolMessage(rawText, metadata)
  if (collabEvent) {
    return {
      kind: 'collaboration_event',
      event: collabEvent
    }
  }

  const { cleanedMarkdown, attachments } = extractExternalAttachments(rawText)
  if (isLongReadableMarkdown(rawText)) {
    return {
      kind: 'long_markdown',
      markdown: cleanedMarkdown,
      externalAttachments: attachments
    }
  }

  return {
    kind: 'text',
    text: rawText,
    externalAttachments: attachments
  }
}
