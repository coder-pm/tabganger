import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ElementHandle } from 'patchright'
import { errors } from 'patchright'
import { ApiError } from '../../src/api/errors.ts'
import { Hand, NEWS_MS } from '../../src/hand.ts'
import type { Step } from '../../src/jobs.ts'
import { Job, unlessAborted } from '../../src/jobs.ts'
import { DEFAULT_LIMITS } from '../../src/limits.ts'
import { Pointer } from '../../src/pointer.ts'
import type { Submits } from '../../src/submits.ts'
import { captureLog } from '../helpers/log.ts'
import type { Page } from '../helpers/user.ts'

const BOX = { x: 100, y: 100, width: 50, height: 20 }
const NOT_DRAWN = 'The browser did not draw the page in this time, so nothing was clicked. Try again. A larger timeoutMs can help.'
const NOT_DRAWN_AT_ALL = 'The browser did not draw the page in this time, so nothing was clicked. Try again.'
const NOT_THROUGH = 'The click did not get through. Something covers the element or the page is busy. Read the content again before you repeat it.'

const says = <T>(value: T) => (): Promise<T> => Promise.resolve(value)
const NEVER = new Promise<never>(() => {})
const LOOK_MS = 200
const READY_MS = 100
const SPARE_MS = 1_000

interface Played {
  timeoutMs: number
  /** How long a click waits at most for the page to be drawn. */
  drawnMs?: number
  /** How long the press waits for its element. */
  readyMs?: number
  press: () => Promise<void>
  /** What the page says when it is asked whether it is hidden. */
  hidden?: Promise<boolean>
  /** A wait for a state of the button. */
  wait?: (state: string) => Promise<void>
  /** The scroll that brings the button into view. */
  scroll?: () => Promise<void>
  /** What the page says when it is asked whether the button is still in it. */
  isThere?: () => Promise<boolean>
  /** Runs each piece of work, as the queue of the tab does. */
  step?: Step
}

type Actions = Record<'click' | 'choose' | 'ready', () => Promise<void>> & { job: Job }

/** A hand on a page with one button. The browser library is played here and `frame` is when the page is drawn. */
function handOn(t: TestContext, frame: Promise<void>, { timeoutMs, drawnMs = DEFAULT_LIMITS.drawnMs, readyMs = READY_MS, press, hidden = Promise.resolve(false), wait = says(undefined), scroll = says(undefined), isThere = says(true), step = (work) => work() }: Played): Actions {
  const page = {
    evaluate: (expression: string): Promise<unknown> => {
      if (expression.includes('requestAnimationFrame')) return frame
      if (expression.includes('visibilityState')) return hidden
      return Promise.resolve({ width: 1_000, height: 800 })
    },
    isClosed: () => false,
    mouse: { move: says(undefined) },
  } as unknown as Page
  const element = {
    waitForElementState: wait,
    ownerFrame: says({}),
    boundingBox: says(BOX),
    scrollIntoViewIfNeeded: scroll,
    // It has what each of the looks at the button in the page asks for.
    evaluate: (work: unknown): Promise<unknown> =>
      String(work).includes('isConnected') ? isThere() : Promise.resolve({ ...BOX, border: { x: 0, y: 0 }, parts: [{ ...BOX, x: 0, y: 0 }] }),
    // The page is drawn, so the engine does not compare the places of the button itself.
    evaluateHandle: says({ evaluate: says(false), dispose: says(undefined) }),
    click: press,
    selectOption: press,
  } as unknown as ElementHandle
  const submits = {
    asks: false,
    arm: says(undefined),
    at: says({ kind: 'other', allowed: false }),
    sends: says(false),
    sendingInput: (work: () => Promise<unknown>) => work(),
    hasPassed: says(false),
  } as unknown as Submits
  const job = new Job(new AbortController().signal, timeoutMs)
  t.after(() => job.end())
  const hand = new Hand({
    pointer: new Pointer(page),
    step,
    job,
    limits: { ...DEFAULT_LIMITS, pace: 0, readyMs, spareMs: SPARE_MS, drawnMs, lookMs: LOOK_MS },
    random: () => 0.5,
    submits,
    passChallenge: says(false),
    isLeaving: () => false,
    navigations: () => 0,
  })
  return { click: () => hand.click(element), choose: () => hand.choose(element, 0), ready: () => hand.ready(element, 'enabled'), job }
}

