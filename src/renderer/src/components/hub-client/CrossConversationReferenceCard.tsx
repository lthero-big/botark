import { isSelection } from '@/lib/quotePreview'
import { SelectionReference } from './SelectionReference'
import { useEffect, useState } from 'react'
import {
  ChevronRight,
  Download,
  FileText,
  Globe,
  Image as ImageIcon,
  Link2,
  Loader2,
  Lock,
  MessageSquare,
  Trash2,
  X
} from 'lucide-react'
import {
  buildMessageReferenceKey,
  validateResolvedAttachmentFetchPath
} from '@shared/hub/messagePermalink'
import type {
  HubMessageReference,
  ResolvedMessageReferenceItem,
  ResolvedReferenceAttachment
} from '@shared/hub/types'
import { cn } from '@/lib/cn'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { formatBytes } from '@/lib/format'
import { fetchHubAttachmentBlob, type HubAuthParams } from '@/services/hubClient'

function formatRefTime(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
}

function AuthorizedRefAttachmentChip({
  auth,
  sourceConversationId,
  attachment
}: {
  readonly auth: HubAuthParams | null
  readonly sourceConversationId: string
  readonly attachment: ResolvedReferenceAttachment
}) {
  const [thumbUrl, setThumbUrl] = useState<string | null>(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [downloading, setDownloading] = useState(false)

  const pathValidation = validateResolvedAttachmentFetchPath(attachment.fetchPath)
  const safeConvId = pathValidation.ok ? (pathValidation.conversationId ?? sourceConversationId) : null
  const safeAttId = pathValidation.ok ? (pathValidation.attachmentId ?? attachment.attachmentId) : null
  const mime = (attachment.sniffedMimeType ?? attachment.mimeType ?? '').toLowerCase()
  const isImage = mime.startsWith('image/')

  useEffect(() => {
    if (!isImage || !auth || !safeConvId || !safeAttId) return
    let cancelled = false
    let objectUrl: string | null = null
    void fetchHubAttachmentBlob(auth, safeConvId, safeAttId)
      .then(({ blob }) => {
        if (cancelled) return
        if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          objectUrl = URL.createObjectURL(blob)
          setThumbUrl(objectUrl)
        }
      })
      .catch(() => {
        /* Fail closed silently: never fall back to anonymous public URL */
      })
    return () => {
      cancelled = true
      if (objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(objectUrl)
      }
    }
  }, [isImage, auth?.endpointUrl, auth?.accessToken, safeConvId, safeAttId])

  if (!pathValidation.ok || !safeConvId || !safeAttId) {
    return null
  }

  const handleDownload = async () => {
    if (!auth || downloading) return
    setDownloading(true)
    try {
      const { blob } = await fetchHubAttachmentBlob(auth, safeConvId, safeAttId)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = attachment.name || 'attachment'
      a.rel = 'noopener noreferrer'
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 5_000)
    } catch {
      /* ignore */
    } finally {
      setDownloading(false)
    }
  }

  if (isImage) {
    return (
      <>
        <button
          type="button"
          data-testid={`cross-ref-att-${attachment.attachmentId}`}
          data-att-fetch-path={attachment.fetchPath}
          onClick={(e) => {
            e.stopPropagation()
            if (thumbUrl) setLightboxOpen(true)
          }}
          className="inline-flex max-w-[200px] items-center gap-1.5 rounded-lg border border-line bg-main px-1.5 py-1 text-left text-[11px] text-ink-secondary transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
        >
          {thumbUrl ? (
            <img
              src={thumbUrl}
              alt={attachment.name}
              data-testid={`cross-ref-att-img-${attachment.attachmentId}`}
              className="size-6 shrink-0 rounded object-cover"
            />
          ) : (
            <ImageIcon className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
          )}
          <span className="truncate font-medium text-ink">{attachment.name}</span>
          <span className="shrink-0 text-[10px] tabular-nums text-ink-muted">
            {formatBytes(attachment.sizeBytes)}
          </span>
        </button>

        {lightboxOpen && thumbUrl && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={attachment.name}
            onClick={(e) => {
              e.stopPropagation()
              setLightboxOpen(false)
            }}
            className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="mb-3 flex w-full max-w-[760px] items-center justify-between gap-2 rounded-xl bg-surface/95 px-3 py-2 text-[12px] text-ink shadow-float"
            >
              <span className="truncate font-medium">{attachment.name}</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label={desktopCopy('下载附件', 'Download attachment')}
                  onClick={() => void handleDownload()}
                  className="grid size-7 place-items-center rounded-lg text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  <Download className="size-3.5" aria-hidden />
                </button>
                <button
                  type="button"
                  aria-label={desktopCopy('关闭预览', 'Close preview')}
                  onClick={() => setLightboxOpen(false)}
                  className="grid size-7 place-items-center rounded-lg text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              </div>
            </div>
            <img
              src={thumbUrl}
              alt={attachment.name}
              onClick={(e) => e.stopPropagation()}
              className="max-h-[78vh] max-w-[90vw] rounded-lg object-contain"
            />
          </div>
        )}
      </>
    )
  }

  return (
    <button
      type="button"
      data-testid={`cross-ref-att-${attachment.attachmentId}`}
      data-att-fetch-path={attachment.fetchPath}
      onClick={(e) => {
        e.stopPropagation()
        void handleDownload()
      }}
      className="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border border-line bg-main px-2 py-1 text-left text-[11px] text-ink-secondary transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
    >
      {downloading ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-ink-muted motion-reduce:animate-none" aria-hidden />
      ) : (
        <FileText className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
      )}
      <span className="truncate font-medium text-ink">{attachment.name}</span>
      <span className="shrink-0 text-[10px] tabular-nums text-ink-muted">
        {formatBytes(attachment.sizeBytes)}
      </span>
    </button>
  )
}

