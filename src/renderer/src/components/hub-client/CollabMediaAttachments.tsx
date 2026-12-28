import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Download,
  Eye,
  FileArchive,
  FileCode2,
  FileText,
  Film,
  Image as ImageIcon,
  Lock,
  Loader2,
  Music,
  PackageCheck,
  Paperclip,
  ShieldAlert,
  Trash2,
  X
} from 'lucide-react'
import type {
  CollabMediaDeliveryMode,
  CollabMediaDeliveryStatus,
  CollabMediaRefSummary,
  FriendCollabRun,
  RelayMediaCapabilities
} from '@shared/hub/friendCollab'
import { cn } from '@/lib/cn'
import { formatBytes } from '@/lib/format'

/* -------------------------------------------------------------------------- */
/* Contract Limits & MIME Capability Matrix (`rhea-731` §1.1 / §2.2 / §3.1)  */
/* -------------------------------------------------------------------------- */

export const COLLAB_MAX_ATTACHMENTS = 10
export const COLLAB_MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024
export const COLLAB_MAX_AGGREGATE_BYTES = 32 * 1024 * 1024
export const COLLAB_OPENAI_TEXT_MAX_BYTES = 96 * 1024

const HUB_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const HUB_PDF_MIMES = new Set(['application/pdf'])
const HUB_TEXT_MIMES = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json'])
const HUB_AUDIO_MIMES = new Set([
  'audio/wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/aac'
])

const HUB_ALLOWED_MIMES = new Set<string>([
  ...HUB_IMAGE_MIMES,
  ...HUB_PDF_MIMES,
  ...HUB_TEXT_MIMES,
  ...HUB_AUDIO_MIMES
])

const OPENAI_COMPAT_PROVIDERS = new Set(['qwen', 'doubao', 'hermes'])
const LOCAL_RELAY_PROVIDERS = new Set([
  'antigravity',
  'meta-muse',
  'grok',
  'hark',
  'gemini-web'
])
const NO_ISOLATED_SESSION_PROVIDERS = new Set(['ds-bot', 'dot', 'cue', 'today', 'orca'])

export type CollabMediaKindCategory =
  | 'image'
  | 'pdf'
  | 'audio'
  | 'text'
  | 'office'
  | 'video'
  | 'archive'
  | 'other'

export function classifyMediaCategory(mimeType: string): CollabMediaKindCategory {
  const mime = (mimeType || '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (mime.startsWith('image/')) return 'image'
  if (mime === 'application/pdf') return 'pdf'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime.startsWith('text/') || mime === 'application/json') return 'text'
  if (mime.startsWith('video/')) return 'video'
  if (
    mime.includes('officedocument') ||
    mime === 'application/msword' ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'application/vnd.ms-powerpoint'
  ) {
    return 'office'
  }
  if (
    mime === 'application/zip' ||
    mime === 'application/x-tar' ||
    mime === 'application/gzip' ||
    mime === 'application/x-7z-compressed' ||
    mime === 'application/x-rar-compressed'
  ) {
    return 'archive'
  }
  return 'other'
}

export function mediaCategoryLabel(category: CollabMediaKindCategory): string {
  switch (category) {
    case 'image':
      return '图片'
    case 'pdf':
      return 'PDF'
    case 'audio':
      return '音频'
    case 'text':
      return '文本'
    case 'office':
      return 'Office'
    case 'video':
      return '视频'
    case 'archive':
      return '压缩包'
    default:
      return '文件'
  }
}

export function MediaCategoryIcon({
  mimeType,
  className = 'size-3.5'
}: {
  readonly mimeType: string
  readonly className?: string
}) {
  const category = classifyMediaCategory(mimeType)
  switch (category) {
    case 'image':
      return <ImageIcon className={className} aria-hidden />
    case 'pdf':
      return <FileText className={className} aria-hidden />
    case 'audio':
      return <Music className={className} aria-hidden />
    case 'text':
      return <FileCode2 className={className} aria-hidden />
    case 'video':
      return <Film className={className} aria-hidden />
    case 'archive':
      return <FileArchive className={className} aria-hidden />
    default:
      return <Paperclip className={className} aria-hidden />
  }
}

/* -------------------------------------------------------------------------- */
/* Four-State Honest Media Presentation Resolver (`rhea-731` §6.3)           */
/* -------------------------------------------------------------------------- */

export type CollabMediaUiGroup =
  | 'none'
  | 'direct_forwarded'
  | 'scoped_on_demand'
  | 'unsupported_rejected'
  | 'source_deleted_or_revoked'

export interface CollabMediaPresentation {
  readonly status: CollabMediaDeliveryStatus
  readonly uiGroup: CollabMediaUiGroup
  readonly forwardedCount: number
  readonly outputArtifactCount: number
  readonly isErrorStatus: boolean
  readonly badgeText: string | null
  readonly artifactBadgeText: string | null
  readonly honestReason: string | null
}

