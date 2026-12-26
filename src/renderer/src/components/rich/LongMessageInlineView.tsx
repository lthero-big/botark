import { memo, useMemo, useState } from 'react'
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownRight,
  ExternalLink,
  Eye,
  EyeOff,
  ImageOff,
  ListTree,
  Maximize2,
  Search,
  Share2
} from 'lucide-react'
import {
  DEFAULT_LONG_MESSAGE_POLICY,
  buildBotRouteKey,
  isSafeActionUrl,
  resolveInlineExpansion,
  type BotIdentityBadge,
  type BotRouteTuple,
  type LongMessageDisplayPolicy,
  type LongMessageReadingStore,
  type NativeWebFallback,
  type RichMessageEnvelope
} from '@shared/richMessage'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { BotIdentityHeader } from './BotIdentityHeader'
import { RichMessageCard, type RichMessageCardProps } from './RichMessageCard'

export interface ExternalAttachmentPreview {
  readonly id: string
  readonly name: string
  readonly url: string
  readonly kind: 'image' | 'file'
  readonly sizeLabel?: string
  readonly authorized?: boolean
}

export interface LongMessageInlineViewProps {
  readonly route: BotRouteTuple
  readonly conversationId: string
  readonly messageId: string
  readonly markdown: string
  readonly botIdentity?: BotIdentityBadge
  readonly isStreaming?: boolean
  readonly viewport?: 'desktop' | 'mobile'
  readonly policy?: LongMessageDisplayPolicy
  readonly readingStore?: LongMessageReadingStore
  readonly containsPrivateContent?: boolean
  readonly externalAttachments?: readonly ExternalAttachmentPreview[]
  readonly richEnvelopes?: readonly RichMessageEnvelope[]
  readonly nativeSessionFallback?: NativeWebFallback
  /** Optional prefilled in-message search query (highlights all occurrences per block). */
  readonly initialSearchQuery?: string
  readonly onOpenCanvas?: (args: {
    readonly messageId: string
    readonly title: string
    readonly markdown: string
  }) => void
  readonly onCopy?: (text: string) => void
  readonly onQuote?: (snippet: string) => void
  readonly onShare?: (messageId: string) => void
  readonly onOpenNativeSession?: (fallback: NativeWebFallback) => void
  readonly onDispatchRichAction?: RichMessageCardProps['onDispatchAction']
  readonly onEditOfflineDraft?: RichMessageCardProps['onEditOfflineDraft']
  readonly onRevokeOfflineDraft?: RichMessageCardProps['onRevokeOfflineDraft']
  readonly className?: string
}

interface ParsedHeading {
  readonly id: string
  readonly level: number
  readonly text: string
}

type ParsedBlock =
  | { readonly type: 'heading'; readonly id: string; readonly level: number; readonly text: string }
  | { readonly type: 'code'; readonly lang: string; readonly code: string }
  | { readonly type: 'table'; readonly headers: readonly string[]; readonly rows: ReadonlyArray<readonly string[]> }
  | { readonly type: 'list'; readonly items: readonly string[] }
  | { readonly type: 'paragraph'; readonly text: string }

function slugifyHeading(text: string, idx: number): string {
  const base = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 48)
  return `sec-${idx}-${base || 'section'}`
}

