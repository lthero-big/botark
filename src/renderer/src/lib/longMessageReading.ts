export interface MarkdownHeadingItem {
  readonly id: string
  readonly slug: string
  readonly occurrence: number
  readonly level: number
  readonly text: string
}

export interface ReadingMetrics {
  readonly charCount: number
  readonly wordCount: number
  readonly lineCount: number
  readonly readingMinutes: number
  readonly isLongStructured: boolean
}

export interface SensitiveContentCheck {
  readonly hasSensitive: boolean
  readonly reasons: readonly string[]
}

export type ReadingFontSize = 'compact' | 'comfortable' | 'large'
export type ReadingWidth = 'standard' | 'wide' | 'full'
export type LongMessageAlignment = 'left' | 'center'
export type ConversationCollapseMode = 'inherit' | 'always_expand' | 'auto_collapse'
export type MessageExpandOverride = 'expanded' | 'collapsed'

export interface GlobalReadingPrefs {
  /** Default false: long messages expand inline in full (ChatGPT-style). */
  autoCollapseEnabled: boolean
  /** Character threshold used only when autoCollapseEnabled is true. */
  autoCollapseThreshold: number
  fontSize: ReadingFontSize
  readingWidth: ReadingWidth
  /** Default 'left': bot long-form cards align left with standard bot messages; user may opt into 'center'. */
  longMessageAlignment: LongMessageAlignment
  showInlineToc: boolean
}

export interface ConversationReadingPref {
  mode: ConversationCollapseMode
  threshold?: number
  fontSize?: ReadingFontSize
  readingWidth?: ReadingWidth
}

export const DEFAULT_GLOBAL_READING_PREFS: GlobalReadingPrefs = {
  autoCollapseEnabled: false,
  autoCollapseThreshold: 2400,
  fontSize: 'comfortable',
  readingWidth: 'standard',
  longMessageAlignment: 'left',
  showInlineToc: true
}

export function resolveLongMessageAlignment(value: unknown): LongMessageAlignment {
  return value === 'center' ? 'center' : 'left'
}

export const AUTO_COLLAPSE_THRESHOLD_PRESETS = [1200, 2400, 4000, 8000] as const

