import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setImmediate as turn, setTimeout as sleep } from 'node:timers/promises'
import { lateObjects } from '../../src/browser/late-objects.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { onCleanup } from '../helpers/cleanup.ts'
import { captureLog } from '../helpers/log.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const CLOSED = 'Target page, context or browser has been closed'

/** An object that the library keeps for its client side. */
interface Made {
  _disposed: boolean
  _dispatchers: Map<string, Made>
  _dispose(): void
}

/** The library's connection that holds those objects. */
interface Objects {
  _dispatcherByGuid: Map<string, Made>
  _dispatcherByObject: Map<unknown, Made>
  _dispatchersByBucket: Map<string, Set<string>>
  existingDispatcher(one: unknown): Made | undefined
}

/** The library's connection of the client side. */
interface Client {
  _callbacks: Map<number, object>
  toImpl(one: unknown): unknown
  dispatch(message: object): void
}

type Constructor = new (...args: unknown[]) => Made

const clientOf = (page: Page): Client => (page as unknown as { _connection: Client })._connection
const objectsOf = (page: Page): Objects => clientOf(page).toImpl(clientOf(page)) as Objects

/** The library's object of something that the client side has. */
function objectOf(page: Page, one: unknown): Made {
  const made = objectsOf(page).existingDispatcher(clientOf(page).toImpl(one))
  assert.ok(made)
  return made
}

const classOf = (made: Made): Constructor => made.constructor as Constructor

/** What is thrown outside of any call from here on. */
function collectThrown(t: TestContext): unknown[] {
  const thrown: unknown[] = []
  const note = (error: unknown): void => void thrown.push(error)
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    process.on(event, note)
    onCleanup(t, () => void process.off(event, note))
  }
  return thrown
}

/** The two sides of the library hand each other every message in a turn of its own. */
async function someTurns(): Promise<void> {
  for (let n = 0; n < 10; n++) await turn()
}

/** How far the three numbers have moved since. */
function countFrom(before = lateObjects()): () => ReturnType<typeof lateObjects> {
  return () => {
    const now = lateObjects()
    return { leftOut: now.leftOut - before.leftOut, late: now.late - before.late, unknown: now.unknown - before.unknown }
  }
}

async function startHeadless(t: TestContext): Promise<Acting> {
  const acting = await startActing(t)
  await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless: true })
  return acting
}

/** Closes the page and returns the object of its main frame, which is disposed then. */
async function closeFor(page: Page): Promise<Made> {
  const main = (clientOf(page).toImpl(page) as { mainFrame(): unknown }).mainFrame()
  const parent = objectsOf(page).existingDispatcher(main)
  assert.ok(parent)
  await page.close()
  await waitFor('the end of the object', () => parent._disposed)
  await someTurns()
  return parent
}

/** Where the library still has an object. */
function placesOf(objects: Objects, parent: Made, object: { guid: string }): string[] {
  const places = {
    'by its id': objects._dispatcherByGuid.has(object.guid),
    'by what it is for': objects._dispatcherByObject.has(object),
    'by its kind': [...objects._dispatchersByBucket.values()].some((ids) => ids.has(object.guid)),
    'below its parent': parent._dispatchers.has(object.guid),
  }
  return Object.entries(places).flatMap(([place, isThere]) => (isThere ? [place] : []))
}

const EVERYWHERE = ['by its id', 'by what it is for', 'by its kind', 'below its parent']

test('an object below one that is gone is not announced and nothing of it is left', async (t) => {
  const acting = await startHeadless(t)
  const page = await acting.open('/')
  const objects = objectsOf(page)
  const parent = await closeFor(page)
  const base = Object.getPrototypeOf(Object.getPrototypeOf(parent)) as Made
  assert.ok(Object.hasOwn(base, '_disposeRecursively'), 'the class that every object of the library has')
  const thrown = collectThrown(t)
  const count = countFrom()

  const object = { guid: 'handle@late-1' }
  const made = new (classOf(base))(parent, object, 'JSHandle', { preview: '' })
  // The rest of a constructor still finds its own object.
  assert.deepEqual(placesOf(objects, parent, object), EVERYWHERE)
  await someTurns()
  assert.deepEqual(thrown, [])
  assert.deepEqual(placesOf(objects, parent, object), [])
  assert.equal(made._disposed, true)
  assert.deepEqual(count(), { leftOut: 1, late: 0, unknown: 0 })

  made._dispose()
  await someTurns()
  assert.deepEqual(thrown, [])
  assert.deepEqual(count(), { leftOut: 1, late: 0, unknown: 0 })
})