function parseLightweightMarkdown(markdown: string): {
  readonly blocks: readonly ParsedBlock[]
  readonly headings: readonly ParsedHeading[]
} {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const blocks: ParsedBlock[] = []
  const headings: ParsedHeading[] = []
  let i = 0
  let headingIdx = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()
    if (!trimmed) {
      i += 1
      continue
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim()
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '')
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') })
      continue
    }

    // Heading
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (hMatch) {
      const level = hMatch[1]!.length
      const text = hMatch[2]!.trim()
      const id = slugifyHeading(text, ++headingIdx)
      headings.push({ id, level, text })
      blocks.push({ type: 'heading', id, level, text })
      i += 1
      continue
    }

    // Markdown table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1] ?? '')
    ) {
      const parseCells = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim())
      const headers = parseCells(trimmed)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim()) {
        rows.push(parseCells(lines[i]!))
        i += 1
      }
      blocks.push({ type: 'table', headers, rows })
      continue
    }

    // Unordered/ordered list
    if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^(?:[-*+]|\d+\.)\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^(?:[-*+]|\d+\.)\s+/, ''))
        i += 1
      }
      blocks.push({ type: 'list', items })
      continue
    }

    // Paragraph
    const paraLines: string[] = [trimmed]
    i += 1
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() &&
      !(lines[i] ?? '').trim().startsWith('```') &&
      !/^#{1,4}\s+/.test((lines[i] ?? '').trim()) &&
      !/^(?:[-*+]|\d+\.)\s+/.test((lines[i] ?? '').trim())
    ) {
      paraLines.push((lines[i] ?? '').trim())
      i += 1
    }
    blocks.push({ type: 'paragraph', text: paraLines.join(' ') })
  }

  return { blocks, headings }
}

function renderInlineSafeText(
  text: string,
  platformId: BotRouteTuple['providerId'],
  searchQuery: string
) {
  // Split Markdown links `[label](url)` while rejecting unsafe schemes via `isSafeActionUrl`.
  const tokenRe = /\[([^\]]+)\]\(([^)]+)\)/g
  const parts: Array<string | { label: string; url: string }> = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) parts.push(text.slice(lastIndex, match.index))
    parts.push({ label: match[1]!, url: match[2]! })
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) parts.push(text.slice(lastIndex))

  const q = searchQuery.trim().toLowerCase()

  return parts.map((part, idx) => {
    if (typeof part === 'object') {
      if (isSafeActionUrl(part.url, platformId)) {
        return (
          <a
            key={idx}
            href={part.url}
            target="_blank"
            rel="noreferrer noopener"
            className="font-medium text-accent-600 underline underline-offset-2 hover:text-accent-700"
          >
            {part.label}
          </a>
        )
      }
      return (
        <span key={idx} className="rounded bg-sunken px-1 text-ink-muted" title="已拦截不安全链接">
          {part.label}
        </span>
      )
    }

    if (!q) return <span key={idx}>{part}</span>
    const lower = part.toLowerCase()
    if (!lower.includes(q)) return <span key={idx}>{part}</span>

    const chunks: Array<{ text: string; hit: boolean }> = []
    let cursor = 0
    let pos = lower.indexOf(q, cursor)
    while (pos !== -1) {
      if (pos > cursor) {
        chunks.push({ text: part.slice(cursor, pos), hit: false })
      }
      chunks.push({ text: part.slice(pos, pos + q.length), hit: true })
      cursor = pos + q.length
      pos = lower.indexOf(q, cursor)
    }
    if (cursor < part.length) {
      chunks.push({ text: part.slice(cursor), hit: false })
    }

    return (
      <span key={idx}>
        {chunks.map((chunk, chunkIdx) =>
          chunk.hit ? (
            <mark
              key={chunkIdx}
              data-search-hit
              className="rounded bg-status-attention/25 px-0.5 text-ink"
            >
              {chunk.text}
            </mark>
          ) : (
            <span key={chunkIdx}>{chunk.text}</span>
          )
        )}
      </span>
    )
  })
}

/**
 * AC-8B Long-Message Inline Reader + Rich Interactive Coexistence View:
 * - Defaults to full inline expansion in the chat stream (ChatGPT-style reading flow).
 * - Never forces 340px collapse or Canvas redirect; keeps Canvas & native web as optional entries.
 * - Supports global/conversation collapse threshold, per-message manual toggle, persisted reading
 *   state + scroll anchor restoration, streaming, TOC, code blocks, tables, in-message search,
 *   font size & line-width controls, 375/390px mobile layout, and strict media/privacy gates.
 */
export const LongMessageInlineView = memo(function LongMessageInlineView(
  props: LongMessageInlineViewProps
) {
  const scopeInstanceKey = `${buildBotRouteKey(props.route)}::${props.conversationId}::${props.messageId}`
  return <LongMessageInlineViewInner key={scopeInstanceKey} {...props} />
})

