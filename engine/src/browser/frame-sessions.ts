// The browser library keeps one session for each frame that has a process of its own, in a map by the id of
// the frame. In Patchright 1.66.1 it loses track of a frame in three orders of events. This file repairs them
// from outside.
//
// A frame that moves on quickly can get a new session before its old one ends. The end of the old one takes
// the entry of the new one out of the map. Here a session removes only its own entry.
//
// A frame can also come back to the process of its parent before the session of its other process has read its
// frame tree. Until then that session does not know its frame. The library does not find it, takes the frame
// for a new one and throws, because it knows the frame already. A tree that is read later gives the frame to
// the old session again. Here the frame goes back to its parent and the old session leaves it alone.
//
// The page can also remove a frame that has just come back while its old session is still ending. That is what the
// hidden frame of a silent sign-in does. The library takes the old session for the one that has the frame, ignores
// the removal and lists the frame for ever. Every call then waits for a frame that never answers. Here the frame
// is removed.
//
// Playwright 1.67 has the fix for the first order only. The file goes when Patchright has a fix for all of them.
// Only this file, `frame-objects.ts`, `late-objects.ts`, `quiet-start.ts`, `identity.ts` and `replaced-documents.ts`
// touch private names of the library.
import type { Page } from 'patchright'
import { log } from '../log.ts'

/** The private fields of the library's `FrameSession` that are used here. */
interface FrameSession {
  _targetId: string
  /** Whether the frame has gone back to the process of its parent. */
  _swappedIn: boolean
  _crPage: { _sessions: Map<string, FrameSession>; localRootSession(frameId: string): unknown }
  _page: { frameManager: { frame(frameId: string): object | null; removeChildFramesRecursively(frame: object): void; frameDetached(frameId: string): void } }
}

interface FrameSessionPrototype {
  dispose: (this: FrameSession, ...args: unknown[]) => unknown
  _onFrameAttached: (this: FrameSession, frameId: string, parentFrameId: string | null | undefined) => unknown
  _onFrameDetached: (this: FrameSession, frameId: string, reason: string) => unknown
  _handleLocalRootFrameTree: (this: FrameSession, ...args: unknown[]) => unknown
}

const changed = new WeakSet<FrameSessionPrototype>()
let hasWarned = false
const repairs = { kept: 0, returned: 0, late: 0, removed: 0 }

/**
 * How often each repair was needed since the process began: a newer session `kept` its entry, a frame `returned`
 * before its other session knew it, such a session read its tree `late`, a frame was `removed` before the session
 * that it had come back from was gone. For tests.
 */
export function frameSessionRepairs(): { kept: number; returned: number; late: number; removed: number } {
  return { ...repairs }
}

/**
 * Changes the library once for all pages of the process. Returns whether it is changed. Never throws: with a
 * library of another shape it changes nothing and warns once.
 */
export function keepFrameSessions(page: Page): boolean {
  const prototype = findPrototype(page)
  if (!prototype) {
    if (!hasWarned) log.warn('the browser library is not as expected, a fault in its frames is not repaired')
    hasWarned = true
    return false
  }
  if (changed.has(prototype)) return true
  const { dispose, _onFrameAttached: onFrameAttached, _onFrameDetached: onFrameDetached, _handleLocalRootFrameTree: handleLocalRootFrameTree } = prototype
  prototype.dispose = function (...args) {
    const sessions = this._crPage._sessions
    const current = sessions.get(this._targetId)
    const result = dispose.apply(this, args)
    if (current !== undefined && current !== this) {
      sessions.set(this._targetId, current)
      repairs.kept++
    }
    return result
  }
  prototype._onFrameAttached = function (frameId, parentFrameId) {
    const { frameManager } = this._page
    const known = parentFrameId && frameManager.frame(parentFrameId) ? frameManager.frame(frameId) : null
    if (!known || this._crPage.localRootSession(frameId)) return onFrameAttached.call(this, frameId, parentFrameId)
    // What the library does itself when the other session knows its frame.
    const other = this._crPage._sessions.get(frameId)
    if (other && other !== this) other._swappedIn = true
    frameManager.removeChildFramesRecursively(known)
    repairs.returned++
  }
  prototype._onFrameDetached = function (frameId, reason) {
    const other = this._crPage._sessions.get(frameId)
    // With `swap` the frame goes on in another process and is not removed.
    if (reason === 'swap' || !other || other === this || !other._swappedIn) return onFrameDetached.call(this, frameId, reason)
    this._page.frameManager.frameDetached(frameId)
    repairs.removed++
  }
  prototype._handleLocalRootFrameTree = function (...args) {
    if (!this._swappedIn) return handleLocalRootFrameTree.apply(this, args)
    // The frame belongs to its parent again. With its tree this session would take it over.
    repairs.late++
  }
  changed.add(prototype)
  return true
}

/** Null when anything on the way is not as expected. */
function findPrototype(page: Page): FrameSessionPrototype | null {
  try {
    const connection = field(page, '_connection') as { toImpl?: unknown } | undefined
    if (typeof connection?.toImpl !== 'function') return null
    const delegate = field((connection as { toImpl(page: Page): unknown }).toImpl(page), 'delegate')
    const session = field(delegate, '_mainFrameSession')
    // What the new methods read.
    if (!(field(delegate, '_sessions') instanceof Map) || !hasMethods(delegate, 'localRootSession')) return null
    if (field(session, '_crPage') !== delegate || typeof field(session, '_targetId') !== 'string') return null
    if (typeof field(session, '_swappedIn') !== 'boolean') return null
    if (!hasMethods(field(field(session, '_page'), 'frameManager'), 'frame', 'removeChildFramesRecursively', 'frameDetached')) return null
    const prototype: unknown = Object.getPrototypeOf(session)
    const isExpected = hasMethods(prototype, 'dispose', '_onFrameAttached', '_onFrameDetached', '_handleLocalRootFrameTree')
    return isExpected ? (prototype as FrameSessionPrototype) : null
  } catch {
    return null
  }
}

export function hasMethods(value: unknown, ...names: string[]): boolean {
  return names.every((name) => typeof field(value, name) === 'function')
}

export function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined
}
