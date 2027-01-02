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

/** The three ends come within a few moves of the frame, because `holdEnds` makes their order. The rest is for a slow machine. */
const ORDER_LIMIT_MS = 90_000
/** A frame that has stopped moving gets no new session. The end of its last one is held this long at most. */
const HOLD_LIMIT_MS = 2_000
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

type Method = (...args: unknown[]) => unknown

interface LibrarySession {
  _client: object
  _crPage: { _mainFrameSession: LibrarySession; _sessions: Map<unknown, LibrarySession> }
  _swappedIn: boolean
  dispose: Method
}

/** What the library keeps about a page. */
function libraryPage(page: Page): LibrarySession['_crPage'] {
  const { _connection } = page as unknown as { _connection: { toImpl(page: Page): { delegate: LibrarySession['_crPage'] } } }
  return _connection.toImpl(page).delegate
}

/** Puts a new method in. The answer puts the one that was there back. */
function replaceMethod(owner: object, name: string, make: (original: Method) => (this: unknown, ...args: unknown[]) => unknown): () => void {
  const methods = owner as Record<string, Method>
  const original = methods[name]
  assert.ok(Object.hasOwn(owner, name) && original, `the library has no ${name}`)
  methods[name] = make(original)
  return () => void (methods[name] = original)
}

interface Hold {
  /**
   * How many replies were held, how many of them a new session released, how many ends had no reply to hold and how
   * often the library no longer had the newer session of a frame after the older one had ended.
   */
  counts: { held: number; released: number; missed: number; lost: number }
  /** Puts the library back as it was and lets every reply through. */
  end: () => void
}

/**
 * Lets the old session of a frame end only after the next session of the same frame is there. When a session ends, the
 * library asks `Page.enable` and takes the session out of its map after the reply. This holds that reply until the
 * map has the next session. No page can bring this order about for sure, because the reply is nearly always faster.
 *
 * It reaches private names of the library on purpose, so that a new version of the library fails here first.
 */
function holdEnds(page: Page): Hold {
  const delegate = libraryPage(page)
  const main = delegate._mainFrameSession
  assert.ok(delegate._sessions instanceof Map, 'the library has no _sessions')
  assert.equal(typeof main._swappedIn, 'boolean', 'the library has no _swappedIn')
  assert.equal(typeof main.dispose, 'function', 'the library has no dispose')
  const counts = { held: 0, released: 0, missed: 0, lost: 0 }
  const gates = new Set<{ targetId: unknown; session: LibrarySession; open: () => void }>()

  /** Settles when the map has another session of the frame, when the limit is over or when the hold ends. */
  const nextSession = (targetId: unknown, session: LibrarySession): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>()
    const open = (): void => {
      clearTimeout(timer)
      gates.delete(gate)
      resolve()
    }
    const gate = { targetId, session, open }
    const timer = setTimeout(open, HOLD_LIMIT_MS)
    gates.add(gate)
    return promise
  }

  const sessions = Object.getPrototypeOf(main) as object
  // Looked at before the first method is replaced, so that a missing second one leaves nothing replaced.
  assert.ok(Object.hasOwn(sessions, '_onAttachedToTarget'), 'the library has no _onAttachedToTarget')
  const putBack = [
    replaceMethod(sessions, '_onDetachedFromTarget', (detach) => function (...args) {
      const { targetId } = args[1] as { targetId: unknown }
      const session = delegate._sessions.get(targetId)
      if (!session || session === main || session._swappedIn) return detach.apply(this, args)
      const client = (this as LibrarySession)._client as { send?: Method }
      const { send } = client
      assert.ok(send && !Object.hasOwn(client, 'send'), 'the library has no send that its sessions share')
      let isHeld = false
      client.send = function (...sent) {
        const reply = send.apply(this, sent)
        if (isHeld || sent[0] !== 'Page.enable') return reply
        isHeld = true
        counts.held++
        // The rows below do not read the frame, so this is where a newer session that the library forgets would show.
        const { dispose } = session
        session.dispose = function (...gone) {
          const newer = delegate._sessions.get(targetId)
          try {
            return dispose.apply(this, gone)
          } finally {
            if (newer && newer !== session && delegate._sessions.get(targetId) !== newer) counts.lost++
          }
        }
        const next = nextSession(targetId, session)
        return (reply as Promise<unknown>).finally(() => next)
      }
      try {
        return detach.apply(this, args)
      } finally {
        delete client.send
        if (!isHeld) counts.missed++
      }
    }),
    replaceMethod(sessions, '_onAttachedToTarget', (attach) => function (...args) {
      try {
        return attach.apply(this, args)
      } finally {
        // The library may keep an event for later, so only the map says which session is there.
        for (const { targetId, session, open } of [...gates]) {
          const current = delegate._sessions.get(targetId)
          if (current && current !== session) {
            counts.released++
            open()
          }
        }
      }
    }),
  ]
  return {
    counts,
    end: () => {
      for (const put of putBack) put()
      for (const { open } of [...gates]) open()
    },
  }
}

/**
 * Waits for three ends of a session with a newer one since the count was `before`. It ends early when the tab is
 * closed, because no frame moves then. The library is as it was afterwards, also when this fails.
 */
async function waitForEnds(page: Page, before: number, thrown: unknown[]): Promise<void> {
  let navigations = 0
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) navigations++
  })
  const hold = holdEnds(page)
  const { counts } = hold
  const ends = (): number => frameSessionRepairs().kept - before
  const progress = (): string => `${ends()} ends, the page is ${page.isClosed() ? 'closed' : 'open'}, ${navigations} navigations of a frame, ${counts.held} replies held, ${counts.released} released by a new session`
  await waitFor('three ends of a session with a newer one', () => thrown.length > 0 || page.isClosed() || counts.missed > 0 || counts.lost > 0 || ends() >= 3, ORDER_LIMIT_MS)
    .catch((error: unknown) => {
      throw new Error(`${(error as Error).message}: ${progress()}`)
    })
    .finally(hold.end)
  assert.equal(thrown.length, 0, `thrown outside every call: ${inspect(thrown)}, ${progress()}`)
  assert.equal(counts.missed, 0, `the library no longer asks Page.enable when the session of a frame ends, so holdEnds can't make the order: ${progress()}`)
  assert.equal(counts.lost, 0, `the library forgot the newer session of a frame when the older one ended: ${progress()}`)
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

/**
 * Lets the first session of a frame read its frame tree only 300 ms after the frame has attached again in its
 * parent, and lets the session end only after that. No page can bring this order about by itself. The answer
 * says whether the tree was read.
 *
 * It reaches private names of the library on purpose, so that a new version of the library fails here first.
 */
function holdFrameTree(t: TestContext, page: Page): () => boolean {
  const delegate = libraryPage(page)
  const main = delegate._mainFrameSession
  const letThrough = Promise.withResolvers<void>()
  const handled = Promise.withResolvers<void>()
  let isHeld = false
  let isRead = false
  void handled.promise.then(() => (isRead = true))

  /** Puts the new method in and the one that was there back after the test. */
  const replace = (...args: Parameters<typeof replaceMethod>): void => onCleanup(t, replaceMethod(...args))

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
