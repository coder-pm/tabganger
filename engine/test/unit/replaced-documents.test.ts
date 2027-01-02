import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'
import type { TestContext } from 'node:test'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import type { Page } from 'patchright'
import * as shared from '../../src/browser/replaced-documents.ts'
import { captureLog } from '../helpers/log.ts'
import type { PlayedFrame } from '../helpers/played-library.ts'
import { playedFrame, playedLibrary as played, WORLDS } from '../helpers/played-library.ts'

type Module = typeof shared

const WARNING = ' warn the browser library is not as expected, so a page that replaces itself without a navigation can fail to be read\n'

/** The warning comes once in the life of the module, so a test about it takes a module of its own. */
const fresh = async (name: string): Promise<Module> => (await import(`../../src/browser/replaced-documents.ts?${name}`)) as Module

const count = (text: string, part: string): number => text.split(part).length - 1

/** Such a page with the change in the library and a listener that writes the news down. */
function watched(from: Module = shared) {
  const one = played()
  assert.equal(from.noticeReplacedDocuments(one.page), true)
  const end = from.onReplacedDocument(one.page, {
    came: ({ isMain }) => void one.log.push(`came ${isMain}`),
    parsed: ({ isMain }) => void one.log.push(`parsed ${isMain}`),
  })
  const before = from.replacedDocuments()
  const acted = (): number[] => [from.replacedDocuments().told - before.told, from.replacedDocuments().forgotten - before.forgotten]
  const open = (frame: PlayedFrame, on = one.session): void => void on._client.emit('Page.documentOpened', { frame: { id: frame._id } })
  return { ...one, end, acted, open }
}

const worldsOf = (frame: PlayedFrame): unknown[] => WORLDS.map((name) => (frame as unknown as Record<string, unknown>)[name])
const EMPTY = WORLDS.map(() => undefined)
const FULL = WORLDS.map(() => 'old')

/** What is thrown outside of any call from here on. */
function collectThrown(t: TestContext): unknown[] {
  const thrown: unknown[] = []
  const note = (error: unknown): void => void thrown.push(error)
  process.on('uncaughtException', note)
  t.after(() => void process.off('uncaughtException', note))
  return thrown
}

test('the library is told of a new document that came with the id of the one before', async () => {
  const { log, main, inner, event, acted } = watched()
  assert.equal(event('init'), 'handled')
  await turn()
  assert.deepEqual(log, ['told main https://example.com/main name of main d1 false', 'handled init', 'framenavigated', 'came true'])
  log.length = 0
  event('init', inner)
  await turn()
  assert.deepEqual(log, ['told inner https://example.com/inner name of inner d2 false', 'handled init', 'framenavigated', 'came false'])
  assert.deepEqual(acted(), [2, 0])
  // The library empties them itself when it is told.
  assert.deepEqual([worldsOf(main), worldsOf(inner)], [FULL, FULL])
})

test('an event that does not stand for a new document without a navigation is only for the library', async () => {
  const rows: Array<[what: string, play: (one: ReturnType<typeof watched>) => void]> = [
    ['not init', ({ event }) => void event('load')],
    ['a frame that belongs to another session', ({ state, event }) => {
      state.isStale = true
      event('init')
    }],
    ['a document with an id of its own', ({ main, event }) => void event('init', main, 'd9')],
    ['a frame without a document so far', ({ event }) => void event('init', playedFrame('inner', undefined), 'd9')],
    ['a frame without an id of its document', ({ inner, event }) => {
      inner._currentDocument.documentId = undefined
      event('init', inner)
    }],
    ['a frame that the library does not know', ({ event }) => void event('init', playedFrame('gone', 'd1'))],
    ['a document that was opened for writing', ({ main, open, event }) => {
      open(main)
      event('init')
    }],
  ]
  for (const [what, play] of rows) {
    const one = watched()
    play(one)
    await turn()
    assert.deepEqual(one.log.filter((line) => !/^(handled (init|load)|opened)$/.test(line)), [], what)
    assert.equal(count(one.log.join(), 'handled'), 1, what)
    assert.deepEqual(one.acted(), [0, 0], what)
    assert.deepEqual(worldsOf(one.main), FULL, what)
  }
})