function defaultHonestReason(
  status: CollabMediaDeliveryStatus,
  rawReason?: string
): string | null {
  const trimmed = rawReason?.trim()
  switch (status) {
    case 'unsupported_target':
      return (
        trimmed ||
        '目标好友不支持当前附件类型，已诚实拒绝，未静默丢弃附件或用文本摘要冒充原文件。'
      )
    case 'relay_unsupported':
      return (
        trimmed ||
        '本地执行节点未声明或未授权对应媒体传输能力，已诚实中止，未降级为纯文本。'
      )
    case 'source_deleted':
      return (
        trimmed ||
        '源附件已删除或已物理粉碎，无法继续读取或重试，绝不返回过期缓存。'
      )
    case 'denied':
      return (
        trimmed ||
        '协作附件权限已撤销、处于隔离边界或安全策略拦截，已拒绝读取。'
      )
    default:
      return trimmed || null
  }
}

export function resolveCollabMediaPresentation(
  run: Pick<
    FriendCollabRun,
    | 'forwardedAttachmentCount'
    | 'forwardedAttachments'
    | 'outputArtifactCount'
    | 'outputArtifacts'
    | 'mediaDeliveryStatus'
    | 'unsupportedMediaReason'
  >
): CollabMediaPresentation {
  const forwardedCount = Math.max(
    0,
    run.forwardedAttachmentCount ?? run.forwardedAttachments?.length ?? 0
  )
  const outputArtifactCount = Math.max(
    0,
    run.outputArtifactCount ?? run.outputArtifacts?.length ?? 0
  )

  const inferredDeliveryMode: CollabMediaDeliveryMode | undefined =
    run.forwardedAttachments?.find((a) => a.deliveryMode)?.deliveryMode

  const status: CollabMediaDeliveryStatus =
    run.mediaDeliveryStatus ??
    (forwardedCount > 0
      ? inferredDeliveryMode === 'scoped_relay_grant'
        ? 'forwarded_scoped_read'
        : 'forwarded'
      : 'none')

  const artifactBadgeText =
    outputArtifactCount > 0 ? `回传 ${outputArtifactCount} 个产物` : null

  if (status === 'unsupported_target' || status === 'relay_unsupported') {
    const label =
      status === 'relay_unsupported' ? '节点未授权媒体' : '目标不支持媒体'
    return {
      status,
      uiGroup: 'unsupported_rejected',
      forwardedCount,
      outputArtifactCount,
      isErrorStatus: true,
      badgeText: forwardedCount > 0 ? `${label}（${forwardedCount} 个附件）` : label,
      artifactBadgeText,
      honestReason: defaultHonestReason(status, run.unsupportedMediaReason)
    }
  }

  if (status === 'source_deleted' || status === 'denied') {
    const label = status === 'source_deleted' ? '源附件已删除' : '附件权限受限'
    return {
      status,
      uiGroup: 'source_deleted_or_revoked',
      forwardedCount,
      outputArtifactCount,
      isErrorStatus: true,
      badgeText: label,
      artifactBadgeText,
      honestReason: defaultHonestReason(status, run.unsupportedMediaReason)
    }
  }

  if (status === 'forwarded_scoped_read' && forwardedCount > 0) {
    return {
      status,
      uiGroup: 'scoped_on_demand',
      forwardedCount,
      outputArtifactCount,
      isErrorStatus: false,
      badgeText: `含 ${forwardedCount} 个附件 · 受控按需读取`,
      artifactBadgeText,
      honestReason: null
    }
  }

  if (status === 'forwarded' && forwardedCount > 0) {
    return {
      status,
      uiGroup: 'direct_forwarded',
      forwardedCount,
      outputArtifactCount,
      isErrorStatus: false,
      badgeText: `含 ${forwardedCount} 个附件 · 已直传`,
      artifactBadgeText,
      honestReason: null
    }
  }

  return {
    status: 'none',
    uiGroup: 'none',
    forwardedCount: 0,
    outputArtifactCount,
    isErrorStatus: false,
    badgeText: null,
    artifactBadgeText,
    honestReason: null
  }
}

/* -------------------------------------------------------------------------- */
/* Compact Inline Badges (Active Strip / Card Header / Live Runs Panel)      */
/* -------------------------------------------------------------------------- */

export interface CollabMediaDeliveryBadgesProps {
  readonly run: Pick<
    FriendCollabRun,
    | 'runId'
    | 'forwardedAttachmentCount'
    | 'forwardedAttachments'
    | 'outputArtifactCount'
    | 'outputArtifacts'
    | 'mediaDeliveryStatus'
    | 'unsupportedMediaReason'
  >
  readonly testIdPrefix?: string
}

