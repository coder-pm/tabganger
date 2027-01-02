import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import type { Page } from 'patchright'
import { noticeReplacedDocuments } from '../../src/browser/replaced-documents.ts'
import { Happenings } from '../../src/happenings.ts'
import { DEFAULT_LIMITS } from '../../src/limits.ts'
import { within } from '../../src/time.ts'
import { playedLibrary } from '../helpers/played-library.ts'

test('the wait for the content of a page ends when the tab leaves again', async () => {
  const main = {}
  const content = Promise.withResolvers<void>()
  const page = Object.assign(new EventEmitter(), { mainFrame: () => main, waitForLoadState: () => content.promise })
  const happenings = new Happenings(page as unknown as Page, () => false)
  const waiting = happenings.loaded((work) => work(), 60_000)
  page.emit('request', { isNavigationRequest: () => true, frame: () => main })
  const isOver = await within(waiting, 2_000)
  content.resolve()
  await waiting
  assert.equal(isOver, true)
})

test('a page that changes its own address is still on its way until the answer to the request is there', () => {
  const main = {}
  const page = Object.assign(new EventEmitter(), { mainFrame: () => main })
  const happenings = new Happenings(page as unknown as Page, () => false)
  let response: object | null = null
  const state = (): unknown[] => [happenings.leaving, happenings.arrived, happenings.loadedAt === Infinity, happenings.navigations]
  page.emit('request', { isNavigationRequest: () => true, frame: () => main, existingResponse: () => response })
  page.emit('framenavigated', main)
  assert.deepEqual(state(), [true, false, false, 1])
  response = {}
  page.emit('framenavigated', main)
  assert.deepEqual(state(), [false, true, true, 2])
})

test('the content of a page that has come is noted once', () => {
  const main = {}
  const page = Object.assign(new EventEmitter(), { mainFrame: () => main })
  const happenings = new Happenings(page as unknown as Page, () => false)
  const comes = (): void => {
    page.emit('request', { isNavigationRequest: () => true, frame: () => main, existingResponse: () => ({}) })
    page.emit('framenavigated', main)
  }
  assert.equal(happenings.loadedAt, -Infinity)
  page.emit('domcontentloaded')
  assert.equal(happenings.loadedAt, -Infinity)
  comes()
  assert.equal(happenings.loadedAt, Infinity)
  const before = performance.now()
  page.emit('domcontentloaded')
  const { loadedAt } = happenings
  assert.ok(loadedAt >= before && loadedAt <= performance.now())
  page.emit('domcontentloaded')
  assert.equal(happenings.loadedAt, loadedAt)
  comes()
  assert.equal(happenings.loadedAt, Infinity)
  happenings.stop()
  page.emit('domcontentloaded')
  assert.equal(happenings.loadedAt, Infinity)
})

test('a way that ends without a page ends the loading of the page that is there', () => {
  const main = {}
  const page = Object.assign(new EventEmitter(), { mainFrame: () => main })
  const happenings = new Happenings(page as unknown as Page, () => false)
  const fails = (): void => {
    const next = { isNavigationRequest: () => true, frame: () => main, existingResponse: () => null }
    page.emit('request', next)
    page.emit('requestfailed', next)
  }
  // No page has come yet.
  fails()
  assert.equal(happenings.loadedAt, -Infinity)
  page.emit('request', { isNavigationRequest: () => true, frame: () => main, existingResponse: () => ({}) })
  page.emit('framenavigated', main)
  assert.equal(happenings.loadedAt, Infinity)
  const before = performance.now()
  fails()
  const { loadedAt, stoppedAt } = happenings
  for (const at of [loadedAt, stoppedAt]) assert.ok(at >= before && at <= performance.now())
})

test('the end of a way without a page is noted and no other end of a request is', () => {
  const main = {}
  const page = Object.assign(new EventEmitter(), { mainFrame: () => main })
  const happenings = new Happenings(page as unknown as Page, () => false)
  const way = { isNavigationRequest: () => true, frame: () => main, existingResponse: () => ({}) }
  const image = { ...way, isNavigationRequest: () => false }
  page.emit('request', way)
  page.emit('request', image)
  page.emit('requestfailed', image)
  assert.deepEqual([happenings.leaving, happenings.stoppedAt], [true, -Infinity])
  page.emit('framenavigated', main)
  assert.deepEqual([happenings.leaving, happenings.stoppedAt], [false, -Infinity])
  const next = { ...way }
  page.emit('request', next)
  const before = performance.now()
  page.emit('requestfailed', next)
  const { stoppedAt } = happenings
  assert.equal(happenings.leaving, false)
  assert.ok(stoppedAt >= before && stoppedAt <= performance.now())
  page.emit('request', way)
  page.emit('requestfailed', image)
  page.emit('framenavigated', main)
  assert.equal(happenings.stoppedAt, stoppedAt)
})

