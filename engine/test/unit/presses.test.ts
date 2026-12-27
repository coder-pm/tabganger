import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Frame } from 'patchright'
import type { CountOptions } from '../../src/page-presses.ts'
import type { FieldFacts } from '../../src/page-tools.ts'
import { countsAsSent, Presses, pressKeyOf } from '../../src/presses.ts'

const PAGE = 'https://example.com/thread?id=7'

test('a press is over once the path or the query of the page changed', () => {
  const presses = new Presses(0)
  assert.deepEqual(presses.countOptions(PAGE), { press: null, hasMoved: false, hasSent: false })
  const number = presses.next()
  presses.began(number, PAGE)
  for (const [url, hasMoved] of [
    [PAGE, false],
    [`${PAGE}#last`, false],
    ['https://example.com/thread?id=8', true],
    ['https://example.com/other?id=7', true],
  ] as const) {
    assert.deepEqual(presses.countOptions(url), { press: number, hasMoved, hasSent: false }, url)
  }
})

test('a press is over once the same path is on another host', () => {
  const presses = new Presses(0)
  presses.began(1, PAGE)
  assert.deepEqual(presses.countOptions(PAGE.replace('example.com', 'example.org')), { press: 1, hasMoved: true, hasSent: false })
})

test('only a request after the last press counts', () => {
  const presses = new Presses(0)
  presses.noteSent()
  const first = presses.next()
  presses.began(first, PAGE)
  assert.equal(presses.countOptions(PAGE).hasSent, false)
  presses.noteSent()
  assert.equal(presses.countOptions(PAGE).hasSent, true)
  const second = presses.next()
  assert.notEqual(second, first)
  presses.began(second, PAGE)
  assert.deepEqual(presses.countOptions(PAGE), { press: second, hasMoved: false, hasSent: false })
})

test('a field counts after its frame went away until a press lists it or the page is another one', () => {
  const frame = { isDetached: () => true } as unknown as Frame
  const [none, field] = [{ press: null, hasMoved: false, hasSent: false }, { name: 'reply', value: 'hello', length: 5, byAgent: true } as FieldFacts]
  const written = (fields = [field]): Presses => {
    const presses = new Presses(0)
    presses.writes(frame, 1)
    presses.looked(frame, fields)
    return presses
  }
  const names = (presses: Presses, documentId: number | null = 1, count: CountOptions = none): string[] => [...presses.gone(count, documentId).values()].flatMap(({ fields }) => fields.map(({ name }) => name))
  // The text itself is not kept.
  assert.deepEqual([...written().gone(none, 1).values()][0]?.fields, [{ ...field, value: null, gone: true }])
  assert.deepEqual(names(written()), ['reply'])
  assert.deepEqual(names(written(), null), ['reply'])
  assert.deepEqual(names(written(), 2), [])
  assert.deepEqual(names(written([])), [])
  // The page did not say which document it was.
  const unknown = new Presses(0)
  unknown.writes(frame, null)
  unknown.looked(frame, [field])
  assert.deepEqual(names(unknown), ['reply'])
  assert.deepEqual(names(written([{ ...field, byAgent: undefined }])), [])

  // Listed while the frame was there: it ends as every other field does.
  const listed = written()
  listed.began(1, PAGE, [frame])
  assert.deepEqual(names(listed, 1, { press: 1, hasMoved: false, hasSent: false }), ['reply'])
  assert.deepEqual(names(listed, 1, { press: 1, hasMoved: false, hasSent: true }), [])
  const moved = written()
  moved.began(1, PAGE, [frame])
  assert.deepEqual(names(moved, 1, { press: 1, hasMoved: true, hasSent: false }), [])
  // Listed as one that is gone.
  const asked = written()
  asked.began(1, PAGE, [], [frame])
  assert.deepEqual(names(asked), [])

  // Another text in the same frame is another one for the memory of a denial.
  const presses = written()
  const idOf = (): number | undefined => [...presses.gone(none, 1).values()][0]?.hash
  const first = idOf()
  presses.writes(frame, 1)
  assert.notEqual(idOf(), first)
})

test('only the last press that listed a field of a frame that is gone ends its count', () => {
  const frame = { isDetached: () => true } as unknown as Frame
  const presses = new Presses(0)
  presses.writes(frame, 1)
  presses.looked(frame, [{ name: 'reply', value: 'hello', length: 5, byAgent: true } as FieldFacts])
  presses.began(1, PAGE, [frame])
  presses.began(2, PAGE)
  assert.equal(presses.gone({ press: 2, hasMoved: false, hasSent: true }, 1).size, 1)
})

test('a denial is remembered for its time and only for the same press', async () => {
  const presses = new Presses(50)
  const key = pressKeyOf([PAGE, 1])
  presses.deny(key)
  assert.deepEqual([presses.isDenied(key), presses.isDenied(pressKeyOf([PAGE, 2]))], [true, false])
  await sleep(60)
  assert.equal(presses.isDenied(key), false)
})

const counts = (page: string, request: string, method = 'POST', type = 'fetch'): boolean => countsAsSent(page, request, method, type)

test('a request that is GET does not count as sent and one with another method does', () => {
  assert.deepEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((method) => counts(PAGE, PAGE, method)), [false, true, true, true, true])
})

test('a beacon does not count as sent and other kinds of requests do', () => {
  assert.deepEqual(['ping', 'fetch', 'xhr', 'document'].map((type) => counts(PAGE, PAGE, 'POST', type)), [false, true, true, true])
})

test('a request counts as sent only to the host of the page or one below it', () => {
  for (const [page, request, isCounted] of [
    ['https://example.com/', 'https://example.com/x', true],
    ['https://example.com/', 'https://www.example.com/x', true],
    ['https://example.com/', 'https://api.example.com/x', true],
    ['https://www.example.com/', 'https://example.com/x', true],
    ['https://www.example.com/', 'https://www.example.com/x', true],
    ['https://www.example.com/', 'https://api.example.com/x', true],
    ['https://example.com/', 'https://example.org/x', false],
    ['https://example.com/', 'https://stats.example.net/x', false],
    ['https://example.com/', 'https://notexample.com/x', false],
    ['https://app.example.com/', 'https://api.example.com/x', false],
    ['https://app.example.com/', 'https://example.com/x', false],
  ] as const) {
    assert.equal(counts(page, request), isCounted, `${page} ${request}`)
  }
})

test('the port plays no part in what counts as sent', () => {
  assert.equal(counts('http://example.com:8080/', 'http://example.com:9090/x'), true)
  assert.equal(counts('http://example.com:8080/', 'http://example.org:8080/x'), false)
})

test('for a page on an IP address only the same address counts as sent', () => {
  assert.equal(counts('http://192.0.2.1/', 'http://192.0.2.1:81/x'), true)
  assert.equal(counts('http://192.0.2.1/', 'http://192.0.2.10/x'), false)
  assert.equal(counts('http://192.0.2.1/', 'http://example.com/x'), false)
  assert.equal(counts('http://[2001:db8::1]/', 'http://[2001:db8::1]/x'), true)
  assert.equal(counts('http://[2001:db8::1]/', 'http://[2001:db8::2]/x'), false)
})

test('an address without a host or one that can not be parsed does not count as sent', () => {
  for (const [page, request] of [['https://example.com/', 'https://'], ['nothing', 'https://example.com/'], ['nothing', 'nothing'], ['about:blank', 'about:blank'], ['about:blank', 'https://example.com./x']] as const) {
    assert.equal(counts(page, request), false, `${page} ${request}`)
  }
})