export function CollabMediaDeliveryBadges({
  run,
  testIdPrefix = 'collab-media'
}: CollabMediaDeliveryBadgesProps) {
  const pres = resolveCollabMediaPresentation(run)
  if (!pres.badgeText && !pres.artifactBadgeText) return null

  return (
    <>
      {pres.badgeText && (
        <span
          data-testid={`${testIdPrefix}-badge-${run.runId}`}
          data-media-delivery-status={pres.status}
          data-media-ui-group={pres.uiGroup}
          className={cn(
            'inline-flex max-w-full shrink-0 items-center gap-1 rounded-full px-1.5 py-0.2 text-[10px] font-medium whitespace-normal break-words',
            pres.uiGroup === 'unsupported_rejected'
              ? 'bg-status-attention/15 text-status-attention-ink'
              : pres.uiGroup === 'source_deleted_or_revoked'
                ? 'bg-status-error/12 text-status-error-ink'
                : pres.uiGroup === 'scoped_on_demand'
                  ? 'bg-accent-500/12 text-accent-600'
                  : 'bg-sunken text-ink-secondary'
          )}
        >
          {pres.uiGroup === 'unsupported_rejected' ? (
            <AlertTriangle className="size-2.5 shrink-0" aria-hidden />
          ) : pres.uiGroup === 'source_deleted_or_revoked' ? (
            pres.status === 'source_deleted' ? (
              <Trash2 className="size-2.5 shrink-0" aria-hidden />
            ) : (
              <ShieldAlert className="size-2.5 shrink-0" aria-hidden />
            )
          ) : pres.uiGroup === 'scoped_on_demand' ? (
            <Lock className="size-2.5 shrink-0" aria-hidden />
          ) : (
            <Paperclip className="size-2.5 shrink-0" aria-hidden />
          )}
          <span className="tabular-nums">{pres.badgeText}</span>
        </span>
      )}
      {pres.artifactBadgeText && (
        <span
          data-testid={`${testIdPrefix}-artifact-badge-${run.runId}`}
          className="inline-flex max-w-full shrink-0 items-center gap-1 rounded-full bg-status-online/12 px-1.5 py-0.2 text-[10px] font-medium text-status-online-ink tabular-nums"
        >
          <PackageCheck className="size-2.5 shrink-0" aria-hidden />
          <span>{pres.artifactBadgeText}</span>
        </span>
      )}
    </>
  )
}

/* -------------------------------------------------------------------------- */
/* Authenticated On-Demand Fetcher Type (NEVER bare URL / query token)        */
/* -------------------------------------------------------------------------- */

export type FetchCollabMediaBlobFn = (params: {
  readonly conversationId: string
  readonly attachmentId: string
  readonly artifactId?: string
}) => Promise<{ readonly blob: Blob; readonly contentType: string }>

/* -------------------------------------------------------------------------- */
/* Expanded Media & Output Artifact Details Section                           */
/* -------------------------------------------------------------------------- */

export interface CollabMediaDetailsSectionProps {
  readonly run: FriendCollabRun
  readonly onFetchMediaBlob?: FetchCollabMediaBlobFn
  readonly testIdPrefix?: string
}

