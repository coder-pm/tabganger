import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Script } from 'node:vm'
import type { Frame, Page } from 'patchright'
import { addressFacts, isServiceFrame } from '../../src/challenge.ts'
import { EarlyGuard, earlyScript } from '../../src/early-guard.ts'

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

/**
 * Runs the script in a window that has only what it needs before it looks for the tools. The addresses go from its
 * own to the one of the tab. Null is one that it may not read. Returns what the script has armed.
 */
function armedIn(...addresses: Array<string | null>): Array<[number, number]> {
  const armed: Array<[number, number]> = []
  const tools = { arm: (call: number, until: number) => armed.push([call, until]) }
  const windows = addresses.map((address) => ({
    get location() {
      if (address === null) throw new Error('Blocked a frame from reading another origin')
      return { href: address }
    },
  }))
  windows.forEach((window, index) => Object.assign(window, { parent: windows[index + 1] ?? window, top: windows.at(-1) }))
  const names = { window: windows[0], URL, Date: { now: () => 5_000 }, [Symbol.for('tools')]: tools }
  // The tools install themselves once, so with these in place the real ones stay out.
  const source = earlyScript(7, 1_234).replaceAll(/Symbol\.for\('[^']+'\)/g, `Symbol.for('tools')`)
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

/** A page whose browser writes down what it is told and answers with `answer`. */
function played(answer: (method: string, session: string) => Promise<void> = () => Promise.resolve(), isLeaving = () => false) {
  const log: string[] = []
  const sessions: EventEmitter[] = []
  let [scripts, warnings] = [0, 0]
  const newCDPSession = (): Promise<object> => {
    const name = `s${sessions.length + 1}`
    log.push(`${name} new`)
    const send = async (method: string, { source, identifier }: { source?: string; identifier?: string } = {}): Promise<object> => {
      const what = `${name} ${method.replace(/^Page\.|ScriptToEvaluateOnNewDocument$/g, '')}`
      log.push([what, /\.arm\((\d+),/.exec(source ?? '')?.[1] ?? identifier].filter(Boolean).join(' '))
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
  const early = new EarlyGuard({ page: page as unknown as Page, leaseMs: 1_000, isLeaving, warn: () => void warnings++ })
  return { early, log, sessions, page, main, inside, warnings: () => warnings }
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
