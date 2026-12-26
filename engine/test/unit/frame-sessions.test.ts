import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Page } from 'patchright'
import { frameSessionRepairs, keepFrameSessions } from '../../src/browser/frame-sessions.ts'
import { captureLog } from '../helpers/log.ts'

interface PlayedFrame {
  _id: string
}

/** A page with the private objects of the browser library behind it. Each has a class of its own. */
function played() {
  const calls: unknown[][] = []
  /** The calls of the library's own methods for frames, as they were before the change. */
  const attached: unknown[][] = []
  const detached: unknown[][] = []
  const trees: unknown[][] = []
  /** The frames whose children were removed. */
  const emptied: unknown[] = []
  const frames = new Map<string, PlayedFrame>()
  const frameManager = {
    frame: (id: string): PlayedFrame | null => frames.get(id) ?? null,
    removeChildFramesRecursively: (frame: PlayedFrame): void => void emptied.push(frame),
    frameAttached: (id: string, parentId: string | null): PlayedFrame => {
      if (parentId && frames.has(parentId) && frames.has(id)) throw new Error('Assertion error')
      const frame = { _id: id }
      frames.set(id, frame)
      return frame
    },
    frameDetached: (id: string): void => void frames.delete(id),
  }
  class PlayedSession {
    readonly _crPage: PlayedPage
    readonly _targetId: string
    readonly _page = { frameManager }
    _swappedIn = false
    _localRootFrame: PlayedFrame | null = null
    readonly _parentSession: PlayedSession | null
    readonly _childSessions = new Set<PlayedSession>()

    constructor(crPage: PlayedPage, targetId: string, parentSession: PlayedSession | null = null) {
      this._crPage = crPage
      this._targetId = targetId
      this._parentSession = parentSession
      parentSession?._childSessions.add(this)
    }

    /** Leaves its parent and removes the entry of its frame, whoever it belongs to, as the library does. */
    dispose(...args: unknown[]): string {
      calls.push([this, ...args])
      this._parentSession?._childSessions.delete(this)
      this._crPage._sessions.delete(this._targetId)
      return 'disposed'
    }

    /** The browser says that the process of a frame is gone. The library looks for its session in the map. */
    _onDetachedFromTarget(targetId: string): void {
      const session = this._crPage._sessions.get(targetId)
      if (!session) return
      const frame = session._localRootFrame
      if (!session._swappedIn && frame) frameManager.frameDetached(frame._id)
      session.dispose()
    }

    /** The library returns nothing here. The answer shows that it is passed on. */
    _onFrameAttached(...args: [frameId: string, parentFrameId: string | null]): string {
      attached.push([this, ...args])
      const [frameId, parentFrameId] = args
      const session = this._crPage.localRootSession(frameId)
      if (session && session !== this) {
        session._swappedIn = true
        const frame = frameManager.frame(frameId)
        if (frame) frameManager.removeChildFramesRecursively(frame)
        return 'swapped'
      }
      if (parentFrameId && !frameManager.frame(parentFrameId)) return 'no parent'
      frameManager.frameAttached(frameId, parentFrameId)
      return 'attached'
    }

    _onFrameDetached(...args: [frameId: string, reason: string]): string {
      detached.push([this, ...args])
      const [frameId, reason] = args
      if (this._crPage.localRootSession(frameId)) return 'ignored'
      if (reason === 'swap') return 'swapped'
      frameManager.frameDetached(frameId)
      return 'detached'
    }

    _handleLocalRootFrameTree(...args: [tree: { frame: { id: string } }, collected: unknown[]]): string {
      trees.push([this, ...args])
      this._localRootFrame = frameManager.frame(args[0].frame.id)
      return 'handled'
    }
  }
  class PlayedPage {
    readonly _sessions = new Map<string, PlayedSession>()
    readonly _mainFrameSession = new PlayedSession(this, 'main')

    localRootSession(frameId: string): PlayedSession | undefined {
      return [...this._sessions.values()].find((session) => session._localRootFrame?._id === frameId)
    }
  }
  const delegate = new PlayedPage()
  const main = delegate._mainFrameSession
  frameManager.frameAttached('main', null)
  const page = { _connection: { toImpl: (one: unknown) => (one === page ? { delegate } : undefined) } }
  const session = (): PlayedSession => new PlayedSession(delegate, 'frame', main)
  return {
    page: page as unknown as Page,
    sessions: delegate._sessions,
    session,
    main,
    /** Makes the frame known, as a child of the page. */
    know: (): PlayedFrame => frameManager.frameAttached('frame', 'main'),
    calls,
    attached,
    detached,
    trees,
    emptied,
    prototype: PlayedSession.prototype,
    delegatePrototype: PlayedPage.prototype,
    frameManager,
  }
}

