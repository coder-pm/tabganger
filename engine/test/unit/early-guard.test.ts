import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createContext, Script } from 'node:vm'
import type { Frame, Page } from 'patchright'
import { noticeReplacedDocuments } from '../../src/browser/replaced-documents.ts'
import { addressFacts, isServiceFrame } from '../../src/challenge.ts'
import { EarlyGuard, earlyScript } from '../../src/early-guard.ts'
import { FIRST_SCRIPT, FirstListener } from '../../src/first-listener.ts'
import { FIRST_KEY } from '../../src/page-tools.ts'
import { playedLibrary } from '../helpers/played-library.ts'

const SERVICES: Array<[string, string | null]> = [
  ['https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/ov2/av0/rcv', 'cloudflare'],
  ['https://www.google.com/recaptcha/api2/bframe?hl=en&k=key', 'recaptcha'],
  ['https://google.co.uk/recaptcha/api2/anchor', 'recaptcha'],
  ['https://ipv6.google.com/recaptcha/api2/anchor', 'recaptcha'],
  ['https://www.recaptcha.net/recaptcha/enterprise/bframe', 'recaptcha'],
  ['https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox', 'hcaptcha'],
  ['https://hcaptcha.com/', 'hcaptcha'],
  ['https://geo.captcha-delivery.com/captcha/', 'datadome'],
  ['https://www.google.com/search?q=/recaptcha/', null],
  ['https://www.google.com.example.com/recaptcha/api2/anchor', null],
  ['https://example.com/recaptcha/api2/bframe', null],
  ['https://nothcaptcha.com/', null],
  ['https://not-captcha-delivery.com/', null],
  ['https://challenges.cloudflare.com.example.com/', null],
  ['https://sub.challenges.cloudflare.com/', null],
  ['about:blank', null],
  ['about:srcdoc', null],
  ['data:text/html,x', null],
  ['blob:https://www.google.com/1', null],
  ['', null],
]

const [PAGE, SERVICE, HELD] = ['https://example.com/', 'https://hcaptcha.com/', [[7, 6_234]]]

/** The window of the first address, inside of those of the others. */
function windowAt(addresses: Array<string | null>): object | undefined {
  const windows = addresses.map((address) => ({
    get location() {
      if (address === null) throw new Error('Blocked a frame from reading another origin')
      return { href: address }
    },
  }))
  windows.forEach((window, index) => Object.assign(window, { parent: windows[index + 1] ?? window, top: windows.at(-1) }))
  return windows[0]
}

/**
 * Runs the script in a window that has only what it needs before it looks for the tools. The addresses go from its
 * own to the one of the tab. Null is one that it may not read. Returns what the script has armed.
 */
const armedIn = (...addresses: Array<string | null>): Array<[number, number]> => armedWith(false, ...addresses)

