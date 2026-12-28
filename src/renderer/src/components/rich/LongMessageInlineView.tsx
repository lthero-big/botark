import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import {
  ArrowUp,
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
  Info,
  Link2,
  ListTree,
  Maximize2,
  Search,
  Share2,
  ShieldAlert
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
import {
  MarkdownText,
  buildSequentialHeadingId,
  stripInlineMarkdownSyntax
} from '@/components/chat/MarkdownText'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import {
  estimateReadingMetrics,
  readingFontSizeClass,
  resolveLongMessageAlignment,
  type LongMessageDisplayResolution,
  type ReadingFontSize,
  type ReadingWidth
} from '@/lib/longMessageReading'
import { useReadingPrefsStore } from '@/store/readingPrefsStore'
import { BotIdentityHeader, formatBotIdentityTooltip } from './BotIdentityHeader'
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
  readonly conversationKind?: 'dm' | 'group' | 'delegation'
  readonly showFullIdentityHeader?: boolean
  readonly quoteVersion?: number
  readonly isStreaming?: boolean
  readonly viewport?: 'desktop' | 'mobile'
  readonly policy?: LongMessageDisplayPolicy
  readonly readingStore?: LongMessageReadingStore
  /**
   * Optional shared display state resolved via `resolveLongMessageDisplayState`
   * (e.g. from `useReadingPrefsStore` for unified Local + Hub reading prefs & sensitive shield).
   */
  readonly readingDisplayState?: LongMessageDisplayResolution
  /** Syncs font size / width / alignment / TOC visibility from global `useReadingPrefsStore` when true. */
  readonly syncGlobalReadingPrefs?: boolean
  readonly showInlineToc?: boolean
  readonly suppressWorkspaceImages?: boolean
  readonly onLinkClick?: (href: string, label: string) => boolean
  readonly onFileLinkClick?: (path: string, label: string) => void
  readonly onToggleExpand?: (nextExpanded: boolean) => void
  readonly containsPrivateContent?: boolean
  readonly externalAttachments?: readonly ExternalAttachmentPreview[]
  readonly richEnvelopes?: readonly RichMessageEnvelope[]
  readonly nativeSessionFallback?: NativeWebFallback
  /** Optional prefilled in-message search query (highlights all occurrences per block). */
  readonly initialSearchQuery?: string
  /** Hide built-in bottom copy/quote/share bar when the parent renders the unified `MessageActionBar`. */
  readonly hideFooterActions?: boolean
  readonly onOpenCanvas?: (args: {
    readonly messageId: string
    readonly title: string
    readonly markdown: string
  }) => void
  readonly onInspectRoute?: () => void
  readonly onCopy?: (text: string) => void
  readonly onCopyLink?: () => void
  readonly copyLinkDisabled?: boolean
  readonly copyLinkDisabledReason?: string
  readonly onQuote?: (snippet: string) => void
  readonly onShare?: (messageId: string) => void
  readonly onOpenNativeSession?: (fallback: NativeWebFallback) => void
  readonly onDispatchRichAction?: RichMessageCardProps['onDispatchAction']
  readonly onEditOfflineDraft?: RichMessageCardProps['onEditOfflineDraft']
  readonly onRevokeOfflineDraft?: RichMessageCardProps['onRevokeOfflineDraft']
  readonly onContentWidthChange?: (width: 'comfortable' | 'wide') => void
  readonly onContextMenu?: (e: ReactMouseEvent<HTMLElement>) => void
  readonly onPointerDown?: (e: ReactPointerEvent<HTMLElement>) => void
  readonly onPointerMove?: (e: ReactPointerEvent<HTMLElement>) => void
  readonly onPointerUp?: (e: ReactPointerEvent<HTMLElement>) => void
  readonly onPointerCancel?: (e: ReactPointerEvent<HTMLElement>) => void
  readonly className?: string
}

interface ParsedHeading {
  readonly id: string
  readonly level: number
  readonly text: string
}

function extractLongDocHeadings(markdown: string, messageId: string): readonly ParsedHeading[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const headings: ParsedHeading[] = []
  let inFence = false
  let headingIdx = 0

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (!hMatch) continue
    const level = hMatch[1]!.length
    const rawText = hMatch[2]!.trim()
    const cleanText = stripInlineMarkdownSyntax(rawText)
    const id = buildSequentialHeadingId(rawText, ++headingIdx, messageId)
    headings.push({ id, level, text: cleanText || rawText })
  }

  return headings
}

