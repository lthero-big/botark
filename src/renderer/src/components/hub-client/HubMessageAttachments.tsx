import { useEffect, useState } from 'react'
import {
  AlertCircle,
  Download,
  FileText,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Music,
  Server,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import { cn } from '@/lib/cn'
import { formatBytes } from '@/lib/format'
import {
  fetchHubAttachmentBlob,
  HubClientError,
  type HubAttachmentSummary,
  type HubAuthParams
} from '@/services/hubClient'

export interface HubMessageAttachmentsProps {
  readonly auth: HubAuthParams | null
  readonly conversationId: string
  readonly attachments: readonly HubAttachmentSummary[]
}

function isImageAttachment(att: HubAttachmentSummary): boolean {
  const mime = (att.sniffedMimeType ?? att.mimeType ?? '').toLowerCase()
  return mime.startsWith('image/')
}

function isAudioAttachment(att: HubAttachmentSummary): boolean {
  const mime = (att.sniffedMimeType ?? att.mimeType ?? '').toLowerCase()
  return mime.startsWith('audio/')
}

function originBadgeLabel(att: HubAttachmentSummary): { label: string; kind: 'local' | 'remote' } | null {
  const sk = att.origin?.sourceKind
  if (!sk || sk === 'client_upload') return null
  if (sk === 'local_authorized_node') {
    return {
      label: att.origin?.nodeDisplayName
        ? `本地节点 · ${att.origin.nodeDisplayName}`
        : '本地授权节点',
      kind: 'local'
    }
  }
  if (sk === 'remote_provider_sandbox') {
    return { label: '远端沙箱', kind: 'remote' }
  }
  return { label: 'Hub 远端', kind: 'remote' }
}

function HubImageAttachmentTile({
  auth,
  conversationId,
  att
}: {
  readonly auth: HubAuthParams | null
  readonly conversationId: string
  readonly att: HubAttachmentSummary
}) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    if (!auth) {
      setLoading(false)
      setError('未认证，无法加载图片')
      return
    }
    let cancelled = false
    let createdUrl: string | null = null
    setLoading(true)
    setError(null)
    void fetchHubAttachmentBlob(auth, conversationId, att.attachmentId)
      .then(({ blob }) => {
        if (cancelled) return
        if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          createdUrl = URL.createObjectURL(blob)
          setObjectUrl(createdUrl)
        }
        setLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        setError(
          err instanceof HubClientError
            ? err.friendlyMessage
            : err instanceof Error
              ? err.message
              : '图片加载失败'
        )
        setLoading(false)
      })
    return () => {
      cancelled = true
      if (createdUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(createdUrl)
      }
    }
  }, [auth?.endpointUrl, auth?.accessToken, conversationId, att.attachmentId])

  useEffect(() => {
    if (!lightboxOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setLightboxOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightboxOpen])

  const triggerDownload = () => {
    if (!objectUrl) return
    const a = document.createElement('a')
    a.href = objectUrl
    a.download = att.name || 'image'
    a.rel = 'noopener noreferrer'
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  const origin = originBadgeLabel(att)

  return (
    <>
      <div
        data-testid={`hub-msg-attachment-${att.attachmentId}`}
        data-attachment-kind="image"
        className="group/att relative overflow-hidden rounded-xl border border-line bg-main/80"
      >
        {loading ? (
          <div className="flex h-36 w-44 items-center justify-center gap-1.5 text-[11.5px] text-ink-muted">
            <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
            加载图片…
          </div>
        ) : error || !objectUrl ? (
          <div className="flex max-w-[220px] items-center gap-2 px-3 py-2.5 text-[11.5px] text-status-error-ink">
            <AlertCircle className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate" title={error ?? '图片不可用'}>
              {error ?? '图片不可用'}
            </span>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setZoom(1)
              setLightboxOpen(true)
            }}
            aria-label={`预览图片 ${att.name}`}
            data-testid={`hub-msg-image-preview-btn-${att.attachmentId}`}
            className="block max-w-[260px] cursor-zoom-in overflow-hidden text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-500"
          >
            <img
              src={objectUrl}
              alt={att.name}
              data-testid={`hub-msg-image-${att.attachmentId}`}
              className="max-h-56 w-auto max-w-[260px] object-contain"
            />
            <div className="flex items-center justify-between gap-2 border-t border-line/70 bg-surface/90 px-2 py-1 text-[10.5px] text-ink-muted">
              <span className="truncate font-medium text-ink-secondary">{att.name}</span>
              <span className="shrink-0 tabular-nums">{formatBytes(att.sizeBytes)}</span>
            </div>
          </button>
        )}

        {origin && (
          <span
            className={cn(
              'pointer-events-none absolute top-1.5 left-1.5 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium backdrop-blur-sm',
              origin.kind === 'local'
                ? 'bg-emerald-600/85 text-white'
                : 'bg-ink/75 text-main'
            )}
          >
            {origin.kind === 'local' ? (
              <HardDrive className="size-2.5" aria-hidden />
            ) : (
              <Server className="size-2.5" aria-hidden />
            )}
            {origin.label}
          </span>
        )}

        {objectUrl && (
          <div className="absolute top-1.5 right-1.5 flex items-center gap-1 opacity-0 transition-opacity group-hover/att:opacity-100 group-focus-within/att:opacity-100 motion-reduce:transition-none">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                setZoom(1)
                setLightboxOpen(true)
              }}
              aria-label="放大预览"
              className="grid size-7 place-items-center rounded-lg bg-ink/75 text-main hover:bg-ink"
            >
              <Maximize2 className="size-3.5" aria-hidden />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                triggerDownload()
              }}
              aria-label={`下载 ${att.name}`}
              className="grid size-7 place-items-center rounded-lg bg-ink/75 text-main hover:bg-ink"
            >
              <Download className="size-3.5" aria-hidden />
            </button>
          </div>
        )}
      </div>

      {lightboxOpen && objectUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`图片预览：${att.name}`}
          data-testid="hub-attachment-lightbox"
          onClick={() => setLightboxOpen(false)}
          className="fixed inset-0 z-50 flex flex-col bg-black/80 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="mx-auto mb-3 flex w-full max-w-[960px] items-center justify-between gap-2 rounded-xl bg-surface/95 px-3 py-2 text-[12.5px] text-ink shadow-float"
          >
            <span className="flex min-w-0 items-center gap-2">
              <ImageIcon className="size-4 shrink-0 text-ink-muted" aria-hidden />
              <span className="truncate font-medium">{att.name}</span>
              <span className="shrink-0 text-[11px] text-ink-muted tabular-nums">
                {formatBytes(att.sizeBytes)}
              </span>
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                aria-label="缩小"
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
                className="grid size-8 place-items-center rounded-lg text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <ZoomOut className="size-4" aria-hidden />
              </button>
              <span className="w-10 text-center text-[11.5px] tabular-nums text-ink-muted">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                aria-label="放大"
                onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
                className="grid size-8 place-items-center rounded-lg text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <ZoomIn className="size-4" aria-hidden />
              </button>
              <button
                type="button"
                aria-label="下载原图"
                onClick={triggerDownload}
                className="grid size-8 place-items-center rounded-lg text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <Download className="size-4" aria-hidden />
              </button>
              <button
                type="button"
                aria-label="关闭预览"
                onClick={() => setLightboxOpen(false)}
                className="grid size-8 place-items-center rounded-lg text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>
          </div>
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto">
            <img
              src={objectUrl}
              alt={att.name}
              onClick={(e) => e.stopPropagation()}
              style={{ transform: `scale(${zoom})` }}
              className="max-h-[82vh] max-w-[92vw] rounded-lg object-contain transition-transform duration-150 motion-reduce:transition-none"
            />
          </div>
        </div>
      )}
    </>
  )
}