/** The same with the flag for a tab that the user has. */
function armedWith(forPageOnly: boolean, ...addresses: Array<string | null>): Array<[number, number]> {
  const armed: Array<[number, number]> = []
  const tools = { arm: (call: number, until: number) => armed.push([call, until]) }
  const names = { window: windowAt(addresses), URL, Date: { now: () => 5_000 }, [Symbol.for('tools')]: tools }
  // The tools install themselves once, so with these in place the real ones stay out.
  const source = earlyScript(7, 1_234, forPageOnly).replaceAll(/Symbol\.for\('[^']+'\)/g, `Symbol.for('tools')`)
  new Script(source).runInNewContext(names)
  return armed
}

test('the script for new documents knows the same addresses of services as the engine', () => {
  for (const [address, service] of SERVICES) {
    assert.equal(addressFacts(address).service, service, address)
    const frame = { url: () => address, parentFrame: () => ({}) } as unknown as Parameters<typeof isServiceFrame>[0]
    assert.equal(isServiceFrame(frame), service !== null, address)
    assert.deepEqual(armedIn(address, null), service === null ? HELD : [], address)
    // The page of a tab is no part of a service.
    assert.deepEqual(armedIn(address), HELD, address)
  }
})

test('a blank document belongs to a service when it can read the service around it', () => {
  for (const blank of ['about:blank', 'about:blank#x', 'about:srcdoc']) {
    assert.deepEqual(armedIn(blank, SERVICE, null), [], blank)
    assert.deepEqual(armedIn(blank, 'about:blank', SERVICE, null), [], blank)
    assert.deepEqual(armedIn(blank, null, null), HELD, blank)
    assert.deepEqual(armedIn(blank, 'about:blank', null, null), HELD, blank)
    assert.deepEqual(armedIn(blank, PAGE), HELD, blank)
    // A tab at an address of a service is an ordinary page and so is what it makes.
    assert.deepEqual(armedIn(blank, SERVICE), HELD, blank)
  }
})

test('a document with an address of its own does not belong to the service around it', () => {
  for (const address of [PAGE, 'data:text/html,x', 'blob:https://hcaptcha.com/1']) {
    assert.deepEqual(armedIn(address, SERVICE, null), HELD, address)
    assert.deepEqual(armedIn('about:blank', address, SERVICE, null), HELD, address)
  }
})

/** What the script for the listener leaves in a window. */
interface First {
  look: unknown
  more: Set<(event: unknown) => void>
  highest: () => First
  listener: (event: unknown) => void
}

/** Runs the script for the listener this often in such a window. Returns the listeners that it has added there and its object. */
function listenedIn(times: number, ...addresses: Array<string | null>): { added: unknown[][]; first: First | undefined } {
  const added: unknown[][] = []
  class EventTarget {
    addEventListener(...args: unknown[]): void {
      added.push([this, ...args])
    }
  }
  const window = windowAt(addresses)
  const names = createContext({ window, URL, EventTarget })
  for (let n = 0; n < times; n++) new Script(FIRST_SCRIPT).runInContext(names)
  const first = new Script(`globalThis[Symbol.for('${FIRST_KEY}')]`).runInContext(names) as ReturnType<typeof listenedIn>['first']
  assert.deepEqual(added.map(([target]) => target === window), added.map(() => true))
  return { added: added.map(([, ...args]) => args), first }
}

test('the listener for the reading of a form comes into every document except those of a service', () => {
  for (const [address, service] of SERVICES) {
    assert.equal(listenedIn(1, address, null).added.length, service === null ? 1 : 0, address)
    assert.equal(listenedIn(1, address).added.length, 1, address)
  }
  const inService = listenedIn(1, 'about:blank', SERVICE, null)
  assert.deepEqual([inService.added, inService.first], [[], undefined])
})

test('the listener for the reading of a form is there once and does nothing until a call wants to look', () => {
  const { added, first } = listenedIn(2, PAGE)
  assert.ok(first)
  assert.deepEqual([added, first.look], [[['formdata', first.listener, true]], null])
  first.listener('one')
  const seen: unknown[] = []
  first.look = (event: unknown) => seen.push(event)
  first.listener('two')
  first.look = null
  first.listener('three')
  assert.deepEqual(seen, ['two'])
})

const FIRST_SYMBOL = Symbol.for(FIRST_KEY)

/** The objects that the script leaves in windows inside of each other, from the outside to the inside. In place of 'other site' there is a window that may not be read, in place of 'older' one without the object. */
function nested(...kinds: Array<'same site' | 'other site' | 'older'>): Array<First | undefined> {
  let around: object | undefined
  return kinds.map((kind) => {
    const window: Record<PropertyKey, unknown> = { location: { href: PAGE } }
    Object.assign(window, { parent: around ?? window, top: window })
    let first: First | undefined
    if (kind === 'same site') {
      class EventTarget {
        addEventListener(): void {}
      }
      const names = createContext({ window, URL, EventTarget })
      new Script(FIRST_SCRIPT).runInContext(names)
      first = new Script(`globalThis[Symbol.for('${FIRST_KEY}')]`).runInContext(names) as First
      window[FIRST_SYMBOL] = first
    }
    if (kind === 'other site') {
      Object.defineProperty(window, FIRST_SYMBOL, {
        get: () => {
          throw new Error('Blocked a frame from reading another origin')
        },
      })
    }
    around = window
    return first
  })
}

test('the listener for the reading of a form calls the looks of the highest window that it can reach', () => {
  for (const [kinds, highest] of [
    [['same site'], 0],
    [['same site', 'same site', 'same site'], 0],
    [['other site', 'same site', 'same site'], 1],
    [['same site', 'other site', 'same site'], 2],
    [['older', 'same site', 'same site'], 1],
  ] as const) {
    const firsts = nested(...kinds)
    const inner = firsts.at(-1)
    assert.ok(inner)
    // There is no look yet.
    inner.listener('nothing')
    const seen: unknown[] = []
    for (const [n, first] of firsts.entries()) first?.more.add((event) => seen.push([n, event]))
    inner.look = (event: unknown) => seen.push(['own', event])
    inner.listener('one')
    assert.deepEqual(seen, [['own', 'one'], [highest, 'one']], kinds.join(', '))
    assert.equal(inner.highest(), firsts[highest])
  }
})

test('with the flag for the page only the script does nothing in a frame', () => {
  assert.deepEqual([armedWith(true, PAGE), armedWith(true, PAGE, PAGE), armedWith(true, 'about:blank', PAGE)], [HELD, [], []])
  assert.deepEqual([armedWith(false, PAGE), armedWith(false, PAGE, PAGE)], [HELD, HELD])
})

/** A page whose browser writes down what it is told and answers with `answer`. */
function playedPage(answer: (method: string, session: string) => Promise<void> = () => Promise.resolve()) {
  const log: string[] = []
  const sessions: EventEmitter[] = []
  let scripts = 0
  const newCDPSession = (): Promise<object> => {
    const name = `s${sessions.length + 1}`
    log.push(`${name} new`)
    const send = async (method: string, { source, identifier }: { source?: string; identifier?: string } = {}): Promise<object> => {
      const what = `${name} ${method.replace(/^Page\.|ScriptToEvaluateOnNewDocument$/g, '')}`
      const isForPage = source?.includes('if (true && window !== window.top) return')
      log.push([what, /\.arm\((\d+),/.exec(source ?? '')?.[1] ?? identifier, isForPage && 'page only'].filter(Boolean).join(' '))
      const id = `id${++scripts}`
      await answer(method, name)
      log.push(`${name} answered`)
      return { identifier: id }
    }
    const session = Object.assign(new EventEmitter(), { send, detach: () => Promise.resolve(void log.push(`${name} detach`)) })
    sessions.push(session)
    return Promise.resolve(session)
  }
  const [main, inside] = [{ isDetached: () => false }, { isDetached: () => false }]
  const page = Object.assign(new EventEmitter(), { isClosed: () => false, mainFrame: () => main, frames: () => [main], requests: () => Promise.resolve([]), context: () => ({ newCDPSession }) })
  return { log, sessions, page, main, inside }
}

/** Such a page with the guard for new documents. */
function played(answer?: Parameters<typeof playedPage>[0], isLeaving = () => false) {
  const { log, sessions, page, main, inside } = playedPage(answer)
  let [warnings, arrivals] = [0, 0]
  const early = new EarlyGuard({ page: page as unknown as Page, leaseMs: 1_000, isLeaving, warn: () => void warnings++, came: () => void arrivals++ })
  return { early, log, sessions, page, main, inside, warnings: () => warnings, arrivals: () => arrivals }
}

const FIRST = ['s1 new', 's1 enable', 's1 add 1', 's1 answered', 's1 answered']

test('the script of the next guard is there before the one of the last goes', async () => {
  const { early, log } = played()
  early.use(1)
  await early.ready(1_000)
  assert.deepEqual(log.splice(0), FIRST)
  early.use(2)
  await early.ready(1_000)
  assert.deepEqual(log.splice(0), ['s1 add 2', 's1 answered', 's1 remove id2', 's1 answered'])
  await early.end()
  assert.deepEqual(log, ['s1 remove id3', 's1 detach', 's1 answered'])
})

test('a frame that moves keeps its session until the next one has the script', async () => {
  const { early, log, page, inside } = played()
  early.use(1)
  await early.ready(1_000)
  page.emit('framenavigated', page.mainFrame())
  page.emit('framenavigated', inside)
  await early.ready(1_000)
  assert.deepEqual(log.splice(0), [...FIRST, ...FIRST.map((line) => line.replace('s1', 's2'))])
  page.emit('framenavigated', inside)
  await early.ready(1_000)
  await setImmediate()
  assert.deepEqual(log, [...FIRST.map((line) => line.replace('s1', 's3')), 's2 remove id4', 's2 detach', 's2 answered'])
})

test('a session that ends during the call is opened again, one that ends after it is not', async () => {
  const { early, log, sessions } = played()
  early.use(1)
  await early.ready(1_000)
  log.length = 0
  sessions[0]?.emit('close')
  await early.ready(1_000)
  assert.deepEqual(log.splice(0), FIRST.map((line) => line.replace('s1', 's2')))
  await early.end()
  sessions[1]?.emit('close')
  await setImmediate()
  assert.deepEqual(log, ['s2 remove id4', 's2 detach', 's2 answered'])
})

test('the end asks for the script and for the session without waiting for an answer and takes a refusal for no failure', async () => {
  let isEnding = false
  const { early, log, warnings } = played(() => (isEnding ? Promise.reject(new Error('Protocol error (Page.removeScriptToEvaluateOnNewDocument): Script not found')) : Promise.resolve()))
  early.use(1)
  await early.ready(1_000)
  log.length = 0
  isEnding = true
  await early.end()
  assert.deepEqual([log, warnings()], [['s1 remove id2', 's1 detach'], 0])
})

test('a session that opens after the end is given back without the script', async () => {
  const { early, log, page } = played()
  const opening = Promise.withResolvers<void>()
  const { newCDPSession } = page.context()
  page.context = () => ({ newCDPSession: () => opening.promise.then(newCDPSession) })
  early.use(1)
  await early.end()
  opening.resolve()
  await setImmediate()
  assert.deepEqual(log, ['s1 new', 's1 detach'])
})

test('a session that ends before it has the script is opened again', async () => {
  const { early, log, warnings } = played((_method, session) => (session === 's1' ? Promise.reject(new Error('Target page, context or browser has been closed')) : Promise.resolve()))
  early.use(1)
  await early.ready(1_000)
  assert.deepEqual([log.filter((line) => line.endsWith('new')), log.at(-1), warnings()], [['s1 new', 's2 new'], 's2 answered', 0])
})

test('a session that ends twice before it has the script is opened a third time', async () => {
  const { early, log, warnings } = played((_method, session) => (session === 's3' ? Promise.resolve() : Promise.reject(new Error('Target page, context or browser has been closed'))))
  early.use(1)
  await early.ready(1_000)
  assert.deepEqual([log.filter((line) => line.endsWith('new')), log.at(-1), warnings()], [['s1 new', 's2 new', 's3 new'], 's3 answered', 0])
})

test('a session that ends while it opens gets one new session', async () => {
  const ended = Promise.withResolvers<void>()
  const { early, log, sessions } = played((_method, session) => (session === 's1' ? ended.promise : Promise.resolve()))
  early.use(1)
  await setImmediate()
  sessions[0]?.emit('close')
  ended.reject(new Error('Target page, context or browser has been closed'))
  await early.ready(1_000)
  assert.deepEqual(log.filter((line) => line.endsWith('new')), ['s1 new', 's2 new'])
})

test('a frame that is gone gets no session', async () => {
  const { early, log, page, inside } = played()
  early.use(1)
  await early.ready(1_000)
  inside.isDetached = () => true
  page.emit('framenavigated', inside)
  await early.ready(1_000)
  assert.deepEqual(log, FIRST)
})

test('nobody waits longer than the limit for the browser, and only once', async () => {
  const { early, warnings } = played(() => new Promise(() => {}))
  early.use(1)
  await early.ready(50)
  const before = performance.now()
  await early.ready(10_000)
  assert.ok(performance.now() - before < 5_000)
  assert.equal(warnings(), 1)
})

test('the wait for one frame does not wait for another one', async () => {
  const { early, page, main, inside } = played((_method, session) => (session === 's2' ? new Promise(() => {}) : Promise.resolve()))
  const over: string[] = []
  early.use(1)
  page.emit('framenavigated', inside)
  void early.ready(60_000, main as Frame).then(() => over.push('main'))
  void early.ready(60_000, inside as Frame).then(() => over.push('inside'))
  await setImmediate()
  assert.deepEqual(over, ['main'])
  await early.end()
  await setImmediate()
  assert.deepEqual(over, ['main', 'inside'])
})

test('there is no warning when only a frame inside of the page does not answer', async () => {
  const { early, page, inside, warnings } = played((_method, session) => (session === 's2' ? new Promise(() => {}) : Promise.resolve()))
  early.use(1)
  page.emit('framenavigated', inside)
  await early.ready(50)
  assert.equal(warnings(), 0)
})

test('there is no warning when the tab was on its way at the begin or at the end of the wait', async () => {
  for (const wasFirst of [true, false]) {
    let isFirst = true
    const { early, warnings } = played(() => new Promise(() => {}), () => {
      const isLeaving = isFirst === wasFirst
      isFirst = false
      return isLeaving
    })
    early.use(1)
    await early.ready(50)
    assert.equal(warnings(), 0)
  }
})

test('after a refusal all sessions end, there is one warning and nothing more is asked', async () => {
  const { early, log, page, warnings } = played((method) => (method === 'Page.addScriptToEvaluateOnNewDocument' ? Promise.reject(new Error('Protocol error (Page.addScriptToEvaluateOnNewDocument): Not allowed')) : Promise.resolve()))
  early.use(1)
  await early.ready(10_000)
  assert.ok(log.includes('s1 detach'))
  log.length = 0
  early.use(2)
  page.emit('framenavigated', page.mainFrame())
  await early.ready(10_000)
  await early.end()
  assert.deepEqual([log, warnings()], [[], 1])
})

test('the script is only for the page until the next guard comes', async () => {
  const { early, log } = played()
  early.narrow()
  assert.deepEqual([log, early.call], [[], null])
  early.use(1)
  await early.ready(1_000)
  assert.deepEqual(log.splice(0), FIRST)
  early.narrow()
  await early.ready(1_000)
  assert.deepEqual([log.splice(0), early.call], [['s1 add 1 page only', 's1 answered', 's1 remove id2', 's1 answered'], 1])
  early.use(2)
  await early.ready(1_000)
  assert.deepEqual([log.splice(0), early.call], [['s1 add 2', 's1 answered', 's1 remove id3', 's1 answered'], 2])
  await early.end()
  log.length = 0
  early.narrow()
  early.use(3)
  assert.deepEqual([log, early.call, early.isOver], [[], 3, true])
})

test('a frame gets no session while the script is only for the page and gets one with the next guard', async () => {
  const { early, log, page, main, inside } = played()
  page.frames = () => [main, inside]
  early.use(1)
  await early.ready(1_000)
  log.length = 0
  early.narrow()
  await early.ready(1_000)
  assert.deepEqual(log.splice(0).filter((line) => /add|detach/.test(line)), ['s2 detach', 's1 add 1 page only'])
  page.emit('framenavigated', inside)
  await early.ready(1_000)
  assert.deepEqual(log, [])
  early.use(2)
  await early.ready(1_000)
  // The page has its session from before.
  assert.deepEqual(log.filter((line) => /new|add/.test(line)), ['s1 add 2', 's3 new', 's3 add 2'])
})

test('the session of a frame that ends while the script is only for the page is opened with the next guard', async () => {
  const { early, log, sessions, page, main, inside } = played()
  page.frames = () => [main, inside]
  early.use(1)
  await early.ready(1_000)
  early.narrow()
  await early.ready(1_000)
  log.length = 0
  sessions[1]?.emit('close')
  await early.ready(1_000)
  assert.deepEqual(log, [])
  early.use(2)
  await early.ready(1_000)
  assert.deepEqual(log.filter((line) => /new|add/.test(line)), ['s1 add 2', 's3 new', 's3 add 2'])
})

test('a new document of the page is told and one of a frame is not', async () => {
  const { early, sessions, page, inside, arrivals } = played()
  early.use(1)
  page.emit('framenavigated', inside)
  await early.ready(1_000)
  sessions[0]?.emit('Page.frameNavigated', { frame: { id: 'f' } })
  assert.equal(arrivals(), 1)
  sessions[0]?.emit('Page.frameNavigated', { frame: { id: 'g', parentId: 'f' } })
  // The session of a frame does not know the page around it.
  sessions[1]?.emit('Page.frameNavigated', { frame: { id: 'g' } })
  sessions[0]?.emit('Page.navigatedWithinDocument', { frameId: 'f' })
  assert.equal(arrivals(), 1)
  await early.end()
  sessions[0]?.emit('Page.frameNavigated', { frame: { id: 'f' } })
  assert.equal(arrivals(), 1)
})

test('a document of the page that came without a navigation is told and one of a frame is not', async () => {
  const { page, main: client } = playedPage()
  const { main, inner, event } = playedLibrary(page, () => page.emit('framenavigated', client))
  noticeReplacedDocuments(page as unknown as Page)
  let arrivals = 0
  const early = new EarlyGuard({ page: page as unknown as Page, leaseMs: 1_000, isLeaving: () => false, warn: () => {}, came: () => void arrivals++ })
  const replace = async (frame = main): Promise<number> => {
    event('init', frame)
    await setImmediate()
    return arrivals
  }
  // The page has no session yet.
  assert.equal(await replace(), 0)
  early.use(1)
  await early.ready(1_000)
  assert.equal(await replace(), 1)
  assert.equal(await replace(inner), 1)
  await early.end()
  assert.equal(await replace(), 1)
})

/** Such a page with the listener for the reading of a form. */
function playedFirst(answer?: Parameters<typeof playedPage>[0]) {
  const played = playedPage(answer)
  let warnings = 0
  const listen = (): FirstListener => new FirstListener(played.page as unknown as Page, () => void warnings++)
  return { ...played, listen, warnings: () => warnings }
}

const FIRST_ADDED = ['s1 new', 's1 enable', 's1 add', 's1 answered', 's1 answered']
const GONE = 'Target page, context or browser has been closed'

test('the listener keeps one session that is opened again when it ends by itself and not after the end', async () => {
  const { log, sessions, listen, warnings } = playedFirst()
  const first = listen()
  await first.ready()
  assert.deepEqual(log.splice(0), FIRST_ADDED)
  sessions[0]?.emit('close')
  await setImmediate()
  assert.deepEqual(log.splice(0), FIRST_ADDED.map((line) => line.replace('s1', 's2')))
  first.end()
  sessions[1]?.emit('close')
  await setImmediate()
  assert.deepEqual([log, warnings()], [['s2 remove id4', 's2 detach', 's2 answered'], 0])
})

test('the listener that ends while its session opens is not registered', async () => {
  const { log, page, listen, warnings } = playedFirst()
  const opening = Promise.withResolvers<void>()
  const { newCDPSession } = page.context()
  page.context = () => ({ newCDPSession: () => opening.promise.then(newCDPSession) })
  listen().end()
  opening.resolve()
  await setImmediate()
  assert.deepEqual([log, warnings()], [['s1 new', 's1 detach'], 0])
})

test('the listener that ends while the browser takes its script is taken out again', async () => {
  const taking = Promise.withResolvers<void>()
  const { log, listen } = playedFirst(() => taking.promise)
  const first = listen()
  await setImmediate()
  first.end()
  taking.resolve()
  await setImmediate()
  // The session ends at once. A browser that has not ended it by the time of the answer takes the script out by its name.
  assert.deepEqual(log.filter((line) => !line.endsWith('answered')), ['s1 new', 's1 enable', 's1 add', 's1 detach', 's1 remove id2', 's1 detach'])
})

test('nobody waits for a listener that has ended, also when the browser never answers', async () => {
  const { listen, warnings } = playedFirst(() => new Promise<void>(() => {}))
  const first = listen()
  let isReady = false
  const waiting = first.ready().then(() => (isReady = true))
  await setImmediate()
  assert.equal(isReady, false)
  first.end()
  // One turn of the event loop is far shorter than the limit.
  await setImmediate()
  assert.equal(isReady, true)
  await Promise.all([waiting, first.ready()])
  assert.equal(warnings(), 0)
})

test('nobody waits for a listener that has ended before the browser opened its session', async () => {
  const { page, listen, warnings } = playedFirst()
  page.context = () => ({ newCDPSession: () => new Promise<object>(() => {}) })
  const first = listen()
  let isReady = false
  const waiting = first.ready().then(() => (isReady = true))
  await setImmediate()
  assert.equal(isReady, false)
  first.end()
  await setImmediate()
  assert.equal(isReady, true)
  await waiting
  assert.equal(warnings(), 0)
})

test('a session for the listener that ends before it has the script is opened again', async () => {
  const { log, listen, warnings } = playedFirst((_method, session) => (session === 's3' ? Promise.resolve() : Promise.reject(new Error(GONE))))
  await listen().ready()
  assert.deepEqual([log.filter((line) => line.endsWith('new')), warnings()], [['s1 new', 's2 new', 's3 new'], 0])
})

test('a session for the listener that ends while the browser takes its script is opened again once', async () => {
  const taking = Promise.withResolvers<void>()
  const { log, sessions, listen, warnings } = playedFirst((_method, session) => (session === 's1' ? taking.promise : Promise.resolve()))
  const first = listen()
  await setImmediate()
  sessions[0]?.emit('close')
  taking.reject(new Error(GONE))
  await first.ready()
  await setImmediate()
  assert.deepEqual([log.filter((line) => line.endsWith('new')), warnings()], [['s1 new', 's2 new'], 0])
})

test('there is one warning when the browser does not take the listener', async () => {
  const refuses = new Error('Protocol error (Page.addScriptToEvaluateOnNewDocument): Not allowed')
  for (const [what, answer] of [
    ['it refuses', () => Promise.reject(refuses)],
    ['every session ends', () => Promise.reject(new Error(GONE))],
    ['it does not answer', () => new Promise<void>(() => {})],
  ] as const) {
    const { listen, warnings } = playedFirst(answer)
    const first = listen()
    await first.ready()
    await first.ready()
    assert.equal(warnings(), 1, what)
  }
})

test('there is no warning about the listener of a page that is closed', async () => {
  const { page, listen, warnings } = playedFirst(() => Promise.reject(new Error(GONE)))
  const first = listen()
  Object.assign(page, { isClosed: () => true })
  await first.ready()
  assert.equal(warnings(), 0)
})