test('a document that is opened for writing counts for one event of its own frame', () => {
  const { main, inner, open, event, acted } = watched()
  open(inner)
  event('init')
  assert.deepEqual(acted(), [1, 0])
  event('init', inner)
  assert.deepEqual(acted(), [1, 0])
  event('init', inner)
  assert.deepEqual(acted(), [2, 0])
  open(main)
  event('load')
  event('init')
  assert.deepEqual(acted(), [3, 0])
})

test('a session that nobody listens on yet gets its listener at its first event and nothing else', async () => {
  const { log, main, Session, open, event, acted } = watched()
  const late = new Session()
  event('init', main, 'd1', late)
  await turn()
  assert.deepEqual([log, acted()], [['handled init'], [0, 0]])
  open(main, late)
  event('init', main, 'd1', late)
  assert.deepEqual(acted(), [0, 0])
  event('init', main, 'd1', late)
  assert.deepEqual(acted(), [1, 0])
})

test('the sessions that are there before the change and those that come later are listened on', () => {
  const one = played()
  const child = new one.Session()
  one.sessions.set('inner', child)
  // The library has changed already for another page.
  assert.equal(shared.noticeReplacedDocuments(one.page), true)
  assert.deepEqual([one.session, child].map(({ _client }) => _client.listenerCount('Page.documentOpened')), [1, 1])
  const later = new one.Session()
  assert.equal(later._addRendererListeners('a', 2), 'added a,2')
  assert.equal(later._client.listenerCount('Page.documentOpened'), 2)
  const before = shared.replacedDocuments()
  for (const session of [one.session, child, later]) {
    session._client.emit('Page.documentOpened', { frame: { id: 'main' } })
    one.event('init', one.main, 'd1', session)
  }
  assert.deepEqual(shared.replacedDocuments(), before)
})

test('each page is listened on and the library is changed once', () => {
  const one = played()
  shared.noticeReplacedDocuments(one.page)
  const changed = Object.getOwnPropertyDescriptors(one.prototype)
  const added = new one.Session()
  one.sessions.set('inner', added)
  assert.equal(shared.noticeReplacedDocuments(one.page), true)
  assert.deepEqual(Object.getOwnPropertyDescriptors(one.prototype), changed)
  assert.equal(added._client.listenerCount('Page.documentOpened'), 1)
  assert.equal(one.session._client.listenerCount('Page.documentOpened'), 1)
})

test('while the frame is on its way to another page the library only forgets its worlds', async () => {
  const { log, main, inner, event, acted } = watched()
  inner.state.pending = {}
  event('init', inner)
  await turn()
  assert.deepEqual([log, acted()], [['handled init', 'came false'], [0, 1]])
  assert.deepEqual([worldsOf(inner), worldsOf(main)], [EMPTY, FULL])
})

test('while a navigation of the engine is under way a new document of the page is not told and one of a frame is', async () => {
  const { page, main, inner, event, acted } = watched()
  const [first, second] = [Promise.withResolvers<string>(), Promise.withResolvers<string>()]
  const all = [shared.whileNavigating(page, () => first.promise), shared.whileNavigating(page, () => second.promise)]
  event('init')
  assert.deepEqual([acted(), worldsOf(main)], [[0, 1], EMPTY])
  event('init', inner)
  assert.deepEqual(acted(), [1, 1])
  first.resolve('the answer')
  assert.equal(await all[0], 'the answer')
  event('init')
  assert.deepEqual(acted(), [1, 2])
  second.reject(new Error('no page'))
  await assert.rejects(async () => all[1], /^Error: no page$/)
  event('init')
  assert.deepEqual(acted(), [2, 2])
})

test('a navigation of the engine runs with a library of another shape too', async () => {
  assert.equal(await shared.whileNavigating({} as Page, () => Promise.resolve('the answer')), 'the answer')
})