test('a request below an object that is gone is left out once with its response', async (t) => {
  const acting = await startHeadless(t)
  const page = await acting.open('/')
  const objects = objectsOf(page)
  const response = await page.reload()
  assert.ok(response)
  const RequestObject = classOf(objectOf(page, response.request()))
  const parent = await closeFor(page)
  const thrown = collectThrown(t)
  const count = countFrom()

  const timing = { startTime: 0, domainLookupStart: 0, domainLookupEnd: 0, connectStart: 0, secureConnectionStart: 0, connectEnd: 0, requestStart: 0, responseStart: 0 }
  const nothing = (): null => null
  const madeResponse = {
    guid: 'response@late-2',
    request: () => madeRequest,
    url: () => 'http://127.0.0.1/',
    status: () => 200,
    statusText: () => 'OK',
    headers: () => [],
    timing: () => timing,
    fromServiceWorker: () => false,
  }
  const madeRequest = {
    guid: 'request@late-2',
    postDataBuffer: nothing,
    frame: nothing,
    serviceWorker: nothing,
    url: () => 'http://127.0.0.1/',
    resourceType: () => 'document',
    method: () => 'GET',
    headers: () => [],
    isNavigationRequest: () => true,
    redirectedFrom: nothing,
    _existingResponse: () => madeResponse,
  }
  const made = new RequestObject(parent, madeRequest)
  assert.deepEqual(placesOf(objects, parent, madeRequest), EVERYWHERE)
  assert.deepEqual(placesOf(objects, made, madeResponse), EVERYWHERE)
  await someTurns()
  assert.deepEqual(thrown, [])
  assert.deepEqual(placesOf(objects, parent, madeRequest), [])
  assert.deepEqual(placesOf(objects, made, madeResponse), [])
  // The library announces the response while its request is still there. That message is dropped.
  assert.deepEqual(count(), { leftOut: 1, late: 1, unknown: 0 })
})

test('an object that is left out does not listen for its end any more', async (t) => {
  const acting = await startHeadless(t)
  const page = await acting.open('/')
  const objects = objectsOf(page)
  const SessionObject = classOf(objectOf(page, await page.context().newCDPSession(page)))
  const parent = await closeFor(page)
  const thrown = collectThrown(t)
  const count = countFrom()

  const session = Object.assign(new EventEmitter(), { guid: 'cdp-session@late-3', closeReason: () => undefined })
  const made = new SessionObject(parent, session)
  assert.equal(session.listenerCount('close'), 1)
  await someTurns()
  assert.deepEqual(session.eventNames(), [])
  session.emit('close')
  made._dispose()
  await someTurns()
  assert.deepEqual(thrown, [])
  assert.deepEqual(placesOf(objects, parent, session), [])
  assert.deepEqual(count(), { leftOut: 1, late: 0, unknown: 0 })
})

test('a message about an object that the client side does not have is dropped with a warning', async (t) => {
  const acting = await startHeadless(t)
  const page = await acting.open('/')
  const client = clientOf(page)
  const { _guid: guid } = page as unknown as { _guid: string }
  const log = captureLog(t)
  const messages: Record<string, object> = {
    __create__: { guid: 'frame@none', method: '__create__', params: { type: 'JSHandle', guid: 'handle@none', initializer: { preview: '' } } },
    __dispose__: { guid: 'handle@none', method: '__dispose__', params: {} },
    previewUpdated: { guid: 'handle@none', method: 'previewUpdated', params: { preview: '' } },
    __adopt__: { guid, method: '__adopt__', params: { guid: 'handle@none' } },
  }
  const warnings = (): string[] => log().split('\n').filter((line) => line.includes(' warn '))
  for (const [n, [method, message]] of Object.entries(messages).entries()) {
    const count = countFrom()
    client.dispatch(message)
    assert.deepEqual(count(), { leftOut: 0, late: 0, unknown: 1 }, method)
    assert.equal(warnings().length, n + 1, method)
    assert.ok(warnings()[n]?.includes(`method=${method} kind=${method === '__create__' ? 'frame' : 'handle'}`), method)
  }
  assert.doesNotMatch(log(), /none/)
})

test('an answer that names an object that the client side does not have ends its call', async (t) => {
  const acting = await startHeadless(t)
  const page = await acting.open('/')
  const client = clientOf(page)
  const log = captureLog(t)
  const count = countFrom()
  const id = 1_000_000_000
  const call = new Promise((resolve, reject) => client._callbacks.set(id, { resolve, reject, type: 'Frame', method: 'querySelector' }))
  client.dispatch({ id, result: { element: { guid: 'handle@none' } } })
  await assert.rejects(call, { message: CLOSED })
  assert.equal(client._callbacks.has(id), false)
  assert.deepEqual(count(), { leftOut: 0, late: 0, unknown: 1 })
  assert.match(log(), / warn .* method=querySelector kind=handle\n/)

  assert.throws(() => client.dispatch({ id, result: {} }), /^Error: Cannot find command to respond/)
  assert.equal(typeof (await page.title()), 'string')
  assert.deepEqual(count(), { leftOut: 0, late: 0, unknown: 1 })
})

const ROUNDS = 40

test('calls on a page that closes all end and the two sides of the library agree', async (t) => {
  const acting = await startHeadless(t)
  const form = given('<h1>Form</h1><form><input aria-label="Text"><input aria-label="More"><button>Go</button></form>')
  // The browser stays open when the other page is gone.
  await acting.open('/')
  const thrown = collectThrown(t)
  const count = countFrom()
  for (let n = 0; n < ROUNDS; n++) {
    const page = await acting.open(form)
    const session = await page.context().newCDPSession(page)
    const { targetInfo } = await session.send('Target.getTargetInfo')
    const browser = await page.context().browser()?.newBrowserCDPSession()
    assert.ok(browser)
    const calls = Promise.allSettled([page.$$('input'), page.$('button')])
    // Every delay comes with both ways to close.
    await sleep(Math.floor(n / 2) % 21)
    if (n % 2 === 0) await page.close()
    else await browser.send('Target.closeTarget', { targetId: targetInfo.targetId })
    assert.notEqual(await Promise.race([calls, sleep(10_000, 'waiting')]), 'waiting', `round ${n}`)
    await browser.detach()
  }
  await someTurns()
  assert.deepEqual(thrown, [])
  assert.equal(count().unknown, 0)
})
