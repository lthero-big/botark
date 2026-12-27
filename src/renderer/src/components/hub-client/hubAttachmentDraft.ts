/**
 * Hub Composer attachment draft store, clipboard/drag/picker file normalization,
 * per-provider capability validation, and single-item idempotent retry helpers (`RHEA-678`).
 *
 * Pure browser/Vitest-safe module (no Electron/Node imports).
 */

import type { PlatformId } from '@adapters/types'
import { createId } from '@shared/id'
import { createIdempotencyKey, type HubAttachmentSummary, type WorkspaceOriginMetadata } from '@/services/hubClient'

export const HUB_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const HUB_MAX_ATTACHMENTS_PER_MESSAGE = 10

export const HUB_ALLOWED_ATTACHMENT_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'audio/wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/aac'
])

export const HUB_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif'
])

export type HubDraftAttachmentStatus =
  | 'reading'
  | 'uploading'
  | 'ready'
  | 'failed'
  | 'too-large'
  | 'empty'
  | 'unsupported'

export interface HubDraftAttachment {
  readonly localId: string
  readonly idempotencyKey: string
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly status: HubDraftAttachmentStatus
  readonly errorMessage?: string
  readonly previewDataUrl?: string
  readonly dataBase64?: string
  readonly width?: number
  readonly height?: number
  readonly origin?: WorkspaceOriginMetadata
  readonly uploaded?: HubAttachmentSummary
}

export interface HubComposerDraftSnapshot {
  readonly text: string
  readonly attachments: readonly HubDraftAttachment[]
}

const MAX_DRAFT_SCOPES = 32
const MAX_TOTAL_DRAFT_BYTES = 48 * 1024 * 1024

interface StoredDraftEntry {
  readonly snapshot: HubComposerDraftSnapshot
  readonly approxBytes: number
}

const scopedDrafts = new Map<string, StoredDraftEntry>()
let totalStoredBytes = 0

function estimateDraftBytes(snapshot: HubComposerDraftSnapshot): number {
  let bytes = snapshot.text.length * 2
  for (const att of snapshot.attachments) {
    bytes +=
      128 +
      att.name.length * 2 +
      (att.dataBase64?.length ?? 0) +
      (att.previewDataUrl?.length ?? 0)
  }
  return bytes
}

export function getHubComposerDraft(scopeDraftKey: string | null): HubComposerDraftSnapshot {
  if (!scopeDraftKey) return { text: '', attachments: [] }
  const entry = scopedDrafts.get(scopeDraftKey)
  if (!entry) return { text: '', attachments: [] }
  // Refresh LRU order
  scopedDrafts.delete(scopeDraftKey)
  scopedDrafts.set(scopeDraftKey, entry)
  return entry.snapshot
}

export function setHubComposerDraft(
  scopeDraftKey: string | null,
  snapshot: HubComposerDraftSnapshot
): void {
  if (!scopeDraftKey) return
  const existing = scopedDrafts.get(scopeDraftKey)
  if (existing) {
    totalStoredBytes -= existing.approxBytes
    scopedDrafts.delete(scopeDraftKey)
  }
  if (!snapshot.text && snapshot.attachments.length === 0) return

  const approxBytes = estimateDraftBytes(snapshot)
  if (approxBytes > MAX_TOTAL_DRAFT_BYTES) return

  for (const [oldestKey, oldestEntry] of scopedDrafts) {
    if (scopedDrafts.size < MAX_DRAFT_SCOPES && totalStoredBytes + approxBytes <= MAX_TOTAL_DRAFT_BYTES) {
      break
    }
    scopedDrafts.delete(oldestKey)
    totalStoredBytes -= oldestEntry.approxBytes
  }
  scopedDrafts.set(scopeDraftKey, { snapshot, approxBytes })
  totalStoredBytes += approxBytes
}

export function purgeHubComposerMemory(scope: string): void {
  for (const key of scopedDrafts.keys()) {
    if (key === scope || key.startsWith(`${scope}::`)) {
      setHubComposerDraft(key, { text: '', attachments: [] })
    }
  }
}

export function clearHubComposerDraftsForTests(): void {
  scopedDrafts.clear()
  totalStoredBytes = 0
}

