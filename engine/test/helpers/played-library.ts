import { EventEmitter } from 'node:events'
import type { Page } from 'patchright'

/** The fields of a frame of the library that hold its JavaScript worlds. */
export const WORLDS = ['_iframeWorld', '_mainWorld', '_isolatedWorld', '_iframeWorldContextPromise', '_mainWorldContextPromise', '_isolatedWorldContextPromise']

/** A frame as the library has it after its first document, with something in each of its worlds. */
export function playedFrame(id: string, documentId: string | undefined) {
  const state: { pending: object | undefined } = { pending: undefined }
  const worlds = Object.fromEntries(WORLDS.map((name) => [name, 'old'])) as Record<string, unknown>
  return Object.assign(worlds, { _id: id, _url: `https://example.com/${id}`, _name: `name of ${id}`, _currentDocument: { documentId }, pendingDocument: () => state.pending, state })
}

export type PlayedFrame = ReturnType<typeof playedFrame>

/**
 * The private objects of the browser library behind a page, as far as `replaced-documents.ts` uses them. Each has a
 * class of its own. `navigated` is what the client part of the library does when the library was told of a document.
 */
export function playedLibrary(client: object = {}, navigated: () => void = () => {}) {
  /** What happened, in its order. */
  const log: string[] = []
  const state = { isStale: false, fails: false }
  const frames = new Map<string, PlayedFrame>([['main', playedFrame('main', 'd1')], ['inner', playedFrame('inner', 'd2')]])
  const [main, inner] = [...frames.values()] as [PlayedFrame, PlayedFrame]
  const frameManager = {
    frame: (id: string): PlayedFrame | null => frames.get(id) ?? null,
    mainFrame: (): PlayedFrame => main,
    frameCommittedNewDocumentNavigation: (...args: unknown[]): void => {
      if (state.fails) throw new Error('not today')
      log.push(`told ${args.join(' ')}`)
      // The library hands its event to its client part in this way.
      setImmediate(() => {
        log.push('framenavigated')
        navigated()
      })
    },
  }
  const own: Record<string, unknown> = { frameManager }
  class PlayedSession {
    readonly _client = new EventEmitter()
    readonly _page = own
    _addRendererListeners(...args: unknown[]): string {
      this._client.on('Page.documentOpened', () => log.push('opened'))
      return `added ${args.join()}`
    }
    _onLifecycleEvent({ name }: { name: string }): string {
      log.push(`handled ${name}`)
      return 'handled'
    }
    _eventBelongsToStaleFrame(): boolean {
      return state.isStale
    }
  }
  const session = new PlayedSession()
  const sessions = new Map([['main', session]])
  own.delegate = { _mainFrameSession: session, _sessions: sessions }
  const page = Object.assign(client, { _connection: { toImpl: (one: unknown) => (one === client ? own : undefined) } })
  const event = (name: string, frame: PlayedFrame = main, loaderId = frame._currentDocument.documentId, on = session): string =>
    (on._onLifecycleEvent as (event: object) => string)({ frameId: frame._id, loaderId, name })
  return { page: page as unknown as Page, own, log, state, main, inner, frameManager, session, sessions, event, prototype: PlayedSession.prototype, Session: PlayedSession }
}
