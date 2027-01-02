// A frame that goes to a `javascript:` address which returns a text gets a new document. The browser reports it
// with the lifecycle event `init` and the loader id that the frame had before, and sends no `Page.frameNavigated`.
// Patchright 1.66.1 forgets what it knows of the old document only at `Page.frameNavigated`, so every question to
// the frame goes to a JavaScript world that is gone. This file tells the library of the new document and the engine
// too. The library then does what it does after every navigation.
//
// `document.open()` sends the same `init` and keeps the window and its worlds. `Page.documentOpened` comes right
// before it on the same session, so this file listens for that event.
//
// The library hears of the new document before its `DOMContentLoaded` and its `load`. After these it would wait for
// them for ever and would remove the frames that the new document has made.
//
// While the frame is on its way to another page, the library would take the new document for the end of that way.
// Then it only forgets the worlds. The page that the frame is on its way to usually follows and brings the rest.
//
// Known limit: such a way can also end without a page. Then the new document can be read, but the library has not
// cleared its load states, so a wait for the content returns at once, and the refs keep their number.
//
// The library hands each of its events to its client part with one `setImmediate`. The engine gets its news in the
// same way, scheduled after the library was told. So it comes right behind the library's own event for the same
// document and behind every event of the document before. Without that the `domcontentloaded` of the old document
// would count as the one of the new document and the guard would leave too early. The test "the news of a replaced
// document comes between the events of the library for that document" holds this.
//
// This file touches private names of the library, as `frame-sessions.ts` does. It goes when Patchright has a fix.
import type { Page } from 'patchright'
import { errorFields } from '../errors.ts'
import { log } from '../log.ts'
import { field, hasMethods } from './frame-sessions.ts'

/** What the engine hears of a new document that came without a navigation. */
export interface ReplacedDocument {
  /** Whether it is the document of the page itself and not of a frame inside of it. */
  isMain: boolean
}

export interface ReplacedListener {
  /** The document has come. */
  came?: (replaced: ReplacedDocument) => void
  /** Its content is there. Only for a document that the library was not told of: it sends no event for that content. */
  parsed?: (replaced: ReplacedDocument) => void
}

const WORLDS = ['_iframeWorld', '_mainWorld', '_isolatedWorld', '_iframeWorldContextPromise', '_mainWorldContextPromise', '_isolatedWorldContextPromise'] as const

/** The private fields of the library's `Frame` that are used here. */
interface LibraryFrame extends Record<(typeof WORLDS)[number], unknown> {
  _id: string
  _url: string
  _name: string
  _currentDocument: { documentId?: string }
  pendingDocument(): object | undefined
}

interface LibraryPage {
  frameManager: {
    frame(frameId: string): LibraryFrame | null
    mainFrame(): LibraryFrame
    frameCommittedNewDocumentNavigation(frameId: string, url: string, name: string, documentId: string, initial: boolean): void
  }
}

/** The private fields of the library's `FrameSession` that are used here. */
interface FrameSession {
  _client: { on(event: 'Page.documentOpened', listener: (event?: { frame?: { id?: unknown } }) => void): unknown }
  _page: LibraryPage
  _eventBelongsToStaleFrame(frameId: string): boolean
}

interface LifecycleEvent {
  frameId: string
  loaderId: string
  name: string
}

interface FrameSessionPrototype {
  _addRendererListeners: (this: FrameSession, ...args: unknown[]) => unknown
  _onLifecycleEvent: (this: FrameSession, event: LifecycleEvent) => unknown
}

interface News extends ReplacedDocument {
  kind: keyof ReplacedListener
}

const changed = new WeakSet<FrameSessionPrototype>()
/** The frames of each session that were opened for writing and had no lifecycle event since. */
const opened = new WeakMap<FrameSession, Set<string>>()
/** The id of the document of each frame that the library was not told of and whose content is not there yet. */
const untold = new WeakMap<LibraryFrame, string>()
/** By the library's own object of the page. */
const listeners = new WeakMap<object, Set<ReplacedListener>>()
/** How many navigations of the engine are under way, by the same object. */
const navigating = new WeakMap<object, number>()
let hasWarned = false
const repairs = { told: 0, forgotten: 0 }

/**
 * How often a new document without a navigation came since the process began: the library was `told` of it, or had
 * only its worlds `forgotten` because the frame was on its way to another page. For tests.
 */
export function replacedDocuments(): { told: number; forgotten: number } {
  return { ...repairs }
}

/**
 * Tells the listener of every new document of the page that comes without a navigation, in the order of the
 * library's own events. Returns what ends that. Never throws: with a library of another shape the listener is never
 * called.
 */
export function onReplacedDocument(page: Page, listener: ReplacedListener): () => void {
  const own = libraryPage(page)
  if (!own) return () => {}
  const all = listeners.get(own) ?? new Set()
  listeners.set(own, all)
  all.add(listener)
  return () => void all.delete(listener)
}

/**
 * Runs a navigation that the engine starts. The library knows of it only when its request goes out. A document that
 * replaces the page before that must not be taken for the end of it.
 *
 * It counts for as long as the work of the caller runs, and the library is not told of a document that replaces the
 * page in that time. So the work has to end when the caller stops waiting for the load, also when the load goes on.
 */
export async function whileNavigating<T>(page: Page, work: () => Promise<T>): Promise<T> {
  const own = libraryPage(page)
  if (!own) return work()
  const count = (by: number): void => void navigating.set(own, (navigating.get(own) ?? 0) + by)
  count(1)
  try {
    return await work()
  } finally {
    count(-1)
  }
}

