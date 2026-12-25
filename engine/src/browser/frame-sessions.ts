// The browser library keeps one session for each frame that has a process of its own, in a map by the id of
// the frame. A frame that moves on quickly can get a new session before its old one ends. In Patchright 1.66.1
// the end of the old one takes the entry of the new one out of the map, and the library loses track of the
// frame. Playwright 1.67 has the fix: a session removes only its own entry. This file does the same from
// outside and goes when Patchright has the fix. Only this file and `identity.ts` touch private names of the library.
import type { Page } from 'patchright'
import { log } from '../log.ts'

/** The private fields of the library's `FrameSession` that are used here. */
interface FrameSession {
  _targetId: string
  _crPage: { _sessions: Map<string, unknown> }
}

interface FrameSessionPrototype {
  dispose: (this: FrameSession, ...args: unknown[]) => unknown
}

const changed = new WeakSet<FrameSessionPrototype>()
let hasWarned = false
let kept = 0

/** How often a newer session has kept its entry since the process began. For tests. */
export function keptFrameSessions(): number {
  return kept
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
  const dispose = prototype.dispose
  prototype.dispose = function (...args) {
    const sessions = this._crPage._sessions
    const current = sessions.get(this._targetId)
    const result = dispose.apply(this, args)
    if (current !== undefined && current !== this) {
      sessions.set(this._targetId, current)
      kept++
    }
    return result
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
    if (!(field(delegate, '_sessions') instanceof Map)) return null
    // What the new `dispose` reads.
    if (field(session, '_crPage') !== delegate || typeof field(session, '_targetId') !== 'string') return null
    const prototype: unknown = Object.getPrototypeOf(session)
    return typeof field(prototype, 'dispose') === 'function' ? (prototype as FrameSessionPrototype) : null
  } catch {
    return null
  }
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined
}
