import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Page } from 'patchright'
import { goneFrameObjects, keepFrameObjects } from '../../src/browser/frame-objects.ts'
import { captureLog } from '../helpers/log.ts'

const WARNING = / warn the browser library is not as expected, a page with very many frames can take those of other tabs\n/g

/** A page with the private objects of the browser library behind it. It allows ten objects of each kind. */
function played() {
  /** The ids of the objects that were thrown away, in their order. */
  const thrown: string[] = []
  /** What the library's own method was asked for, with the number of objects at that moment. */
  const asked: Array<[bucket: string, size: number]> = []

  class PlayedFrame {
    isGone = false
    _isDetached(): boolean {
      return this.isGone
    }
  }
  class PlayedDispatcher {
    readonly _object: PlayedFrame
    _parent?: PlayedDispatcher
    readonly #connection: PlayedConnection
    readonly #id: string
    readonly #bucket: string

    constructor(connection: PlayedConnection, bucket: string, id: string, isGone: boolean) {
      this.#connection = connection
      this.#id = id
      this.#bucket = bucket
      this._object = new PlayedFrame()
      this._object.isGone = isGone
    }

    _dispose(reason: string): void {
      assert.equal(reason, 'gc')
      thrown.push(this.#id)
      this.#connection._dispatchersByBucket.get(this.#bucket)?.delete(this.#id)
      this.#connection._dispatcherByGuid.delete(this.#id)
    }
  }
  class PlayedConnection {
    readonly _dispatcherByGuid = new Map<string, PlayedDispatcher>()
    readonly _dispatchersByBucket = new Map<string, Set<string>>()
    readonly _activeProgressControllers = new Map<number, { controller: { metadata: { objectId: string } } }>()

    existingDispatcher(frame: unknown): PlayedDispatcher | undefined {
      return [...this._dispatcherByGuid.values()].find((one) => one._object === frame)
    }

    /** Throws the oldest one away when there are more than ten, as the library does. */
    maybeDisposeStaleDispatchers(bucket: string): string {
      // Only the real one has objects. The other is asked for the limit.
      if (this instanceof PlayedConnection) asked.push([bucket, this._dispatchersByBucket.get(bucket)?.size ?? 0])
      const ids = this._dispatchersByBucket.get(bucket)
      if (!ids || ids.size <= 10) return 'nothing'
      const [oldest = '', ...others] = ids
      this._dispatchersByBucket.set(bucket, new Set(others))
      this._dispatcherByGuid.get(oldest)?._dispose('gc')
      return 'done'
    }
  }
  const connection = new PlayedConnection()
  /** Makes an object as the library does. */
  const add = (bucket: string, id: string, isGone = false): string => {
    connection._dispatcherByGuid.set(id, new PlayedDispatcher(connection, bucket, id, isGone))
    connection._dispatchersByBucket.set(bucket, (connection._dispatchersByBucket.get(bucket) ?? new Set()).add(id))
    return connection.maybeDisposeStaleDispatchers(bucket)
  }
  let calls = 0
  /** Begins a call on an object. The answer ends it. */
  const call = (id: string): (() => void) => {
    const n = ++calls
    connection._activeProgressControllers.set(n, { controller: { metadata: { objectId: id } } })
    return () => void connection._activeProgressControllers.delete(n)
  }
  /** Makes a handle below another object. */
  const addBelow = (above: string, id: string): void => {
    add('ElementHandle', id)
    const handle = connection._dispatcherByGuid.get(id)
    assert.ok(handle)
    handle._parent = connection._dispatcherByGuid.get(above)
  }
  add('MainFrame', 'main')
  asked.length = 0
  const mainFrame = connection._dispatcherByGuid.get('main')?._object
  const client = { toImpl: (one: unknown): unknown => (one === client ? connection : one === page ? { mainFrame: () => mainFrame } : undefined) }
  const page = { _connection: client }
  return {
    page: page as unknown as Page,
    client,
    connection,
    add,
    addBelow,
    call,
    /** The ids that are left. */
    left: (bucket: string): string[] => [...(connection._dispatchersByBucket.get(bucket) ?? [])],
    thrown,
    asked,
    prototype: PlayedConnection.prototype,
    framePrototype: PlayedFrame.prototype,
    dispatcherPrototype: PlayedDispatcher.prototype,
  }
}

test('over the limit the objects of the frames that are gone go first and the living ones stay', () => {
  const { page, add, left, thrown, asked } = played()
  assert.equal(keepFrameObjects(page), true)
  const before = goneFrameObjects()
  for (let n = 0; n < 10; n++) add('Frame', `f${n}`, n === 3 || n === 7)
  assert.deepEqual(thrown, [])
  asked.length = 0
  assert.equal(add('Frame', 'f10'), 'nothing')
  assert.deepEqual(thrown, ['f3', 'f7'])
  assert.deepEqual(left('Frame'), ['f0', 'f1', 'f2', 'f4', 'f5', 'f6', 'f8', 'f9', 'f10'])
  // The library's own method comes after that and finds the bucket under its limit.
  assert.deepEqual(asked, [['Frame', 9]])
  assert.equal(goneFrameObjects() - before, 2)
})

test('the library throws its oldest one away when only living frames are left', () => {
  const { page, add, left, thrown } = played()
  keepFrameObjects(page)
  const before = goneFrameObjects()
  for (let n = 0; n < 10; n++) add('Frame', `f${n}`)
  assert.equal(add('Frame', 'f10'), 'done')
  assert.deepEqual(thrown, ['f0'])
  assert.equal(left('Frame').length, 10)
  assert.equal(goneFrameObjects(), before)
})

test('the object that is being made stays, also when its frame is gone', () => {
  const { page, add, left, thrown } = played()
  keepFrameObjects(page)
  for (let n = 0; n < 10; n++) add('Frame', `f${n}`, n === 5)
  add('Frame', 'new', true)
  assert.deepEqual(thrown, ['f5'])
  assert.equal(left('Frame').at(-1), 'new')
})

test('a frame that is gone stays while a call on it is under way and goes the next time', () => {
  const { page, add, call, left, thrown } = played()
  keepFrameObjects(page)
  for (let n = 0; n < 10; n++) add('Frame', `f${n}`, n >= 3 && n <= 5)
  const end = call('f4')
  add('Frame', 'f10')
  assert.deepEqual(thrown, ['f3', 'f5'])
  assert.ok(left('Frame').includes('f4'))
  end()
  add('Frame', 'f11')
  assert.deepEqual(thrown, ['f3', 'f5'])
  add('Frame', 'f12')
  assert.deepEqual(thrown, ['f3', 'f5', 'f4'])
})

test('a frame that is gone stays while a call on an object below it is under way', () => {
  for (const id of ['handle', 'handle below']) {
    const { page, add, addBelow, call, thrown } = played()
    keepFrameObjects(page)
    for (let n = 0; n < 10; n++) add('Frame', `f${n}`, n >= 3 && n <= 5)
    addBelow('f4', 'handle')
    addBelow('handle', 'handle below')
    call(id)
    add('Frame', 'f10')
    assert.deepEqual(thrown, ['f3', 'f5'], id)
  }
})

test('a fault while the frames are looked at is not thrown into the library', async (t) => {
  // The warning comes once in the life of the module, so this test takes a module of its own.
  const fresh = '../../src/browser/frame-objects.ts?fault'
  const { keepFrameObjects: keep } = (await import(fresh)) as { keepFrameObjects: typeof keepFrameObjects }
  const log = captureLog(t)
  const { page, add, connection, thrown } = played()
  assert.equal(keep(page), true)
  for (let n = 0; n < 10; n++) add('Frame', `f${n}`)
  const frame = connection._dispatcherByGuid.get('f5')?._object
  assert.ok(frame)
  frame._isDetached = () => { throw new Error('gone') }
  assert.equal(add('Frame', 'f10'), 'done')
  assert.equal(add('Frame', 'f11'), 'done')
  assert.deepEqual(thrown, ['f0', 'f1'])
  assert.equal(log().match(WARNING)?.length, 1)
  assert.equal(log().split('\n').length, 2)
})

test('objects of every other kind are left to the library', () => {
  const { page, add, thrown, asked } = played()
  keepFrameObjects(page)
  for (let n = 0; n < 10; n++) add('ElementHandle', `e${n}`, n > 0)
  asked.length = 0
  assert.equal(add('ElementHandle', 'e10'), 'done')
  assert.deepEqual(thrown, ['e0'])
  assert.deepEqual(asked, [['ElementHandle', 11]])
})

test('a second call changes nothing more', () => {
  const { page, prototype } = played()
  const method = (): unknown => Object.getOwnPropertyDescriptor(prototype, 'maybeDisposeStaleDispatchers')?.value
  const original = method()
  assert.equal(keepFrameObjects(page), true)
  const first = method()
  assert.notEqual(first, original)
  assert.equal(keepFrameObjects(page), true)
  assert.equal(method(), first)
})

test('a library of another shape is left as it is with one warning', (t) => {
  const log = captureLog(t)
  const shapes: Record<string, (one: ReturnType<typeof played>) => void> = {
    'no way to the objects': ({ client }) => void Reflect.deleteProperty(client, 'toImpl'),
    'a way that fails': ({ client }) => void (client.toImpl = () => { throw new Error('gone') }),
    'no connection': ({ client }) => void (client.toImpl = () => undefined),
    'no objects by id': ({ connection }) => void Object.assign(connection, { _dispatcherByGuid: {} }),
    'no objects by kind': ({ connection }) => void Object.assign(connection, { _dispatchersByBucket: {} }),
    'no calls that are under way': ({ connection }) => void Reflect.deleteProperty(connection, '_activeProgressControllers'),
    'no way to find an object': ({ prototype }) => void Object.assign(prototype, { existingDispatcher: undefined }),
    'no object of the main frame': ({ prototype }) => void (prototype.existingDispatcher = () => undefined),
    'a frame that does not say that it is gone': ({ framePrototype }) => void Object.assign(framePrototype, { _isDetached: undefined }),
    'an object that can not be thrown away': ({ dispatcherPrototype }) => void Object.assign(dispatcherPrototype, { _dispose: undefined }),
    'no method for the limit': ({ prototype }) => void Object.assign(prototype, { maybeDisposeStaleDispatchers: undefined }),
    'a method for the limit that needs more': ({ prototype }) => void (prototype.maybeDisposeStaleDispatchers = function () { return String(this.existingDispatcher.length) }),
  }
  for (const [shape, change] of Object.entries(shapes)) {
    const one = played()
    change(one)
    const before = Object.getOwnPropertyDescriptors(one.prototype)
    assert.equal(keepFrameObjects(one.page), false, shape)
    assert.deepEqual(Object.getOwnPropertyDescriptors(one.prototype), before, shape)
  }
  assert.equal(log().match(WARNING)?.length, 1)
  assert.equal(log().split('\n').length, 2)
})
