/** What a line with a text from somewhere else begins with. No line of the terminal's own words does. */
export const GUTTER = '  | '

const BREAK = '⏎'
const NAMES: Record<string, string> = { '\t': 'TAB', '\x1b': 'ESC' }

// Control and format characters, line and paragraph separators, halves of characters and everything that
// takes no space. The blank braille pattern looks like a space. The four after it draw nothing either: an
// empty note, two blanks of Egyptian writing and a filler of Khitan.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\u{1d159}\u{13441}\u{13442}\u{16fe4}]/u
/** Asks for the coloured form of the emoji before it. */
const COLOURED = '\ufe0f'
const EMOJI = /^(?!\p{ASCII})\p{Emoji}$/u

const LINE_BREAK = /\r\n|\r|\n/
const LONG_GAP = /\p{Zs}{9,}/gu
const BLANK = /^\p{Zs}*$/u
/** A word of the command line in a message is cut after this many characters. */
const MAX_SHOWN_WORD = 100
/** How many empty lines in a row are shown as they are. */
const EMPTY_LINES = 2

/** Makes a text safe to print within a line. What can't be seen becomes a mark. */
export function visible(text: string): string {
  return text.split(LINE_BREAK).map(markUnseen).join(BREAK).replace(LONG_GAP, gapMark)
}

/** The same for a text with lines. The mark of a break stands at the end of its line. */
export function visibleLines(text: string): string[] {
  const lines = text.split(LINE_BREAK).map((line) => markUnseen(line).replace(LONG_GAP, gapMark))
  const shown: string[] = []
  for (let at = 0; at < lines.length; ) {
    let end = at
    while (end < lines.length && BLANK.test(lines[end] ?? '')) end++
    if (end - at > EMPTY_LINES) {
      shown.push(`[${end - at} empty lines]`)
      at = end
      continue
    }
    shown.push((lines[at] ?? '') + (at < lines.length - 1 ? BREAK : ''))
    at++
  }
  return shown
}

/** A word of the command line for a message about it. */
export function shownWord(word: string): string {
  return visible(word.slice(0, MAX_SHOWN_WORD))
}

/**
 * Text from a page or an agent as lines for the terminal, each behind the gutter. They are wrapped here,
 * so that the terminal does not do it and put a part of the text at the start of a line.
 */
export function quoted(text: string, width: number): string[] {
  return visibleLines(text).flatMap((line) => wrap(line, width - GUTTER.length)).map((line) => GUTTER + line)
}

/** A host with its port that the engine took from an address. */
interface Host {
  host: string
}

// Nothing else can stand in a sentence of the terminal: with a space, a colon or a quote a text could go on
// as the terminal's own words.
const PLAIN = /^[\w.-]+$/
const PLAIN_HOST = /^[\w.:[\]-]+$/

/**
 * A sentence of the terminal around texts from somewhere else. When one of them is not plain or they do not
 * fit into a line, each of them gets lines of its own behind the gutter.
 */
export function sentence(width: number, words: readonly string[], ...given: Array<string | Host>): string {
  const texts = given.map((one) => (typeof one === 'string' ? one : one.host))
  const arePlain = given.every((one) => (typeof one === 'string' ? PLAIN.test(one) : PLAIN_HOST.test(one.host)))
  const whole = words.map((word, n) => word + (texts[n] ?? '')).join('')
  // The terminal may wrap the words after the last text. They are its own.
  if (arePlain && columns(whole) - columns(words.at(-1) ?? '') <= width) return whole
  const lines: string[] = []
  let own = words[0] ?? ''
  for (const [n, text] of texts.entries()) {
    lines.push(own.trim(), ...quoted(visible(text), width))
    own = (words[n + 1] ?? '').replace(/^[.,:]/, '')
  }
  return [...lines, own.trim()].filter((line) => line !== '').join('\n')
}

function markUnseen(text: string): string {
  let result = ''
  let previous = ''
  for (const character of text) {
    const isSeen = !UNSEEN.test(character) || (character === COLOURED && EMOJI.test(previous))
    result += isSeen ? character : `[${NAMES[character] ?? codeOf(character)}]`
    previous = character
  }
  return result
}

function codeOf(character: string): string {
  return `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`
}

function gapMark(gap: string): string {
  return `[${gap.length} spaces]`
}

/** Too many for some characters and never too few. Node has no function for the real number. */
function columns(text: string): number {
  let count = 0
  for (const character of text) count += columnsOf(character)
  return count
}

function columnsOf(character: string): number {
  return character <= '\x7f' ? 1 : 2
}

/** Breaks after the last space in the second half of a line, otherwise wherever it is full. */
function wrap(line: string, width: number): string[] {
  const most = Math.max(width, 2)
  const lines: string[] = []
  let current = ''
  let used = 0
  for (const character of line) {
    if (used + columnsOf(character) > most) {
      const space = current.lastIndexOf(' ') + 1
      const end = space > current.length / 2 ? space : current.length
      lines.push(current.slice(0, end))
      current = current.slice(end)
      used = columns(current)
    }
    current += character
    used += columnsOf(character)
  }
  return [...lines, current]
}
