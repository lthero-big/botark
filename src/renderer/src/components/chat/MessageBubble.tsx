import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { memo, useCallback, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Clock3,
  Copy,
  CornerDownRight,
  ExternalLink,
  FileText,
  Globe,
  ListTree,
  Loader2,
  Maximize2,
  RotateCw,
  ShieldAlert,
  Wrench
} from 'lucide-react'
import type { DsBotSecretRequestView } from '@shared/ipc'
import {
  isSafeActionUrl,
  mapLegacyWidgetToEnvelope,
  type EnvelopeScopeContext,
  type LegacyWidgetInput,
  type RichMessagePlatformId
} from '@shared/richMessage'
import { DsBotSecretRequestCard } from '@/components/dsbot/DsBotSecretCard'
import { resolveBotIdentity, type ResolvedBotIdentity } from '@/lib/botIdentity'
import { cn } from '@/lib/cn'
import { formatClock } from '@/lib/format'
import {
  estimateReadingMetrics,
  extractMarkdownHeadings,
  readingFontSizeClass,
  readingWidthClass,
  resolveLongMessageDisplayState
} from '@/lib/longMessageReading'
import { platformIcon } from '@/lib/platformIcons'
import { toBotIdentityBadge } from '@/services/desktopRichActionBridge'
import { DEFAULT_LOCAL_HUB_ID, useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'
import { SEND_STILL_PENDING_TEXT } from '@/store/delivery'
import { readingMessageKey, useReadingPrefsStore } from '@/store/readingPrefsStore'
import type { Bot, ChatMessage, ChatOptionWidget, ChatRichWidget, ChatToolCall } from '@/types'
import { getBridge } from '@/lib/bridge'
import { ArkExportDocSvg, ArkHandoffCurveSvg, ArkShieldVaultSvg } from '@/components/ui/ArkGlyphs'
import { DesktopRichCardHost } from './DesktopRichCardHost'
import { MarkdownText } from './MarkdownText'
import { getMessageMedia, MediaPreview, UserAttachmentItem, WorkspaceImage } from './MediaPreview'
import type { NativeDocumentTarget } from './NativeDocumentDialog'
import { SessionInteractiveCard } from './SessionInteractiveCard'
import { triggerShareConversation } from './ShareConversationDialog'
import { t } from '@/lib/i18n'

const ARTICLE_ICON = <FileText className="size-4" aria-hidden />
const OPEN_PANEL_ICON = <Maximize2 className="size-3" />
const OPEN_PANEL_SMALL_ICON = <Maximize2 className="size-3 shrink-0" />
const QUOTE_ICON = <ArkHandoffCurveSvg className="size-3 shrink-0" />
const COPY_ICON = <Copy className="size-3 shrink-0" />
const SHARE_ICON = <ArkExportDocSvg className="size-3 shrink-0" />

interface MessageBubbleProps {
  bot?: Bot
  message: ChatMessage
  /** First bubble of a run from the same sender (gets the tail corner). */
  isFirstInRun: boolean
  /** Last bubble of a run (shows the meta line). */
  isLastInRun: boolean
  /** True while this assistant message is actively receiving streaming deltas. */
  isStreaming?: boolean
  /** Shown in the meta line when a bot has several accounts. */
  accountLabel?: string
  /** Optional pre-resolved canonical 4-tuple sender identity for AC-8A disambiguation. */
  senderIdentity?: ResolvedBotIdentity
  secretByToolCallId?: ReadonlyMap<string, DsBotSecretRequestView>
  onRetry?: (messageId: string) => void
}

function DeliveryState({ message, onRetry }: Pick<MessageBubbleProps, 'message' | 'onRetry'>) {
  switch (message.delivery) {
    case 'sending':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
          <Clock3 className="size-3 shrink-0" aria-hidden /> {t('Sending…')}
        </span>
      )
    case 'accepted':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
          <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden /> {t('Delivered · replying')}
        </span>
      )
    case 'failed':
      return (
        <span className="inline-flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 text-right text-status-error-ink">
          <span className="inline-flex min-w-0 max-w-full items-start gap-1">
            <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden />
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">{message.error ?? t('Not sent')}</span>
          </span>
          {onRetry && (
            <button
              type="button"
              onClick={() => onRetry(message.id)}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1 font-medium underline-offset-2 hover:underline"
            >
              <RotateCw className="size-3 shrink-0" aria-hidden /> {t('Retry')}
            </button>
          )}
        </span>
      )
    case 'no-reply':
      // Delivered: resending would post the message a second time, so say so.
      return (
        <span className="inline-flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 text-right text-status-attention-ink">
          <span className="inline-flex min-w-0 max-w-full items-start gap-1">
            <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden />
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">{message.error ?? t('Delivered, but no reply')}</span>
          </span>
          {onRetry && message.error !== SEND_STILL_PENDING_TEXT && (
            <button
              type="button"
              onClick={() => onRetry(message.id)}
              title={t('Sends the same message again')}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1 font-medium underline-offset-2 hover:underline"
            >
              <RotateCw className="size-3 shrink-0" aria-hidden /> {t('Send again')}
            </button>
          )}
        </span>
      )
    case 'sent':
      return <Check className="size-3 shrink-0" aria-label={t('Sent')} />
    case 'superseded':
      return null
    default:
      return null
  }
}

function ToolChips({ tools }: { tools: ChatToolCall[] }) {
  if (!tools.length) return null
  return (
    <ul className="mb-1.5 flex max-w-[78%] flex-col gap-1" aria-label={t('Tools')}>
      {tools.map((tool) => (
        <li
          key={tool.id}
          className="flex items-center gap-2 rounded-xl border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink-secondary shadow-soft"
        >
          {tool.status === 'running' ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-accent-600" aria-hidden />
          ) : (
            <Wrench className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
          )}
          <span className="min-w-0 flex-1 truncate font-medium text-ink">{tool.name}</span>
          {tool.toolType && tool.toolType !== tool.name && (
            <span className="shrink-0 text-ink-muted">{tool.toolType}</span>
          )}
          <span className="shrink-0 tabular-nums text-ink-muted">
            {tool.status === 'running'
              ? t('Running')
              : tool.status === 'errored'
                ? t('Failed')
                : t('Done')}
          </span>
        </li>
      ))}
      {tools.some((t) => t.summary) && (
        <li className="px-1 text-[11px] text-ink-muted">
          {tools
            .filter((t) => t.summary)
            .map((tool) => tool.summary)
            .join(' · ')}
        </li>
      )}
    </ul>
  )
}

function buildEnvelopeScopeContext(params: {
  botMeta?: Bot
  resolvedIdentity?: ResolvedBotIdentity
  botId: string
  accountId: string
  messageId: string
  createdAt?: number
}): EnvelopeScopeContext {
  const platformId = (params.resolvedIdentity?.platformId ??
    params.botMeta?.platformId ??
    'meta-muse') as RichMessagePlatformId
  return {
    hubId: params.resolvedIdentity?.hubId ?? DEFAULT_LOCAL_HUB_ID,
    accountId: params.accountId,
    botId: params.botId,
    platformId,
    conversationId: params.botId,
    sessionId: params.botMeta?.activeSessionId,
    messageId: params.messageId,
    botIdentity: toBotIdentityBadge(params.botMeta, params.resolvedIdentity),
    nowMs: params.createdAt
  }
}