test('the engine hears of the content of a new document only when the library was not told of it', async () => {
  const told = watched()
  told.event('init')
  told.event('DOMContentLoaded')
  await turn()
  assert.deepEqual(told.log.filter((line) => /came|parsed/.test(line)), ['came true'])

  const untold = watched()
  for (const frame of [untold.main, untold.inner]) frame.state.pending = {}
  untold.event('init')
  untold.event('init', untold.inner)
  await turn()
  untold.log.length = 0
  // The content of the page that the frame was on its way to.
  untold.event('DOMContentLoaded', untold.main, 'd9')
  await turn()
  assert.deepEqual(untold.log, ['handled DOMContentLoaded'])
  untold.event('DOMContentLoaded')
  untold.event('DOMContentLoaded', untold.inner)
  // It is there once.
  untold.event('DOMContentLoaded')
  assert.deepEqual(untold.log.filter((line) => line.startsWith('parsed')), [])
  await turn()
  assert.deepEqual(untold.log.filter((line) => line.startsWith('parsed')), ['parsed true', 'parsed false'])
})

test('a document that the library is told of takes the place of one that it was not told of', async () => {
  const { log, main, event, acted } = watched()
  main.state.pending = {}
  event('init')
  main.state.pending = undefined
  event('init')
  event('DOMContentLoaded')
  await turn()
  assert.deepEqual([acted(), log.filter((line) => line.startsWith('parsed'))], [[1, 1], []])
})

test('no listener is called before the handler of the library has returned', async () => {
  const { log, main, event } = watched()
  // An event of the document before that is still on its way to the client part of the library.
  setImmediate(() => log.push('domcontentloaded of the document before'))
  main.state.pending = {}
  const handled = event('init')
  assert.deepEqual([handled, log], ['handled', ['handled init']])
  await Promise.resolve()
  assert.deepEqual(log, ['handled init'])
  await turn()
  assert.deepEqual(log, ['handled init', 'domcontentloaded of the document before', 'came true'])
})

test('a listener that throws does not keep the news from the others', async (t) => {
  const { page, log, event } = watched()
  const thrown = collectThrown(t)
  const lines = captureLog(t)
  shared.onReplacedDocument(page, { came: () => { throw new TypeError('the address of a page') } })
  shared.onReplacedDocument(page, { came: () => void log.push('the last one') })
  assert.equal(event('init'), 'handled')
  await turn()
  await turn()
  assert.deepEqual(log.slice(1), ['handled init', 'framenavigated', 'came true', 'the last one'])
  assert.deepEqual(thrown, [])
  assert.equal(count(lines(), '\n'), 1, lines())
  assert.match(lines(), / warn the engine could not take the news of a document that came without a navigation .*TypeError/)
  assert.ok(!lines().includes('the address of a page'))
})

test('a listener that was ended hears nothing', async () => {
  const early = watched()
  early.end()
  early.event('init')
  await turn()
  // Between the event and the news.
  const late = watched()
  late.event('init')
  late.end()
  await turn()
  // By a listener before it.
  const last = watched()
  const ends: Array<() => void> = []
  last.end()
  shared.onReplacedDocument(last.page, { came: () => void ends[0]?.() })
  ends.push(shared.onReplacedDocument(last.page, { came: () => void last.log.push('came') }))
  last.event('init')
  await turn()
  for (const { log } of [early, late, last]) assert.deepEqual(log.slice(1), ['handled init', 'framenavigated'])
})

test('the worlds are forgotten when the library can not be told, with one warning', async (t) => {
  const own = await fresh('telling')
  const { log, state, main, inner, event, acted } = watched(own)
  const lines = captureLog(t)
  const thrown = collectThrown(t)
  state.fails = true
  assert.equal(event('init'), 'handled')
  event('init', inner)
  event('DOMContentLoaded')
  await turn()
  assert.deepEqual(log, ['handled init', 'handled init', 'handled DOMContentLoaded', 'came true', 'came false', 'parsed true'])
  assert.deepEqual([worldsOf(main), worldsOf(inner), acted()], [EMPTY, EMPTY, [0, 2]])
  assert.deepEqual([count(lines(), WARNING), count(lines(), '\n'), thrown], [1, 1, []])
})