export interface CrossConversationReferenceListProps {
  readonly references: readonly HubMessageReference[]
  readonly resolvedByKey: Record<string, ResolvedMessageReferenceItem>
  readonly auth: HubAuthParams | null
  readonly mine?: boolean
  readonly onJumpToReference: (ref: HubMessageReference) => void
  readonly onSwitchToHub?: (sourceHubId: string, ref: HubMessageReference) => void
  readonly pairedHubIds?: ReadonlySet<string>
}

/**
 * Restrained apple-feel / unslop-ui cross-conversation reference cards.
 * - Zero colored left borders; separated by clean spacing and hairline borders.
 * - Full-row clickable for resolved references; uniform anti-enumeration copy for unavailable states.
 */
export function CrossConversationReferenceList({
  references,
  resolvedByKey,
  auth,
  mine = false,
  onJumpToReference,
  onSwitchToHub,
  pairedHubIds
}: CrossConversationReferenceListProps) {
  useDesktopLocale()
  if (!references || references.length === 0) return null

  return (
    <div
      data-testid="cross-conversation-refs"
      className="mb-2 flex w-full max-w-full flex-col gap-1.5"
    >
      {references.map((ref, index) => {
        const key = buildMessageReferenceKey(ref)
        if (isSelection(ref)) return (
          <SelectionReference key={key + index} reference={ref} auth={auth} mine={mine}
            jump={onJumpToReference}
            switchHub={pairedHubIds?.has(ref.sourceHubId) ? () => onSwitchToHub?.(ref.sourceHubId, ref) : undefined}
          />
        )
        const item = resolvedByKey[key]

        if (!item) {
          return (
            <div
              key={key}
              data-testid={`cross-ref-card-${ref.sourceMessageId}`}
              data-ref-status="loading"
              className={cn(
                'flex flex-col gap-1.5 rounded-xl border border-line/80 px-2.5 py-2',
                mine ? 'bg-black/[0.03] dark:bg-white/[0.05]' : 'bg-sunken/55'
              )}
            >
              <div className="h-2.5 w-28 rounded-full bg-line/80" />
              <div className="h-2.5 w-48 max-w-full rounded-full bg-line/60" />
            </div>
          )
        }

        if (item.status === 'resolved') {
          const preview = item.preview
          return (
            <div
              key={key}
              role="button"
              tabIndex={0}
              data-testid={`cross-ref-card-${ref.sourceMessageId}`}
              data-ref-status="resolved"
              data-source-conversation-id={preview.conversationId}
              data-source-message-id={preview.messageId}
              onClick={() => onJumpToReference(ref)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onJumpToReference(ref)
                }
              }}
              className={cn(
                'group/ref flex w-full cursor-pointer flex-col gap-1.5 rounded-xl border border-line/90 px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/50 motion-reduce:transition-none',
                mine
                  ? 'bg-black/[0.04] hover:bg-black/[0.07] dark:bg-white/[0.06] dark:hover:bg-white/[0.10]'
                  : 'bg-sunken/60 hover:bg-sunken/90'
              )}
            >
              <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                <div className="flex min-w-0 items-center gap-1.5">
                  <MessageSquare className="size-3 shrink-0 text-ink-faint" aria-hidden />
                  <span className="truncate font-medium text-ink-secondary">
                    {preview.conversationTitle}
                  </span>
                  {preview.authorDisplayName && (
                    <>
                      <span aria-hidden>·</span>
                      <span className="truncate">{preview.authorDisplayName}</span>
                    </>
                  )}
                  <span aria-hidden>·</span>
                  <span className="shrink-0 tabular-nums">{formatRefTime(preview.createdAtMs)}</span>
                </div>
                <ChevronRight
                  className="size-3.5 shrink-0 text-ink-faint transition-transform group-hover/ref:translate-x-0.5 motion-reduce:transition-none"
                  aria-hidden
                />
              </div>

              {preview.textPreview && (
                <p className="line-clamp-2 break-words text-[12px] leading-snug text-ink">
                  {preview.textPreview}
                  {preview.hasMoreText ? '…' : ''}
                </p>
              )}

              {preview.attachments.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {preview.attachments.map((att) => (
                    <AuthorizedRefAttachmentChip
                      key={att.attachmentId}
                      auth={auth}
                      sourceConversationId={preview.conversationId}
                      attachment={att}
                    />
                  ))}
                </div>
              )}
            </div>
          )
        }

        if (item.status === 'deleted') {
          return (
            <div
              key={key}
              data-testid={`cross-ref-card-${ref.sourceMessageId}`}
              data-ref-status="deleted"
              className={cn(
                'flex items-center gap-2 rounded-xl border border-line/80 px-2.5 py-2 text-[12px] text-ink-muted',
                mine ? 'bg-black/[0.03] dark:bg-white/[0.05]' : 'bg-sunken/50'
              )}
            >
              <Trash2 className="size-3.5 shrink-0 text-ink-faint" aria-hidden />
              <span>
                {desktopCopy(
                  '原消息已删除，正文与附件已不可访问',
                  'Original message was deleted; content and attachments are no longer accessible'
                )}
              </span>
            </div>
          )
        }

        if (item.status === 'cross_hub') {
          const canSwitch = Boolean(onSwitchToHub && pairedHubIds?.has(ref.sourceHubId))
          return (
            <div
              key={key}
              data-testid={`cross-ref-card-${ref.sourceMessageId}`}
              data-ref-status="cross_hub"
              className={cn(
                'flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line/80 px-2.5 py-2 text-[12px] text-ink-secondary',
                mine ? 'bg-black/[0.03] dark:bg-white/[0.05]' : 'bg-sunken/50'
              )}
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Globe className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
                <span className="truncate">
                  {desktopCopy(
                    '来自其他 Hub（{0}）的引用',
                    'Reference from another Hub ({0})',
                    [ref.sourceHubId]
                  )}
                </span>
              </span>
              {canSwitch && onSwitchToHub && (
                <button
                  type="button"
                  data-testid={`cross-ref-switch-hub-${ref.sourceHubId}`}
                  onClick={() => onSwitchToHub(ref.sourceHubId, ref)}
                  className="shrink-0 rounded-full border border-line-strong bg-main px-2.5 py-0.5 text-[11px] font-medium text-ink hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
                >
                  {desktopCopy('切换至对应 Hub', 'Switch Hub')}
                </button>
              )}
            </div>
          )
        }

        // Uniform anti-enumeration state (`unavailable` / `MESSAGE_UNAVAILABLE`):
        // NEVER display source conversation title, author, timestamp, deleted status, or attachment names.
        return (
          <div
            key={key}
            data-testid={`cross-ref-card-${ref.sourceMessageId}`}
            data-ref-status="unavailable"
            className={cn(
              'flex items-center gap-2 rounded-xl border border-line/80 px-2.5 py-2 text-[12px] text-ink-muted',
              mine ? 'bg-black/[0.03] dark:bg-white/[0.05]' : 'bg-sunken/50'
            )}
          >
            <Lock className="size-3.5 shrink-0 text-ink-faint" aria-hidden />
            <span>
              {desktopCopy(
                '引用消息不可用或无访问权限',
                'Referenced message is unavailable or you do not have permission to view it'
              )}
            </span>
          </div>
        )
      })}
    </div>
  )
}

