const NAME = /[a-z0-9_\-\u0080-\u{10ffff}]/iu
const SPACE = /[ \t\n]/

/**
 * Whether a selector tests the attribute `value`, in any place of it. That would tell what a field holds,
 * one character after another. Reads the selector as CSS does: names can have escapes, a string can have
 * brackets in it and what the end leaves open counts as closed. A selector that is not valid can get
 * either answer.
 */
export function testsValue(selector: string): boolean {
  const css = new Reader(selector)
  while (!css.isDone) {
    if (css.skipComment()) continue
    const character = css.take()
    if (character === '"' || character === "'") css.skipString(character)
    else if (character === '[') {
      if (css.takeAttribute() === 'value') return true
    } else if (character === '#' || character === '@') css.takeName()
    // The start of a comment in HTML. What comes after it is not a part of a name.
    else if (character === '<' && css.skip('!--')) continue
    else {
      css.back()
      const name = css.takeName()
      if (name === '') css.take()
      // The only function whose content follows other rules: a quote in it starts no string.
      else if (name.toLowerCase() === 'url' && css.skip('(')) css.skipUrl()
    }
  }
  return false
}

class Reader {
  readonly #characters: string[]
  #at = 0

  constructor(text: string) {
    this.#characters = [...text.replace(/\r\n?|\f/g, '\n')]
  }

  get isDone(): boolean {
    return this.#at >= this.#characters.length
  }

  take(): string {
    return this.#characters[this.#at++] ?? ''
  }

  back(): void {
    this.#at--
  }

  /** Takes these characters if they come next. */
  skip(text: string): boolean {
    if (this.#characters.slice(this.#at, this.#at + text.length).join('') !== text) return false
    this.#at += text.length
    return true
  }

  skipComment(): boolean {
    if (!this.skip('/*')) return false
    while (!this.isDone && !this.skip('*/')) this.#at++
    return true
  }

  /** Ends at the quote or at a line break, where CSS gives up a string. */
  skipString(quote: string): void {
    for (;;) {
      const character = this.take()
      if (character === '' || character === quote || character === '\n') return
      if (character === '\\') this.#at++
    }
  }

  skipUrl(): void {
    this.#skipSpace()
    if (this.#next === '"' || this.#next === "'") return
    for (;;) {
      const character = this.take()
      if (character === '' || character === ')') return
      if (character === '\\') this.#at++
    }
  }

  /** The name after the bracket without its namespace, in lower case. */
  takeAttribute(): string {
    this.#skipGap()
    const first = this.#takeStarOrName()
    this.#skipGap()
    // In `[a|=b]` the line is a part of the comparison.
    if (this.#next !== '|' || this.#characters[this.#at + 1] === '=') return first.toLowerCase()
    this.#at++
    this.#skipGap()
    return this.takeName().toLowerCase()
  }

  /** A name with its escapes decoded. Empty when none comes next. */
  takeName(): string {
    let name = ''
    for (;;) {
      if (NAME.test(this.#next)) name += this.take()
      else if (this.#next === '\\' && this.#characters[this.#at + 1] !== '\n') name += this.#takeEscape()
      else return name
    }
  }

  get #next(): string {
    return this.#characters[this.#at] ?? ''
  }

  #takeStarOrName(): string {
    return this.skip('*') ? '*' : this.takeName()
  }

  #takeEscape(): string {
    this.#at++
    let digits = ''
    while (digits.length < 6 && /[0-9a-f]/i.test(this.#next)) digits += this.take()
    if (digits === '') return this.take()
    if (SPACE.test(this.#next)) this.#at++
    const code = parseInt(digits, 16)
    return code === 0 || code > 0x10ffff ? '\ufffd' : String.fromCodePoint(code)
  }

  #skipSpace(): void {
    while (SPACE.test(this.#next)) this.#at++
  }

  #skipGap(): void {
    do this.#skipSpace()
    while (this.skipComment())
  }
}
