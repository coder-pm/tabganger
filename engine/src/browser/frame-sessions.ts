// The browser library keeps one session for each frame that has a process of its own, in a map by the id of
// the frame. In Patchright 1.66.1 it loses track of a frame in two orders of events. This file repairs both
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
// Playwright 1.67 has the fix for the first order only. The file goes when Patchright has a fix for both. Only
// this file and `identity.ts` touch private names of the library.
import type { Page } from 'patchright'
import { log } from '../log.ts'

/** The private fields of the library's `FrameSession` that are used here. */
interface FrameSession {
  _targetId: string
  /** Whether the frame has gone back to the process of its parent. */
  _swappedIn: boolean
  _crPage: { _sessions: Map<string, FrameSession>; localRootSession(frameId: string): unknown }
  _page: { frameManager: { frame(frameId: string): object | null; removeChildFramesRecursively(frame: object): void } }
}

interface FrameSessionPrototype {
  dispose: (this: FrameSession, ...args: unknown[]) => unknown
  _onFrameAttached: (this: FrameSession, frameId: string, parentFrameId: string | null | undefined) => unknown
  _handleLocalRootFrameTree: (this: FrameSession, ...args: unknown[]) => unknown
}

const changed = new WeakSet<FrameSessionPrototype>()
let hasWarned = false
const repairs = { kept: 0, returned: 0, late: 0 }

/**
 * How often each repair was needed since the process began: a newer session `kept` its entry, a frame `returned`
 * before its other session knew it, such a session read its tree `late`. For tests.
 */
export function frameSessionRepairs(): { kept: number; returned: number; late: number } {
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
  const { dispose, _onFrameAttached: onFrameAttached, _handleLocalRootFrameTree: handleLocalRootFrameTree } = prototype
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
    if (!hasMethods(field(field(session, '_page'), 'frameManager'), 'frame', 'removeChildFramesRecursively')) return null
    const prototype: unknown = Object.getPrototypeOf(session)
    const isExpected = hasMethods(prototype, 'dispose', '_onFrameAttached', '_handleLocalRootFrameTree')
    return isExpected ? (prototype as FrameSessionPrototype) : null
  } catch {
    return null
  }
}

function hasMethods(value: unknown, ...names: string[]): boolean {
  return names.every((name) => typeof field(value, name) === 'function')
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined
}