const refusal = (message: string) => (error: unknown): boolean => {
  assert.ok(error instanceof ApiError)
  assert.deepEqual([error.code, error.message], ['bad_request', message])
  return true
}
const runsOut = (): Promise<void> => Promise.reject(new errors.TimeoutError('Timeout'))

test('a click presses the button only after the page has been drawn', async (t) => {
  const { promise: frame, resolve: draw } = Promise.withResolvers<void>()
  const order: string[] = []
  const { click } = handOn(t, frame, {
    timeoutMs: 60_000,
    press: () => {
      order.push('press')
      return Promise.resolve()
    },
  })
  const logged = captureLog(t)
  // Long enough for a line in the log, also when the test is held up before the wait begins.
  setTimeout(() => {
    order.push('frame')
    draw()
  }, 2_000)
  await click()
  assert.deepEqual(order, ['frame', 'press'])
  assert.match(logged(), / info a click waited for the browser to draw the page ms=\d+ hidden=false\n$/)
})

test('a click with less time to spare than the press waits goes on without a wait of its own', async (t) => {
  const { promise: frame, resolve: draw } = Promise.withResolvers<void>()
  // The press waits for the frame, as that of the library does.
  const press = t.mock.fn(() => frame)
  // 90 ms to spare, which is just less than READY_MS. The frame comes later than a wait of that length would last, so a
  // hand that waits with less to spare than READY_MS ends the click here.
  const { click } = handOn(t, frame, { timeoutMs: SPARE_MS + READY_MS + 90, press })
  const logged = captureLog(t)
  setTimeout(draw, 300)
  await click()
  assert.equal(press.mock.callCount(), 1)
  assert.equal(logged(), '')
})

test('a click waits for a frame that comes later than the press would wait', async (t) => {
  const { promise: frame, resolve: draw } = Promise.withResolvers<void>()
  const order: string[] = []
  const { click } = handOn(t, frame, {
    timeoutMs: 60_000,
    press: () => {
      order.push('press')
      return Promise.resolve()
    },
  })
  setTimeout(() => {
    order.push('frame')
    draw()
  }, 3 * READY_MS)
  await click()
  assert.deepEqual(order, ['frame', 'press'])
})

test('the wait for a frame leaves the time that the press needs', async (t) => {
  // A long time for the press, so that a test that is held up for a moment does not look like a wait that took it.
  const readyMs = 1_000
  const { click, job } = handOn(t, NEVER, { timeoutMs: SPARE_MS + 2 * readyMs + 300, readyMs, press: says(undefined) })
  await assert.rejects(click(), refusal(NOT_DRAWN))
  const { remainingMs } = job
  assert.ok(remainingMs >= readyMs + SPARE_MS - 500, `${remainingMs} ms left`)
})

test('a click does not wait longer than the limit for a page that is never drawn', { timeout: 10_000 }, async (t) => {
  const drawnMs = 300
  const press = t.mock.fn(says(undefined))
  const { click } = handOn(t, NEVER, { timeoutMs: 60_000, drawnMs, press })
  const began = performance.now()
  await assert.rejects(click(), refusal(NOT_DRAWN_AT_ALL))
  const ms = performance.now() - began
  // A timer can be a little early.
  assert.ok(ms > drawnMs - 10 && ms < 5_000, `${ms} ms`)
  assert.equal(press.mock.callCount(), 0)
})