function RichWidgets({
  widgets,
  botId,
  accountId,
  messageId,
  scopeCtx,
  onOpenDoc
}: {
  widgets: ChatRichWidget[]
  botId: string
  accountId: string
  messageId: string
  scopeCtx: EnvelopeScopeContext
  onOpenDoc: (target: NativeDocumentTarget) => void
}) {
  useDesktopLocale()
  const sendMessage = useBotStore((s) => s.sendMessage)
  if (!widgets.length) return null
  return (
    <ul className="mb-1.5 flex max-w-[85%] flex-col gap-2" aria-label={t('Widgets')}>
      {widgets.map((w, idx) => {
        if (w.kind === 'shopping_results' || w.kind === 'shopping_results_v2') {
          return (
            <li key={w.widgetId} className="rounded-xl border border-line bg-surface p-2.5 shadow-soft">
              <p className="mb-1.5 text-[12px] font-medium text-ink-secondary">{t('Shopping results')}</p>
              <ul className="flex flex-col gap-1.5">
                {w.products.slice(0, 8).map((p, i) => (
                  <li key={`${p.name}-${i}`} className="flex gap-2 text-[12px]">
                    {p.imageUrl && isSafeActionUrl(p.imageUrl, scopeCtx.platformId) ? (
                      <img src={p.imageUrl} alt="" className="size-10 rounded-md object-cover" />
                    ) : null}
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-ink">{p.name}</span>
                      <span className="block text-ink-muted">
                        {[p.price, p.retailer].filter(Boolean).join(' · ')}
                      </span>
                      {p.url ? (
                        isSafeActionUrl(p.url, scopeCtx.platformId) ? (
                          <a
                            href={p.url}
                            target="_blank"
                            rel="noreferrer noopener"
                            className="text-accent-600 underline-offset-2 hover:underline"
                          >
                            {t('Open link')}
                          </a>
                        ) : (
                          <span data-blocked-unsafe-url className="text-[11px] text-ink-muted">
                            {desktopCopy('已拦截不安全链接', 'Blocked unsafe link')}
                          </span>
                        )
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-[11px] text-ink-muted">{t('Read-only — checkout not available in BotArk')}</p>
            </li>
          )
        }
        if (w.kind === 'shopping_cart') {
          return (
            <li key={w.widgetId} className="rounded-xl border border-line bg-surface p-2.5 shadow-soft">
              <p className="mb-1 text-[12px] font-medium text-ink-secondary">
                {t('Shopping cart')}
                {w.retailerName ? ` · ${w.retailerName}` : ''}
              </p>
              <ul className="flex flex-col gap-1 text-[12px]">
                {w.items.slice(0, 12).map((it) => (
                  <li key={it.id} className="flex justify-between gap-2">
                    <span className="truncate text-ink">
                      {it.name} × {it.quantity}
                    </span>
                    {it.linePrice ? <span className="shrink-0 text-ink-muted">{it.linePrice}</span> : null}
                  </li>
                ))}
              </ul>
              {w.subtotal ? (
                <p className="mt-1 text-[12px] font-medium text-ink">
                  {t('Subtotal')}: {w.subtotal}
                </p>
              ) : null}
              <p className="mt-1 text-[11px] text-ink-muted">{t('Read-only — checkout not available in BotArk')}</p>
            </li>
          )
        }
        if (w.kind === 'local_map') {
          return (
            <li key={w.widgetId} className="rounded-xl border border-line bg-surface p-2.5 shadow-soft">
              <p className="mb-1 text-[12px] font-medium text-ink-secondary">{t('Map')}</p>
              {w.places.length ? (
                <ul className="mb-1.5 flex flex-col gap-1 text-[12px]">
                  {w.places.slice(0, 12).map((pl) => (
                    <li key={pl.id}>
                      <span className="font-medium text-ink">{pl.name}</span>
                      <span className="text-ink-muted">
                        {' '}
                        ({pl.latitude.toFixed(4)}, {pl.longitude.toFixed(4)})
                        {pl.category ? ` · ${pl.category}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {w.html ? (
                <iframe
                  title={t('Map')}
                  sandbox=""
                  srcDoc={w.html}
                  className="h-40 w-full rounded-lg border border-line bg-white"
                />
              ) : null}
            </li>
          )
        }
        if (w.kind === 'marketplace_map') {
          return (
            <li key={w.widgetId} className="rounded-xl border border-line bg-surface p-2.5 shadow-soft">
              <p className="mb-1.5 text-[12px] font-medium text-ink-secondary">{t('Marketplace map')}</p>
              <ul className="flex flex-col gap-1.5 text-[12px]">
                {w.listings.slice(0, 12).map((l) => (
                  <li key={l.id} className="flex gap-2">
                    {l.imageUrl && isSafeActionUrl(l.imageUrl, scopeCtx.platformId) ? (
                      <img src={l.imageUrl} alt="" className="size-10 rounded-md object-cover" />
                    ) : null}
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-ink">{l.name}</span>
                      <span className="block text-ink-muted">
                        {[l.price, l.latitude != null ? `${l.latitude.toFixed(3)}, ${l.longitude?.toFixed(3)}` : null]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                      {l.url ? (
                        isSafeActionUrl(l.url, scopeCtx.platformId) ? (
                          <a
                            href={l.url}
                            target="_blank"
                            rel="noreferrer noopener"
                            className="text-accent-600 underline-offset-2 hover:underline"
                          >
                            {t('Open link')}
                          </a>
                        ) : (
                          <span data-blocked-unsafe-url className="text-[11px] text-ink-muted">
                            {desktopCopy('已拦截不安全链接', 'Blocked unsafe link')}
                          </span>
                        )
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-[11px] text-ink-muted">{t('Read-only — checkout not available in BotArk')}</p>
            </li>
          )
        }
        if (w.kind === 'google_search') {
          return <li key={w.widgetId}>
            <iframe title="Google Search" sandbox="allow-popups" srcDoc={w.html}
              referrerPolicy="no-referrer" className="h-24 w-full rounded-lg border border-line" />
          </li>
        }
        if (w.kind === 'html') {
          return (
            <li key={w.widgetId} className="overflow-hidden rounded-xl border border-line bg-surface shadow-soft">
              <div className="flex items-center justify-between border-b border-line px-2.5 py-1.5 text-[12px]">
                <span className="font-medium text-ink-secondary">
                  {t('HTML widget')}
                  {w.downloadable ? ` · ${t('Downloadable')}` : ''}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onOpenDoc({
                      accountId,
                      title: t('HTML widget'),
                      html: w.html,
                      mimeType: 'text/html'
                    })
                  }
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent-600 hover:bg-hover"
                >
                  <Maximize2 className="size-3" />{desktopCopy(" 原生打开", " Open in native viewer")}</button>
              </div>
              <iframe
                title={t('HTML widget')}
                sandbox=""
                srcDoc={w.html}
                className="h-48 w-full bg-white"
              />
            </li>
          )
        }
        if (w.kind === 'slides') {
          return (
            <li key={w.widgetId} className="flex items-center justify-between gap-2 rounded-xl border border-line bg-surface px-3 py-2 shadow-soft">
              <div className="min-w-0">
                <p className="truncate text-[13px] font-medium text-ink">{w.label}</p>
                <p className="truncate text-[12px] text-ink-muted">
                  {t('Slides')} · {w.slug}
                  {w.path ? ` · ${w.path}` : ''}
                </p>
              </div>
              {w.path && (
                <button
                  type="button"
                  onClick={() =>
                    onOpenDoc({
                      accountId,
                      title: w.label,
                      path: w.path
                    })
                  }
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-2.5 py-1 text-[11px] font-medium text-accent-600 hover:bg-active"
                >
                  <Maximize2 className="size-3" />{desktopCopy(" 原生打开", " Open in native viewer")}</button>
              )}
            </li>
          )
        }
        if (w.kind === 'image_options') {
          const envelope = mapLegacyWidgetToEnvelope(w as unknown as LegacyWidgetInput, scopeCtx)
          return (
            <li key={w.widgetId} className="flex flex-col gap-2">
              <div className="rounded-xl border border-line bg-surface p-2.5 shadow-soft">
                <p className="mb-1.5 text-[12px] font-medium text-ink-secondary">
                  {t('Image options')}
                  {w.multiSelect ? ` · ${t('Multi-select')}` : ''}
                </p>
                <ul className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {w.images.slice(0, 12).map((img, i) => {
                    const picked =
                      (w.selectedPath && w.selectedPath === img.path) ||
                      (w.selectedIndices && w.selectedIndices.includes(i))
                    return (
                      <li
                        key={`${img.path}-${i}`}
                        className={
                          picked
                            ? 'overflow-hidden rounded-lg border-2 border-accent-600 bg-accent-50'
                            : 'overflow-hidden rounded-lg border border-line bg-surface-muted'
                        }
                        title={img.path}
                      >
                        <WorkspaceImage
                          part={{
                            kind: 'image',
                            path: img.path,
                            name: img.path.split('/').pop() || img.path,
                            imageId: img.imageId
                          }}
                          accountId={accountId}
                        />
                      </li>
                    )
                  })}
                </ul>
              </div>
              <DesktopRichCardHost envelope={envelope} onOpenDoc={onOpenDoc} />
            </li>
          )
        }
        if (w.kind === 'text_with_button') {
          const envelope = mapLegacyWidgetToEnvelope(w as unknown as LegacyWidgetInput, scopeCtx)
          return (
            <li key={w.widgetId}>
              <DesktopRichCardHost envelope={envelope} onOpenDoc={onOpenDoc} />
            </li>
          )
        }
        if (w.kind === 'generic_list') {
          return (
            <li key={w.widgetId} className="rounded-xl border border-line bg-surface p-2.5 shadow-soft">
              {w.title && <p className="mb-1.5 text-[12px] font-medium text-ink-secondary">{w.title}</p>}
              <ul className="divide-y divide-line text-[12px]">
                {w.items.map((it) => (
                  <li key={it.id} className="flex items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0">
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-ink">{it.title}</span>
                      {it.subtitle && <span className="block truncate text-ink-muted">{it.subtitle}</span>}
                    </span>
                    {it.url ? (
                      isSafeActionUrl(it.url, scopeCtx.platformId) ? (
                        <a
                          href={it.url}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="shrink-0 rounded-full border border-line px-2.5 py-0.5 text-[11px] text-accent-600 hover:bg-hover"
                        >
                          {t('Open link')}
                        </a>
                      ) : (
                        <span data-blocked-unsafe-url className="shrink-0 text-[11px] text-ink-muted">
                          {desktopCopy('已拦截不安全链接', 'Blocked unsafe link')}
                        </span>
                      )
                    ) : it.sendText ? (
                      <button
                        type="button"
                        onClick={() => void sendMessage(botId, it.sendText!)}
                        className="shrink-0 rounded-full border border-line-strong px-2.5 py-0.5 text-[11px] font-medium text-ink hover:bg-hover"
                      >
                        {t('Send')}
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </li>
          )
        }
        if (w.kind === 'voice_options') {
          return (
            <li key={w.widgetId} className="rounded-xl border border-line bg-surface p-2.5 shadow-soft">
              <p className="mb-1.5 text-[12px] font-medium text-ink-secondary">{t('Voice options')}</p>
              <div className="flex flex-wrap gap-1.5">
                {w.voices.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => void sendMessage(botId, v.name)}
                    className={cn(
                      'rounded-full border px-3 py-1 text-[12px] transition-colors',
                      v.selected
                        ? 'border-accent-600 bg-accent-50 font-medium text-accent-600'
                        : 'border-line-strong bg-surface text-ink hover:bg-hover'
                    )}
                    title={v.description}
                  >
                    {v.selected ? `✓ ${v.name}` : v.name}
                  </button>
                ))}
              </div>
            </li>
          )
        }
        if (w.kind === 'markdown') {
          return (
            <InlineMarkdownWidgetCard
              key={w.widgetId}
              widget={w}
              botId={botId}
              accountId={accountId}
              messageId={messageId}
              onOpenDoc={onOpenDoc}
            />
          )
        }
        if (w.kind === 'hotel_results') {
          return (
            <li key={w.widgetId} className="rounded-xl border border-line bg-surface p-2.5 shadow-soft">
              <p className="mb-1.5 text-[12px] font-medium text-ink-secondary">{desktopCopy("酒店推荐", "Hotel recommendation.")}</p>
              <ul className="flex flex-col gap-1.5 text-[12px]">
                {w.hotels.map((h, i) => (
                  <li key={`${h.name}-${i}`} className="flex items-center justify-between gap-2 rounded-lg bg-hover/40 px-2.5 py-1.5">
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-ink">{h.name}</span>
                      <span className="block truncate text-[11px] text-ink-muted">
                        {[h.rating && `★ ${h.rating}`, h.price, h.location].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    {h.url &&
                      (isSafeActionUrl(h.url, scopeCtx.platformId) ? (
                        <a
                          href={h.url}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium text-accent-600 hover:underline"
                        >{desktopCopy("查看 ", "View ")}<ExternalLink className="size-3" />
                        </a>
                      ) : (
                        <span data-blocked-unsafe-url className="shrink-0 text-[11px] text-ink-muted">
                          {desktopCopy('已拦截不安全链接', 'Blocked unsafe link')}
                        </span>
                      ))}
                  </li>
                ))}
              </ul>
            </li>
          )
        }
        if (w.kind === 'idea_cards') {
          return (
            <li key={w.widgetId} className="rounded-xl border border-line bg-surface p-2.5 shadow-soft">
              <p className="mb-1.5 text-[12px] font-medium text-ink-secondary">{desktopCopy("灵感卡片", "An inspiration card.")}</p>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {w.cards.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => void sendMessage(botId, c.prompt || c.title)}
                    className="flex flex-col items-start rounded-lg border border-line bg-hover/30 p-2 text-left transition-colors hover:bg-hover"
                  >
                    <span className="text-[12.5px] font-medium text-ink">{c.title}</span>
                    {c.subtitle && <span className="mt-0.5 line-clamp-2 text-[11px] text-ink-muted">{c.subtitle}</span>}
                  </button>
                ))}
              </div>
            </li>
          )
        }
        if (w.kind === 'grok_form') {
          const envelope = mapLegacyWidgetToEnvelope(w as unknown as LegacyWidgetInput, scopeCtx)
          return (
            <li key={w.widgetId}>
              <DesktopRichCardHost envelope={envelope} onOpenDoc={onOpenDoc} />
            </li>
          )
        }
        if (w.kind === 'session_card') {
          return (
            <SessionInteractiveCard
              key={JSON.stringify([accountId, messageId, w.widgetId])}
              widget={w}
              accountId={accountId}
              botId={botId}
              messageId={messageId}
            />
          )
        }
        // Unknown / unsupported provider widget -> safe degradation card + one-click native link
        const unknownInput = w as unknown as LegacyWidgetInput
        const fallbackEnvelope = mapLegacyWidgetToEnvelope(
          {
            ...unknownInput,
            widgetId: unknownInput.widgetId ?? `${messageId}_unk_${idx}`
          },
          scopeCtx
        )
        return (
          <li key={fallbackEnvelope.envelopeId}>
            <DesktopRichCardHost envelope={fallbackEnvelope} onOpenDoc={onOpenDoc} />
          </li>
        )
      })}
    </ul>
  )
}

function InlineMarkdownWidgetCard({
  widget,
  botId,
  accountId,
  messageId,
  onOpenDoc
}: {
  widget: Extract<ChatRichWidget, { kind: 'markdown' }>
  botId: string
  accountId: string
  messageId: string
  onOpenDoc: (target: NativeDocumentTarget) => void
}) {
  useDesktopLocale()
  const globalPrefs = useReadingPrefsStore((s) => s.global)
  const conversationPref = useReadingPrefsStore((s) => s.conversationPrefs[botId])
  const widgetOverrideId = `${messageId}:widget:${widget.widgetId}`
  const messageOverride = useReadingPrefsStore((s) => s.messageOverrides[readingMessageKey(botId, widgetOverrideId)])
  const setMessageOverride = useReadingPrefsStore((s) => s.setMessageOverride)

  const docTitle = widget.title || widget.path?.split('/').pop() || desktopCopy('Markdown 文档', 'Markdown Document')
  const markdownText = widget.markdown || ''
  const metrics = useMemo(() => estimateReadingMetrics(markdownText), [markdownText])
  const displayState = useMemo(
    () =>
      resolveLongMessageDisplayState({
        text: markdownText,
        globalPrefs,
        conversationPref,
        messageOverride
      }),
    [markdownText, globalPrefs, conversationPref, messageOverride]
  )

  return (
    <li
      data-markdown-widget-state={displayState.expanded ? 'expanded' : 'collapsed'}
      className={cn(
        'w-full overflow-hidden rounded-2xl border border-line bg-surface shadow-soft [overflow-anchor:auto]',
        readingWidthClass(displayState.effectiveReadingWidth)
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken/35 px-3.5 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-600">
            <FileText className="size-3.5" aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-semibold text-ink">{docTitle}</span>
            <span className="block truncate text-[11px] text-ink-muted">
              {desktopCopy('内联文档', 'Inline document')}
              {metrics.charCount > 0 ? desktopCopy(' · {0} 字', ' · {0} chars', [metrics.charCount]) : ''}
              {widget.path ? ` · ${widget.path}` : ''}
            </span>
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {markdownText && displayState.canCollapse && (
            <button
              type="button"
              onClick={() =>
                setMessageOverride(botId, widgetOverrideId, displayState.expanded ? 'collapsed' : 'expanded')
              }
              className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
            >
              {displayState.expanded ? (
                <>
                  <ChevronUp className="size-3" aria-hidden />
                  {desktopCopy('收起', 'Collapse')}
                </>
              ) : (
                <>
                  <ChevronDown className="size-3" aria-hidden />
                  {desktopCopy('展开全文', 'Expand')}
                </>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              onOpenDoc({
                accountId,
                title: docTitle,
                markdown: markdownText || undefined,
                path: widget.path,
                mimeType: 'text/markdown'
              })
            }
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <Maximize2 className="size-3" aria-hidden />
            {desktopCopy('画布查看', 'Open Canvas')}
          </button>
        </div>
      </div>
      {markdownText &&
        (displayState.reason === 'sensitive_guard' && !displayState.expanded ? (
          <div
            data-sensitive-guard="true"
            className="flex flex-wrap items-center justify-between gap-2 bg-status-attention/8 px-4 py-3 text-[12px] text-ink-secondary"
          >
            <span className="flex items-center gap-1.5">
              <ShieldAlert className="size-4 shrink-0 text-status-attention-ink" aria-hidden />
              {desktopCopy('检测到疑似敏感凭据，已默认保护折叠。', 'Sensitive credentials detected; collapsed by default.')}
            </span>
            <button
              type="button"
              onClick={() => setMessageOverride(botId, widgetOverrideId, 'expanded')}
              className="rounded-full border border-line-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-hover"
            >
              {desktopCopy('确认展开', 'Confirm & expand')}
            </button>
          </div>
        ) : (
          <div
            className={cn(
              'relative px-4 py-3 text-ink',
              readingFontSizeClass(displayState.effectiveFontSize),
              !displayState.expanded && 'max-h-[260px] overflow-hidden'
            )}
          >
            <MarkdownText
              text={markdownText}
              onFileLinkClick={(path, label) => onOpenDoc({ accountId, title: label, path })}
            />
            {!displayState.expanded && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-surface via-surface/85 to-transparent" />
            )}
          </div>
        ))}
    </li>
  )
}

function OptionChips({
  widget,
  scopeCtx,
  onOpenDoc
}: {
  widget: ChatOptionWidget
  scopeCtx: EnvelopeScopeContext
  onOpenDoc: (target: NativeDocumentTarget) => void
}) {
  const envelope = useMemo(
    () => mapLegacyWidgetToEnvelope(widget as unknown as LegacyWidgetInput, scopeCtx),
    [widget, scopeCtx]
  )
  return (
    <div className="mt-2 w-full max-w-[680px]" data-muse-option-widget={widget.widgetId}>
      <DesktopRichCardHost envelope={envelope} onOpenDoc={onOpenDoc} />
    </div>
  )
}

export const MessageBubble = memo(function MessageBubble({
  bot,
  message,
  isFirstInRun,
  isLastInRun,
  isStreaming = false,
  accountLabel,
  senderIdentity,
  secretByToolCallId,
  onRetry
}: MessageBubbleProps) {
  useDesktopLocale()
  const mine = message.role === 'user'
  const optionWidgets = (!mine && message.widgets?.filter((w) => w.kind === 'option')) || []
  const allTools = (!mine && message.tools) || []
  const secretRequests = !mine && secretByToolCallId
    ? allTools.flatMap((tool) => {
        if (tool.name !== 'request_secret') return []
        const req = secretByToolCallId.get(tool.id)
        return req ? [req] : []
      })
    : []
  const tools = secretRequests.length > 0 ? allTools.filter((tool) => tool.name !== 'request_secret') : allTools
  const media = useMemo(() => getMessageMedia(message), [message])
  const rich = (!mine && message.richWidgets) || []
  const richEnvelopes = (!mine && message.richEnvelopes) || []
  const setActiveDocument = useBotStore((s) => s.setActiveDocument)
  const setReplyTarget = useBotStore((s) => s.setReplyTarget)
  const openWebSessionAt = useBotStore((s) => s.openWebSessionAt)
  const allBots = useBotStore((s) => s.bots)
  const allAccounts = useBotStore((s) => s.accounts)
  const identityEntries = useAccountIdentityStore((s) => s.entries)
  const fallbackBot = useMemo(
    () => (bot ? undefined : allBots.find((b) => b.id === message.botId)),
    [bot, allBots, message.botId]
  )
  const botMeta = bot ?? fallbackBot
  const resolvedIdentity = useMemo(() => {
    if (senderIdentity) return senderIdentity
    if (!botMeta) return undefined
    return resolveBotIdentity(botMeta, allBots, allAccounts, identityEntries, message.accountId)
  }, [senderIdentity, botMeta, allBots, allAccounts, identityEntries, message.accountId])

  const richScopeCtx = useMemo(
    () =>
      buildEnvelopeScopeContext({
        botMeta,
        resolvedIdentity,
        botId: message.botId,
        accountId: message.accountId,
        messageId: message.id,
        createdAt: message.createdAt
      }),
    [botMeta, resolvedIdentity, message.botId, message.accountId, message.id, message.createdAt]
  )

  const globalReadingPrefs = useReadingPrefsStore((s) => s.global)
  const conversationReadingPref = useReadingPrefsStore((s) => s.conversationPrefs[message.botId])
  const messageExpandOverride = useReadingPrefsStore(
    (s) => s.messageOverrides[readingMessageKey(message.botId, message.id)]
  )
  const setMessageOverride = useReadingPrefsStore((s) => s.setMessageOverride)

  const mediaAgentId = message.agentId ?? botMeta?.selectedAgentId
  const mediaSessionId = botMeta?.activeSessionId
  const mediaScope = useMemo(() => ({ agentId: mediaAgentId, sessionId: mediaSessionId }), [mediaAgentId, mediaSessionId])
  const articleContainerRef = useRef<HTMLDivElement>(null)
  const [tocOpen, setTocOpen] = useState(false)
  const [copiedMsg, setCopiedMsg] = useState(false)
  const [reactedEmoji, setReactedEmoji] = useState<string | null>(null)

  const supportsInAppWeb =
    botMeta?.platformId === 'meta-muse' ||
    botMeta?.platformId === 'hark' ||
    botMeta?.platformId === 'dot' ||
    botMeta?.platformId === 'antigravity' ||
    botMeta?.platformId === 'gemini-web'

  /**
   * Keep cloud browser, cloud computer, and credential vault links inside BotArk's
   * isolated account partition (#34) instead of bouncing out to external Chrome.
   */
  const handleMarkdownLinkClick = useCallback((href: string, label: string): boolean => {
    if (!supportsInAppWeb) return false
    const isPlatformDomain = /^https?:\/\/([^/]+\.)?(muse\.ai|hark\.com|chatgpt\.com|antigravity\.google\.com|gemini\.google\.com)(\/|$)/i.test(href)
    const isRelativeAction = !/^https?:\/\//i.test(href)
    const isSessionActionLabel =
      /登录|安全存储|安全卡片|密码|浏览器|云电脑|验证码|授权|sign\s*in|log\s*in|vault|browser/i.test(label) ||
      /安全卡片|密码只进安全存储|打开浏览器|云浏览器|云电脑/i.test(message.text || '')

    if (isPlatformDomain || isRelativeAction) {
      openWebSessionAt(/^https?:\/\//i.test(href) ? href : null)
      return true
    }
    if (isSessionActionLabel && /^https?:\/\//i.test(href)) {
      if (getBridge()?.webViews?.openInPartition) {
        void getBridge()!.webViews!.openInPartition({
          accountId: message.accountId,
          url: href,
          title: label
        })
      } else {
        openWebSessionAt(href)
      }
      return true
    }
    return false
  }, [supportsInAppWeb, message.text, message.accountId, openWebSessionAt])

  const needsInlineSessionShortcut =
    !mine &&
    supportsInAppWeb &&
    !rich.some((w) => w.kind === 'session_card') &&
    /安全卡片|密码只进安全存储|安全存储|浏览器正在|打开浏览器|云端?浏览器|云电脑|需要你输入验证码/i.test(message.text || '')

  const openDocument = useCallback((target: NativeDocumentTarget) => {
    setActiveDocument({
      ...target,
      platformId: target.platformId ?? botMeta?.platformId,
      agentId: target.agentId ?? botMeta?.selectedAgentId
    })
  }, [setActiveDocument, botMeta?.platformId, botMeta?.selectedAgentId])

  const handleFileLinkClick = useCallback((path: string, label: string) => {
    openDocument({
      accountId: message.accountId,
      title: label || path.split('/').pop() || 'Document',
      path
    })
  }, [openDocument, message.accountId])

  const reactGrokMessage = (emoji: string) => {
    if (botMeta?.platformId !== 'grok' || !botMeta.selectedAgentId) return
    const grok = getBridge()?.grok
    if (!grok?.rpc) return
    const entryId = message.id.replace(/^grok_(u_)?/, '')
    setReactedEmoji(emoji)
    void grok
      .rpc({
        accountId: message.accountId,
        op: 'reactMessage',
        agentId: botMeta.selectedAgentId,
        entryId,
        emoji,
        sessionId: botMeta.activeSessionId ?? ''
      })
      .catch(() => setReactedEmoji(null))
  }

  const readingMetrics = useMemo(() => estimateReadingMetrics(message.text || ''), [message.text])
  const isLongMarkdownReport = !mine && readingMetrics.isLongStructured
  const longDisplayState = useMemo(
    () =>
      resolveLongMessageDisplayState({
        text: message.text || '',
        isStreaming,
        globalPrefs: globalReadingPrefs,
        conversationPref: conversationReadingPref,
        messageOverride: messageExpandOverride
      }),
    [message.text, isStreaming, globalReadingPrefs, conversationReadingPref, messageExpandOverride]
  )
  const headings = useMemo(
    () => (isLongMarkdownReport ? extractMarkdownHeadings(message.text) : []),
    [isLongMarkdownReport, message.text]
  )
  const reportTitleMatch = !mine ? /^(?:---[\s\S]*?---\s*)?#+\s+(.+)$/m.exec(message.text) : null
  const reportTitle =
    reportTitleMatch?.[1]?.replace(/[*`]/g, '').trim() ||
    desktopCopy('文章 / 报告文档', 'Article / Report')

  const scrollToHeading = useCallback((slug: string, occurrence: number) => {
    const container = articleContainerRef.current
    if (!container) return
    const matches = container.querySelectorAll<HTMLElement>(`[data-heading-anchor="${slug.replace(/"/g, '\\"')}"]`)
    const target = matches[occurrence] ?? matches[0]
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }, [])

  const scrollToArticleTop = useCallback(() => {
    articleContainerRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }, [])

  const showSenderIdentityHeader =
    !mine &&
    isFirstInRun &&
    Boolean(resolvedIdentity && (resolvedIdentity.isDuplicateName || resolvedIdentity.showHubBadge))
  const effectiveAccountBadge =
    resolvedIdentity && (resolvedIdentity.isDuplicateName || resolvedIdentity.showHubBadge)
      ? resolvedIdentity.disambiguationBadge
      : accountLabel
  const senderPlatformIcon = resolvedIdentity ? platformIcon(resolvedIdentity.platformId) : undefined

  const copyMessageText = () => {
    if (!message.text) return
    void navigator.clipboard.writeText(message.text).then(
      () => {
        setCopiedMsg(true)
        setTimeout(() => setCopiedMsg(false), 1600)
      },
      () => {}
    )
  }

  const quoteReplyMessage = () => {
    const entryId = message.id.replace(/^grok_(u_)?/, '')
    const rawSnippet = (message.text || '').replace(/\s+/g, ' ').trim()
    const quote = rawSnippet.length > 140 ? `${rawSnippet.slice(0, 140)}…` : rawSnippet || desktopCopy("引用消息", "Quote Message")
    setReplyTarget(message.botId, {
      messageId: message.id,
      entryId,
      quote,
      role: message.role
    })
    window.dispatchEvent(new CustomEvent('bothub:focus-composer'))
  }

  return (
    <div
      className={cn('flex min-w-0 max-w-full flex-col', mine ? 'items-end' : 'items-start')}
      data-route-key={resolvedIdentity?.routeKey}
    >
      {/* 0a. AC-8A multi-account / multi-hub sender disambiguation header */}
      {showSenderIdentityHeader && resolvedIdentity && (
        <div
          data-testid="message-sender-identity"
          data-route-key={resolvedIdentity.routeKey}
          title={resolvedIdentity.accessibleLabel}
          className="mb-1 flex flex-wrap items-center gap-1.5 px-0.5 text-[11.5px] leading-4 text-ink-secondary"
        >
          <span className="font-semibold text-ink">{botMeta?.name}</span>
          <span className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2 py-0.2 text-[10.5px] font-medium text-ink-secondary">
            {senderPlatformIcon && (
              <img
                src={senderPlatformIcon}
                alt=""
                aria-hidden
                draggable={false}
                className="size-3 shrink-0 rounded-[3px] object-cover"
              />
            )}
            <span>{resolvedIdentity.accountAlias}</span>
            {resolvedIdentity.showHubBadge && (
              <>
                <span aria-hidden className="text-ink-faint">·</span>
                <span className="font-mono text-[10px] text-ink-muted">{resolvedIdentity.hubLabel}</span>
              </>
            )}
          </span>
        </div>
      )}

      {/* 0. Quoted message snippet when user replied to a bubble */}
      {message.replyQuote && (
        <div
          className={cn(
            'mb-1 flex max-w-[72%] items-center gap-1.5 rounded-xl border border-line bg-sunken/45 px-2.5 py-1 text-[11.5px] text-ink-secondary',
            mine && 'self-end'
          )}
        >
          <CornerDownRight className="size-3 shrink-0 text-accent-600" aria-hidden />
          <span className="truncate">{message.replyQuote}</span>
        </div>
      )}

      {/* 1. Tool execution trace / thinking status above the assistant reply */}
      {!mine && secretRequests.length > 0 && (
        <div className="mb-1.5 flex w-full max-w-[560px] flex-col gap-2">
          {secretRequests.map((req) => (
            <DsBotSecretRequestCard key={req.id} request={req} />
          ))}
        </div>
      )}
      {!mine && tools.length > 0 && <ToolChips tools={tools} />}

      {/* 2. User uploaded attachment chips / image & video previews */}
      {message.attachments && message.attachments.length > 0 && (
        <ul className={cn('mb-1.5 flex max-w-[78%] flex-wrap gap-1.5', mine && 'justify-end')}>
          {message.attachments.map((file) => (
            <UserAttachmentItem key={file.id} file={file} />
          ))}
        </ul>
      )}

      {/* 3. Message text or ChatGPT-style Default Inline Long-Form Reading (optional Canvas) */}
      {message.text &&
        (isLongMarkdownReport ? (
          <div
            ref={articleContainerRef}
            data-long-message-state={longDisplayState.expanded ? 'expanded' : 'collapsed'}
            data-long-message-reason={longDisplayState.reason}
            data-long-message-alignment={longDisplayState.effectiveAlignment}
            className={cn(
              'w-full min-w-0 max-w-full overflow-hidden rounded-2xl border border-line/80 bg-surface shadow-soft [overflow-anchor:auto]',
              readingWidthClass(longDisplayState.effectiveReadingWidth),
              longDisplayState.effectiveAlignment === 'center' &&
                longDisplayState.effectiveReadingWidth !== 'full' &&
                'mx-auto'
            )}
          >
            {/* Quiet Inline Reading Header (Canvas explicitly demoted to optional secondary action) */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 bg-sunken/30 px-3 py-2 sm:px-4">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-600">
                  {ARTICLE_ICON}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13.5px] font-semibold text-ink">{reportTitle}</span>
                    {isStreaming && (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-50 px-2 py-0.5 text-[10.5px] font-medium text-accent-600">
                        <Loader2 className="size-2.5 animate-spin" aria-hidden />
                        {desktopCopy('流式输出中', 'Streaming')}
                      </span>
                    )}
                  </div>
                  <span className="block truncate text-[11px] text-ink-muted tabular-nums">
                    {desktopCopy(
                      '{0} 字 · 约 {1} 分钟阅读 · 默认内联展开',
                      '{0} chars · ~{1} min read · Inline reading',
                      [readingMetrics.charCount, readingMetrics.readingMinutes]
                    )}
                  </span>
                </div>
              </div>

              <div className="flex max-w-full flex-wrap items-center gap-1.5">
                {longDisplayState.expanded && globalReadingPrefs.showInlineToc && headings.length >= 2 && (
                  <button
                    type="button"
                    aria-expanded={tocOpen}
                    onClick={() => setTocOpen((open) => !open)}
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors',
                      tocOpen
                        ? 'border-accent-600/35 bg-accent-50 text-accent-600'
                        : 'border-line bg-surface text-ink-secondary hover:bg-hover hover:text-ink'
                    )}
                  >
                    <ListTree className="size-3" aria-hidden />
                    {desktopCopy('目录 ({0})', 'Contents ({0})', [headings.length])}
                  </button>
                )}

                {longDisplayState.canCollapse && (
                  <button
                    type="button"
                    data-action="toggle-long-message"
                    onClick={() =>
                      setMessageOverride(
                        message.botId,
                        message.id,
                        longDisplayState.expanded ? 'collapsed' : 'expanded'
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                  >
                    {longDisplayState.expanded ? (
                      <>
                        <ChevronUp className="size-3" aria-hidden />
                        {desktopCopy('收起', 'Collapse')}
                      </>
                    ) : (
                      <>
                        <ChevronDown className="size-3" aria-hidden />
                        {desktopCopy('展开全文', 'Expand full text')}
                      </>
                    )}
                  </button>
                )}

                <button
                  type="button"
                  data-action="open-optional-canvas"
                  onClick={() =>
                    openDocument({
                      accountId: message.accountId,
                      title: reportTitle,
                      markdown: message.text,
                      mimeType: 'text/markdown'
                    })
                  }
                  title={desktopCopy('可选：在右侧文档画布中分栏查看', 'Optional: view in side document canvas')}
                  className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  {OPEN_PANEL_ICON}
                  <span>{desktopCopy('画布查看', 'Canvas')}</span>
                </button>
              </div>
            </div>

            {/* Collapsible Inline Table of Contents */}
            {longDisplayState.expanded && tocOpen && headings.length >= 2 && (
              <nav
                aria-label={desktopCopy('文章目录', 'Article table of contents')}
                className="border-b border-line/60 bg-sunken/20 px-4 py-2"
              >
                <ul className="flex flex-wrap gap-1.5">
                  {headings.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => scrollToHeading(item.slug, item.occurrence)}
                        className={cn(
                          'rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11px] text-ink-secondary transition-colors hover:border-line-strong hover:bg-hover hover:text-ink',
                          item.level >= 3 && 'opacity-85'
                        )}
                      >
                        {item.text}
                      </button>
                    </li>
                  ))}
                </ul>
              </nav>
            )}

            {/* Security Gate: Sensitive Credential Guard (never auto-expands without explicit confirmation) */}
            {longDisplayState.reason === 'sensitive_guard' && !longDisplayState.expanded ? (
              <div
                data-sensitive-guard="true"
                className="flex flex-col gap-3 bg-status-attention/8 px-5 py-4 text-[13px] text-ink"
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
                        [readingMetrics.charCount]
                      )}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-action="confirm-sensitive-expand"
                    onClick={() => setMessageOverride(message.botId, message.id, 'expanded')}
                    className="rounded-full border border-line-strong bg-surface px-3 py-1 text-[12px] font-medium text-ink hover:bg-hover"
                  >
                    {desktopCopy('确认展开查看', 'Confirm & expand')}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {longDisplayState.sensitiveReasons.length > 0 && longDisplayState.expanded && (
                  <div
                    data-sensitive-warning="expanded"
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-status-attention/25 bg-status-attention/8 px-4 py-1.5 text-[11.5px] text-status-attention-ink"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <ShieldAlert className="size-3.5 shrink-0" aria-hidden />
                      {desktopCopy('此长文包含疑似敏感凭据片段，请注意屏幕隐私', 'Contains sensitive credential patterns — review privately')}
                    </span>
                    <button
                      type="button"
                      onClick={() => setMessageOverride(message.botId, message.id, 'collapsed')}
                      className="font-medium underline underline-offset-2 hover:opacity-80"
                    >
                      {desktopCopy('重新折叠保护', 'Re-collapse')}
                    </button>
                  </div>
                )}

                {/* Inline Full-Text Body (Default expanded; collapses only on user action or opt-in auto-collapse) */}
                <div
                  className={cn(
                    'relative px-3.5 py-3.5 text-ink sm:px-5 sm:py-4',
                    readingFontSizeClass(longDisplayState.effectiveFontSize),
                    !longDisplayState.expanded && 'max-h-[260px] overflow-hidden'
                  )}
                >
                  <MarkdownText
                    text={message.text}
                    suppressWorkspaceImages={media.length > 0}
                    onLinkClick={handleMarkdownLinkClick}
                    onFileLinkClick={handleFileLinkClick}
                  />
                  {!longDisplayState.expanded && (
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-surface via-surface/90 to-transparent" />
                  )}
                </div>

                {/* Footer bar: collapsed expand prompt OR long expanded convenience actions */}
                {!longDisplayState.expanded ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/70 bg-sunken/25 px-4 py-2 text-[11.5px] text-ink-secondary">
                    <button
                      type="button"
                      data-action="expand-long-message"
                      onClick={() => setMessageOverride(message.botId, message.id, 'expanded')}
                      className="inline-flex items-center gap-1 font-medium text-ink hover:text-accent-600"
                    >
                      <ChevronDown className="size-3.5" aria-hidden />
                      {desktopCopy('展开完整长文（共 {0} 字）', 'Expand full text ({0} chars)', [readingMetrics.charCount])}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        openDocument({
                          accountId: message.accountId,
                          title: reportTitle,
                          markdown: message.text,
                          mimeType: 'text/markdown'
                        })
                      }
                      className="font-medium text-ink-secondary hover:text-ink hover:underline"
                    >
                      {desktopCopy('可选：在画布中打开 →', 'Optional: open in Canvas →')}
                    </button>
                  </div>
                ) : (
                  readingMetrics.charCount > 1000 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 bg-sunken/20 px-4 py-1.5 text-[11px] text-ink-muted">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={scrollToArticleTop}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink"
                        >
                          <ArrowUp className="size-3" aria-hidden />
                          {desktopCopy('回到篇首', 'Back to top')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setMessageOverride(message.botId, message.id, 'collapsed')}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink"
                        >
                          <ChevronUp className="size-3" aria-hidden />
                          {desktopCopy('收起长文', 'Collapse')}
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          openDocument({
                            accountId: message.accountId,
                            title: reportTitle,
                            markdown: message.text,
                            mimeType: 'text/markdown'
                          })
                        }
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-secondary hover:bg-hover hover:text-ink"
                      >
                        {OPEN_PANEL_SMALL_ICON}
                        <span>{desktopCopy('画布分栏（可选）', 'Side Canvas (optional)')}</span>
                      </button>
                    </div>
                  )
                )}
              </>
            )}
          </div>
        ) : (
          <div
            className={cn(
              'max-w-[85%] rounded-[18px] px-3.5 py-2 text-[14px] leading-6',
              mine ? 'bg-bubble-user text-canvas whitespace-pre-wrap break-words' : 'bg-bubble text-ink',
              !mine && readingFontSizeClass(longDisplayState.effectiveFontSize),
              message.delivery === 'sending' && 'opacity-70',
              message.delivery === 'failed' && 'bg-status-error/10 text-ink ring-1 ring-status-error/30'
            )}
          >
            {mine ? (
              message.text
            ) : (
              <MarkdownText
                text={message.text}
                suppressWorkspaceImages={media.length > 0}
                onLinkClick={handleMarkdownLinkClick}
                onFileLinkClick={handleFileLinkClick}
              />
            )}
          </div>
        ))}

      {/* 3b. Inline shortcut pill when assistant mentions in-page Secure Vault / Cloud Browser (#34) */}
      {needsInlineSessionShortcut && (
        <button
          type="button"
          onClick={() => openWebSessionAt(null)}
          className="press mt-1.5 inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3 py-1 text-[12px] font-medium text-ink shadow-soft hover:bg-hover"
        >
          {/安全卡片|安全存储|密码/.test(message.text || '') ? (
            <>
              <ArkShieldVaultSvg className="size-3.5 text-accent-600" />
              <span>{desktopCopy("在应用内打开安全卡片 / 原生页", "Open the secure form or native page in BotArk")}</span>
            </>
          ) : (
            <>
              <Globe className="size-3.5 text-accent-600" />
              <span>{desktopCopy("在应用内查看实时云浏览器", "View the cloud browser in BotArk")}</span>
            </>
          )}
        </button>
      )}

      {/* 4. Media / File / Artifact cards below message text */}
      {!mine && media.length > 0 && (
        <div className={cn('w-full', message.text && 'mt-2')}>
          <MediaPreview
            parts={media}
            accountId={message.accountId}
            scope={mediaScope}
            onOpenDoc={openDocument}
          />
        </div>
      )}

      {/* 5. Rich widgets / interactive cards / CTA buttons below message text */}
      {!mine && rich.length > 0 && (
        <div className={cn('w-full', (message.text || media.length > 0) && 'mt-2')}>
          <RichWidgets
            widgets={rich}
            botId={message.botId}
            accountId={message.accountId}
            messageId={message.id}
            scopeCtx={richScopeCtx}
            onOpenDoc={openDocument}
          />
        </div>
      )}

      {/* 5b. Unified cross-provider versioned RichMessageEnvelope cards (Stage 4C) */}
      {!mine && richEnvelopes.length > 0 && (
        <div
          data-rich-envelopes-group={message.id}
          className={cn('flex w-full max-w-[680px] flex-col gap-2', (message.text || media.length > 0 || rich.length > 0) && 'mt-2')}
        >
          {richEnvelopes.map((env) => (
            <DesktopRichCardHost key={env.envelopeId} envelope={env} onOpenDoc={openDocument} />
          ))}
        </div>
      )}

      {/* 6. Interactive option chips (routed via RichMessageCard + RichActionRouter) */}
      {optionWidgets.map((w) => (
        <OptionChips
          key={w.widgetId || w.options.join('|')}
          widget={w}
          scopeCtx={richScopeCtx}
          onOpenDoc={openDocument}
        />
      ))}

      {(isLastInRun || message.delivery === 'failed' || message.delivery === 'no-reply' || Boolean(message.scheduleId) || !mine) && (
        <div
          className={cn(
            'mt-1 flex min-h-5 max-w-full flex-wrap items-center gap-x-2 gap-y-1 px-1.5 text-[11px] leading-4 text-ink-muted transition-opacity duration-150',
            mine && 'max-w-[85%] justify-end',
            message.delivery === 'failed' || message.delivery === 'sending' || message.delivery === 'accepted' || message.delivery === 'no-reply'
              ? 'opacity-100'
              : 'opacity-0 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100'
          )}
        >
          {message.scheduleId && (
            <span
              className="shrink-0 whitespace-nowrap rounded-full bg-sunken px-1.5 py-0.5 text-[10.5px] text-ink-secondary"
              title={message.scheduleId}
            >
              {t('Scheduled')}
            </span>
          )}
          {effectiveAccountBadge && (
            <span
              className="shrink-0 whitespace-nowrap text-ink-secondary"
              title={resolvedIdentity?.accessibleLabel}
            >
              {effectiveAccountBadge}
            </span>
          )}
          {effectiveAccountBadge && <span className="shrink-0" aria-hidden>·</span>}
          <time dateTime={new Date(message.createdAt).toISOString()} className="shrink-0 whitespace-nowrap tabular-nums">
            {formatClock(message.createdAt)}
          </time>
          {mine ? (
            <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-1.5 gap-y-1">
              {message.text && (
                <button
                  type="button"
                  onClick={quoteReplyMessage}
                  title={desktopCopy("引用回复", "Reply with quote")}
                  className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  {QUOTE_ICON}
                  <span>{desktopCopy("引用", "Quote")}</span>
                </button>
              )}
              <DeliveryState message={message} onRetry={onRetry} />
            </div>
          ) : (
            message.text && (
              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  onClick={quoteReplyMessage}
                  title={desktopCopy("引用此消息回复", "Quote this message in a reply")}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  {QUOTE_ICON}
                  <span>{desktopCopy("引用", "Quote")}</span>
                </button>
                <button
                  type="button"
                  onClick={copyMessageText}
                  title={t('Copy')}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  {copiedMsg ? <Check className="size-3 shrink-0 text-status-online" /> : COPY_ICON}
                  <span>{copiedMsg ? desktopCopy("已复制", "Copied") : t('Copy')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => triggerShareConversation({ botId: message.botId, messageId: message.id })}
                  title={desktopCopy("生成共享页面", "Create a shareable page")}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  {SHARE_ICON}
                  <span>{desktopCopy("分享", "Share")}</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    openDocument({
                      accountId: message.accountId,
                      title: reportTitle,
                      markdown: message.text,
                      mimeType: 'text/markdown'
                    })
                  }
                  title={desktopCopy("在右侧画布展开阅读", "Read in the side panel")}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  {OPEN_PANEL_SMALL_ICON}
                  <span>{desktopCopy("右侧阅读", "Read in side panel")}</span>
                </button>
                {botMeta?.platformId === 'grok' && botMeta.selectedAgentId && (
                  <div className="ml-0.5 inline-flex items-center gap-0.5">
                    {(['👍', '❤️', '🔥'] as const).map((emo) => (
                      <button
                        key={emo}
                        type="button"
                        onClick={() => reactGrokMessage(emo)}
                        title={desktopCopy("回应 {0}", "Respond to {0}", [(emo)])}
                        className={cn(
                          'rounded px-1 py-0.5 text-[11px] hover:bg-hover',
                          reactedEmoji === emo && 'bg-accent-50 ring-1 ring-accent-500/40'
                        )}
                      >
                        {emo}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )
          )}
        </div>
      )}
    </div>
  )
})