export interface ComposerReferencesStripProps {
  readonly references: readonly HubMessageReference[]
  readonly resolvedByKey: Record<string, ResolvedMessageReferenceItem>
  readonly onRemove: (ref: HubMessageReference) => void
}

/**
 * Compact strip above the composer displaying attached structured cross-conversation references.
 */
export function ComposerReferencesStrip({
  references,
  resolvedByKey,
  onRemove
}: ComposerReferencesStripProps) {
  useDesktopLocale()
  if (references.length === 0) return null

  return (
    <div
      data-testid="composer-references-strip"
      className="mb-2 flex flex-wrap items-center gap-1.5"
    >
      {references.map((ref) => {
        const key = buildMessageReferenceKey(ref)
        const resolved = resolvedByKey[key]
        const label =
          resolved?.status === 'resolved'
            ? `${resolved.preview.conversationTitle} · ${resolved.preview.textPreview.slice(0, 32) || ref.sourceMessageId}`
            : `${ref.sourceConversationId} / ${ref.sourceMessageId}`
        return (
          <span
            key={key}
            data-testid={`composer-ref-chip-${ref.sourceMessageId}`}
            className="inline-flex max-w-[260px] items-center gap-1.5 rounded-full border border-line bg-main px-2.5 py-1 text-[11.5px] text-ink-secondary"
          >
            <Link2 className="size-3 shrink-0 text-ink-muted" aria-hidden />
            <span className="truncate">{label}</span>
            <button
              type="button"
              aria-label={desktopCopy('移除跨会话引用', 'Remove message reference')}
              onClick={() => onRemove(ref)}
              className="rounded-full p-0.5 text-ink-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3" aria-hidden />
            </button>
          </span>
        )
      })}
    </div>
  )
}