for (const [what, hidden, field] of [
  ['shown', Promise.resolve(false), ' hidden=false'],
  ['hidden', Promise.resolve(true), ' hidden=true'],
  ['one that does not say whether it is hidden', NEVER, ''],
] as const) {
  test(`a page that is not drawn while the call can wait is not pressed when the page is ${what}`, async (t) => {
    const press = t.mock.fn(says(undefined))
    const { click } = handOn(t, NEVER, { timeoutMs: 1_600, press, hidden })
    const logged = captureLog(t)
    await assert.rejects(click(), refusal(NOT_DRAWN))
    assert.equal(press.mock.callCount(), 0)
    assert.match(logged(), new RegExp(` warn the browser did not draw a page before a click ms=\\d+${field}\n$`))
  })
}

test('a press that runs out of time says that the page was not drawn when the call was too short to wait for a frame', async (t) => {
  const press = t.mock.fn(runsOut)
  const { click } = handOn(t, NEVER, { timeoutMs: 1_000, press })
  const logged = captureLog(t)
  await assert.rejects(click(), refusal(NOT_DRAWN))
  assert.equal(press.mock.callCount(), 1)
  assert.equal(logged(), '')
})

for (const [what, timeoutMs] of [['', 60_000], [' also when the call is too short to wait for a frame', 1_000]] as const) {
  test(`a press that runs out of time on a page that is drawn says that the click did not get through${what}`, async (t) => {
    const { click } = handOn(t, Promise.resolve(), { timeoutMs, press: runsOut })
    const logged = captureLog(t)
    await assert.rejects(click(), refusal(NOT_THROUGH))
    assert.equal(logged(), '')
  })
}

test('a press that runs out of time after the page was drawn during it says that the click did not get through', async (t) => {
  const { promise: frame, resolve: draw } = Promise.withResolvers<void>()
  const press = async (): Promise<void> => {
    draw()
    // The engine hears of the frame before the press ends.
    await new Promise((resolve) => setImmediate(resolve))
    throw new errors.TimeoutError('Timeout')
  }
  // Too short to wait for a frame, so the press begins without one.
  const { click } = handOn(t, frame, { timeoutMs: 1_000, press })
  await assert.rejects(click(), refusal(NOT_THROUGH))
})

test('a frame that fails after the wait for it does no harm', async (t) => {
  const { promise: frame, reject: fail } = Promise.withResolvers<void>()
  const { click } = handOn(t, frame, { timeoutMs: 1_000, press: says(undefined) })
  await click()
  fail(new Error('The page is gone'))
  await new Promise((resolve) => setImmediate(resolve))
})

const NOT_VISIBLE = 'The element is not visible. Wait for it or read the content again, then try again.'

test('a wait for an element that is in vain does not ask the page about the element when the call has no time for it', async (t) => {
  const isThere = t.mock.fn(says(false))
  // The engine keeps this much for the answer.
  const { ready } = handOn(t, NEVER, { timeoutMs: 100, press: runsOut, wait: runsOut, isThere })
  await assert.rejects(ready(), refusal(NOT_VISIBLE))
  assert.equal(isThere.mock.callCount(), 0)
})

test('a wait for an element that is in vain does not wait for a busy page until the end of the call', async (t) => {
  const isThere = t.mock.fn(() => NEVER)
  const timeoutMs = 60_000
  const { ready } = handOn(t, NEVER, { timeoutMs, press: runsOut, wait: runsOut, isThere })
  const began = performance.now()
  await assert.rejects(ready(), refusal(NOT_VISIBLE))
  const ms = performance.now() - began
  assert.equal(isThere.mock.callCount(), 1)
  // A timer can be a little early.
  assert.ok(ms > LOOK_MS - 10 && ms < timeoutMs, `${ms} ms`)
})