function LongMessageInlineViewInner({
  route,
  conversationId,
  messageId,
  markdown,
  botIdentity,
  isStreaming = false,
  viewport = 'desktop',
  policy,
  readingStore,
  containsPrivateContent = false,
  externalAttachments,
  richEnvelopes,
  nativeSessionFallback,
  initialSearchQuery = '',
  onOpenCanvas,
  onCopy,
  onQuote,
  onShare,
  onOpenNativeSession,
  onDispatchRichAction,
  onEditOfflineDraft,
  onRevokeOfflineDraft,
  className
}: LongMessageInlineViewProps) {
  const isMobile = viewport === 'mobile'
  const effectivePolicy =
    policy ??
    readingStore?.getEffectivePolicy(route, conversationId) ??
    DEFAULT_LONG_MESSAGE_POLICY
  const persisted = readingStore?.getMessageState(route, conversationId, messageId)

  const [manualExpanded, setManualExpanded] = useState<boolean | undefined>(
    persisted?.manualExpanded
  )
  const [activeAnchor, setActiveAnchor] = useState<string | undefined>(persisted?.scrollAnchorId)
  const [privateRevealed, setPrivateRevealed] = useState<boolean>(
    Boolean(persisted?.privateRevealed)
  )
  const [fontSize, setFontSize] = useState<'sm' | 'md' | 'lg'>(effectivePolicy.fontSize)
  const [contentWidth, setContentWidth] = useState<'comfortable' | 'wide'>(
    effectivePolicy.contentWidth
  )
  const [searchOpen, setSearchOpen] = useState(Boolean(initialSearchQuery))
  const [searchQuery, setSearchQuery] = useState(initialSearchQuery)
  const [tocOpen, setTocOpen] = useState(false)
  const [copiedCodeIdx, setCopiedCodeIdx] = useState<number | null>(null)
  const [copiedAll, setCopiedAll] = useState(false)
  const [approvedMediaIds, setApprovedMediaIds] = useState<ReadonlySet<string>>(new Set())

  const expansion = resolveInlineExpansion({
    textLength: markdown.length,
    policy: effectivePolicy,
    manualExpanded,
    isStreaming
  })

  const { blocks, headings } = useMemo(() => parseLightweightMarkdown(markdown), [markdown])
  const articleTitle = headings[0]?.text ?? '对话长文'
  const routeKey = buildBotRouteKey(route)

  const fontSizeCls =
    fontSize === 'sm'
      ? 'text-[13px] leading-[1.62]'
      : fontSize === 'lg'
        ? 'text-[16px] leading-[1.78]'
        : 'text-[14.5px] leading-[1.7]'

  const widthCls = isMobile
    ? 'max-w-full'
    : contentWidth === 'wide'
      ? 'max-w-[920px]'
      : 'max-w-[720px]'

  const toggleExpand = () => {
    const next = !expansion.isExpanded
    setManualExpanded(next)
    readingStore?.setManualExpanded(route, conversationId, messageId, next)
  }

  const selectAnchor = (anchorId: string) => {
    setActiveAnchor(anchorId)
    readingStore?.saveScrollAnchor(route, conversationId, messageId, { scrollAnchorId: anchorId })
  }

  const togglePrivateReveal = () => {
    const next = !privateRevealed
    setPrivateRevealed(next)
    readingStore?.setPrivateRevealed(route, conversationId, messageId, next)
  }

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return 0
    return markdown.toLowerCase().split(q).length - 1
  }, [markdown, searchQuery])

  return (
    <article
      data-long-message-inline={messageId}
      data-route-key={routeKey}
      data-expanded={String(expansion.isExpanded)}
      data-viewport={viewport}
      data-scroll-anchor={activeAnchor ?? ''}
      className={cn(
        'flex w-full flex-col gap-3 rounded-2xl border border-line bg-surface shadow-soft',
        widthCls,
        isMobile ? 'p-3' : 'p-4',
        className
      )}
    >
      {/* Top disambiguation + lightweight controls */}
      <div className="flex flex-col gap-2 border-b border-line/80 pb-2.5">
        <BotIdentityHeader route={route} identity={botIdentity} viewport={viewport} />

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-muted">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 font-medium text-ink-secondary">
              <BookOpen className="size-3.5 text-accent-600" aria-hidden />
              <span>{articleTitle}</span>
            </span>
            <span className="tabular-nums">{markdown.length} 字</span>
            {isStreaming && (
              <span
                data-streaming-badge
                className="rounded-full bg-accent-50 px-2 py-0.5 text-[10.5px] font-medium text-accent-700"
              >
                流式生成中…
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {headings.length >= 2 && (
              <button
                type="button"
                aria-expanded={tocOpen}
                onClick={() => setTocOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-full border border-line bg-main px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover"
              >
                <ListTree className="size-3" aria-hidden />
                目录 ({headings.length})
              </button>
            )}
            <button
              type="button"
              aria-pressed={searchOpen}
              onClick={() => setSearchOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-full border border-line bg-main px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover"
            >
              <Search className="size-3" aria-hidden />
              搜索
            </button>
            <button
              type="button"
              onClick={() =>
                setFontSize((prev) => (prev === 'sm' ? 'md' : prev === 'md' ? 'lg' : 'sm'))
              }
              className="rounded-full border border-line bg-main px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover"
              title="切换字号"
            >
              A {fontSize.toUpperCase()}
            </button>
            {!isMobile && (
              <button
                type="button"
                onClick={() =>
                  setContentWidth((prev) => (prev === 'comfortable' ? 'wide' : 'comfortable'))
                }
                className="rounded-full border border-line bg-main px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover"
              >
                {contentWidth === 'wide' ? '标准宽度' : '宽幅阅读'}
              </button>
            )}
            {expansion.canToggleCollapse && (
              <button
                type="button"
                data-toggle-collapse
                onClick={toggleExpand}
                className="inline-flex items-center gap-0.5 rounded-full border border-line bg-main px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-hover"
              >
                {expansion.isExpanded ? (
                  <>
                    <ChevronUp className="size-3" aria-hidden />
                    收起长文
                  </>
                ) : (
                  <>
                    <ChevronDown className="size-3" aria-hidden />
                    展开全文
                  </>
                )}
              </button>
            )}
            {onOpenCanvas && (
              <button
                type="button"
                data-optional-canvas-btn
                onClick={() => onOpenCanvas({ messageId, title: articleTitle, markdown })}
                className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-main px-2.5 py-1 text-[11px] font-medium text-accent-600 hover:bg-hover"
              >
                <Maximize2 className="size-3" aria-hidden />
                在 Canvas 查看
              </button>
            )}
          </div>
        </div>

        {/* Optional in-message search */}
        {searchOpen && (
          <div className="flex items-center gap-2 rounded-xl bg-sunken/70 px-2.5 py-1.5">
            <Search className="size-3.5 text-ink-muted" aria-hidden />
            <input
              type="search"
              aria-label="在消息内搜索"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索当前长文关键词…"
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink outline-none"
            />
            {searchQuery.trim() && (
              <span className="shrink-0 text-[11px] text-ink-muted">{searchMatches} 处匹配</span>
            )}
          </div>
        )}

        {/* Optional inline TOC with persisted scroll anchors */}
        {tocOpen && headings.length >= 2 && (
          <nav aria-label="文章目录" className="rounded-xl bg-sunken/60 p-2.5 text-[12px]">
            <ul className="flex flex-col gap-1">
              {headings.map((h) => (
                <li key={h.id} style={{ paddingLeft: `${(h.level - 1) * 12}px` }}>
                  <a
                    href={`#${h.id}`}
                    onClick={() => selectAnchor(h.id)}
                    className={cn(
                      'hover:text-accent-600 hover:underline',
                      activeAnchor === h.id ? 'font-semibold text-accent-700' : 'text-ink-secondary'
                    )}
                  >
                    {h.text}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </div>

      {/* Privacy shield: never expand private/sensitive content uncontrolled */}
      {containsPrivateContent && !privateRevealed ? (
        <div
          data-privacy-shield
          className="flex flex-col items-start gap-2 rounded-xl border border-status-attention/35 bg-status-attention/8 p-3 text-[12.5px] text-status-attention-ink"
        >
          <div className="flex items-center gap-1.5 font-medium">
            <EyeOff className="size-4" aria-hidden />
            <span>该消息包含受控隐私/敏感信息，默认已遮罩</span>
          </div>
          <Button size="sm" variant="secondary" onClick={togglePrivateReveal}>
            <Eye className="size-3.5" aria-hidden />
            手动确认展开隐私内容
          </Button>
        </div>
      ) : !expansion.isExpanded ? (
        <div
          data-collapsed-preview
          className="flex flex-col gap-2 rounded-xl bg-sunken/50 p-3 text-[13px] text-ink-secondary"
        >
          <p className="line-clamp-3">{markdown.slice(0, 240)}…</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" onClick={toggleExpand}>
              展开全部 {markdown.length} 字
            </Button>
            {onOpenCanvas && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onOpenCanvas({ messageId, title: articleTitle, markdown })}
              >
                在 Canvas 查看
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div data-full-inline-body className={cn('flex flex-col gap-3 text-ink', fontSizeCls)}>
          {blocks.map((block, idx) => {
            switch (block.type) {
              case 'heading':
                return (
                  <h3
                    key={block.id}
                    id={block.id}
                    onClick={() => selectAnchor(block.id)}
                    className={cn(
                      'scroll-mt-4 font-semibold tracking-tight text-ink',
                      block.level === 1
                        ? 'text-[18px]'
                        : block.level === 2
                          ? 'text-[16px]'
                          : 'text-[14.5px]'
                    )}
                  >
                    {renderInlineSafeText(block.text, route.providerId, searchQuery)}
                  </h3>
                )
              case 'code':
                return (
                  <div
                    key={idx}
                    className="overflow-hidden rounded-xl border border-line bg-sunken/70"
                  >
                    <div className="flex items-center justify-between border-b border-line px-3 py-1.5 text-[11px] text-ink-muted">
                      <span className="font-mono">{block.lang || 'code'}</span>
                      <button
                        type="button"
                        onClick={() => {
                          onCopy?.(block.code)
                          setCopiedCodeIdx(idx)
                        }}
                        className="inline-flex items-center gap-1 hover:text-ink"
                      >
                        {copiedCodeIdx === idx ? (
                          <Check className="size-3 text-status-online" aria-hidden />
                        ) : (
                          <Copy className="size-3" aria-hidden />
                        )}
                        <span>{copiedCodeIdx === idx ? '已复制' : '复制代码'}</span>
                      </button>
                    </div>
                    <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-5 text-ink">
                      <code>{block.code}</code>
                    </pre>
                  </div>
                )
              case 'table':
                return (
                  <div
                    key={idx}
                    className="w-full overflow-x-auto rounded-xl border border-line bg-main"
                  >
                    <table className="w-full min-w-[320px] border-collapse text-left text-[12.5px]">
                      <thead className="bg-sunken/70 text-ink-secondary">
                        <tr>
                          {block.headers.map((h, hIdx) => (
                            <th key={hIdx} className="border-b border-line px-3 py-2 font-semibold">
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {block.rows.map((row, rIdx) => (
                          <tr key={rIdx}>
                            {row.map((cell, cIdx) => (
                              <td key={cIdx} className="px-3 py-2 text-ink">
                                {renderInlineSafeText(cell, route.providerId, searchQuery)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              case 'list':
                return (
                  <ul key={idx} className="list-disc space-y-1 pl-5 text-ink">
                    {block.items.map((item, itemIdx) => (
                      <li key={itemIdx}>{renderInlineSafeText(item, route.providerId, searchQuery)}</li>
                    ))}
                  </ul>
                )
              case 'paragraph':
                return (
                  <p key={idx} className="break-words [overflow-wrap:anywhere]">
                    {renderInlineSafeText(block.text, route.providerId, searchQuery)}
                  </p>
                )
            }
          })}
        </div>
      )}

      {/* External attachments: NEVER auto-load unauthorized remote media; render real img/link only once authorized */}
      {externalAttachments && externalAttachments.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label="外部附件与图片">
          {externalAttachments.map((att) => {
            const safeUrl = isSafeActionUrl(att.url, route.providerId)
            const canRender =
              safeUrl &&
              (approvedMediaIds.has(att.id) ||
                (Boolean(att.authorized) &&
                  Boolean(effectivePolicy.autoLoadAuthorizedExternalMedia)))
            return (
              <li
                key={att.id}
                data-external-attachment={att.id}
                data-auto-loaded={String(canRender)}
                className="flex flex-col gap-2 rounded-xl border border-line bg-sunken/45 px-3 py-2 text-[12px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    {!canRender && (
                      <ImageOff className="size-4 shrink-0 text-ink-muted" aria-hidden />
                    )}
                    <div className="min-w-0">
                      <p className="truncate font-medium text-ink">{att.name}</p>
                      <p className="text-[11px] text-ink-muted">
                        {!safeUrl
                          ? '已拦截不安全外链协议'
                          : canRender
                            ? '已获授权加载'
                            : '默认不自动加载未授权外部附件/图片'}
                        {att.sizeLabel ? ` · ${att.sizeLabel}` : ''}
                      </p>
                    </div>
                  </div>
                  {safeUrl && !canRender && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        setApprovedMediaIds((prev) => new Set([...prev, att.id]))
                      }
                    >
                      手动加载
                    </Button>
                  )}
                  {canRender && att.kind === 'file' && (
                    <a
                      href={att.url}
                      target="_blank"
                      rel="noreferrer noopener"
                      data-authorized-external-file
                      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line-strong bg-main px-2.5 py-1 text-[11.5px] font-medium text-accent-600 hover:bg-hover"
                    >
                      <ExternalLink className="size-3" aria-hidden />
                      打开安全附件
                    </a>
                  )}
                </div>
                {canRender && att.kind === 'image' && (
                  <img
                    src={att.url}
                    alt={att.name}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    data-authorized-external-image
                    className="max-h-64 w-full rounded-lg border border-line bg-main object-contain"
                  />
                )}
              </li>
            )
          })}
        </ul>
      )}

      {/* Coexisting Rich Interactive Cards below/alongside the full inline article */}
      {richEnvelopes && richEnvelopes.length > 0 && (
        <div className="flex flex-col gap-2.5 pt-1" data-coexisting-rich-cards>
          {richEnvelopes.map((env) => (
            <RichMessageCard
              key={`${buildBotRouteKey(env)}::${env.envelopeId}`}
              envelope={env}
              viewport={viewport}
              onDispatchAction={onDispatchRichAction}
              onOpenNativeSession={onOpenNativeSession}
              onEditOfflineDraft={onEditOfflineDraft}
              onRevokeOfflineDraft={onRevokeOfflineDraft}
            />
          ))}
        </div>
      )}

      {/* Footer action strip: Copy / Quote / Share / Optional Native Web */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/80 pt-2 text-[11.5px] text-ink-muted">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              onCopy?.(markdown)
              setCopiedAll(true)
            }}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-hover hover:text-ink"
          >
            {copiedAll ? <Check className="size-3 text-status-online" /> : <Copy className="size-3" />}
            <span>{copiedAll ? '已复制' : '复制'}</span>
          </button>
          <button
            type="button"
            onClick={() => onQuote?.(markdown.slice(0, 140))}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-hover hover:text-ink"
          >
            <CornerDownRight className="size-3" />
            <span>引用</span>
          </button>
          <button
            type="button"
            onClick={() => onShare?.(messageId)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-hover hover:text-ink"
          >
            <Share2 className="size-3" />
            <span>分享</span>
          </button>
        </div>

        {nativeSessionFallback &&
          onOpenNativeSession &&
          isSafeActionUrl(nativeSessionFallback.url, route.providerId) && (
          <button
            type="button"
            onClick={() => onOpenNativeSession(nativeSessionFallback)}
            className="inline-flex items-center gap-1 rounded-full border border-line bg-main px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <ExternalLink className="size-3 text-accent-600" aria-hidden />
            <span>{nativeSessionFallback.label}</span>
          </button>
        )}
      </div>
    </article>
  )
}