function HubFileAttachmentChip({
  auth,
  conversationId,
  att
}: {
  readonly auth: HubAuthParams | null
  readonly conversationId: string
  readonly att: HubAttachmentSummary
}) {
  const [downloading, setDownloading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const audio = isAudioAttachment(att)
  const origin = originBadgeLabel(att)

  const handleDownload = async () => {
    if (!auth || downloading) return
    setDownloading(true)
    setError(null)
    try {
      const { blob } = await fetchHubAttachmentBlob(auth, conversationId, att.attachmentId)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = att.name || 'attachment'
      a.rel = 'noopener noreferrer'
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 5_000)
    } catch (err) {
      setError(err instanceof HubClientError ? err.friendlyMessage : '下载失败')
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div
      data-testid={`hub-msg-attachment-${att.attachmentId}`}
      data-attachment-kind={audio ? 'audio' : 'file'}
      className="flex items-center gap-2 rounded-xl border border-line bg-main/80 px-2.5 py-2 text-[12px]"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-sunken text-ink-secondary">
        {audio ? <Music className="size-4" aria-hidden /> : <FileText className="size-4" aria-hidden />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="max-w-[200px] truncate font-medium text-ink">{att.name}</p>
        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-ink-muted">
          <span className="tabular-nums">{formatBytes(att.sizeBytes)}</span>
          <span>·</span>
          <span>{att.sniffedMimeType ?? att.mimeType}</span>
          {origin && (
            <span className="rounded bg-sunken px-1 py-0.2 text-[10px] text-ink-secondary">
              {origin.label}
            </span>
          )}
        </div>
        {error && <p className="text-[10.5px] text-status-error-ink">{error}</p>}
      </div>
      <button
        type="button"
        disabled={!auth || downloading}
        onClick={() => void handleDownload()}
        aria-label={`下载 ${att.name}`}
        className="press-icon grid size-7 shrink-0 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40"
      >
        {downloading ? (
          <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
        ) : (
          <Download className="size-3.5" aria-hidden />
        )}
      </button>
    </div>
  )
}

export function HubMessageAttachments({
  auth,
  conversationId,
  attachments
}: HubMessageAttachmentsProps) {
  if (!attachments.length) return null
  return (
    <div
      data-testid="hub-message-attachments"
      className="mb-2 flex flex-wrap gap-2"
    >
      {attachments.map((att) =>
        isImageAttachment(att) ? (
          <HubImageAttachmentTile
            key={att.attachmentId}
            auth={auth}
            conversationId={conversationId}
            att={att}
          />
        ) : (
          <HubFileAttachmentChip
            key={att.attachmentId}
            auth={auth}
            conversationId={conversationId}
            att={att}
          />
        )
      )}
    </div>
  )
}