test('a wait for an element to stand still that is in vain does not wait for a busy page', async (t) => {
  const isThere = t.mock.fn(() => sleep(5 * LOOK_MS, false))
  const { ready } = handOn(t, NEVER, { timeoutMs: 60_000, press: runsOut, wait: (state) => (state === 'stable' ? runsOut() : Promise.resolve()), isThere })
  // With the answer of the page it would be an element that is not there.
  await assert.rejects(ready(), refusal('The element does not stop moving. Wait a moment, then try again.'))
  assert.equal(isThere.mock.callCount(), 1)
})

/** As the library says it, with the name of its call. */
const notAttached = (): Promise<void> => Promise.reject(new Error('elementHandle.waitForElementState: Element is not attached to the DOM'))

test('a wait for an element that the library finds outside of the page does not ask the page about the element', { timeout: 10_000 }, async (t) => {
  const isThere = t.mock.fn(() => NEVER)
  const { ready } = handOn(t, NEVER, { timeoutMs: 60_000, press: runsOut, wait: notAttached, isThere })
  await assert.rejects(ready(), { code: 'element_not_found' })
  assert.equal(isThere.mock.callCount(), 0)
})

test('a scroll to an element that the library finds outside of the page does not ask the page about the element', { timeout: 10_000 }, async (t) => {
  const isThere = t.mock.fn(() => NEVER)
  const scroll = (): Promise<void> => Promise.reject(new Error('elementHandle.scrollIntoViewIfNeeded: Element is not attached to the DOM'))
  // A test that runs out of time ends the work too, or the engine would look at the button for ever.
  const { click } = handOn(t, Promise.resolve(), { timeoutMs: 60_000, press: runsOut, scroll, isThere, step: (work) => unlessAborted(work(), t.signal) })
  await assert.rejects(click(), { code: 'element_not_found' })
  assert.equal(isThere.mock.callCount(), 0)
})

test('a wait for an element that the library finds outside of the page is answered with the closed tab when the tab closes a moment later', async (t) => {
  const closed = new AbortController()
  const reason = new ApiError('tab_not_found', 'The tab was closed.')
  const wait = (): Promise<void> => {
    setTimeout(() => closed.abort(reason), NEWS_MS / 5)
    return notAttached()
  }
  const { ready } = handOn(t, NEVER, { timeoutMs: 60_000, press: runsOut, wait, step: (work) => unlessAborted(work(), closed.signal) })
  await assert.rejects(ready(), reason)
})

for (const message of ['Execution context was destroyed', 'Not attached to an active page']) {
  test(`a wait for an element that fails with "${message}" waits until the page says whether the element is still there`, async (t) => {
    const isThere = t.mock.fn(() => sleep(3 * LOOK_MS, false))
    const { ready } = handOn(t, NEVER, { timeoutMs: 60_000, press: runsOut, wait: () => Promise.reject(new Error(message)), isThere })
    await assert.rejects(ready(), { code: 'element_not_found' })
    assert.equal(isThere.mock.callCount(), 1)
  })
}

for (const [what, action] of [['press', 'click'], ['choice', 'choose']] as const) {
  test(`a ${what} that fails because the library finds the element outside of the page waits until the page says whether it is still there`, async (t) => {
    const isThere = t.mock.fn(() => sleep(3 * LOOK_MS, false))
    const hand = handOn(t, Promise.resolve(), { timeoutMs: 60_000, press: notAttached, isThere })
    await assert.rejects(hand[action](), { code: 'element_not_found' })
    assert.equal(isThere.mock.callCount(), 1)
  })
}

for (const [what, action] of [['press', 'click'], ['choice', 'choose']] as const) {
  test(`a ${what} that runs out of time waits until the page says whether the element is still there`, async (t) => {
    const isThere = t.mock.fn(() => sleep(3 * LOOK_MS, false))
    const hand = handOn(t, Promise.resolve(), { timeoutMs: 60_000, press: runsOut, isThere })
    await assert.rejects(hand[action](), { code: 'element_not_found' })
    assert.equal(isThere.mock.callCount(), 1)
  })
}
