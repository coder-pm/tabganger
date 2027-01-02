// The browser library keeps one object for each frame for its client side and allows 10,000 of them for all
// browsers of the process together. The object of a frame that a page has removed counts until the page closes.
// Over the limit Patchright 1.66.1 throws the oldest tenth away, whether those frames live or not. One page that
// adds and removes frames all the time takes the frames of the other tabs that way. They can't be read any more
// and every action in their tabs is refused. Here the objects of the frames that are gone are thrown away first.
//
// A call can still be under way on a frame that is gone. Its answer can bring a new object that belongs to the
// object of the frame. So the object of such a frame stays until a later time.
//
// Private names of the library are touched only here, in `frame-sessions.ts`, in `late-objects.ts`, in
// `quiet-start.ts`, in `identity.ts` and in `replaced-documents.ts`. The file goes when Patchright does the same itself.
import type { Page } from 'patchright'
import { log } from '../log.ts'
import { field, hasMethods } from './frame-sessions.ts'

/** What the library calls the frames that are not the main one of a page. From its `FrameDispatcher`. */
const FRAMES = 'Frame'

/** The private fields of an object that the library keeps for its client side. */
interface Dispatcher {
  _object: { _isDetached(): boolean }
  /** The object above it. */
  _parent?: Dispatcher
  _dispose(reason: 'gc'): void
}

/** The private fields of the library's `DispatcherConnection` that are used here. */
interface DispatcherConnection {
  _dispatcherByGuid: Pick<Map<string, Dispatcher>, 'get'>
  /** The ids of the objects of each kind, oldest first. */
  _dispatchersByBucket: { get(bucket: string): Set<string> | undefined; set(bucket: string, ids: Set<string>): unknown }
  /** The calls that are under way. Each has the id of its object. */
  _activeProgressControllers: Pick<Map<unknown, { controller?: { metadata: { objectId?: string } } }>, 'values'>
}

type Dispose = (this: DispatcherConnection, bucket: string) => unknown

interface ConnectionPrototype {
  maybeDisposeStaleDispatchers: Dispose
}

const changed = new WeakSet<ConnectionPrototype>()
let hasWarned = false
let thrownAway = 0

/** How many objects of frames that are gone were thrown away in place of older ones. For tests. */
export function goneFrameObjects(): number {
  return thrownAway
}

/**
 * Changes the library once for the whole process. Returns whether it is changed. Never throws: with a library of
 * another shape it changes nothing and warns once.
 */
export function keepFrameObjects(page: Page): boolean {
  const prototype = findPrototype(page)
  if (!prototype) {
    warnOnce()
    return false
  }
  if (changed.has(prototype)) return true
  const dispose = prototype.maybeDisposeStaleDispatchers
  prototype.maybeDisposeStaleDispatchers = function (bucket) {
    try {
      const ids = bucket === FRAMES ? this._dispatchersByBucket.get(bucket) : undefined
      if (ids && isOverLimit(dispose, ids)) {
        const busy = busyObjects(this)
        // The library calls this while it makes the newest object, which it still needs after that.
        for (const id of [...ids].slice(0, -1)) {
          const dispatcher = this._dispatcherByGuid.get(id)
          if (!dispatcher?._object._isDetached() || busy.has(dispatcher)) continue
          dispatcher._dispose('gc')
          thrownAway++
        }
      }
    } catch {
      // The library calls this for every new object and does not expect it to throw.
      warnOnce()
    }
    return dispose.call(this, bucket)
  }
  changed.add(prototype)
  return true
}

function warnOnce(): void {
  if (!hasWarned) log.warn('the browser library is not as expected, a page with very many frames can take those of other tabs')
  hasWarned = true
}

/**
 * The objects with a call under way and every object above them. A call on a handle can make new handles that belong
 * to the frame of that handle.
 */
function busyObjects(connection: DispatcherConnection): Set<Dispatcher> {
  const busy = new Set<Dispatcher>()
  for (const { controller } of connection._activeProgressControllers.values()) {
    const id = controller?.metadata.objectId
    let one = id === undefined ? undefined : connection._dispatcherByGuid.get(id)
    for (; one; one = one._parent) busy.add(one)
  }
  return busy
}

/**
 * The library does not give its limit away. So its own method gets a stand-in without any object, where it can only
 * show whether it would throw something away.
 */
function isOverLimit(dispose: Dispose, ids: Set<string>): boolean {
  let isOver = false
  dispose.call({ _dispatcherByGuid: new Map(), _dispatchersByBucket: { get: () => ids, set: () => (isOver = true) }, _activeProgressControllers: new Map() }, FRAMES)
  return isOver
}

/** Null when anything on the way is not as expected. */
function findPrototype(page: Page): ConnectionPrototype | null {
  try {
    const client = field(page, '_connection')
    if (!hasMethods(client, 'toImpl')) return null
    const { toImpl } = client as { toImpl: (one: unknown) => unknown }
    const connection = toImpl(client)
    if (!(field(connection, '_dispatcherByGuid') instanceof Map) || !(field(connection, '_dispatchersByBucket') instanceof Map)) return null
    if (!(field(connection, '_activeProgressControllers') instanceof Map)) return null
    // The main frame stands for all frames and its object for all objects.
    const frame = (toImpl(page) as { mainFrame(): unknown }).mainFrame()
    if (!hasMethods(frame, '_isDetached')) return null
    const dispatcher = (connection as { existingDispatcher(one: unknown): unknown }).existingDispatcher(frame)
    if (!hasMethods(dispatcher, '_dispose') || field(dispatcher, '_object') !== frame) return null
    const prototype: unknown = Object.getPrototypeOf(connection)
    if (!hasMethods(prototype, 'maybeDisposeStaleDispatchers')) return null
    // Throws when the library's method needs more than the stand-in has.
    isOverLimit((prototype as ConnectionPrototype).maybeDisposeStaleDispatchers, new Set())
    return prototype as ConnectionPrototype
  } catch {
    return null
  }
}
