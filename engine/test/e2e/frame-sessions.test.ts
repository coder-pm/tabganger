import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { inspect } from 'node:util'
import { frameSessionRepairs } from '../../src/browser/frame-sessions.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { onCleanup } from '../helpers/cleanup.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

/** Without a window the order of events that this waits for has taken up to 16 seconds, and over a minute beside other browsers that work. */
const ORDER_LIMIT_MS = 90_000
/** What the engine logs when a browser is gone that it has not closed. */
const ENDED = 'the browser of a profile ended and the engine had not closed it'
/** The line comes when the process of the browser has exited, which takes a moment after its tabs are gone. */
const ENDED_LIMIT_MS = 5_000
/** A new browser sometimes ends by itself while a frame changes its site. The page is opened this often at most. */
const TRIES = 3
/** A click takes less than a second. The rest is for a slow machine. */
const CLICK_LIMIT_MS = 6_000

/** Sends its frame to another site and back again and again. */
const RESTLESS = given(`<h1>Restless</h1><form><input id="text" aria-label="Text"></form><iframe id="frame"></iframe><script>
  let n = 0
  const move = () => {
    n++
    document.getElementById('frame').src = 'http://' + (n % 2 ? 'localhost' : '127.0.0.1') + ':' + location.port + '/?' + n
    setTimeout(move, [0, 5, 20, 60, 150][n % 5])
  }
  move()
</script>`)

/** The engine's log from here on. It still goes to the output, where a run that failed is read. */
function readLog(t: TestContext): () => string {
  let text = ''
  const write = process.stderr.write.bind(process.stderr) as (chunk: string) => boolean
  t.mock.method(process.stderr, 'write', (chunk: string) => {
    text += chunk
    return write(chunk)
  })
  return () => text
}

/** Everything that is thrown outside every call from here on. */
function watchThrown(t: TestContext): unknown[] {
  const thrown: unknown[] = []
  const note = (error: unknown): void => void thrown.push(error)
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    process.on(event, note)
    onCleanup(t, () => void process.off(event, note))
  }
  return thrown
}

/**
 * Types into the field of the page. While a frame moves the engine may answer that it can't reach the frame and
 * that the call can be made again. That is its documented answer, so this does what an agent would do.
 */
async function typeHello(acting: Acting): Promise<void> {
  await waitFor('an answer to the typing other than frame_unreachable', async () => {
    const answer = await acting.agent.call('POST', `/tabs/${acting.tabId}/actions`, { body: { actions: [{ type: 'type', selector: '#text', text: 'Hello' }] } })
    if (answer.status === 409 && (answer.body as { error: { code: string } }).error.code === 'frame_unreachable') return false
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    return true
  })
}

/**
 * Waits for three ends of a session with a newer one since the count was `before`. It ends early when the tab is
 * closed, because no frame moves then.
 */
async function waitForEnds(page: Page, before: number, thrown: unknown[]): Promise<void> {
  let navigations = 0
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) navigations++
  })
  const ends = (): number => frameSessionRepairs().kept - before
  const progress = (): string => `${ends()} ends, the page is ${page.isClosed() ? 'closed' : 'open'}, ${navigations} navigations of a frame`
  await waitFor('three ends of a session with a newer one', () => thrown.length > 0 || page.isClosed() || ends() >= 3, ORDER_LIMIT_MS)
    .catch((error: unknown) => {
      throw new Error(`${(error as Error).message}: ${progress()}`)
    })
  assert.equal(thrown.length, 0, `thrown outside every call: ${inspect(thrown)}, ${progress()}`)
  assert.ok(ends() >= 3, `the tab closed before three ends of a session with a newer one: ${progress()}`)
}

/**
 * Opens the restless page and works in its tab and in a second one. When the browser ends by itself, all of that
 * starts again in a new tab. Every other failure is thrown at once.
 */
async function workBesideRestless(t: TestContext, acting: Acting, thrown: unknown[]): Promise<void> {
  const log = readLog(t)
  const countEnded = (): number => log().split(ENDED).length - 1
  for (let n = 1; ; n++) {
    const before = frameSessionRepairs().kept
    const endedBefore = countEnded()
    let page: Page | undefined
    try {
      page = await acting.open(RESTLESS)
      await waitForEnds(page, before, thrown)

      assert.match((await acting.content()).snapshot, /Restless/)
      await typeHello(acting)
      assert.equal(await page.inputValue('#text'), 'Hello')
      const second = await acting.agent.openTab(acting.profileId, `${acting.site.url}/`)
      const plain = await acting.agent.call('GET', `/tabs/${second.id}/content`)
      assert.equal(plain.status, 200, JSON.stringify(plain.body))
      assert.match((plain.body as { snapshot: string }).snapshot, /Home/)
      return
    } catch (error) {
      // Without a page the tab did not open. Only the log says then whether the browser is gone.
      if (thrown.length > 0 || (page && !page.isClosed())) throw error
      const hasEnded = await waitFor('the end of the browser in the log', () => countEnded() > endedBefore, ENDED_LIMIT_MS).then(() => true, () => false)
      if (!hasEnded) throw error
      if (n === TRIES) throw new Error(`the browser ended by itself in each of ${TRIES} tries, in the last one: ${(error as Error).message}`, { cause: error })
      t.diagnostic(`the browser ended by itself in try ${n} of ${TRIES}, try ${n + 1} opens the page in a new tab`)
    }
  }
}

