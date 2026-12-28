import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Page, Request } from 'patchright'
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

test('only a call with an input waits for what the page may still send, and not when it knows already', async () => {
  const page = { url: () => 'https://example.com/' } as Page
  const request = { method: () => 'POST', resourceType: () => 'fetch', isNavigationRequest: () => false, url: () => 'https://example.com/posts' } as Request
  const sending = new Sending()
  sending.requested(page, request)
  assert.deepEqual([sending.waitMs, sending.mayHaveSent], [0, false])
  await sending.input(() => Promise.resolve(), false)
  assert.ok(sending.waitMs > 0 && sending.waitMs <= 500, String(sending.waitMs))
  assert.equal(sending.mayHaveSent, false)
  sending.requested(page, request)
  assert.deepEqual([sending.waitMs, sending.mayHaveSent], [0, true])
})
