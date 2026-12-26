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
  return trimmed.replace(/^#+\s*/gm, '').replace(/\s+/g, ' ').slice(0, 96)
}

export function parseHubMessageContent(rawText: string): ParsedHubMessageContent {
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
      /* fall through to plain text */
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
      /* fall through to plain text */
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
