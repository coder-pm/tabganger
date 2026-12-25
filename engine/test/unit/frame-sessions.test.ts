import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Page } from 'patchright'
import { keepFrameSessions, keptFrameSessions } from '../../src/browser/frame-sessions.ts'
import { captureLog } from '../helpers/log.ts'

/** A page with the private objects of the browser library behind it. Each has a class of its own. */
function played() {
  const calls: unknown[][] = []
  class PlayedSession {
    readonly _crPage: PlayedPage
    readonly _targetId: string

    constructor(crPage: PlayedPage, targetId: string) {
      this._crPage = crPage
      this._targetId = targetId
    }

    /** Removes the entry of its frame, whoever it belongs to, as the library does. */
    dispose(...args: unknown[]): string {
      calls.push([this, ...args])
      this._crPage._sessions.delete(this._targetId)
      return 'disposed'
    }
  }
  class PlayedPage {
    readonly _sessions = new Map<string, PlayedSession>()
    readonly _mainFrameSession = new PlayedSession(this, 'main')
  }
  const delegate = new PlayedPage()
  const page = { _connection: { toImpl: (one: unknown) => (one === page ? { delegate } : undefined) } }
  const session = (): PlayedSession => new PlayedSession(delegate, 'frame')
  return { page: page as unknown as Page, sessions: delegate._sessions, session, calls, prototype: PlayedSession.prototype }
}

test('a session that ends leaves the entry of a newer one of the same frame', () => {
  const { page, sessions, session } = played()
  assert.equal(keepFrameSessions(page), true)
  const before = keptFrameSessions()
  const [older, newer] = [session(), session()]
  sessions.set('frame', newer)
  older.dispose()
  assert.equal(sessions.get('frame'), newer)
  assert.equal(keptFrameSessions() - before, 1)
})

test('a session that ends removes its own entry', () => {
  const { page, sessions, session } = played()
  keepFrameSessions(page)
  const before = keptFrameSessions()
  const only = session()
  sessions.set('frame', only)
  only.dispose()
  assert.equal(sessions.has('frame'), false)
  assert.equal(keptFrameSessions(), before)
})

test('a session without an entry adds none when it ends', () => {
  const { page, sessions, session } = played()
  keepFrameSessions(page)
  const before = keptFrameSessions()
  session().dispose()
  assert.equal(sessions.size, 0)
  assert.equal(keptFrameSessions(), before)
})

test('the end of a session gets its arguments and gives its answer', () => {
  const { page, session, calls } = played()
  keepFrameSessions(page)
  const one = session()
  assert.equal(one.dispose('a', 2), 'disposed')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.[0], one)
  assert.deepEqual(calls[0]?.slice(1), ['a', 2])
})

test('a second call changes nothing more', () => {
  const { page, prototype } = played()
  const original = Object.getOwnPropertyDescriptor(prototype, 'dispose')?.value as unknown
  assert.equal(keepFrameSessions(page), true)
  const first = Object.getOwnPropertyDescriptor(prototype, 'dispose')?.value as unknown
  assert.notEqual(first, original)
  assert.equal(keepFrameSessions(page), true)
  assert.equal(Object.getOwnPropertyDescriptor(prototype, 'dispose')?.value, first)
})

test('a library of another shape is left as it is with one warning', (t) => {
  const log = captureLog(t)
  const behind = (impl: unknown): object => ({ _connection: { toImpl: () => impl } })
  const dispose = (): void => {}
  /** As expected apart from the fields given. */
  const delegate = (fields: object, sessionFields: object = {}): object => {
    const made: Record<string, unknown> = { _sessions: new Map() }
    made._mainFrameSession = Object.assign(Object.create({ dispose }) as object, { _crPage: made, _targetId: 'main' }, sessionFields)
    return behind({ delegate: Object.assign(made, fields) })
  }
  const others: object[] = [
    {},
    { _connection: {} },
    { _connection: { toImpl: () => { throw new Error('gone') } } },
    behind(undefined),
    behind({}),
    delegate({ _sessions: {} }),
    delegate({ _mainFrameSession: undefined }),
    delegate({}, { _crPage: undefined }),
    delegate({}, { _targetId: undefined }),
  ]
  const withoutDispose = delegate({})
  const { _connection } = withoutDispose as { _connection: { toImpl(): { delegate: { _mainFrameSession: object } } } }
  const prototype = Object.getPrototypeOf(_connection.toImpl().delegate._mainFrameSession) as { dispose?: unknown }
  prototype.dispose = 'text'
  for (const [n, page] of [...others, withoutDispose].entries()) assert.equal(keepFrameSessions(page as unknown as Page), false, `shape ${n}`)
  assert.equal(prototype.dispose, 'text')
  assert.equal(log().match(/ warn the browser library is not as expected, a fault in its frames is not repaired\n/g)?.length, 1)
  assert.equal(log().split('\n').length, 2)
  // The same objects with nothing missing are taken.
  assert.equal(keepFrameSessions(delegate({}) as unknown as Page), true)
})
