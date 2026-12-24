import { cut } from './cut.ts'

const MAX_TIME = 40
const MAX_TITLE = 100
const MAX_WORDS_BESIDE = 3
const [FIRST_YEAR, LAST_YEAR] = [1990, 2100]
/** A number below the first is in seconds, one below the second in milliseconds and a larger one in microseconds. */
const [FROM_MS, FROM_MICROS] = [1e11, 1e14]

const ISO = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(\s?(Z|[+-]\d{2}:?\d{2}))?)?$/i
const YEAR_FIRST = /(?<!\d)\d{4}([-/.])\d{1,2}\1\d{1,2}(?!\d)/
const YEAR_LAST = /(?<!\d)\d{1,2}([-/.])\d{1,2}\1\d{4}(?!\d)/
/** "Dec 24, 2026" and "24th of December 2026", with a month in any language. */
const IN_WORDS = /\p{L}{3,}\.?\s+\d{1,2}(st|nd|rd|th)?,?\s+\d{4}(?!\d)|(?<!\d)\d{1,2}(st|nd|rd|th)?\.?[\s-]+((of|de)\s+)?\p{L}{3,}\.?,?[\s-]+(de\s+)?\d{4}(?!\d)/iu
const ENGLISH_MONTH = /\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/i
const CLOCK = /(?<!\d)\d{1,2}:\d{2}(:\d{2})?(\s*[ap]\.?m\b\.?)?/i
const ZONE = /\b(GMT|UTC)?[+-]\d{1,2}:?(\d{2})?\b/i

/** What the page says about the date of an element. */
export interface DateText {
  text: string
  /** A `title` can be any text. The other two are there to hold a date. */
  from: 'datetime' | 'number' | 'title'
}

/** The date as ISO 8601 when it can be read, else the text. Null for a title that is no date. */
export function readDate({ text, from }: DateText): { shown: string; isRead: boolean } | null {
  const whole = text.replace(/\s+/g, ' ').trim()
  const read = from === 'number' ? ofNumber(Number(whole)) : ofText(whole)
  if (read !== null) return { shown: read, isRead: true }
  return whole === '' || (from === 'title' && !isDate(whole)) ? null : { shown: cut(whole, MAX_TIME), isRead: false }
}

function ofNumber(value: number): string | null {
  return isoOf(value < FROM_MS ? value * 1_000 : value < FROM_MICROS ? value : value / 1_000)
}

/** A day without a time stays a day. A time without a zone is one of this computer. */
function ofText(text: string): string | null {
  if (!ISO.test(text) && !isDate(text)) return null
  // Nobody can tell whether 03/04/2026 is in March, and the parser knows only English months.
  if (YEAR_LAST.test(text) || (IN_WORDS.test(text) && !ENGLISH_MONTH.test(text))) return null
  const plain = text.replace(/\([^)]*\)$/, '').replace(/\b(at|of|on)\b|,/gi, ' ').replace(/(\d)(st|nd|rd|th)\b/i, '$1').replace(/(\d)([ap]\.?m)/i, '$1 $2')
  // The parser takes 2026-12-24 alone for a time in UTC and every other form without a zone for a local one.
  const at = Date.parse(!ISO.test(text) ? plain : CLOCK.test(text) ? text : `${text}T00:00`)
  const iso = isoOf(at)
  if (iso === null || CLOCK.test(text)) return iso
  const day = new Date(at)
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
}

/** Whether the text is a date with little beside it, such as the day of the week. */
function isDate(text: string): boolean {
  if (text.length > MAX_TITLE) return false
  const day = [YEAR_FIRST, YEAR_LAST, IN_WORDS].find((pattern) => pattern.test(text))
  // "Room 12 2026" looks like one too.
  if (!day || (day === IN_WORDS && !ENGLISH_MONTH.test(text) && !CLOCK.test(text))) return false
  const beside = [/\([^)]*\)$/, day, CLOCK, ZONE].reduce((rest, pattern) => rest.replace(pattern, ' '), text)
  return !/\d/.test(beside) && (beside.match(/\p{L}+/gu) ?? []).length <= MAX_WORDS_BESIDE
}

function isoOf(ms: number): string | null {
  const at = new Date(ms)
  return at.getUTCFullYear() >= FIRST_YEAR && at.getUTCFullYear() <= LAST_YEAR ? at.toISOString() : null
}
