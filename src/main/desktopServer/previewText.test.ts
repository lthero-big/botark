import { expect, it } from 'vitest'
import { firstCharacters, lastCharacters } from './previewText'

it('cuts previews by characters, as the Hub counts them, and never through one', () => {
  const ascii = 'a'.repeat(199)
  expect(lastCharacters(`x😀${ascii}`, 200)).toBe(`😀${ascii}`)
  expect(firstCharacters(`${ascii}😀x`, 200)).toBe(`${ascii}😀`)
  const emoji = '😀'.repeat(300)
  for (const cut of [lastCharacters(emoji, 200), firstCharacters(emoji, 200), lastCharacters(emoji.slice(1), 200)]) {
    expect(cut).toBe('😀'.repeat(200))
  }
  // Text that is still arriving may end in half a character.
  expect(lastCharacters('好😀'.slice(0, 2), 200)).toBe('好')
  // What the relay cuts, the node passes on unchanged.
  expect(firstCharacters(lastCharacters(`x😀${ascii}`, 200), 200)).toBe(`😀${ascii}`)
})