for (const headless of [false, true]) {
  test(`a tab works while a frame moves between two sites without a pause, ${headless ? 'without' : 'with'} a window`, async (t) => {
    const thrown = watchThrown(t)
    const acting = await startActing(t)
    await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless })
    await workBesideRestless(t, acting, thrown)

    const other = acting.site.url.replace('127.0.0.1', 'localhost') + given('<p>Text of the other site</p>')
    await acting.agent.navigate(acting.tabId, acting.site.url + given(`<h1>Calm</h1><iframe src="${other}"></iframe>`))
    // The answer to the call does not wait for the frame.
    const snapshot = await waitFor('the text of the frame', async () => {
      const content = await acting.content()
      return content.snapshot.includes('Text of the other site') ? content.snapshot : null
    })
    assert.match(snapshot, /Calm/)
    assert.deepEqual(thrown, [])
  })
}

const SIGN_INS = 40

/**
 * A page that renews a sign-in without showing it, four at a time. A hidden frame goes to the other site, which
 * sends it back to a page of the own site. That page tells its parent, which removes the frame at once.
 */
function silentSignIns(own = '127.0.0.1', other = 'localhost'): string {
  const back = given(`<script>parent.postMessage('done', '*')</script>`)
  const away = given(`<script>location.replace('http://${own}:' + location.port + ${JSON.stringify(back)})</script>`)
  return given(`<h1>App</h1><button onclick="document.title = 'clicked'">Plain</button><p id="count">0</p><script>
    let begun = 0
    let done = 0
    const renew = () => {
      if (begun++ >= ${SIGN_INS}) return
      const frame = document.createElement('iframe')
      frame.hidden = true
      frame.src = 'http://${other}:' + location.port + ${JSON.stringify(away)}
      document.body.append(frame)
    }
    onmessage = ({ source }) => {
      [...document.querySelectorAll('iframe')].find((frame) => frame.contentWindow === source).remove()
      document.getElementById('count').textContent = ++done
      setTimeout(renew, 50)
    }
    for (let n = 0; n < 4; n++) renew()
  </script>`)
}

for (const headless of [false, true]) {
  test(`a frame that is removed as soon as it is back from another site is gone, ${headless ? 'without' : 'with'} a window`, async (t) => {
    const thrown = watchThrown(t)
    const before = frameSessionRepairs().removed
    const acting = await startActing(t)
    await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless })
    const page = await acting.open(silentSignIns())
    await waitFor('the sign-ins', async () => Number(await page.textContent('#count')) === SIGN_INS, 60_000)
    assert.equal(await page.evaluate('window.length'), 0)
    // The library may still be told about the last ones. One that it has missed stays for ever.
    await waitFor('a list without a frame', () => page.frames().length === 1, 5_000)
    assert.ok(frameSessionRepairs().removed > before, 'a frame was removed before its old session was gone')

    const start = performance.now()
    await acting.act([{ type: 'click', selector: 'button' }])
    // A listed frame that never answers made it take 9 seconds.
    assert.ok(performance.now() - start < CLICK_LIMIT_MS, 'the click took too long')
    assert.equal(await page.title(), 'clicked')
    assert.deepEqual(thrown, [])
  })
}

for (const headless of [false, true]) {
  test(`a frame inside a frame of another site is gone when it is removed as soon as it is back, ${headless ? 'without' : 'with'} a window`, async (t) => {
    const thrown = watchThrown(t)
    const before = frameSessionRepairs().removed
    const acting = await startActing(t)
    await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless })
    const inner = acting.site.url.replace('127.0.0.1', 'localhost') + silentSignIns('localhost', '127.0.0.1')
    const page = await acting.open(given(`<h1>Outer</h1><button onclick="document.title = 'clicked'">Plain</button><iframe src="${inner}"></iframe>`))
    const frame = await waitFor('the frame of the other site', () => page.mainFrame().childFrames().find((one) => one.url().startsWith('http://localhost:')))
    await waitFor('the sign-ins', async () => Number(await frame.textContent('#count')) === SIGN_INS, 60_000)
    assert.equal(await frame.evaluate('window.length'), 0)
    // The library may still be told about the last ones. One that it has missed stays for ever.
    await waitFor('a list with the page and its frame only', () => page.frames().length === 2, 5_000)
    assert.ok(frameSessionRepairs().removed > before, 'a frame was removed before its old session was gone')

    const start = performance.now()
    await acting.act([{ type: 'click', selector: 'button' }])
    assert.ok(performance.now() - start < CLICK_LIMIT_MS, 'the click took too long')
    assert.equal(await page.title(), 'clicked')
    assert.deepEqual(thrown, [])
  })
}

