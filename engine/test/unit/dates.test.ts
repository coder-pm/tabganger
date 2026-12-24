import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DateText } from '../../src/dates.ts'
import { readDate } from '../../src/dates.ts'

const shown = (from: DateText['from'], texts: string[]): Array<string | undefined> => texts.map((text) => readDate({ text, from })?.shown)

test('a date that can be read is shown as ISO 8601', () => {
  const same = '2026-12-24T14:15:00.000Z'
  const texts = [
    '2026-12-24T15:15:00+01:00',
    '2026-12-24T15:15:00+0100',
    '2026-12-24 14:15:00Z',
    'Thursday, December 24, 2026 at 3:15:00 PM GMT+1',
    'Thu Dec 24 2026 15:15:00 GMT+0100 (Central European Standard Time)',
    '24th Dec 2026, 2:15pm UTC',
  ]
  for (const from of ['datetime', 'title'] as const) assert.deepEqual(shown(from, texts), texts.map(() => same))
  // Without a zone it is a time of this computer.
  const local = new Date(2026, 11, 24, 15, 15).toISOString()
  const locals = ['2026-12-24T15:15', '2026/12/24 15:15', 'Dec 24, 2026 3:15 PM']
  assert.deepEqual(shown('title', locals), locals.map(() => local))
})

test('a day without a time stays a day', () => {
  assert.deepEqual(shown('title', ['2026-12-24', '2026.12.24', 'December 24, 2026', '24-Dec-2026']), ['2026-12-24', '2026-12-24', '2026-12-24', '2026-12-24'])
})

test('a date that can not be read for certain is shown as it is', () => {
  const texts = ['03/04/2026 15:15', '24.12.2026', 'czwartek, 24 grudnia 2026 15:15', 'Dec 24, 2026 3:15 PM CET', '2026-13-45']
  assert.deepEqual(shown('title', texts), texts)
  assert.deepEqual(shown('datetime', ['PT3H', '', ' ', 'x'.repeat(50)]), ['PT3H', undefined, undefined, 'x'.repeat(40)])
})

test('a title that is no date is not one', () => {
  const texts = ['Page 3', 'Room 12 2026', 'Version 2026', '12:30', 'Reply to Ada in thread 5 of 2026-12-24', 'What we all said in the end on 2026-12-24', '3 days ago', '']
  assert.deepEqual(shown('title', texts), texts.map(() => undefined))
})

test('a number is in seconds, milliseconds or microseconds', () => {
  const same = '2023-11-14T22:13:20.000Z'
  assert.deepEqual(shown('number', ['1700000000', '1700000000000', '1700000000000000', '1700000000.5', '12']), [same, same, same, '2023-11-14T22:13:20.500Z', '12'])
})