export function inferHubAttachmentMime(file: Pick<File, 'name' | 'type'>): string {
  const rawType = (file.type || '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (rawType && rawType !== 'application/octet-stream') return rawType
  const lower = (file.name || '').toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.txt') || lower.endsWith('.log')) return 'text/plain'
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown'
  if (lower.endsWith('.csv')) return 'text/csv'
  if (lower.endsWith('.json')) return 'application/json'
  if (lower.endsWith('.wav')) return 'audio/wav'
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.m4a')) return 'audio/mp4'
  if (lower.endsWith('.ogg')) return 'audio/ogg'
  if (lower.endsWith('.aac')) return 'audio/aac'
  return rawType || 'application/octet-stream'
}

export function isProviderAttachmentSupported(providerId: PlatformId | undefined): {
  readonly supported: boolean
  readonly reason?: string
  readonly accept: string
} {
  if (providerId === 'orca') {
    return {
      supported: false,
      reason: 'Orca 暂不支持直接发送附件',
      accept: ''
    }
  }
  if (providerId === 'today') {
    return {
      supported: false,
      reason: 'Today 暂不支持直接发送附件',
      accept: ''
    }
  }
  if (providerId === 'ds-bot') {
    return {
      supported: false,
      reason: 'DS Bot 网关暂不支持直接发送附件',
      accept: ''
    }
  }
  if (providerId === 'gemini') {
    return {
      supported: true,
      accept: 'image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain,text/markdown,text/csv,application/json,audio/wav,audio/mpeg,audio/mp4,audio/ogg,audio/aac'
    }
  }
  // Qwen / Doubao (including custom ep-* endpoints) / Hermes / Local-node platforms:
  // allow raster images + safe UTF-8 text without false-positive model substring blocking.
  return {
    supported: true,
    accept: 'image/png,image/jpeg,image/webp,image/gif,text/plain,text/markdown,text/csv,application/json'
  }
}

export function validateHubDraftFile(input: {
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly existingCount: number
  readonly providerId?: PlatformId
  readonly maxBytes?: number
  readonly maxCount?: number
}): { readonly ok: true } | { readonly ok: false; readonly status: HubDraftAttachmentStatus; readonly errorMessage: string } {
  const cap = isProviderAttachmentSupported(input.providerId)
  if (!cap.supported) {
    return {
      ok: false,
      status: 'unsupported',
      errorMessage: cap.reason ?? '当前 Provider 暂不支持附件'
    }
  }
  const maxCount = input.maxCount ?? HUB_MAX_ATTACHMENTS_PER_MESSAGE
  if (input.existingCount >= maxCount) {
    return {
      ok: false,
      status: 'unsupported',
      errorMessage: `单条消息最多附加 ${maxCount} 个文件`
    }
  }
  if (input.sizeBytes === 0) {
    return {
      ok: false,
      status: 'empty',
      errorMessage: '空文件无法发送'
    }
  }
  const maxBytes = input.maxBytes ?? HUB_MAX_ATTACHMENT_BYTES
  if (input.sizeBytes > maxBytes) {
    return {
      ok: false,
      status: 'too-large',
      errorMessage: `文件超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限`
    }
  }
  if (input.mimeType === 'image/svg+xml') {
    return {
      ok: false,
      status: 'unsupported',
      errorMessage: '禁止上传 SVG（存在主动脚本安全风险）'
    }
  }
  if (!HUB_ALLOWED_ATTACHMENT_MIMES.has(input.mimeType)) {
    return {
      ok: false,
      status: 'unsupported',
      errorMessage: `不支持的文件类型（${input.mimeType}）`
    }
  }
  // OpenAI-compatible vision providers (qwen/doubao/hermes) do not support PDF/audio via Hub
  if (
    (input.providerId === 'qwen' || input.providerId === 'doubao' || input.providerId === 'hermes') &&
    !HUB_IMAGE_MIMES.has(input.mimeType) &&
    !input.mimeType.startsWith('text/') &&
    input.mimeType !== 'application/json'
  ) {
    return {
      ok: false,
      status: 'unsupported',
      errorMessage: `${input.providerId.toUpperCase()} 当前支持 PNG/JPEG/WebP/GIF 图片与 UTF-8 文本，不支持 ${input.mimeType}`
    }
  }
  return { ok: true }
}

/**
 * Extracts pasted screenshot/image/file items from ClipboardData (supports both
 * `clipboardData.files` and `clipboardData.items` for Chromium/Safari/Firefox).
 */
export function extractClipboardAttachmentFiles(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return []
  const collected: File[] = []
  const seen = new Set<string>()
  const addUnique = (file: File) => {
    const sig = `${file.name}::${file.size}::${file.type}::${file.lastModified}`
    if (seen.has(sig)) return
    seen.add(sig)
    collected.push(file)
  }

  if (clipboardData.files && clipboardData.files.length > 0) {
    for (const f of Array.from(clipboardData.files)) {
      addUnique(ensureNamedPastedFile(f))
    }
  }
  if (collected.length === 0 && clipboardData.items && clipboardData.items.length > 0) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile()
        if (f) addUnique(ensureNamedPastedFile(f))
      }
    }
  }
  return collected
}

function ensureNamedPastedFile(file: File): File {
  if (file.name && file.name.trim() && file.name !== 'image.png') return file
  const mime = inferHubAttachmentMime(file)
  const ext =
    mime === 'image/png'
      ? 'png'
      : mime === 'image/jpeg'
        ? 'jpg'
        : mime === 'image/webp'
          ? 'webp'
          : mime === 'image/gif'
            ? 'gif'
            : 'bin'
  const stamp = new Date()
    .toISOString()
    .replace(/[-:T.Z]/g, '')
    .slice(0, 14)
  const generatedName = `paste-${stamp}.${ext}`
  try {
    return new File([file], generatedName, { type: mime, lastModified: file.lastModified || Date.now() })
  } catch {
    return file
  }
}

export async function readBrowserFileToBase64(file: File): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        const res = reader.result
        const comma = typeof res === 'string' ? res.indexOf(',') : -1
        if (typeof res === 'string' && comma >= 0) resolve(res.slice(comma + 1))
        else reject(new Error('无法解析文件数据'))
      }
      reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'))
      reader.onabort = () => reject(new Error('文件读取已取消'))
      reader.readAsDataURL(file)
    })
  }
  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  const chunkSize = 24 * 1024
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))))
  }
  return chunks.join('')
}

export function createInitialHubDraftAttachment(file: File): HubDraftAttachment {
  const mimeType = inferHubAttachmentMime(file)
  return {
    localId: createId('draft_att'),
    idempotencyKey: createIdempotencyKey('att'),
    name: file.name || `attachment.${mimeType.split('/')[1] || 'bin'}`,
    mimeType,
    sizeBytes: file.size,
    status: 'reading'
  }
}