const framePage = (text: string): string => given(`<p>${text}</p><iframe srcdoc="<p>Inside ${text}</p>"></iframe>`)

/**
 * A page whose frame goes to this page of another site once and comes back as soon as it is there. Its parent can't
 * read it from then on. A frame that is sent back earlier may stay: the browser drops the way back while the frame
 * changes its process.
 */
function roundTrip(away: string): string {
  return given(`<h1>Round trip</h1><form><input id="text" aria-label="Text"></form><iframe id="frame" src="${framePage('the start')}"></iframe><script>
    const go = (host, path) => { document.getElementById('frame').src = 'http://' + host + ':' + location.port + path }
    const comeBack = () => {
      if (document.getElementById('frame').contentDocument) setTimeout(comeBack, 5)
      else go('127.0.0.1', ${JSON.stringify(framePage('the return'))})
    }
    setTimeout(() => {
      go('localhost', ${JSON.stringify(away)})
      comeBack()
    }, 800)
  </script>`)
}

/** The frame that came back and its inner frame can be read, and the library lists no other. */
async function assertReturned(acting: Acting, page: Page): Promise<void> {
  await waitFor('the texts of the frame and its inner frame', async () => {
    const { snapshot } = await acting.content()
    return /(?<!Inside )the return/.test(snapshot) && snapshot.includes('Inside the return')
  })
  assert.equal(page.frames().length, 3, page.frames().map((frame) => frame.url()).join('\n'))
}

type Method = (...args: unknown[]) => unknown

interface LibrarySession {
  _client: object
  _crPage: { _mainFrameSession: LibrarySession; _sessions: Map<unknown, LibrarySession> }
}

/**
 * Lets the first session of a frame read its frame tree only 300 ms after the frame has attached again in its
 * parent, and lets the session end only after that. No page can bring this order about by itself. The answer
 * says whether the tree was read.
 *
 * It reaches private names of the library on purpose, so that a new version of the library fails here first.
 */
function holdFrameTree(t: TestContext, page: Page): () => boolean {
  const { _connection } = page as unknown as { _connection: { toImpl(page: Page): { delegate: LibrarySession['_crPage'] } } }
  const { delegate } = _connection.toImpl(page)
  const main = delegate._mainFrameSession
  const letThrough = Promise.withResolvers<void>()
  const handled = Promise.withResolvers<void>()
  let isHeld = false
  let isRead = false
  void handled.promise.then(() => (isRead = true))

  /** Puts the new method in and the one that was there back after the test. */
  const replace = (owner: object, name: string, make: (original: Method) => (this: unknown, ...args: unknown[]) => unknown): void => {
    const methods = owner as Record<string, Method>
    const original = methods[name]
    assert.ok(Object.hasOwn(owner, name) && original, `the library has no ${name}`)
    methods[name] = make(original)
    onCleanup(t, () => void (methods[name] = original))
  }

  replace(Object.getPrototypeOf(main._client) as object, 'send', (send) => function (...args) {
    const sent = send.apply(this, args)
    // Sessions that the engine opens for itself ask for the tree as well. They are not in the map.
    const isOfFrame = [...delegate._sessions.values()].some((session) => session !== main && session._client === this)
    if (isHeld || args[0] !== 'Page.getFrameTree' || !isOfFrame) return sent
    isHeld = true
    return (sent as Promise<unknown>).then(async (tree) => {
      await letThrough.promise
      return tree
    }).finally(() => setImmediate(handled.resolve))
  })
  const sessions = Object.getPrototypeOf(main) as object
  replace(sessions, '_onFrameAttached', (attach) => function (...args) {
    try {
      return attach.apply(this, args)
    } finally {
      const session = delegate._sessions.get(args[0])
      if (isHeld && session && session !== this) setTimeout(letThrough.resolve, 300)
    }
  })
  replace(sessions, '_onDetachedFromTarget', (detach) => function (...args) {
    if (!isHeld) return detach.apply(this, args)
    void handled.promise.then(() => detach.apply(this, args))
  })
  // Nothing waits any more when the test ends early.
  onCleanup(t, letThrough.resolve)
  return () => isRead
}

for (const headless of [false, true]) {
  test(`a session that reads its frame tree late does not take the frame back, ${headless ? 'without' : 'with'} a window`, async (t) => {
    const thrown = watchThrown(t)
    const acting = await startActing(t)
    await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless })
    const page = await acting.open(given('<p>Before</p>'))
    const isRead = holdFrameTree(t, page)
    const before = frameSessionRepairs()
    await acting.agent.navigate(acting.tabId, acting.site.url + roundTrip(framePage('the other site')))
    await waitFor('the late frame tree', () => thrown.length > 0 || isRead(), 30_000)
    assert.deepEqual(thrown, [])

    await assertReturned(acting, page)
    const { returned, late } = frameSessionRepairs()
    assert.ok(returned > before.returned, 'the frame came back before its other session knew it')
    assert.ok(late > before.late, 'the other session read its tree after that')
    await typeHello(acting)
    assert.equal(await page.inputValue('#text'), 'Hello')
    assert.deepEqual(thrown, [])
  })
}