/**
 * Changes the library once for all pages of the process and listens on the sessions that this page has already.
 * Returns whether the library is changed. Never throws: with a library of another shape it changes nothing and
 * warns once.
 */
export function noticeReplacedDocuments(page: Page): boolean {
  const found = find(page)
  if (!found) {
    warnOnce()
    return false
  }
  const { prototype, sessions } = found
  for (const session of sessions) watchOpened(session)
  if (changed.has(prototype)) return true
  const { _addRendererListeners: addRendererListeners, _onLifecycleEvent: onLifecycleEvent } = prototype
  prototype._addRendererListeners = function (...args) {
    watchOpened(this)
    return addRendererListeners.apply(this, args)
  }
  prototype._onLifecycleEvent = function (event) {
    try {
      const news = repair(this, event)
      // Behind what the library has just sent to its client part.
      if (news) setImmediate(tell, this._page, news)
    } catch {
      warnOnce()
    }
    return onLifecycleEvent.call(this, event)
  }
  changed.add(prototype)
  return true
}

/** Repairs what the event asks for. Returns what the engine is to hear of it. */
function repair(session: FrameSession, { frameId, loaderId, name }: LifecycleEvent): News | null {
  const frames = opened.get(session)
  if (!frames) {
    // Nobody knows whether the frame was opened for writing. From the next event on it is known.
    watchOpened(session)
    return null
  }
  const wasOpened = frames.delete(frameId)
  if ((name !== 'init' && name !== 'DOMContentLoaded') || session._eventBelongsToStaleFrame(frameId)) return null
  const { frameManager } = session._page
  const frame = frameManager.frame(frameId)
  if (!frame) return null
  const isMain = frame === frameManager.mainFrame()
  if (name === 'DOMContentLoaded') {
    if (untold.get(frame) !== loaderId) return null
    untold.delete(frame)
    return { kind: 'parsed', isMain }
  }
  // A document that came by a navigation has a new id here. An empty frame that was just added has none yet.
  const { documentId } = frame._currentDocument
  if (wasOpened || documentId === undefined || documentId !== loaderId) return null
  const isLeaving = frame.pendingDocument() !== undefined || (isMain && (navigating.get(session._page) ?? 0) > 0)
  if (!isLeaving && wasTold(session._page, frame, documentId)) {
    repairs.told++
    untold.delete(frame)
  } else {
    repairs.forgotten++
    for (const world of WORLDS) frame[world] = undefined
    untold.set(frame, documentId)
  }
  return { kind: 'came', isMain }
}

function wasTold({ frameManager }: LibraryPage, frame: LibraryFrame, documentId: string): boolean {
  try {
    frameManager.frameCommittedNewDocumentNavigation(frame._id, frame._url, frame._name, documentId, false)
    return true
  } catch {
    warnOnce()
    return false
  }
}

function tell(page: LibraryPage, { kind, isMain }: News): void {
  const all = listeners.get(page)
  if (!all) return
  for (const listener of [...all]) {
    // One that was ended by another one of them.
    if (!all.has(listener)) continue
    try {
      listener[kind]?.({ isMain })
    } catch (error) {
      log.warn('the engine could not take the news of a document that came without a navigation', errorFields(error))
    }
  }
}

function warnOnce(): void {
  if (!hasWarned) log.warn('the browser library is not as expected, so a page that replaces itself without a navigation can fail to be read')
  hasWarned = true
}

/** Never throws: a session that can't be listened on stays without a list, and then nothing is repaired on it. */
function watchOpened(session: FrameSession): void {
  if (opened.has(session)) return
  const frames = new Set<string>()
  try {
    session._client.on('Page.documentOpened', (event) => {
      const id: unknown = event?.frame?.id
      if (typeof id === 'string') frames.add(id)
    })
    opened.set(session, frames)
  } catch {
    warnOnce()
  }
}

/** Null when anything on the way is not as expected. */
function find(page: Page): { prototype: FrameSessionPrototype; sessions: FrameSession[] } | null {
  try {
    const own = libraryPage(page)
    const delegate = field(own, 'delegate')
    const session = field(delegate, '_mainFrameSession')
    const sessions = field(delegate, '_sessions')
    if (!(sessions instanceof Map) || field(session, '_page') !== own) return null
    if (!hasMethods(field(session, '_client'), 'on')) return null
    const manager = field(own, 'frameManager')
    if (!hasMethods(manager, 'frame', 'mainFrame', 'frameCommittedNewDocumentNavigation')) return null
    const frame: unknown = (manager as LibraryPage['frameManager']).mainFrame()
    if (!hasMethods(frame, 'pendingDocument') || typeof field(field(frame, '_currentDocument'), 'documentId') !== 'string') return null
    if (!['_id', '_url', '_name'].every((name) => typeof field(frame, name) === 'string')) return null
    // The library sets them at the first document of a frame, mostly to undefined. So their names count and not what they hold.
    if (!WORLDS.every((name) => name in (frame as object))) return null
    const prototype: unknown = Object.getPrototypeOf(session)
    if (!hasMethods(prototype, '_addRendererListeners', '_onLifecycleEvent', '_eventBelongsToStaleFrame')) return null
    return { prototype: prototype as FrameSessionPrototype, sessions: [...new Set([session, ...sessions.values()])] as FrameSession[] }
  } catch {
    return null
  }
}

function libraryPage(page: Page): object | null {
  try {
    const connection = field(page, '_connection')
    if (!hasMethods(connection, 'toImpl')) return null
    const own = (connection as { toImpl(page: Page): unknown }).toImpl(page)
    return typeof own === 'object' ? own : null
  } catch {
    return null
  }
}
