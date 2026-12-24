import type { Slices } from './slices.ts'

/** Shorter values are only looked for where no letter and no digit is beside them. A "1" is part of too many texts. */
const SHORT_VALUE = 4
/** With more different values than this, the texts beside them are left out. To look for each one in all of them takes too long. */
export const MAX_SECRETS = 500

/** The scheme and the host. The user judges an address by these, so they always stay. */
const ORIGIN = /^((?:[a-z][a-z0-9+.-]*:)?\/\/)([^/?#]*@)?([^/?#]*)/i
/** How many characters are read before the clock is. */
const READ_AT_ONCE = 1_024
/** How often a value in an address can be percent-encoded and is still found. */
const MAX_LEVELS = 3
const [PLUS, SPACE] = [0x2b, 0x20]

type IsLetter = (text: string, at: number, isBefore: boolean) => boolean

interface Bytes {
  /** Every byte as one character. A form writes a space as "+", so both are a space here. */
  bytes: string
  /** Where each byte begins in the text it comes from. One within a character has the end of that. */
  starts: number[]
}

/** Takes secret values out of texts, in slices. */
export class Hiding {
  /** There are more values than the limit. No text is shown then. */
  readonly isTooMuch: boolean
  readonly #slices: Slices
  readonly #long: string[]
  readonly #short: string[]
  #encoded: Promise<{ long: string[]; short: string[] }> | null = null

  constructor(secrets: Iterable<string>, slices: Slices, limit = Infinity) {
    const known = [...new Set(secrets)].filter((value) => value.trim() !== '')
    // The snapshot of a page has single spaces, its fields may have more.
    const values = [...new Set(known.flatMap((value) => [value, oneLine(value)]))]
    this.isTooMuch = known.length > limit
    this.#slices = slices
    this.#long = values.filter((value) => value.length >= SHORT_VALUE)
    this.#short = values.filter((value) => value.length < SHORT_VALUE)
  }

  /** Takes the values out of a text. One that had any gets single spaces and no line breaks. */
  async hide(text: string): Promise<string> {
    const left = await this.hideInLines(text)
    return left === text ? text : oneLine(left)
  }

  /** The same for a text that keeps its lines. */
  hideInLines(text: string): Promise<string> {
    return this.#hideIn(text, this.#long, this.#short)
  }

  /** The same for a text as the browser draws it. A style can draw a value in capitals, so the case does not count. */
  hideInDrawn(text: string): Promise<string> {
    return this.#hideIn(text, this.#long.map(withoutCase), this.#short.map(withoutCase), withoutCase)
  }

  /** `read` gives the text to look in. It must keep the place of every character. */
  async #hideIn(text: string, long: string[], short: string[], read = (text: string): string => text): Promise<string> {
    if (this.isTooMuch) return ''
    let left = text
    for (;;) {
      const gone = await this.#find(read(left), long)
      if (!gone) break
      // What was on both sides of a value can be one too.
      left = without(left, gone)
    }
    const gone = await this.#find(read(left), [], short)
    return gone ? without(left, gone) : left
  }

  /** Takes them out of the path, the query and the fragment of an address, also percent-encoded up to three times. */
  async hideInUrl(url: string): Promise<string> {
    const [start = '', scheme = '', user = '', host = ''] = ORIGIN.exec(url) ?? []
    return scheme + (await this.#hideInPart(user)) + host + (await this.#hideInPart(url.slice(start.length)))
  }

  /** What was on both sides of a value can be one too, so it looks again until there is none. */
  async #hideInPart(part: string): Promise<string> {
    for (let before = part; ; ) {
      const left = await this.#hideEncoded(await this.hideInLines(before))
      if (left === before) return left
      before = left
    }
  }

  async #hideEncoded(text: string): Promise<string> {
    if (!/[%+]/.test(text) || this.#long.length + this.#short.length === 0) return text
    this.#encoded ??= this.#encode()
    const { long, short } = await this.#encoded
    // The bytes that the text stands for, so it does not matter which of them are encoded and how.
    let read = await this.#bytesOf(text, true)
    for (let level = 1; ; level++) {
      const gone = await this.#find(read.bytes, long, short, isLetterByte)
      if (gone) return without(text, gone, read.starts)
      // An address in the query of another one is encoded once more.
      if (level === MAX_LEVELS || !read.bytes.includes('%')) return text
      read = await this.#decoded(read)
    }
  }

  /** The bytes that these stand for when they are percent-encoded themselves. */
  async #decoded({ bytes, starts }: Bytes): Promise<Bytes> {
    const [parts, places]: [string[], number[]] = [[], []]
    for (let at = 0; at < bytes.length; ) {
      const codes: number[] = []
      for (const end = at + READ_AT_ONCE; at < end && at < bytes.length; ) {
        const isByte = bytes[at] === '%' && /^[0-9a-f]{2}$/i.test(bytes.slice(at + 1, at + 3))
        const code = isByte ? parseInt(bytes.slice(at + 1, at + 3), 16) : bytes.charCodeAt(at)
        codes.push(code === PLUS ? SPACE : code)
        places.push(starts[at] ?? 0)
        at += isByte ? 3 : 1
      }
      parts.push(String.fromCharCode(...codes))
      if (this.#slices.isOver) await this.#slices.next()
    }
    places.push(starts.at(-1) ?? 0)
    return { bytes: parts.join(''), starts: places }
  }

  async #encode(): Promise<{ long: string[]; short: string[] }> {
    const encode = async (values: string[]): Promise<string[]> => {
      const all: string[] = []
      for (const value of values) all.push((await this.#bytesOf(value, false)).bytes)
      return all
    }
    return { long: await encode(this.#long), short: await encode(this.#short) }
  }

  /** Marks where the values are, or returns null when none is there. A short one counts only between two others than letters. */
  async #find(text: string, long: string[], short: string[] = [], isLetter: IsLetter = isLetterAt): Promise<Uint8Array | null> {
    let gone: Uint8Array | null = null
    for (const values of [long, short]) {
      for (const value of values) {
        let [from, to] = [-1, -1]
        for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
          if (this.#slices.isOver) await this.#slices.next()
          if (values === short && (isLetter(text, at - 1, true) || isLetter(text, at + value.length, false))) continue
          gone ??= new Uint8Array(text.length)
          if (at > to) {
            if (from >= 0) gone.fill(1, from, to)
            from = at
          }
          to = at + value.length
        }
        if (from >= 0) gone?.fill(1, from, to)
        if (this.#slices.isOver) await this.#slices.next()
      }
    }
    return gone
  }

  async #bytesOf(text: string, isEncoded: boolean): Promise<Bytes> {
    const [parts, starts]: [string[], number[]] = [[], []]
    for (let at = 0; at < text.length; ) {
      const codes: number[] = []
      for (const end = at + READ_AT_ONCE; at < end && at < text.length; ) {
        const code = text.codePointAt(at) ?? 0
        const isByte = isEncoded && code === 0x25 && /^[0-9a-f]{2}$/i.test(text.slice(at + 1, at + 3))
        const next = at + (isByte ? 3 : code > 0xffff ? 2 : 1)
        const bytes = isByte ? [parseInt(text.slice(at + 1, next), 16)] : code < 0x80 ? [code] : [...Buffer.from(String.fromCodePoint(code))]
        for (const [n, byte] of bytes.entries()) {
          codes.push(byte === PLUS ? SPACE : byte)
          starts.push(n === 0 ? at : next)
        }
        at = next
      }
      parts.push(String.fromCharCode(...codes))
      if (this.#slices.isOver) await this.#slices.next()
    }
    starts.push(text.length)
    return { bytes: parts.join(''), starts }
  }
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** The text without upper case, as long as before. A letter whose other case has another length, such as "ß", stays as it is. */
export function withoutCase(text: string): string {
  return text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase()).replace(/(?![a-z])\p{Changes_When_Casemapped}/gu, (letter) => {
    // By way of the capital, because some letters share one, such as the two forms of the Greek sigma.
    const capital = sameLength(letter, letter.toUpperCase())
    return sameLength(capital, capital.toLowerCase())
  })
}

function sameLength(letter: string, other: string): string {
  return other.length === letter.length ? other : letter
}

/** The text without what is marked. `starts` says where in the text each mark belongs. */
function without(text: string, gone: Uint8Array, starts?: number[]): string {
  const place = (at: number): number => starts?.[at] ?? at
  const parts: string[] = []
  for (let from = 0; from < gone.length; ) {
    const start = gone.indexOf(1, from)
    const end = start < 0 ? -1 : gone.indexOf(0, start)
    parts.push(text.slice(place(from), start < 0 ? text.length : place(start)))
    if (start < 0) break
    from = end < 0 ? gone.length : end
  }
  return parts.join('')
}

/** Whether a letter or a digit is at this place. `isBefore`: the place is the end of a character. */
function isLetterAt(text: string, at: number, isBefore: boolean): boolean {
  const isLow = isBefore && /[\udc00-\udfff]/.test(text[at] ?? '')
  const code = text.codePointAt(isLow ? at - 1 : at)
  return at >= 0 && code !== undefined && /[\p{L}\p{N}]/u.test(String.fromCodePoint(code))
}

/** All bytes of a character outside of ASCII count as a letter. */
function isLetterByte(bytes: string, at: number): boolean {
  return /[a-z0-9\u0080-\u00ff]/i.test(bytes[at] ?? ' ')
}
