/** Shorter values are only looked for where no letter and no digit is beside them. A "1" is part of too many texts. */
const SHORT_VALUE = 4

/** The scheme and the host. The user judges an address by these, so they always stay. */
const ORIGIN = /^((?:[a-z][a-z0-9+.-]*:)?\/\/)([^/?#]*@)?([^/?#]*)/i

export interface Hiding {
  /** Takes the values out of a text. One that had any gets single spaces and no line breaks. */
  hide: (text: string) => string
  /** The same for a text that keeps its lines. */
  hideInLines: (text: string) => string
  /** Takes them out of the path, the query and the fragment of an address, also percent-encoded. */
  hideInUrl: (url: string) => string
}

/** What takes these values out of texts. */
export function hiding(secrets: string[]): Hiding {
  // The snapshot of a page has single spaces, its fields may have more.
  const values = [...new Set(secrets.flatMap((value) => [value, oneLine(value)]))].filter((value) => value.trim() !== '').sort((a, b) => b.length - a.length)
  if (values.length === 0) return { hide: same, hideInLines: same, hideInUrl: same }
  const long = values.filter((value) => value.length >= SHORT_VALUE)
  const short = values.filter((value) => value.length < SHORT_VALUE).map((value) => value.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))
  const alone = short.length === 0 ? null : new RegExp(`(?<![\\p{L}\\p{N}])(?:${short.join('|')})(?![\\p{L}\\p{N}])`, 'gu')
  const hideInLines = (text: string): string => {
    const left = long.reduce((left, value) => left.replaceAll(value, ''), text)
    return alone ? left.replace(alone, '') : left
  }
  const encoded = values.map((value) => ({ bytes: bytesOf(value).map(({ byte }) => byte).join(''), isShort: value.length < SHORT_VALUE }))
  const hideInPart = (part: string): string => {
    const left = hideInLines(part)
    return /[%+]/.test(left) ? hideEncoded(left, encoded) : left
  }
  return {
    hideInLines,
    hide: (text) => {
      const left = hideInLines(text)
      return left === text ? text : oneLine(left)
    },
    hideInUrl: (url) => {
      const [start = '', scheme = '', user = '', host = ''] = ORIGIN.exec(url) ?? []
      return scheme + hideInPart(user) + host + hideInPart(url.slice(start.length))
    },
  }
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function same(text: string): string {
  return text
}

/** Looks for the bytes that the text stands for, so it does not matter which of them are encoded and how. */
function hideEncoded(text: string, values: Array<{ bytes: string; isShort: boolean }>): string {
  const bytes = bytesOf(text, true)
  const whole = bytes.map(({ byte }) => byte).join('')
  const gone = new Set<number>()
  for (const { bytes: value, isShort } of values) {
    for (let at = whole.indexOf(value); at >= 0; at = whole.indexOf(value, at + 1)) {
      const isPart = isWord(whole[at - 1]) || isWord(whole[at + value.length])
      if (!isShort || !isPart) for (let n = at; n < at + value.length; n++) gone.add(n)
    }
  }
  return gone.size === 0 ? text : bytes.map(({ source }, n) => (gone.has(n) ? '' : source)).join('')
}

/** Every byte of the text as one character, next to what it was written as. A form writes a space as "+". */
function bytesOf(text: string, isEncoded = false): Array<{ byte: string; source: string }> {
  return (text.match(isEncoded ? /%[0-9a-f]{2}|[^]/giu : /[^]/gu) ?? []).flatMap((source) => {
    const isByte = isEncoded && source.length === 3 && source.startsWith('%')
    const bytes = isByte ? [parseInt(source.slice(1), 16)] : [...Buffer.from(source)]
    // The source goes with the first byte of a character.
    return bytes.map((byte, n) => ({ byte: byte === 0x2b ? ' ' : String.fromCharCode(byte), source: n === 0 ? source : '' }))
  })
}

/** All bytes of a character outside of ASCII count as a letter. */
function isWord(byte = ' '): boolean {
  return /[a-z0-9\u0080-\u00ff]/i.test(byte)
}
