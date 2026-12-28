import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Frame, Page, Request } from 'patchright'
import { canCarryPost, Sending } from '../../src/sending.ts'

const SITES = new Set(['example.com', 'other.co.uk'])
const POST = { method: 'POST', resourceType: 'fetch', isNavigation: false, url: 'https://api.example.com/posts' }

for (const [what, facts, counts] of [
  ['a post to a site of the call', {}, true],
  ['one by the older way of scripts', { resourceType: 'xhr' }, true],
  ['a form into a frame', { resourceType: 'document' }, true],
  ['a post to another site of the call', { url: 'https://www.other.co.uk/' }, true],
  ['a post to a foreign site', { url: 'https://counter.example.net/' }, false],
  ['a post to a site with the same ending', { url: 'https://foreign.co.uk/' }, false],
  ['a post to an address without a host', { url: 'data:text/plain,x' }, false],
  ['a form of the tab to a foreign site', { resourceType: 'document', isNavigation: true, url: 'https://example.net/' }, true],
  ['a new page', { method: 'GET', resourceType: 'document', isNavigation: true }, false],
  ...['PUT', 'PATCH', 'DELETE'].map((method) => [`${method} to a foreign site`, { method, url: 'https://example.net/' }, true] as const),
  ...['GET', 'HEAD', 'OPTIONS'].map((method) => [`${method} to a site of the call`, { method }, false] as const),
  ...['ping', 'cspreport', 'other'].map((resourceType) => [`a post of the type ${resourceType}`, { resourceType }, false] as const),
] as const) {
  test(`${what} ${counts ? 'can' : 'can not'} carry a post of the user`, () => {
    assert.equal(canCarryPost({ ...POST, ...facts }, SITES), counts)
  })
}

const pageAt = (url: string): Page => ({ url: () => url, mainFrame: () => null }) as unknown as Page
const requestTo = (url: string, method = 'POST', resourceType = 'fetch'): Request =>
  ({ method: () => method, resourceType: () => resourceType, isNavigationRequest: () => false, url: () => url }) as Request
const nothing = (): Promise<void> => Promise.resolve()

for (const [what, address, request, counts] of [
  ['a post from a page without a site', 'about:blank', requestTo('https://example.net/'), true],
  ['a post from a page of a blob', 'blob:https://example.com/1', requestTo('https://example.net/'), true],
  ['a request that only reads from a page without a site', 'about:blank', requestTo('https://example.net/', 'GET'), false],
  ['a beacon from a page without a site', 'about:blank', requestTo('https://example.net/', 'POST', 'ping'), false],
  ['a post from a page with a site to another one', 'https://example.com/', requestTo('https://example.net/'), false],
] as const) {
  test(`${what} ${counts ? 'counts' : 'does not count'}`, async () => {
    const sending = new Sending()
    await sending.input(nothing, false)
    sending.requested(pageAt(address), request)
    assert.equal(sending.mayHaveSent, counts)
  })
}

test('a post from a page without a site counts also when the call has worked in a frame with a site', async () => {
  const frame = { url: () => 'https://example.com/', parentFrame: () => null } as unknown as Frame
  for (const [method, counts] of [['POST', true], ['GET', false]] as const) {
    const sending = new Sending()
    sending.worksIn(frame)
    await sending.input(nothing, false)
    sending.requested(pageAt('about:blank'), requestTo('https://example.net/', method))
    assert.equal(sending.mayHaveSent, counts, method)
  }
})

test('only a call with an input waits for what the page may still send, and not when it knows already', async () => {
  const [page, request] = [pageAt('https://example.com/'), requestTo('https://example.com/posts')]
  const sending = new Sending()
  sending.requested(page, request)
  assert.deepEqual([sending.waitMs(Infinity), sending.mayHaveSent], [0, false])
  await sending.input(nothing, false)
  const waitMs = sending.waitMs(Infinity)
  assert.ok(waitMs > 0 && waitMs <= 500, String(waitMs))
  assert.equal(sending.mayHaveSent, false)
  sending.requested(page, request)
  assert.deepEqual([sending.waitMs(Infinity), sending.mayHaveSent], [0, true])
})

test('the wait counts from the end of the last input and ends before the time that is left', async (t) => {
  let now = 1_000
  t.mock.method(performance, 'now', () => now)
  const sending = new Sending()
  await sending.input(() => {
    now += 600
    return Promise.resolve()
  }, false)
  assert.equal(sending.waitMs(Infinity), 500)
  now += 100
  assert.deepEqual([10_000, 400, 150, 0, -100].map((leftMs) => sending.waitMs(leftMs)), [400, 400, 150, 0, 0])
})