function OutputArtifactRow({
  run,
  item,
  restricted,
  onFetchMediaBlob,
  testIdPrefix
}: {
  readonly run: FriendCollabRun
  readonly item: CollabMediaRefSummary
  readonly restricted: boolean
  readonly onFetchMediaBlob?: FetchCollabMediaBlobFn
  readonly testIdPrefix: string
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const previewUrlRef = useRef<string | null>(null)

  useEffect(() => {
    return () => {
      if (
        previewUrlRef.current &&
        typeof URL !== 'undefined' &&
        typeof URL.revokeObjectURL === 'function'
      ) {
        URL.revokeObjectURL(previewUrlRef.current)
        previewUrlRef.current = null
      }
    }
  }, [])

  const idKey = item.artifactId || item.attachmentId || item.sha256.slice(0, 12)
  const isImage = classifyMediaCategory(item.mimeType) === 'image'
  const canFetch = Boolean(!restricted && onFetchMediaBlob && (item.attachmentId || item.artifactId))

  const handleFetch = async (mode: 'preview' | 'download') => {
    if (!canFetch || !onFetchMediaBlob || loading) return
    const targetAttachmentId = item.attachmentId || item.artifactId
    if (!targetAttachmentId) return
    setLoading(true)
    setError(null)
    try {
      const { blob } = await onFetchMediaBlob({
        conversationId: run.sourceConversationId,
        attachmentId: targetAttachmentId,
        artifactId: item.artifactId
      })
      if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        throw new Error('当前环境不支持生成临时预览对象')
      }
      const objectUrl = URL.createObjectURL(blob)
      if (mode === 'preview' && isImage) {
        if (previewUrlRef.current && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(previewUrlRef.current)
        }
        previewUrlRef.current = objectUrl
        setPreviewUrl(objectUrl)
      } else {
        const a = document.createElement('a')
        a.href = objectUrl
        a.download = item.name || 'artifact'
        a.rel = 'noopener noreferrer'
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => {
          if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(objectUrl)
        }, 5_000)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '经 Hub 鉴权拉取产物失败')
    } finally {
      setLoading(false)
    }
  }

  return (
    <li
      data-testid={`${testIdPrefix}-artifact-${idKey}`}
      data-media-kind={classifyMediaCategory(item.mimeType)}
      className="space-y-1.5 rounded-lg border border-line/80 bg-surface px-2.5 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-status-online/12 text-status-online-ink">
            <MediaCategoryIcon mimeType={item.mimeType} className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="break-words text-[11.5px] font-medium text-ink">{item.name}</p>
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10.5px] text-ink-muted">
              <span>{mediaCategoryLabel(classifyMediaCategory(item.mimeType))}</span>
              <span>·</span>
              <span className="font-mono text-[10px]">{item.mimeType}</span>
              <span>·</span>
              <span className="tabular-nums">{formatBytes(item.sizeBytes)}</span>
              {item.width && item.height && (
                <>
                  <span>·</span>
                  <span className="tabular-nums">
                    {item.width}×{item.height}
                  </span>
                </>
              )}
              <span>·</span>
              <span className="inline-flex items-center gap-0.5 text-ink-secondary">
                <Lock className="size-2.5" aria-hidden />
                Hub 鉴权按需拉取
              </span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {isImage && (
            <button
              type="button"
              disabled={!canFetch || loading}
              data-testid={`${testIdPrefix}-artifact-preview-${idKey}`}
              aria-label={`预览产物 ${item.name}`}
              onClick={() => void handleFetch('preview')}
              className="inline-flex min-h-[28px] items-center gap-1 rounded-lg border border-line bg-main px-2 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {loading ? (
                <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
              ) : (
                <Eye className="size-3" aria-hidden />
              )}
              预览
            </button>
          )}
          <button
            type="button"
            disabled={!canFetch || loading}
            data-testid={`${testIdPrefix}-artifact-download-${idKey}`}
            aria-label={`下载产物 ${item.name}`}
            onClick={() => void handleFetch('download')}
            className="inline-flex min-h-[28px] items-center gap-1 rounded-lg border border-line bg-main px-2 py-0.5 text-[11px] font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {loading ? (
              <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
            ) : (
              <Download className="size-3" aria-hidden />
            )}
            下载
          </button>
        </div>
      </div>

      {restricted && (
        <p
          data-testid={`${testIdPrefix}-artifact-restricted-${idKey}`}
          className="text-[10.5px] text-status-error-ink"
        >
          源权限已撤销或附件已删除，已禁用产物拉取。
        </p>
      )}

      {error && (
        <p
          role="alert"
          data-testid={`${testIdPrefix}-artifact-error-${idKey}`}
          className="text-[10.5px] text-status-error-ink"
        >
          {error}
        </p>
      )}

      {previewUrl && (
        <div
          data-testid={`${testIdPrefix}-artifact-preview-box-${idKey}`}
          className="relative overflow-hidden rounded-lg border border-line bg-main p-1.5"
        >
          <img
            src={previewUrl}
            alt={item.name}
            className="max-h-48 w-auto max-w-full rounded object-contain"
          />
          <button
            type="button"
            aria-label={`关闭 ${item.name} 预览`}
            onClick={() => {
              if (previewUrlRef.current && typeof URL.revokeObjectURL === 'function') {
                URL.revokeObjectURL(previewUrlRef.current)
                previewUrlRef.current = null
              }
              setPreviewUrl(null)
            }}
            className="absolute top-2 right-2 grid size-6 place-items-center rounded-full bg-ink/75 text-main hover:bg-ink"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      )}
    </li>
  )
}