test('a session that ends leaves the entry of a newer one of the same frame', () => {
  const { page, main, sessions, session, calls } = played()
  assert.equal(keepFrameSessions(page), true)
  const before = frameSessionRepairs().kept
  const [older, newer] = [session(), session()]
  sessions.set('frame', newer)
  older.dispose()
  assert.equal(sessions.get('frame'), newer)
  assert.equal(frameSessionRepairs().kept - before, 1)
  // The older one is over all the same.
  assert.deepEqual(calls, [[older]])
  assert.deepEqual([...main._childSessions], [newer])
})

test('a session that ends removes its own entry', () => {
  const { page, sessions, session } = played()
  keepFrameSessions(page)
  const before = frameSessionRepairs().kept
  const only = session()
  sessions.set('frame', only)
  only.dispose()
  assert.equal(sessions.has('frame'), false)
  assert.equal(frameSessionRepairs().kept, before)
})

test('a session without an entry adds none when it ends', () => {
  const { page, sessions, session } = played()
  keepFrameSessions(page)
  const before = frameSessionRepairs().kept
  session().dispose()
  assert.equal(sessions.size, 0)
  assert.equal(frameSessionRepairs().kept, before)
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

test('a frame that attaches again before its other session has read its tree goes back to its parent', () => {
  const { page, main, sessions, session, know, calls, attached, emptied, frameManager } = played()
  keepFrameSessions(page)
  const frame = know()
  const other = session()
  sessions.set('frame', other)
  const before = frameSessionRepairs()
  main._onFrameAttached('frame', 'main')
  assert.equal(other._swappedIn, true)
  assert.equal(main._swappedIn, false)
  assert.deepEqual(emptied, [frame])
  assert.deepEqual(frameSessionRepairs(), { ...before, returned: before.returned + 1 })
  assert.equal(attached.length, 0)
  // The end of the other session finds it and leaves the frame to its parent.
  main._onDetachedFromTarget('frame')
  assert.deepEqual(calls, [[other]])
  assert.equal(frameManager.frame('frame'), frame)
})

test('a session that attaches the frame of its own entry again keeps the frame', () => {
  const { page, sessions, session, know, emptied } = played()
  keepFrameSessions(page)
  const frame = know()
  const one = session()
  sessions.set('frame', one)
  const before = frameSessionRepairs()
  one._onFrameAttached('frame', 'main')
  assert.equal(one._swappedIn, false)
  assert.deepEqual(emptied, [frame])
  assert.deepEqual(frameSessionRepairs(), { ...before, returned: before.returned + 1 })
})

test('a frame also goes back to a session that has lost its own frame', () => {
  const { page, main, sessions, session, know, emptied } = played()
  keepFrameSessions(page)
  const frame = know()
  const other = session()
  sessions.set('frame', other)
  main._swappedIn = true
  const before = frameSessionRepairs()
  main._onFrameAttached('frame', 'main')
  assert.equal(other._swappedIn, true)
  assert.deepEqual(emptied, [frame])
  assert.deepEqual(frameSessionRepairs(), { ...before, returned: before.returned + 1 })
})

test('a known frame that attaches again without another session keeps its place', () => {
  const { page, main, know, attached, emptied } = played()
  keepFrameSessions(page)
  const frame = know()
  const before = frameSessionRepairs()
  main._onFrameAttached('frame', 'main')
  assert.equal(main._swappedIn, false)
  assert.deepEqual(emptied, [frame])
  assert.deepEqual(frameSessionRepairs(), { ...before, returned: before.returned + 1 })
  assert.equal(attached.length, 0)
})

test('a new frame attaches as the library does it', () => {
  const { page, main, attached } = played()
  keepFrameSessions(page)
  const before = frameSessionRepairs()
  assert.equal(main._onFrameAttached('frame', 'main'), 'attached')
  assert.deepEqual(attached, [[main, 'frame', 'main']])
  assert.deepEqual(frameSessionRepairs(), before)
})

test('a frame whose other session knows it goes back as the library does it', () => {
  const { page, main, sessions, session, know, attached } = played()
  keepFrameSessions(page)
  const other = session()
  other._localRootFrame = know()
  sessions.set('frame', other)
  const before = frameSessionRepairs()
  assert.equal(main._onFrameAttached('frame', 'main'), 'swapped')
  assert.deepEqual(attached, [[main, 'frame', 'main']])
  assert.deepEqual(frameSessionRepairs(), before)
})

test('a known frame whose parent is not known is left to the library', () => {
  const { page, main, know, attached, emptied } = played()
  keepFrameSessions(page)
  know()
  const before = frameSessionRepairs()
  assert.equal(main._onFrameAttached('frame', 'gone'), 'no parent')
  assert.deepEqual(attached, [[main, 'frame', 'gone']])
  assert.deepEqual(emptied, [])
  assert.deepEqual(frameSessionRepairs(), before)
})

test('a frame that is removed before the session that it came back from is gone is removed', () => {
  const { page, main, sessions, session, know, calls, detached, frameManager } = played()
  keepFrameSessions(page)
  const other = session()
  other._localRootFrame = know()
  sessions.set('frame', other)
  main._onFrameAttached('frame', 'main')
  const before = frameSessionRepairs()
  main._onFrameDetached('frame', 'remove')
  assert.equal(frameManager.frame('frame'), null)
  assert.equal(detached.length, 0)
  assert.deepEqual(frameSessionRepairs(), { ...before, removed: before.removed + 1 })
  // The other session still ends by itself.
  assert.equal(sessions.get('frame'), other)
  main._onDetachedFromTarget('frame')
  assert.deepEqual(calls, [[other]])
})

test('a frame inside a frame with a process of its own is removed in the same way', () => {
  const { page, sessions, session, know, detached, frameManager } = played()
  keepFrameSessions(page)
  // The session of the frame around it, which is a child of the main one.
  const around = session()
  const other = session()
  other._localRootFrame = know()
  sessions.set('frame', other)
  around._onFrameAttached('frame', 'main')
  assert.equal(other._swappedIn, true)
  const before = frameSessionRepairs()
  around._onFrameDetached('frame', 'remove')
  assert.equal(frameManager.frame('frame'), null)
  assert.equal(detached.length, 0)
  assert.deepEqual(frameSessionRepairs(), { ...before, removed: before.removed + 1 })
})

test('a frame that detaches in any other state is left to the library', () => {
  const states: Array<[state: string, reason: string, answer: string, prepare: (one: ReturnType<typeof played>) => void]> = [
    ['its other session has it', 'remove', 'ignored', ({ sessions, session, know }) => {
      const other = session()
      other._localRootFrame = know()
      sessions.set('frame', other)
    }],
    ['it goes to another process again', 'swap', 'ignored', ({ sessions, session, know }) => {
      const other = session()
      other._localRootFrame = know()
      other._swappedIn = true
      sessions.set('frame', other)
    }],
    ['the entry is that of the session itself', 'remove', 'detached', ({ main, sessions, know }) => {
      know()
      main._swappedIn = true
      sessions.set('frame', main)
    }],
    ['it has no other session', 'remove', 'detached', ({ know }) => void know()],
  ]
  for (const [state, reason, answer, prepare] of states) {
    const one = played()
    keepFrameSessions(one.page)
    prepare(one)
    const before = frameSessionRepairs()
    assert.equal(one.main._onFrameDetached('frame', reason), answer, state)
    assert.deepEqual(one.detached, [[one.main, 'frame', reason]], state)
    assert.deepEqual(frameSessionRepairs(), before, state)
  }
})

test('a session whose frame has gone back does not read its tree', () => {
  const { page, main, sessions, session, know, calls, trees, frameManager } = played()
  keepFrameSessions(page)
  const frame = know()
  const other = session()
  sessions.set('frame', other)
  other._swappedIn = true
  const before = frameSessionRepairs()
  other._handleLocalRootFrameTree({ frame: { id: 'frame' } }, [])
  assert.equal(trees.length, 0)
  assert.equal(other._localRootFrame, null)
  assert.deepEqual(frameSessionRepairs(), { ...before, late: before.late + 1 })
  // The end of the session finds it and leaves the frame to its parent.
  main._onDetachedFromTarget('frame')
  assert.deepEqual(calls, [[other]])
  assert.equal(frameManager.frame('frame'), frame)
})

test('a session that still has its frame reads its tree as the library does it', () => {
  const { page, session, know, trees } = played()
  keepFrameSessions(page)
  know()
  const one = session()
  const [tree, collected] = [{ frame: { id: 'frame' } }, []]
  const before = frameSessionRepairs()
  assert.equal(one._handleLocalRootFrameTree(tree, collected), 'handled')
  assert.equal(trees.length, 1)
  for (const [n, value] of [one, tree, collected].entries()) assert.equal(trees[0]?.[n], value)
  assert.deepEqual(frameSessionRepairs(), before)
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
  const method = (): void => {}
  const methods = { dispose: method, _onFrameAttached: method, _onFrameDetached: method, _handleLocalRootFrameTree: method }
  const frameManager = { frame: method, removeChildFramesRecursively: method, frameDetached: method }
  /** As expected apart from the fields given. */
  const delegate = (fields: object, sessionFields: object = {}): object => {
    const made: Record<string, unknown> = { _sessions: new Map(), localRootSession: method }
    made._mainFrameSession = Object.assign(Object.create({ ...methods }) as object, { _crPage: made, _targetId: 'main', _swappedIn: false, _page: { frameManager } }, sessionFields)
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
    delegate({}, { _swappedIn: undefined }),
    delegate({}, { _page: undefined }),
    delegate({}, { _page: { frameManager: { ...frameManager, frame: undefined } } }),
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

test('a library without one of the methods for frames is left as it is with one warning', async (t) => {
  // The warning comes once in the life of the module, so this test takes a module of its own.
  const fresh = '../../src/browser/frame-sessions.ts?methods'
  const { keepFrameSessions: keep } = (await import(fresh)) as { keepFrameSessions: typeof keepFrameSessions }
  const log = captureLog(t)
  const missing = ['_onFrameAttached', '_onFrameDetached', '_handleLocalRootFrameTree', 'localRootSession', 'removeChildFramesRecursively', 'frameDetached']
  for (const name of missing) {
    const { page, prototype, delegatePrototype, frameManager } = played()
    const owner = [prototype, delegatePrototype, frameManager].find((one) => Object.hasOwn(one, name))
    assert.ok(owner, name)
    Object.defineProperty(owner, name, { value: undefined })
    const before = Object.getOwnPropertyDescriptors(prototype)
    assert.equal(keep(page), false, name)
    assert.deepEqual(Object.getOwnPropertyDescriptors(prototype), before, name)
  }
  assert.equal(log().match(/ warn the browser library is not as expected, a fault in its frames is not repaired\n/g)?.length, 1)
  assert.equal(log().split('\n').length, 2)
})