function toInternalFontSize(size: ReadingFontSize): 'sm' | 'md' | 'lg' {
  if (size === 'compact') return 'sm'
  if (size === 'large') return 'lg'
  return 'md'
}

function toReadingFontSize(size: 'sm' | 'md' | 'lg'): ReadingFontSize {
  if (size === 'sm') return 'compact'
  if (size === 'lg') return 'large'
  return 'comfortable'
}

/**
 * Canonical Unified Long-Message Inline Reader (shared across Local `MessageBubble`
 * and Hub `LunaChatPane`):
 * - Reuses the safe full-featured `MarkdownText` renderer.
 * - Defaults to full inline expansion & left-alignment with standard Bot bubbles;
 *   respects global/conversation reading preferences, sensitive credential guard,
 *   TOC, in-message search, and optional Canvas.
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
  conversationKind = 'dm',
  showFullIdentityHeader = false,
  quoteVersion,
  isStreaming = false,
  viewport = 'desktop',
  policy,
  readingStore,
  readingDisplayState,
  syncGlobalReadingPrefs = false,
  showInlineToc,
  suppressWorkspaceImages = false,
  onLinkClick,
  onFileLinkClick,
  onToggleExpand,
  containsPrivateContent = false,
  externalAttachments,
  richEnvelopes,
  nativeSessionFallback,
  initialSearchQuery = '',
  hideFooterActions = false,
  onOpenCanvas,
  onInspectRoute,
  onCopy,
  onCopyLink,
  copyLinkDisabled = false,
  copyLinkDisabledReason,
  onQuote,
  onShare,
  onOpenNativeSession,
  onDispatchRichAction,
  onEditOfflineDraft,
  onRevokeOfflineDraft,
  onContentWidthChange,
  onContextMenu,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  className
}: LongMessageInlineViewProps) {
  useDesktopLocale()
  const isMobile = viewport === 'mobile'
  const globalReadingPrefs = useReadingPrefsStore((s) => s.global)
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
  const [localFontSizeOverride, setLocalFontSizeOverride] = useState<'sm' | 'md' | 'lg' | null>(null)
  const [localWidthOverride, setLocalWidthOverride] = useState<'comfortable' | 'wide' | null>(null)
  const [searchOpen, setSearchOpen] = useState(Boolean(initialSearchQuery))
  const [searchQuery, setSearchQuery] = useState(initialSearchQuery)
  const [tocOpen, setTocOpen] = useState(false)
  const [copiedAll, setCopiedAll] = useState(false)
  const [copiedLink, setCopiedLink] = useState(false)
  const [approvedMediaIds, setApprovedMediaIds] = useState<ReadonlySet<string>>(new Set())
  const articleRef = useRef<HTMLElement>(null)

  const baseExpansion = resolveInlineExpansion({
    textLength: markdown.length,
    policy: effectivePolicy,
    manualExpanded,
    isStreaming
  })

  const isExpanded = readingDisplayState ? readingDisplayState.expanded : baseExpansion.isExpanded
  const canToggleCollapse = readingDisplayState
    ? readingDisplayState.canCollapse
    : baseExpansion.canToggleCollapse
  const effectiveReason = readingDisplayState
    ? readingDisplayState.reason
    : isExpanded
      ? 'default_inline'
      : 'global_auto_collapse'
  const effectiveAlignment = readingDisplayState
    ? readingDisplayState.effectiveAlignment
    : syncGlobalReadingPrefs
      ? resolveLongMessageAlignment(globalReadingPrefs.longMessageAlignment)
      : 'left'
  const sensitiveReasons = readingDisplayState?.sensitiveReasons ?? []
  const isSensitiveShieldActive =
    effectiveReason === 'sensitive_guard' && !isExpanded

  const baselineFontSize: 'sm' | 'md' | 'lg' = readingDisplayState
    ? toInternalFontSize(readingDisplayState.effectiveFontSize)
    : syncGlobalReadingPrefs
      ? toInternalFontSize(globalReadingPrefs.fontSize)
      : effectivePolicy.fontSize
  const fontSize = localFontSizeOverride ?? baselineFontSize

  const baselineReadingWidth: ReadingWidth | null = readingDisplayState
    ? readingDisplayState.effectiveReadingWidth
    : syncGlobalReadingPrefs
      ? globalReadingPrefs.readingWidth
      : null
  const contentWidth: 'comfortable' | 'wide' =
    localWidthOverride ??
    (baselineReadingWidth === 'wide' || baselineReadingWidth === 'full'
      ? 'wide'
      : baselineReadingWidth === 'standard'
        ? 'comfortable'
        : effectivePolicy.contentWidth)

  const tocAllowed =
    showInlineToc ?? (readingDisplayState || syncGlobalReadingPrefs ? globalReadingPrefs.showInlineToc : true)

  const headings = useMemo(() => extractLongDocHeadings(markdown, messageId), [markdown, messageId])
  const metrics = useMemo(() => estimateReadingMetrics(markdown), [markdown])
  const articleTitle = headings[0]?.text ?? desktopCopy('长文', 'Article')
  const routeKey = buildBotRouteKey(route)
  const routeTooltip = useMemo(
    () => formatBotIdentityTooltip(route, botIdentity),
    [route, botIdentity]
  )

  const fontSizeCls = readingFontSizeClass(toReadingFontSize(fontSize))

  const widthCls = isMobile
    ? 'max-w-full'
    : localWidthOverride
      ? localWidthOverride === 'wide'
        ? 'max-w-[920px]'
        : 'max-w-[720px]'
      : baselineReadingWidth === 'wide'
        ? 'max-w-[960px]'
        : baselineReadingWidth === 'full'
          ? 'max-w-none'
          : baselineReadingWidth === 'standard'
            ? 'max-w-[720px]'
            : contentWidth === 'wide'
              ? 'max-w-[920px]'
              : 'max-w-[720px]'

  const controlPillCls = cn(
    'inline-flex items-center gap-1 rounded-full border border-line bg-main text-[11px] text-ink-secondary hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40',
    isMobile ? 'min-h-[34px] px-2.5 py-1' : 'min-h-[26px] px-2 py-0.5'
  )

  const toggleExpand = () => {
    const next = !isExpanded
    if (onToggleExpand) {
      onToggleExpand(next)
    } else {
      setManualExpanded(next)
      readingStore?.setManualExpanded(route, conversationId, messageId, next)
    }
  }

  const selectAnchor = (anchorId: string) => {
    setActiveAnchor(anchorId)
    readingStore?.saveScrollAnchor(route, conversationId, messageId, { scrollAnchorId: anchorId })
  }

  const scrollToArticleTop = useCallback(() => {
    articleRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }, [])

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

  const richCardDensity = showFullIdentityHeader
    ? 'inspector'
    : conversationKind === 'group'
      ? 'chat_group'
      : 'chat_dm'

  return (
    <article
      ref={articleRef}
      data-long-message-inline={messageId}
      data-long-message-state={isExpanded ? 'expanded' : 'collapsed'}
      data-long-message-reason={effectiveReason}
      data-long-message-alignment={effectiveAlignment}
      data-route-key={routeKey}
      data-expanded={String(isExpanded)}
      data-viewport={viewport}
      data-content-width={contentWidth}
      data-scroll-anchor={activeAnchor ?? ''}
      onContextMenu={onContextMenu}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      className={cn(
        'flex w-full min-w-0 flex-col gap-3 rounded-2xl border border-line bg-surface shadow-soft [overflow-anchor:auto]',
        widthCls,
        effectiveAlignment === 'center' && baselineReadingWidth !== 'full' && 'mx-auto',
        isMobile ? 'p-3' : 'p-4',
        className
      )}
    >
      {/* Restrained unified header shared across Local and Hub */}
      <div className="flex flex-col gap-2 border-b border-line/80 pb-2.5">
        {(showFullIdentityHeader || conversationKind === 'group') && (
          <BotIdentityHeader
            route={route}
            identity={botIdentity}
            viewport={viewport}
            density={showFullIdentityHeader ? 'inspector' : 'chat_group'}
          />
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-muted">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className="inline-flex min-w-0 items-center gap-1.5 font-medium text-ink"
              title={routeTooltip}
            >
              <BookOpen className="size-3.5 shrink-0 text-accent-600" aria-hidden />
              <span className="truncate">{articleTitle}</span>
            </span>
            <span className="shrink-0 tabular-nums text-[11px] text-ink-faint">
              {desktopCopy('{0} 字 · 约 {1} 分钟', '{0} chars · ~{1} min', [
                markdown.length,
                metrics.readingMinutes
              ])}
            </span>
            {onInspectRoute && (
              <button
                type="button"
                aria-label={desktopCopy('查看 Bot 与会话详情', 'Inspect bot & conversation details')}
                title={routeTooltip}
                onClick={onInspectRoute}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-ink-faint hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
              >
                <Info className="size-3.5" aria-hidden />
              </button>
            )}
            {isStreaming && (
              <span
                data-streaming-badge
                className="shrink-0 rounded-full bg-accent-50 px-2 py-0.5 text-[10.5px] font-medium text-accent-700"
              >
                {desktopCopy('生成中…', 'Streaming…')}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {isExpanded && tocAllowed && headings.length >= 2 && (
              <button
                type="button"
                aria-expanded={tocOpen}
                onClick={() => setTocOpen((v) => !v)}
                className={controlPillCls}
              >
                <ListTree className="size-3" aria-hidden />
                {desktopCopy('目录 ({0})', 'Contents ({0})', [headings.length])}
              </button>
            )}
            <button
              type="button"
              aria-pressed={searchOpen}
              onClick={() => setSearchOpen((v) => !v)}
              className={controlPillCls}
            >
              <Search className="size-3" aria-hidden />
              {desktopCopy('搜索', 'Search')}
            </button>
            <button
              type="button"
              onClick={() =>
                setLocalFontSizeOverride((prev) => {
                  const cur = prev ?? baselineFontSize
                  return cur === 'sm' ? 'md' : cur === 'md' ? 'lg' : 'sm'
                })
              }
              className={controlPillCls}
              title={desktopCopy('切换字号', 'Cycle font size')}
            >
              A {fontSize.toUpperCase()}
            </button>
            {!isMobile && (
              <button
                type="button"
                data-toggle-width
                onClick={() => {
                  const next = contentWidth === 'wide' ? 'comfortable' : 'wide'
                  setLocalWidthOverride(next)
                  onContentWidthChange?.(next)
                }}
                className={controlPillCls}
              >
                {contentWidth === 'wide' ? desktopCopy('标准宽度', 'Standard width') : desktopCopy('宽幅阅读', 'Wide')}
              </button>
            )}
            {canToggleCollapse && (
              <button
                type="button"
                data-toggle-collapse
                data-action="toggle-long-message"
                aria-expanded={isExpanded}
                onClick={toggleExpand}
                className={cn(controlPillCls, 'font-medium')}
              >
                {isExpanded ? (
                  <>
                    <ChevronUp className="size-3" aria-hidden />
                    {desktopCopy('收起', 'Collapse')}
                  </>
                ) : (
                  <>
                    <ChevronDown className="size-3" aria-hidden />
                    {desktopCopy('展开', 'Expand')}
                  </>
                )}
              </button>
            )}
            {onCopyLink && (
              <button
                type="button"
                data-testid="long-msg-copy-link"
                disabled={copyLinkDisabled}
                aria-disabled={copyLinkDisabled ? 'true' : undefined}
                title={
                  copyLinkDisabled
                    ? (copyLinkDisabledReason ??
                        desktopCopy(
                          '消息尚未同步至 Hub，同步完成后可复制稳定链接',
                          'Sync to Hub before copying a stable link'
                        ))
                    : desktopCopy('复制此消息的稳定链接', 'Copy stable link to this message')
                }
                onClick={() => {
                  if (copyLinkDisabled) return
                  onCopyLink()
                  setCopiedLink(true)
                  setTimeout(() => setCopiedLink(false), 1500)
                }}
                className={cn(
                  controlPillCls,
                  copyLinkDisabled && 'cursor-not-allowed opacity-50'
                )}
              >
                {copiedLink ? (
                  <Check className="size-3 text-status-online" aria-hidden />
                ) : (
                  <Link2 className="size-3" aria-hidden />
                )}
                <span>
                  {copiedLink
                    ? desktopCopy('已复制链接', 'Link copied')
                    : desktopCopy('复制链接', 'Copy link')}
                </span>
              </button>
            )}
            {onOpenCanvas && (
              <button
                type="button"
                data-optional-canvas-btn
                data-action="open-optional-canvas"
                onClick={() => onOpenCanvas({ messageId, title: articleTitle, markdown })}
                className={cn(
                  controlPillCls,
                  'border-line-strong font-medium text-accent-600'
                )}
              >
                <Maximize2 className="size-3" aria-hidden />
                {desktopCopy('在 Canvas 查看', 'Open in Canvas')}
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
              aria-label={desktopCopy('在消息内搜索', 'Search inside message')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={desktopCopy('搜索当前长文关键词…', 'Search within this long message…')}
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink outline-none"
            />
            {searchQuery.trim() && (
              <span className="shrink-0 text-[11px] text-ink-muted">
                {desktopCopy('{0} 处匹配', '{0} matches', [searchMatches])}
              </span>
            )}
          </div>
        )}

        {/* Optional inline TOC with persisted scroll anchors */}
        {isExpanded && tocAllowed && tocOpen && headings.length >= 2 && (
          <nav aria-label={desktopCopy('文章目录', 'Article table of contents')} className="rounded-xl bg-sunken/60 p-2.5 text-[12px]">
            <ul className="flex flex-col gap-1">
              {headings.map((h) => (
                <li key={h.id} style={{ paddingLeft: `${(h.level - 1) * 12}px` }}>
                  <a
                    href={`#${h.id}`}
                    onClick={() => selectAnchor(h.id)}
                    className={cn(
                      'inline-block rounded py-0.5 hover:text-accent-600 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40',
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

      {/* Security Gate 1: Sensitive Credential Guard (never auto-expands without explicit confirmation) */}
      {isSensitiveShieldActive ? (
        <div
          data-sensitive-guard="true"
          className="flex flex-col gap-3 rounded-xl border border-status-attention/35 bg-status-attention/8 px-4 py-3.5 text-[13px] text-ink"
        >
          <div className="flex items-start gap-2.5">
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-status-attention-ink" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-ink">
                {desktopCopy(
                  '检测到疑似敏感凭据或隐私密钥，已默认保护折叠',
                  'Possible credentials or private secrets detected — collapsed for safety'
                )}
              </p>
              <p className="mt-0.5 text-[12px] text-ink-secondary">
                {desktopCopy(
                  '为避免私密内容在聊天流中无控制展开，需由你手动确认后显示全文（共 {0} 字）。',
                  'To prevent uncontrolled exposure in the transcript, confirm before expanding ({0} chars).',
                  [markdown.length]
                )}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-action="confirm-sensitive-expand"
              onClick={toggleExpand}
              className="rounded-full border border-line-strong bg-main px-3 py-1 text-[12px] font-medium text-ink hover:bg-hover"
            >
              {desktopCopy('确认展开查看', 'Confirm & expand')}
            </button>
          </div>
        </div>
      ) : containsPrivateContent && !privateRevealed ? (
        /* Security Gate 2: Explicit Hub privacy shield */
        <div
          data-privacy-shield
          className="flex flex-col items-start gap-2 rounded-xl border border-status-attention/35 bg-status-attention/8 p-3 text-[12.5px] text-status-attention-ink"
        >
          <div className="flex items-center gap-1.5 font-medium">
            <EyeOff className="size-4" aria-hidden />
            <span>{desktopCopy('该消息包含受控隐私/敏感信息，默认已遮罩', 'Contains private content — masked by default')}</span>
          </div>
          <Button size="sm" variant="secondary" onClick={togglePrivateReveal}>
            <Eye className="size-3.5" aria-hidden />
            {desktopCopy('手动确认展开隐私内容', 'Confirm & reveal')}
          </Button>
        </div>
      ) : !isExpanded ? (
        <div
          data-collapsed-preview
          className="flex flex-col gap-2 rounded-xl bg-sunken/50 p-3 text-[13px] text-ink-secondary"
        >
          <p className="line-clamp-3">{stripInlineMarkdownSyntax(markdown.slice(0, 260))}…</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              data-action="expand-long-message"
              onClick={toggleExpand}
            >
              {desktopCopy('展开完整长文（共 {0} 字）', 'Expand full text ({0} chars)', [markdown.length])}
            </Button>
            {onCopyLink && (
              <button
                type="button"
                data-testid="long-msg-copy-link"
                disabled={copyLinkDisabled}
                aria-disabled={copyLinkDisabled ? 'true' : undefined}
                title={
                  copyLinkDisabled
                    ? (copyLinkDisabledReason ??
                        desktopCopy(
                          '消息尚未同步至 Hub，同步完成后可复制稳定链接',
                          'Sync to Hub before copying a stable link'
                        ))
                    : desktopCopy('复制此消息的稳定链接', 'Copy stable link to this message')
                }
                onClick={() => {
                  if (copyLinkDisabled) return
                  onCopyLink()
                  setCopiedLink(true)
                  setTimeout(() => setCopiedLink(false), 1500)
                }}
                className={cn(
                  controlPillCls,
                  copyLinkDisabled && 'cursor-not-allowed opacity-50'
                )}
              >
                {copiedLink ? (
                  <Check className="size-3 text-status-online" aria-hidden />
                ) : (
                  <Link2 className="size-3" aria-hidden />
                )}
                <span>
                  {copiedLink
                    ? desktopCopy('已复制链接', 'Link copied')
                    : desktopCopy('复制链接', 'Copy link')}
                </span>
              </button>
            )}
            {onOpenCanvas && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onOpenCanvas({ messageId, title: articleTitle, markdown })}
              >
                {desktopCopy('在 Canvas 查看', 'Open in Canvas')}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          {sensitiveReasons.length > 0 && (
            <div
              data-sensitive-warning="expanded"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-attention/25 bg-status-attention/8 px-3 py-1.5 text-[11.5px] text-status-attention-ink"
            >
              <span className="inline-flex items-center gap-1.5">
                <ShieldAlert className="size-3.5 shrink-0" aria-hidden />
                {desktopCopy('此长文包含疑似敏感凭据片段，请注意屏幕隐私', 'Contains sensitive credential patterns — review privately')}
              </span>
              <button
                type="button"
                onClick={toggleExpand}
                className="font-medium underline underline-offset-2 hover:opacity-80"
              >
                {desktopCopy('重新折叠保护', 'Re-collapse')}
              </button>
            </div>
          )}

          <div data-full-inline-body
            tabIndex={!isStreaming && !copyLinkDisabled && quoteVersion ? 0 : undefined}
            data-quote-source-message-id={!isStreaming && !copyLinkDisabled && quoteVersion ? messageId : undefined}
            data-quote-version={quoteVersion} className={cn('text-ink', fontSizeCls)}>
            <MarkdownText
              text={markdown}
              searchQuery={searchQuery}
              headingAnchorStyle="sequential"
              headingIdPrefix={messageId}
              onHeadingClick={selectAnchor}
              suppressWorkspaceImages={suppressWorkspaceImages}
              onLinkClick={onLinkClick}
              onFileLinkClick={onFileLinkClick}
              isSafeUrl={onLinkClick ? undefined : (url) => isSafeActionUrl(url, route.providerId)}
              onCopyCode={onCopy}
            />
          </div>

          {markdown.length > 1000 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2 text-[11px] text-ink-muted">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={scrollToArticleTop}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  <ArrowUp className="size-3" aria-hidden />
                  {desktopCopy('回到篇首', 'Back to top')}
                </button>
                {canToggleCollapse && (
                  <button
                    type="button"
                    onClick={toggleExpand}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink"
                  >
                    <ChevronUp className="size-3" aria-hidden />
                    {desktopCopy('收起长文', 'Collapse')}
                  </button>
                )}
              </div>
              {onCopyLink && (
              <button
                type="button"
                data-testid="long-msg-copy-link"
                disabled={copyLinkDisabled}
                aria-disabled={copyLinkDisabled ? 'true' : undefined}
                title={
                  copyLinkDisabled
                    ? (copyLinkDisabledReason ??
                        desktopCopy(
                          '消息尚未同步至 Hub，同步完成后可复制稳定链接',
                          'Sync to Hub before copying a stable link'
                        ))
                    : desktopCopy('复制此消息的稳定链接', 'Copy stable link to this message')
                }
                onClick={() => {
                  if (copyLinkDisabled) return
                  onCopyLink()
                  setCopiedLink(true)
                  setTimeout(() => setCopiedLink(false), 1500)
                }}
                className={cn(
                  controlPillCls,
                  copyLinkDisabled && 'cursor-not-allowed opacity-50'
                )}
              >
                {copiedLink ? (
                  <Check className="size-3 text-status-online" aria-hidden />
                ) : (
                  <Link2 className="size-3" aria-hidden />
                )}
                <span>
                  {copiedLink
                    ? desktopCopy('已复制链接', 'Link copied')
                    : desktopCopy('复制链接', 'Copy link')}
                </span>
              </button>
            )}
            {onOpenCanvas && (
                <button
                  type="button"
                  onClick={() => onOpenCanvas({ messageId, title: articleTitle, markdown })}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  <Maximize2 className="size-3" aria-hidden />
                  <span>{desktopCopy('在 Canvas 查看', 'Open in Canvas')}</span>
                </button>
              )}
            </div>
          )}
        </>
      )}

      {/* External attachments: NEVER auto-load unauthorized remote media; render real img/link only once authorized */}
      {externalAttachments && externalAttachments.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label={desktopCopy('外部附件与图片', 'External attachments')}>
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
                          ? desktopCopy('已拦截不安全外链协议', 'Unsafe external protocol blocked')
                          : canRender
                            ? desktopCopy('已获授权加载', 'Authorized to load')
                            : desktopCopy('默认不自动加载未授权外部附件/图片', 'Unauthorized remote media blocked by default')}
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
                      {desktopCopy('手动加载', 'Load manually')}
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
                      {desktopCopy('打开安全附件', 'Open safe attachment')}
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
              density={richCardDensity}
              onDispatchAction={onDispatchRichAction}
              onOpenNativeSession={onOpenNativeSession}
              onEditOfflineDraft={onEditOfflineDraft}
              onRevokeOfflineDraft={onRevokeOfflineDraft}
            />
          ))}
        </div>
      )}

      {/* Optional Footer action strip (shown standalone; parent may hide when using unified MessageActionBar) */}
      {!hideFooterActions && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/80 pt-2 text-[11.5px] text-ink-muted">
          <div className="flex flex-wrap items-center gap-1.5">
            {onCopy && (
              <button
                type="button"
                onClick={() => {
                  onCopy(markdown)
                  setCopiedAll(true)
                }}
                className="inline-flex min-h-[28px] items-center gap-1 rounded-md px-2 py-1 hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
              >
                {copiedAll ? <Check className="size-3 text-status-online" /> : <Copy className="size-3" />}
                <span>{copiedAll ? desktopCopy('已复制', 'Copied') : desktopCopy('复制', 'Copy')}</span>
              </button>
            )}
            {onCopyLink && (
              <button
                type="button"
                data-testid="long-msg-footer-copy-link"
                disabled={copyLinkDisabled}
                aria-disabled={copyLinkDisabled ? 'true' : undefined}
                title={
                  copyLinkDisabled
                    ? (copyLinkDisabledReason ??
                        desktopCopy(
                          '消息尚未同步至 Hub，同步完成后可复制稳定链接',
                          'Sync to Hub before copying a stable link'
                        ))
                    : desktopCopy('复制消息链接', 'Copy message link')
                }
                onClick={() => {
                  if (copyLinkDisabled) return
                  onCopyLink()
                  setCopiedLink(true)
                  setTimeout(() => setCopiedLink(false), 1500)
                }}
                className={cn(
                  'inline-flex min-h-[28px] items-center gap-1 rounded-md px-2 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40',
                  copyLinkDisabled
                    ? 'cursor-not-allowed opacity-50'
                    : 'hover:bg-hover hover:text-ink'
                )}
              >
                {copiedLink ? (
                  <Check className="size-3 text-status-online" aria-hidden />
                ) : (
                  <Link2 className="size-3" aria-hidden />
                )}
                <span>
                  {copiedLink
                    ? desktopCopy('已复制链接', 'Link copied')
                    : desktopCopy('复制消息链接', 'Copy message link')}
                </span>
              </button>
            )}
            {onQuote && (
              <button
                type="button"
                onClick={() => onQuote(markdown)}
                className="inline-flex min-h-[28px] items-center gap-1 rounded-md px-2 py-1 hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
              >
                <CornerDownRight className="size-3" />
                <span>{desktopCopy('引用', 'Quote')}</span>
              </button>
            )}
            {onShare && (
              <button
                type="button"
                onClick={() => onShare(messageId)}
                className="inline-flex min-h-[28px] items-center gap-1 rounded-md px-2 py-1 hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
              >
                <Share2 className="size-3" />
                <span>{desktopCopy('分享', 'Share')}</span>
              </button>
            )}
          </div>

          {nativeSessionFallback &&
            onOpenNativeSession &&
            isSafeActionUrl(nativeSessionFallback.url, route.providerId) && (
            <button
              type="button"
              onClick={() => onOpenNativeSession(nativeSessionFallback)}
              className="inline-flex min-h-[28px] items-center gap-1 rounded-full border border-line bg-main px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
            >
              <ExternalLink className="size-3 text-accent-600" aria-hidden />
              <span>{nativeSessionFallback.label}</span>
            </button>
          )}
        </div>
      )}
    </article>
  )
}
