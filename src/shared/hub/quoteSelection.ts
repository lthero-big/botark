/** All offsets and lengths are UTF-16 units in the whitespace-folded text stream. */
export interface MessageTextQuoteSelector {
  version: 1
  exact: string
  prefix: string
  suffix: string
  start: number
  end: number
  occurrenceIndex?: number
  sourceVersion?: number
}

export type QuoteSelectionStatus =
  'exact' | 'exact_after_edit' | 'source_edited_unmatched' | 'source_deleted' | 'unavailable' | 'cross_hub'

export function normalizeQuoteWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

export function splitsSurrogatePair(text: string, offset: number): boolean {
  return /[\uD800-\uDBFF]/.test(text.charAt(offset - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(offset))
}

function* occurrences(text: string, exact: string) {
  let index = 0
  for (let start = text.indexOf(exact); start >= 0; start = text.indexOf(exact, start + 1)) {
    const end = start + exact.length
    let left = Math.max(0, start - 32)
    let right = Math.min(text.length, end + 32)
    if (splitsSurrogatePair(text, left)) left++
    if (splitsSurrogatePair(text, right)) right--
    yield {
      start,
      end,
      occurrenceIndex: index++,
      prefix: text.slice(left, start),
      suffix: text.slice(end, right)
    }
  }
}

/** Input range uses the original (unfolded) text. */
export function createQuoteTextSelector(
  text: string,
  start: number,
  end: number,
  sourceVersion?: number
): MessageTextQuoteSelector | null {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end > text.length ||
    start >= end ||
    splitsSurrogatePair(text, start) ||
    splitsSurrogatePair(text, end)
  )
    return null
  const raw = text.slice(start, end)
  const exact = normalizeQuoteWhitespace(raw)
  if (!exact || exact.length > 4000) return null
  const offset = text
    .slice(0, start + raw.search(/\S/u))
    .trimStart()
    .replace(/\s+/gu, ' ').length
  for (const match of occurrences(normalizeQuoteWhitespace(text), exact)) {
    if (match.start === offset) return { version: 1, exact, ...match, sourceVersion }
  }
  return null
}

/** Returns folded offsets. Never break ties by position after an edit. */
export function findQuoteTextSelectorMatch(
  text: string,
  selector: MessageTextQuoteSelector,
  currentVersion?: number
): MessageTextQuoteSelector | null {
  const { exact, prefix, suffix, sourceVersion } = selector
  if (
    selector.version !== 1 ||
    !exact ||
    exact.length > 4000 ||
    normalizeQuoteWhitespace(exact) !== exact ||
    prefix.length > 32 ||
    suffix.length > 32 ||
    [exact, prefix, suffix].some((value) => /[\uD800-\uDFFF]/u.test(value))
  )
    return null
  let best: MessageTextQuoteSelector | null = null
  let score = -1
  for (const match of occurrences(normalizeQuoteWhitespace(text), exact)) {
    const candidate = {
      ...selector,
      ...match,
      sourceVersion: currentVersion ?? sourceVersion
    }
    if (
      sourceVersion !== undefined &&
      sourceVersion === currentVersion &&
      (selector.occurrenceIndex ?? -1) === match.occurrenceIndex
    )
      return candidate
    const rank =
      Number(Boolean(prefix) && match.prefix.endsWith(prefix)) +
      Number(Boolean(suffix) && match.suffix.startsWith(suffix))
    if (rank > score) {
      best = candidate
      score = rank
    } else if (rank === score) best = null
  }
  return best
}
