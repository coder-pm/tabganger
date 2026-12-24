/** An escape in CSS: up to 6 hex digits with one white space after them, a line break or any other character. */
const ESCAPE = /\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\n\r\f])?|(\r\n|[\n\r\f])|([^]))/giu

/** What the browser says about a field because of its value. A comment can stand before the name. */
const STATES = /:(?:\/\*[^]*\*\/)?(?:(?:user-)?(?:in)?valid|in-range|out-of-range|placeholder-shown|(?:-webkit-)?autofill|blank|dir\()/

/**
 * Whether a selector may test the attribute `value`, which would tell what a field holds, one character
 * after another, or a pseudo class that depends on the value. It looks for the word anywhere, also where it is only a part of a name or a text. A
 * second reader of CSS beside the one of the browser would sooner or later read something in another way.
 */
export function mayTestValue(selector: string): boolean {
  const plain = selector
    .replace(ESCAPE, (_escape, digits: string | undefined, _lineBreak: string | undefined, other: string | undefined) => {
      if (digits === undefined) return other ?? ''
      const code = parseInt(digits, 16)
      return code > 0x10ffff ? '\ufffd' : String.fromCodePoint(code)
    })
    .replaceAll('\0', '')
    .replace(/\r\n?|\f/g, '\n')
    .toLowerCase()
  return plain.includes('value') || STATES.test(plain)
}