test('a session that can not be listened on keeps the listeners of the library, with one warning', async (t) => {
  const own = await fresh('listening')
  const { Session, session, event, acted } = watched(own)
  const lines = captureLog(t)
  const deaf = new Session()
  const listen = deaf._client.on.bind(deaf._client) as (...args: unknown[]) => unknown
  let fails = true
  Object.defineProperty(deaf._client, 'on', {
    value: (...args: unknown[]): unknown => {
      if (!fails) return listen(...args)
      fails = false
      throw new Error('gone')
    },
  })
  assert.equal(deaf._addRendererListeners('a'), 'added a')
  assert.equal(deaf._client.listenerCount('Page.documentOpened'), 1)
  // An event of another shape names no frame that was opened.
  session._client.emit('Page.documentOpened', {})
  event('init')
  await turn()
  assert.deepEqual([acted(), count(lines(), WARNING)], [[1, 0], 1])
})

test('an error while the event is looked at does not keep it from the library', async (t) => {
  const own = await fresh('looking')
  const { log, prototype, event } = watched(own)
  const lines = captureLog(t)
  Object.defineProperty(prototype, '_eventBelongsToStaleFrame', { value: () => { throw new Error('gone') } })
  assert.equal(event('init'), 'handled')
  await turn()
  assert.deepEqual([log, count(lines(), WARNING)], [['handled init'], 1])
})

test('a library of another shape is left as it is with one warning', async (t) => {
  const own = await fresh('shape')
  const lines = captureLog(t)
  type Played = ReturnType<typeof played>
  const delegateOf = ({ own: page }: Played): object => page.delegate as object
  const rows: Array<[name: string, owner: (one: Played) => object, others: unknown[]]> = [
    ['_connection', ({ page }) => page, [undefined]],
    ['toImpl', ({ page }) => (page as unknown as { _connection: object })._connection, [undefined, () => undefined, () => { throw new Error('gone') }]],
    ['delegate', ({ own: page }) => page, [undefined]],
    ['_mainFrameSession', delegateOf, [undefined]],
    ['_sessions', delegateOf, [undefined, {}]],
    ['_page', ({ session }) => session, [undefined, {}]],
    ['_client', ({ session }) => session, [undefined]],
    ['on', ({ session }) => session._client, [undefined]],
    ['frameManager', ({ own: page }) => page, [undefined]],
    ...['frame', 'mainFrame', 'frameCommittedNewDocumentNavigation'].map((name): [string, (one: Played) => object, unknown[]] => [name, ({ frameManager }) => frameManager, [undefined]]),
    ['pendingDocument', ({ main }) => main, [undefined]],
    ...['_id', '_url', '_name'].map((name): [string, (one: Played) => object, unknown[]] => [name, ({ main }) => main, [undefined, 1]]),
    ['_currentDocument', ({ main }) => main, [undefined, null]],
    ['documentId', ({ main }) => main._currentDocument, [undefined, 1]],
    ...['_addRendererListeners', '_onLifecycleEvent', '_eventBelongsToStaleFrame'].map((name): [string, (one: Played) => object, unknown[]] => [name, ({ prototype }) => prototype, [undefined, 'text']]),
  ]
  let tries = 0
  const refuses = (one: Played, name: string): void => {
    tries++
    const before = Object.getOwnPropertyDescriptors(one.prototype)
    assert.equal(own.noticeReplacedDocuments(one.page), false, name)
    assert.deepEqual(Object.getOwnPropertyDescriptors(one.prototype), before, name)
    assert.equal((one.session._client as EventEmitter | undefined)?.listenerCount('Page.documentOpened') ?? 0, 0, name)
    own.onReplacedDocument(one.page, {})()
  }
  for (const [name, owner, others] of rows) {
    for (const value of others) {
      const one = played()
      Object.defineProperty(owner(one), name, { value })
      refuses(one, name)
    }
  }
  for (const name of WORLDS) {
    const one = played()
    assert.equal(Reflect.deleteProperty(one.main, name), true)
    refuses(one, name)
    // What it holds does not count.
    const other = played()
    Object.assign(other.main, { [name]: undefined })
    assert.equal(own.noticeReplacedDocuments(other.page), true, name)
  }
  assert.ok(tries > 30, `${tries}`)
  assert.deepEqual([count(lines(), WARNING), count(lines(), '\n')], [1, 1])
})
