/** Characters as the Hub counts them. Half a surrogate pair would make the text invalid there. */
const characters = (text: string) => Array.from(text).filter((c) => !/^\p{Cs}$/u.test(c))

export const firstCharacters = (text: string, count: number) =>
  characters(text.slice(0, count * 2 + 2)).slice(0, count).join('')

export const lastCharacters = (text: string, count: number) =>
  characters(text.slice(-count * 2 - 2)).slice(-count).join('')