export function CollabMediaDetailsSection({
  run,
  onFetchMediaBlob,
  testIdPrefix = 'collab-run-media'
}: CollabMediaDetailsSectionProps) {
  const pres = resolveCollabMediaPresentation(run)
  const forwardedItems = run.forwardedAttachments ?? []
  const artifactItems = run.outputArtifacts ?? []
  const hasForwardedSection = pres.forwardedCount > 0 || forwardedItems.length > 0
  const hasArtifactsSection = pres.outputArtifactCount > 0 || artifactItems.length > 0
  const hasMediaAlert = Boolean(pres.isErrorStatus && pres.honestReason)

  if (!hasForwardedSection && !hasArtifactsSection && !hasMediaAlert) {
    return null
  }

  const isRestricted = pres.uiGroup === 'source_deleted_or_revoked'

  return (
    <div
      data-testid={`${testIdPrefix}-section-${run.runId}`}
      data-media-delivery-status={pres.status}
      className="space-y-2"
    >
      {/* Honest Error / Unsupported / Deleted / Denied Alert Banner */}
      {hasMediaAlert && (
        <div
          role="alert"
          data-testid={`${testIdPrefix}-alert-${run.runId}`}
          data-media-ui-group={pres.uiGroup}
          className={cn(
            'flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[11.5px]',
            pres.uiGroup === 'unsupported_rejected'
              ? 'border-status-attention/35 bg-status-attention/10 text-status-attention-ink'
              : 'border-status-error/30 bg-status-error/10 text-status-error-ink'
          )}
        >
          {pres.uiGroup === 'unsupported_rejected' ? (
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          ) : pres.status === 'source_deleted' ? (
            <Trash2 className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          ) : (
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          )}
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="font-medium break-words">
              {pres.status === 'unsupported_target'
                ? '目标好友不支持所选附件类型'
                : pres.status === 'relay_unsupported'
                  ? '本地执行节点未授权媒体传输'
                  : pres.status === 'source_deleted'
                    ? '源附件已删除或物理粉碎'
                    : '协作附件访问受限或已撤权'}
            </p>
            <p className="break-words text-[11px] opacity-90">{pres.honestReason}</p>
          </div>
        </div>
      )}

      {/* Forwarded Authorized Attachments Summary */}
      {hasForwardedSection && (
        <div
          data-testid={`${testIdPrefix}-forwarded-${run.runId}`}
          className="space-y-1.5 rounded-lg border border-line/70 bg-sunken/40 px-2.5 py-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px]">
            <span className="inline-flex items-center gap-1 font-medium text-ink-secondary">
              <Paperclip className="size-3 shrink-0" aria-hidden />
              <span>
                本次携带已授权附件（{pres.forwardedCount}）·{' '}
                {pres.status === 'forwarded_scoped_read'
                  ? '受控按需读取'
                  : pres.status === 'forwarded'
                    ? '已直传'
                    : pres.status === 'unsupported_target'
                      ? '目标不支持已拒收'
                      : pres.status === 'relay_unsupported'
                        ? '节点未授权已拒收'
                        : pres.status === 'source_deleted'
                          ? '源附件已失效'
                          : '权限拦截'}
              </span>
            </span>
            {run.contextAudit?.zeroCopyBlobReused && (
              <span
                data-testid={`${testIdPrefix}-zero-copy-${run.runId}`}
                className="rounded-full bg-surface px-1.5 py-0.2 text-[10px] font-medium text-ink-muted"
              >
                零副本复用
              </span>
            )}
          </div>

          {forwardedItems.length > 0 ? (
            <ul className="space-y-1" role="list">
              {forwardedItems.map((att, idx) => {
                const key = att.attachmentId || `${att.sha256}-${idx}`
                const cat = classifyMediaCategory(att.mimeType)
                const modeLabel =
                  att.deliveryMode === 'scoped_relay_grant'
                    ? '节点受控按需读取'
                    : att.deliveryMode === 'inline_ephemeral'
                      ? '云端临时直传'
                      : null
                return (
                  <li
                    key={key}
                    data-testid={`${testIdPrefix}-forwarded-item-${att.attachmentId || idx}`}
                    data-media-kind={cat}
                    className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-line/60 bg-main px-2 py-1 text-[11px]"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <MediaCategoryIcon
                        mimeType={att.mimeType}
                        className="size-3.5 shrink-0 text-ink-muted"
                      />
                      <span className="min-w-0 break-words font-medium text-ink">{att.name}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-ink-muted">
                      <span className="rounded bg-sunken px-1 py-0.2 text-ink-secondary">
                        {mediaCategoryLabel(cat)}
                      </span>
                      <span className="font-mono">{att.mimeType}</span>
                      <span className="tabular-nums">{formatBytes(att.sizeBytes)}</span>
                      {att.width && att.height && (
                        <span className="tabular-nums">
                          {att.width}×{att.height}
                        </span>
                      )}
                      {modeLabel && (
                        <span className="rounded-full bg-sunken px-1.5 py-0.2 text-ink-secondary">
                          {modeLabel}
                        </span>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="text-[10.5px] text-ink-muted">
              仅展示脱敏计数（{pres.forwardedCount} 个）；完整脱敏摘要将通过鉴权详情接口按需加载。
            </p>
          )}
        </div>
      )}

      {/* Returned Allowed Output Artifacts */}
      {hasArtifactsSection && (
        <div
          data-testid={`${testIdPrefix}-artifacts-${run.runId}`}
          className="space-y-1.5 rounded-lg border border-status-online/25 bg-status-online/5 px-2.5 py-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px]">
            <span className="inline-flex items-center gap-1 font-medium text-status-online-ink">
              <PackageCheck className="size-3 shrink-0" aria-hidden />
              <span>回传允许产物（{pres.outputArtifactCount}）</span>
            </span>
            <span className="text-[10px] text-ink-muted">经 Hub 鉴权接口按需读取 · 无裸链</span>
          </div>

          {artifactItems.length > 0 ? (
            <ul className="space-y-1.5" role="list">
              {artifactItems.map((art, idx) => (
                <OutputArtifactRow
                  key={art.artifactId || art.attachmentId || `${art.sha256}-${idx}`}
                  run={run}
                  item={art}
                  restricted={isRestricted}
                  onFetchMediaBlob={onFetchMediaBlob}
                  testIdPrefix={testIdPrefix}
                />
              ))}
            </ul>
          ) : (
            <p className="text-[10.5px] text-ink-muted">
              目标已回传 {pres.outputArtifactCount} 个允许产物；打开详情后通过鉴权接口按需拉取。
            </p>
          )}
        </div>
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Standalone Explicit Attachment Selector (Independent Mock-Ready Primitive) */
/* -------------------------------------------------------------------------- */

export interface CollabAttachmentCandidate {
  readonly attachmentId: string
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly width?: number
  readonly height?: number
  readonly sourceMessageId?: string
  readonly status?: 'staged' | 'bound' | 'shredded'
}

export interface TargetAttachmentSupportVerdict {
  readonly supported: boolean
  readonly deliveryMode?: CollabMediaDeliveryMode
  readonly errorCode?: string
  readonly reason?: string
}

export function evaluateCollabAttachmentTargetSupport(input: {
  readonly candidate: CollabAttachmentCandidate
  readonly targetProviderId: string
  readonly targetRouteKey?: string
  readonly relayMediaCapabilities?: RelayMediaCapabilities | null
}): TargetAttachmentSupportVerdict {
  const { candidate, targetProviderId, targetRouteKey, relayMediaCapabilities } = input
  const mime = (candidate.mimeType || '').split(';')[0]?.trim().toLowerCase() ?? ''
  const provider = (targetProviderId || '').trim().toLowerCase()

  if (candidate.status === 'shredded') {
    return {
      supported: false,
      errorCode: 'ATTACHMENT_SHREDDED',
      reason: '源附件已删除或已物理粉碎，无法选择转发'
    }
  }

  if (candidate.sizeBytes > COLLAB_MAX_SINGLE_FILE_BYTES) {
    return {
      supported: false,
      errorCode: 'ATTACHMENT_TOO_LARGE',
      reason: `超过单文件 ${Math.round(COLLAB_MAX_SINGLE_FILE_BYTES / (1024 * 1024))} MiB 上限`
    }
  }

  if (mime === 'image/svg+xml') {
    return {
      supported: false,
      errorCode: 'UNSUPPORTED_MEDIA_TYPE',
      reason: '禁止转发 SVG（主动脚本安全策略拦截）'
    }
  }

  if (!HUB_ALLOWED_MIMES.has(mime)) {
    const cat = mediaCategoryLabel(classifyMediaCategory(mime))
    return {
      supported: false,
      errorCode: 'UNSUPPORTED_MEDIA_TYPE',
      reason: `${cat}（${mime || '未知类型'}）暂未进入当前 Hub 放行白名单，已诚实拒绝，不静默丢弃`
    }
  }

  if (NO_ISOLATED_SESSION_PROVIDERS.has(provider)) {
    return {
      supported: false,
      errorCode: 'TARGET_NO_ISOLATED_SESSION',
      reason: `${targetProviderId} 暂不支持自动后台多模态协作（无独立隔离会话）`
    }
  }

  if (provider === 'gemini') {
    return { supported: true, deliveryMode: 'inline_ephemeral' }
  }

  if (OPENAI_COMPAT_PROVIDERS.has(provider)) {
    if (HUB_IMAGE_MIMES.has(mime)) {
      return { supported: true, deliveryMode: 'inline_ephemeral' }
    }
    if (HUB_TEXT_MIMES.has(mime)) {
      if (candidate.sizeBytes > COLLAB_OPENAI_TEXT_MAX_BYTES) {
        return {
          supported: false,
          errorCode: 'PROVIDER_UNSUPPORTED_ATTACHMENT',
          reason: `${targetProviderId.toUpperCase()} 文本附件上限 96 KiB，超出部分不会静默截断`
        }
      }
      return { supported: true, deliveryMode: 'inline_ephemeral' }
    }
    return {
      supported: false,
      errorCode: 'PROVIDER_UNSUPPORTED_ATTACHMENT',
      reason: `${targetProviderId.toUpperCase()} 仅支持图片与 <=96 KiB UTF-8 文本，不支持 ${mediaCategoryLabel(classifyMediaCategory(mime))}（${mime}）`
    }
  }

  if (LOCAL_RELAY_PROVIDERS.has(provider)) {
    const override =
      targetRouteKey && relayMediaCapabilities?.perBotOverrides
        ? relayMediaCapabilities.perBotOverrides[targetRouteKey]
        : undefined
    const supportsInbound =
      override?.supportsInboundAttachments ??
      relayMediaCapabilities?.supportsInboundAttachments ??
      false
    const allowedMimes =
      override?.allowedInboundMimes ?? relayMediaCapabilities?.allowedInboundMimes ?? []
    const maxBytes =
      override?.maxInboundBytesPerFile ??
      relayMediaCapabilities?.maxInboundBytesPerFile ??
      0

    if (!supportsInbound) {
      return {
        supported: false,
        errorCode: 'RELAY_MEDIA_CAPABILITY_UNSUPPORTED',
        reason: '本地执行节点未声明/未授权入站媒体能力（默认拒绝）'
      }
    }
    if (!allowedMimes.includes(mime)) {
      return {
        supported: false,
        errorCode: 'RELAY_MEDIA_CAPABILITY_UNSUPPORTED',
        reason: `本地执行节点未授权接收 ${mime}，已诚实拒绝`
      }
    }
    if (maxBytes > 0 && candidate.sizeBytes > maxBytes) {
      return {
        supported: false,
        errorCode: 'ATTACHMENT_TOO_LARGE',
        reason: `超过本地执行节点单文件上限（${formatBytes(maxBytes)}）`
      }
    }
    return { supported: true, deliveryMode: 'scoped_relay_grant' }
  }

  return {
    supported: false,
    errorCode: 'PROVIDER_UNSUPPORTED_ATTACHMENT',
    reason: `目标提供方 ${targetProviderId} 未声明支持 ${mime}`
  }
}

export interface CollabAttachmentSelectorProps {
  /** Only current turn / current trigger message attachments (NEVER historical DM attachments). */
  readonly candidates: readonly CollabAttachmentCandidate[]
  readonly selectedAttachmentIds: readonly string[]
  readonly targetDisplayName: string
  readonly targetProviderId: string
  readonly targetRouteKey?: string
  readonly relayMediaCapabilities?: RelayMediaCapabilities | null
  readonly onSelectionChange: (nextIds: string[]) => void
  readonly disabled?: boolean
}

/**
 * Independent, zero-conflict explicit attachment selection panel for RHEA-734.
 * Designed to be mounted in composer/delegation flows once Stage 2 (`RHEA-735`)
 * and PR #62 (`RHEA-732`) land on `main`.
 */
export function CollabAttachmentSelector({
  candidates,
  selectedAttachmentIds,
  targetDisplayName,
  targetProviderId,
  targetRouteKey,
  relayMediaCapabilities,
  onSelectionChange,
  disabled = false
}: CollabAttachmentSelectorProps) {
  const evaluated = useMemo(
    () =>
      candidates.map((candidate) => ({
        candidate,
        verdict: evaluateCollabAttachmentTargetSupport({
          candidate,
          targetProviderId,
          targetRouteKey,
          relayMediaCapabilities
        })
      })),
    [candidates, targetProviderId, targetRouteKey, relayMediaCapabilities]
  )

  const selectedSet = useMemo(() => new Set(selectedAttachmentIds), [selectedAttachmentIds])

  const selectedBytes = useMemo(
    () =>
      evaluated.reduce(
        (sum, item) => (selectedSet.has(item.candidate.attachmentId) ? sum + item.candidate.sizeBytes : sum),
        0
      ),
    [evaluated, selectedSet]
  )

  const selectedCount = selectedAttachmentIds.length
  const overCountLimit = selectedCount > COLLAB_MAX_ATTACHMENTS
  const overByteBudget = selectedBytes > COLLAB_MAX_AGGREGATE_BYTES
  const unsupportedCount = evaluated.filter((e) => !e.verdict.supported).length

  if (candidates.length === 0) return null

  const toggleItem = (candidate: CollabAttachmentCandidate, supported: boolean) => {
    if (disabled || !supported) return
    const id = candidate.attachmentId
    if (selectedSet.has(id)) {
      onSelectionChange(selectedAttachmentIds.filter((x) => x !== id))
      return
    }
    if (selectedCount + 1 > COLLAB_MAX_ATTACHMENTS) return
    if (selectedBytes + candidate.sizeBytes > COLLAB_MAX_AGGREGATE_BYTES) return
    onSelectionChange([...selectedAttachmentIds, id])
  }

  return (
    <section
      aria-label={`选择转发给 ${targetDisplayName} 的本轮附件`}
      data-testid="collab-attachment-selector"
      className="min-w-0 max-w-full space-y-2 rounded-2xl border border-line bg-surface/90 p-3 text-[12px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="break-words text-[12px] font-semibold text-ink">
            显式授权给 {targetDisplayName} 的本轮附件
          </p>
          <p className="mt-0.5 text-[10.5px] text-ink-muted">
            仅限当前触发消息附件（零副本引用，不自动共享历史私聊附件）
          </p>
        </div>
        <span
          data-testid="collab-selector-summary"
          className="shrink-0 rounded-full bg-sunken px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary tabular-nums"
        >
          已选 {selectedCount}/{COLLAB_MAX_ATTACHMENTS} · {formatBytes(selectedBytes)}
        </span>
      </div>

      {(overCountLimit || overByteBudget) && (
        <p
          role="alert"
          data-testid="collab-selector-budget-alert"
          className="rounded-lg bg-status-error/10 px-2.5 py-1.5 text-[11px] text-status-error-ink"
        >
          {overCountLimit
            ? `最多选择 ${COLLAB_MAX_ATTACHMENTS} 个附件（TOO_MANY_ATTACHMENTS）`
            : `已选附件总大小超过 ${Math.round(COLLAB_MAX_AGGREGATE_BYTES / (1024 * 1024))} MiB 预算上限（COLLAB_ATTACHMENT_BUDGET_EXCEEDED）`}
        </p>
      )}

      {unsupportedCount > 0 && (
        <div
          role="status"
          data-testid="collab-selector-unsupported-notice"
          className="flex items-start gap-1.5 rounded-lg bg-status-attention/10 px-2.5 py-1.5 text-[11px] text-status-attention-ink"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">
            有 {unsupportedCount} 个附件当前目标不支持或已失效，已禁用选择（不会静默丢弃或用摘要冒充原文件）。
          </span>
        </div>
      )}

      <ul className="space-y-1.5" role="list">
        {evaluated.map(({ candidate, verdict }) => {
          const checked = selectedSet.has(candidate.attachmentId)
          const wouldExceedCount = !checked && selectedCount >= COLLAB_MAX_ATTACHMENTS
          const wouldExceedBytes =
            !checked && selectedBytes + candidate.sizeBytes > COLLAB_MAX_AGGREGATE_BYTES
          const itemDisabled =
            disabled || !verdict.supported || wouldExceedCount || wouldExceedBytes
          const cat = classifyMediaCategory(candidate.mimeType)

          return (
            <li key={candidate.attachmentId}>
              <button
                type="button"
                role="checkbox"
                aria-checked={checked}
                aria-disabled={itemDisabled}
                disabled={itemDisabled}
                data-testid={`collab-selector-item-${candidate.attachmentId}`}
                data-supported={verdict.supported ? 'true' : 'false'}
                data-error-code={verdict.errorCode ?? ''}
                onClick={() => toggleItem(candidate, verdict.supported)}
                className={cn(
                  'flex w-full min-w-0 items-start gap-2 rounded-xl border px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500',
                  !verdict.supported
                    ? 'cursor-not-allowed border-status-attention/30 bg-status-attention/5 opacity-85'
                    : checked
                      ? 'border-accent-500/70 bg-main shadow-soft'
                      : 'border-line bg-main/70 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-55'
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'mt-0.5 grid size-4 shrink-0 place-items-center rounded border',
                    checked
                      ? 'border-accent-500 bg-accent-500 text-white'
                      : 'border-line bg-surface text-transparent'
                  )}
                >
                  <Check className="size-3" />
                </span>

                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <MediaCategoryIcon
                      mimeType={candidate.mimeType}
                      className="size-3.5 shrink-0 text-ink-muted"
                    />
                    <span className="min-w-0 break-words text-[11.5px] font-medium text-ink">
                      {candidate.name}
                    </span>
                    <span className="rounded bg-sunken px-1 py-0.2 text-[10px] text-ink-secondary">
                      {mediaCategoryLabel(cat)}
                    </span>
                    <span className="text-[10.5px] text-ink-muted tabular-nums">
                      {formatBytes(candidate.sizeBytes)}
                    </span>
                    {verdict.supported && verdict.deliveryMode === 'scoped_relay_grant' && (
                      <span className="rounded-full bg-accent-500/12 px-1.5 py-0.2 text-[10px] font-medium text-accent-600">
                        受控按需读取
                      </span>
                    )}
                    {verdict.supported && verdict.deliveryMode === 'inline_ephemeral' && (
                      <span className="rounded-full bg-sunken px-1.5 py-0.2 text-[10px] text-ink-secondary">
                        云端临时直传
                      </span>
                    )}
                  </div>

                  {!verdict.supported && verdict.reason && (
                    <p
                      data-testid={`collab-selector-reason-${candidate.attachmentId}`}
                      className="break-words text-[10.5px] text-status-attention-ink"
                    >
                      {verdict.reason}
                    </p>
                  )}
                  {verdict.supported && (wouldExceedCount || wouldExceedBytes) && (
                    <p className="text-[10.5px] text-status-error-ink">
                      {wouldExceedCount
                        ? `已达到单次最多 ${COLLAB_MAX_ATTACHMENTS} 个附件上限`
                        : '继续勾选将超出 32 MiB 总大小预算'}
                    </p>
                  )}
                </div>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
