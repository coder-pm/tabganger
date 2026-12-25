import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { frameSessionRepairs } from '../../src/browser/frame-sessions.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { onCleanup } from '../helpers/cleanup.ts'
import type { Page } from '../helpers/user.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

/** Without a window the order of events that this waits for has taken up to 16 seconds. */
const ORDER_LIMIT_MS = 90_000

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

for (const headless of [false, true]) {
  test(`a tab works while a frame moves between two sites without a pause, ${headless ? 'without' : 'with'} a window`, async (t) => {
    const thrown = watchThrown(t)
    const before = frameSessionRepairs().kept
    const acting = await startActing(t)
    await acting.engine.ok({ type: 'profiles.update', profileId: acting.profileId, headless })
    const page = await acting.open(RESTLESS)
    await waitFor('three ends of a session with a newer one', () => thrown.length > 0 || frameSessionRepairs().kept - before >= 3, ORDER_LIMIT_MS)
    assert.deepEqual(thrown, [])

    assert.match((await acting.content()).snapshot, /Restless/)
    await typeHello(acting)
    assert.equal(await page.inputValue('#text'), 'Hello')
    const second = await acting.agent.openTab(acting.profileId, `${acting.site.url}/`)
    const plain = await acting.agent.call('GET', `/tabs/${second.id}/content`)
    assert.equal(plain.status, 200, JSON.stringify(plain.body))
    assert.match((plain.body as { snapshot: string }).snapshot, /Home/)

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

const framePage = (text: string): string => given(`<p>${text}</p><iframe srcdoc="<p>Inside ${text}</p>"></iframe>`)

/** A page whose frame goes to this page of another site once and comes back after a moment. */
function roundTrip(away: string, backAfterMs: number): string {
  return given(`<h1>Round trip</h1><form><input id="text" aria-label="Text"></form><iframe id="frame" src="${framePage('the start')}"></iframe><script>
    const go = (host, path) => { document.getElementById('frame').src = 'http://' + host + ':' + location.port + path }
    setTimeout(() => {
      go('localhost', ${JSON.stringify(away)})
      setTimeout(() => go('127.0.0.1', ${JSON.stringify(framePage('the return'))}), ${backAfterMs})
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
    await acting.agent.navigate(acting.tabId, acting.site.url + roundTrip(framePage('the other site'), 60))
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