export function slugifyHeadingText(raw: string): string {
  const cleaned = raw
    .replace(/[*`~[\]()]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || 'section'
}

/**
 * Extracts Markdown headings (H1-H4) outside fenced code blocks with deterministic
 * anchor slugs that match MarkdownText heading rendering.
 */
export function extractMarkdownHeadings(text: string): MarkdownHeadingItem[] {
  if (!text || !text.includes('#')) return []
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const headings: MarkdownHeadingItem[] = []
  const slugCounts = new Map<string, number>()
  let fenceChar: string | null = null
  let fenceLen = 0

  for (const line of lines) {
    if (fenceChar) {
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }
    const open = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line)
    if (open && (open[1]![0] === '~' || !open[2]!.includes('`'))) {
      fenceChar = open[1]![0]!
      fenceLen = open[1]!.length
      continue
    }
    const match = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line)
    if (!match) continue
    const level = match[1]!.length
    const cleanText = match[2]!.replace(/[*`~]/g, '').trim()
    if (!cleanText) continue
    const slug = slugifyHeadingText(cleanText)
    const occurrence = slugCounts.get(slug) ?? 0
    slugCounts.set(slug, occurrence + 1)
    headings.push({ id: `${slug}-${occurrence}`, slug, occurrence, level, text: cleanText })
  }
  return headings
}

export function estimateReadingMetrics(text: string): ReadingMetrics {
  const trimmed = text.trim()
  const charCount = trimmed.length
  const lineCount = trimmed ? trimmed.split(/\r?\n/).length : 0
  const cjkCount = (trimmed.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length
  const latinWords = (trimmed.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9_]+/g) ?? []).length
  const wordCount = cjkCount + latinWords
  const readingMinutes = Math.max(1, Math.ceil(wordCount / 320))
  const hasMarkdownStructure = /(^|\n)#{1,4}\s+|\n\|.+\|\n|```/.test(text)
  const isLongStructured = charCount > 360 && (hasMarkdownStructure || charCount > 800)
  return {
    charCount,
    wordCount,
    lineCount,
    readingMinutes,
    isLongStructured
  }
}

interface SensitiveRule {
  readonly label: string
  readonly pattern: RegExp
}

const SENSITIVE_CONTENT_RULES: readonly SensitiveRule[] = [
  {
    label: 'private_key_block',
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/
  },
  {
    label: 'api_or_platform_token',
    pattern: /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/
  },
  {
    label: 'bearer_or_jwt_token',
    pattern: /(?:Authorization\s*:\s*Bearer\s+[A-Za-z0-9._-]{20,}|eyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,})/i
  },
  {
    label: 'session_cookie_or_credential',
    pattern: /(?:^|[\n\r; ])(?:Cookie\s*:\s*[^\n]{16,}|(?:password|passwd|secret_key|client_secret|refresh_token|session_token|access_token)\s*[:=]\s*["']?[^\s"']{10,})/im
  }
]

/**
 * Security gate: detects sensitive private credentials/secrets so they are
 * never expanded uncontrollably in the main chat flow without user confirmation.
 */
export function detectSensitiveContent(text: string): SensitiveContentCheck {
  if (!text || text.length < 24) return { hasSensitive: false, reasons: [] }
  const reasons: string[] = []
  for (const rule of SENSITIVE_CONTENT_RULES) {
    if (rule.pattern.test(text)) reasons.push(rule.label)
  }
  return {
    hasSensitive: reasons.length > 0,
    reasons
  }
}

const AUTHORIZED_PLATFORM_MEDIA_DOMAINS = [
  'muse.ai',
  'hark.com',
  'hark.ai',
  'chatgpt.com',
  'cue.im',
  'manus.im',
  'manus.ai',
  'manuscdn.com',
  'googleusercontent.com',
  'ggpht.com',
  'gstatic.com',
  'storage.googleapis.com'
] as const

/**
 * Security gate for external media/attachments:
 * - Allows `data:` URIs and non-HTTP platform workspace/artifact refs.
 * - Allows known authenticated platform media hosts (which go through auth proxy / partition).
 * - Blocks arbitrary third-party HTTP(S) URLs from auto-loading until the user explicitly authorizes them.
 */
export function isAuthorizedMediaSource(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  if (/^data:/i.test(trimmed)) return true
  if (!/^https?:\/\//i.test(trimmed)) return true
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true
    return AUTHORIZED_PLATFORM_MEDIA_DOMAINS.some(
      (domain) => host === domain || host.endsWith(`.${domain}`)
    )
  } catch {
    return false
  }
}

export type LongMessageExpandReason =
  | 'default_inline'
  | 'streaming'
  | 'manual_expanded'
  | 'manual_collapsed'
  | 'conversation_auto_collapse'
  | 'global_auto_collapse'
  | 'sensitive_guard'

export interface LongMessageDisplayResolution {
  readonly expanded: boolean
  readonly reason: LongMessageExpandReason
  readonly sensitiveReasons: readonly string[]
  readonly canCollapse: boolean
  readonly effectiveFontSize: ReadingFontSize
  readonly effectiveReadingWidth: ReadingWidth
  readonly effectiveAlignment: LongMessageAlignment
  readonly effectiveThreshold: number
}

export function resolveLongMessageDisplayState(input: {
  text: string
  isStreaming?: boolean
  globalPrefs: GlobalReadingPrefs
  conversationPref?: ConversationReadingPref
  messageOverride?: MessageExpandOverride
}): LongMessageDisplayResolution {
  const { text, isStreaming = false, globalPrefs, conversationPref, messageOverride } = input
  const sensitive = detectSensitiveContent(text)
  const effectiveFontSize = conversationPref?.fontSize ?? globalPrefs.fontSize
  const effectiveReadingWidth = conversationPref?.readingWidth ?? globalPrefs.readingWidth
  const effectiveAlignment = resolveLongMessageAlignment(globalPrefs.longMessageAlignment)
  const effectiveThreshold = Math.max(
    400,
    conversationPref?.threshold ?? globalPrefs.autoCollapseThreshold
  )
  const canCollapse = text.length > 520 || sensitive.hasSensitive

  // Explicit per-message user choice always wins (including confirming sensitive expansion).
  if (messageOverride === 'expanded') {
    return {
      expanded: true,
      reason: 'manual_expanded',
      sensitiveReasons: sensitive.reasons,
      canCollapse,
      effectiveFontSize,
      effectiveReadingWidth,
      effectiveAlignment,
      effectiveThreshold
    }
  }
  if (messageOverride === 'collapsed') {
    return {
      expanded: false,
      reason: 'manual_collapsed',
      sensitiveReasons: sensitive.reasons,
      canCollapse,
      effectiveFontSize,
      effectiveReadingWidth,
      effectiveAlignment,
      effectiveThreshold
    }
  }

  // Security gate: sensitive credential payloads default to collapsed even when inline full-text is enabled.
  if (sensitive.hasSensitive) {
    return {
      expanded: false,
      reason: 'sensitive_guard',
      sensitiveReasons: sensitive.reasons,
      canCollapse: true,
      effectiveFontSize,
      effectiveReadingWidth,
      effectiveAlignment,
      effectiveThreshold
    }
  }

  // Never abruptly collapse a message while it is actively streaming.
  if (isStreaming) {
    return {
      expanded: true,
      reason: 'streaming',
      sensitiveReasons: [],
      canCollapse,
      effectiveFontSize,
      effectiveReadingWidth,
      effectiveAlignment,
      effectiveThreshold
    }
  }

  // Per-conversation preference overrides global auto-collapse policy.
  if (conversationPref?.mode === 'always_expand') {
    return {
      expanded: true,
      reason: 'default_inline',
      sensitiveReasons: [],
      canCollapse,
      effectiveFontSize,
      effectiveReadingWidth,
      effectiveAlignment,
      effectiveThreshold
    }
  }

  if (conversationPref?.mode === 'auto_collapse' && text.length > effectiveThreshold) {
    return {
      expanded: false,
      reason: 'conversation_auto_collapse',
      sensitiveReasons: [],
      canCollapse,
      effectiveFontSize,
      effectiveReadingWidth,
      effectiveAlignment,
      effectiveThreshold
    }
  }

  if (
    (!conversationPref || conversationPref.mode === 'inherit') &&
    globalPrefs.autoCollapseEnabled &&
    text.length > effectiveThreshold
  ) {
    return {
      expanded: false,
      reason: 'global_auto_collapse',
      sensitiveReasons: [],
      canCollapse,
      effectiveFontSize,
      effectiveReadingWidth,
      effectiveAlignment,
      effectiveThreshold
    }
  }

  // Default behavior (AC-8B): full inline expansion in the chat stream.
  return {
    expanded: true,
    reason: 'default_inline',
    sensitiveReasons: [],
    canCollapse,
    effectiveFontSize,
    effectiveReadingWidth,
    effectiveAlignment,
    effectiveThreshold
  }
}

export function readingFontSizeClass(size: ReadingFontSize): string {
  switch (size) {
    case 'compact':
      return 'text-[13.5px] leading-[1.62]'
    case 'large':
      return 'text-[16px] leading-[1.78]'
    case 'comfortable':
    default:
      return 'text-[14.5px] leading-[1.72]'
  }
}

export function readingWidthClass(width: ReadingWidth): string {
  switch (width) {
    case 'wide':
      return 'max-w-[960px]'
    case 'full':
      return 'max-w-none'
    case 'standard':
    default:
      return 'max-w-[780px]'
  }
}
