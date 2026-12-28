import { expect, it } from 'vitest'
import {
  createQuoteTextSelector as create,
  findQuoteTextSelectorMatch as find,
  normalizeQuoteWhitespace,
  splitsSurrogatePair
} from './quoteSelection'

it('folds original ranges and preserves UTF-16 boundaries', () => {
  const text = '  前😀\n\t 中文  结尾'
  expect(normalizeQuoteWhitespace(text)).toBe('前😀 中文 结尾')
  expect(splitsSurrogatePair(text, 4)).toBe(true)
  expect(create(text, 3, 4)).toBeNull()
  expect(create(text, 3, text.length - 2)).toMatchObject({
    start: 1,
    end: 6,
    exact: '😀 中文'
  })
  expect(create('😀' + 'a'.repeat(31) + 'b', 33, 34)?.prefix).toBe('a'.repeat(31))
  expect(create('a'.repeat(4001), 0, 4001)).toBeNull()
})

it('requires unchanged version to disambiguate identical contexts including overlaps', () => {
  const text = 'a'.repeat(200)
  const q = create(text, 90, 93, 7)!
  expect(q.occurrenceIndex).toBe(90)
  expect(find(text, q, 7)?.start).toBe(90)
  expect(find(text, q, 8)).toBeNull()
  expect(find(text, q)).toBeNull()
})

it('rebuilds context after edits and rejects missing selections', () => {
  const q = create('A目标B', 1, 3, 1)!
  expect(find('C目标D A目标Z', q, 2)).toMatchObject({ start: 6, suffix: 'Z' })
  expect(find('A其他B', q, 2)).toBeNull()
})