test('a wait says whether another page came while the content of the first one was waited for', async () => {
  const main = {}
  let response: object | null = {}
  const comes = (page: EventEmitter): void => {
    page.emit('request', { isNavigationRequest: () => true, frame: () => main, existingResponse: () => response })
    page.emit('framenavigated', main)
  }
  const settled = async (during: (page: EventEmitter) => void): Promise<boolean> => {
    const page: EventEmitter = Object.assign(new EventEmitter(), { mainFrame: () => main, waitForLoadState: () => Promise.resolve(during(page)) })
    const happenings = new Happenings(page as unknown as Page, () => false)
    response = {}
    comes(page)
    const { isLoaded, isRestless } = await happenings.settle((work) => work(), { ...DEFAULT_LIMITS, reactMs: 10 })
    assert.equal(isLoaded, true)
    return isRestless
  }
  assert.equal(await settled(comes), true)
  assert.equal(await settled(() => {}), false)
  // The page changes its own address while the answer to the request for the next one is on its way.
  assert.equal(await settled((page) => {
    response = null
    comes(page)
  }), false)
})

/** A page whose documents can be replaced without a navigation, with the events of the library's client part. */
function replaceable() {
  const main = {}
  const page = Object.assign(new EventEmitter(), { mainFrame: () => main })
  const library = playedLibrary(page, () => page.emit('framenavigated', main))
  noticeReplacedDocuments(library.page)
  const happenings = new Happenings(library.page, () => false)
  const state = (): unknown[] => [happenings.arrived, happenings.loadedAt, happenings.navigations]
  return { ...library, client: page, happenings, state }
}

test('a document that came without a navigation counts as a page that has come until its content is there', async () => {
  const { main, event, happenings, state } = replaceable()
  main.state.pending = {}
  event('init')
  await turn()
  // The library was not told, so the news is all there is.
  assert.deepEqual(state(), [true, Infinity, 1])
  const before = performance.now()
  event('DOMContentLoaded')
  await turn()
  const { loadedAt } = happenings
  assert.ok(loadedAt >= before && loadedAt <= performance.now())
})

test('a document of a frame that came without a navigation counts as a change and not as a page', async () => {
  const { inner, event, state } = replaceable()
  inner.state.pending = {}
  event('init', inner)
  event('DOMContentLoaded', inner)
  await turn()
  assert.deepEqual(state(), [false, -Infinity, 1])
})

test('the content of a replaced document does not count for the one that replaced it', async () => {
  const { client, event, happenings } = replaceable()
  event('init')
  await turn()
  // The library hands over the content of this document. It is still on its way when the next document comes.
  setImmediate(() => client.emit('domcontentloaded'))
  event('init')
  await turn()
  assert.equal(happenings.loadedAt, Infinity)
  assert.equal(happenings.navigations, 4)
  client.emit('domcontentloaded')
  assert.ok(happenings.loadedAt < Infinity)
})

test('the content of a frame that came without a navigation does not count as the content of the page', async () => {
  const { main, inner, event, happenings } = replaceable()
  main.state.pending = {}
  event('init')
  await turn()
  inner.state.pending = {}
  event('init', inner)
  event('DOMContentLoaded', inner)
  await turn()
  assert.equal(happenings.loadedAt, Infinity)
})

test('a page that is on its way stays on its way when a document comes without a navigation', async () => {
  const { main, client, event, happenings } = replaceable()
  client.emit('request', { isNavigationRequest: () => true, frame: () => client.mainFrame(), existingResponse: () => null })
  main.state.pending = {}
  event('init')
  await turn()
  assert.deepEqual([happenings.leaving, happenings.arrived], [true, true])
})

test('the end of the notes is also the end of the news of replaced documents', async () => {
  const { main, event, happenings, state } = replaceable()
  main.state.pending = {}
  happenings.stop()
  event('init')
  await turn()
  assert.deepEqual(state(), [false, -Infinity, 0])
})
