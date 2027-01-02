import type { CDPSession, Frame, Page } from 'patchright'
import { onReplacedDocument } from './browser/replaced-documents.ts'
import { addressFacts } from './challenge.ts'
import { LOOK_MS } from './frame-waits.ts'
import { PAGE_TOOLS, TOOLS_KEY } from './page-tools.ts'
import { within } from './time.ts'

/** The name of the world in which the library evaluates. What the script sets there is what `callPage` finds. */
export const WORLD = 'utility'
/** How often a session that ends before it has the script is opened again. */
export const TRIES = 3

interface Options {
  page: Page
  /** How long the guard holds forms in a document that nobody reaches. */
  leaseMs: number
  /** Whether the tab is on its way to another page. The browser answers for the page only after that. */
  isLeaving: () => boolean
  /** Called when the browser refuses the script or takes too long to answer for the page itself. */
  warn: () => void
  /** Called when the tab has a new document. A new address in the same document is none. */
  came: () => void
}

/** A session that has the script or is about to get it. */
interface Place {
  /** The frame that the session was opened for. The main one stands for the page. */
  frame: Frame
  session: CDPSession
  /** The name that the browser gave the script that counts. Null until it has answered. */
  script: string | null
}

/** The part of a script for new documents that ends it in a frame of a service. */
export const LEAVES_SERVICES = `const factsOf = ${String(addressFacts)};
  const isOfService = () => {
    for (let one = window; one !== one.top; one = one.parent) {
      let address;
      try { address = one.location.href } catch { return false }
      if (factsOf(address).service !== null) return true;
      if (!/^about:(blank|srcdoc)/.test(address)) return false;
    }
    return false;
  };
  if (isOfService()) return;`

/**
 * What puts the guard of this call into a new document. The time is taken from the clock of the page when the
 * document begins, so that nobody has to register the script again while a call goes on.
 *
 * A frame of a service gets nothing. A blank one inside of it has no address that says whose it is, so its origin
 * decides: a frame that the service made can read the service around it. One that the page sent there can not.
 *
 * With `forPageOnly` no frame inside of a page gets anything.
 */
export function earlyScript(call: number, leaseMs: number, forPageOnly = false): string {
  return `(() => {
  if (${forPageOnly} && window !== window.top) return;
  ${LEAVES_SERVICES}
  ${PAGE_TOOLS};
  globalThis[Symbol.for('${TOOLS_KEY}')].arm(${call}, Date.now() + ${leaseMs});
})()`
}

/**
 * Has the browser put the guard into every new document of one page before the first script of that document.
 * It lives as long as the call has the page, also when one guard takes over from another. Its sessions are its
 * own: `Guard` ends the ones for its search at any error and the browser would forget the script with them.
 *
 * The first document of a frame that gets a process of its own during the call is not covered. `Guard` puts
 * the guard in there.
 */
export class EarlyGuard {
  readonly #page: Page
  readonly #leaseMs: number
  readonly #isLeaving: () => boolean
  readonly #warn: () => void
  readonly #came: () => void
  readonly #endReplaced: () => void
  readonly #places = new Set<Place>()
  /** The registrations that are under way and worth waiting for, each with its frame. None of them rejects. */
  readonly #pending = new Map<Promise<void>, Frame>()
  readonly #stopped = Promise.withResolvers<void>()
  /** The number of the guard that new documents get. */
  #call: number | null = null
  /** Only the page itself gets the guard. The user has the tab. */
  #isNarrow = false
  #over = false

  constructor({ page, leaseMs, isLeaving, warn, came }: Options) {
    this.#page = page
    this.#leaseMs = leaseMs
    this.#isLeaving = isLeaving
    this.#warn = warn
    this.#came = came
    page.on('framenavigated', this.#arrived)
    this.#endReplaced = onReplacedDocument(page, {
      came: ({ isMain }) => {
        // As at a navigation, only when the page has a session.
        if (isMain && !this.#over && this.#placesOf(page.mainFrame()).length > 0) this.#came()
      },
    })
  }

  /** The number of the last guard of the page. Null before the first one. */
  get call(): number | null {
    return this.#call
  }

  get isOver(): boolean {
    return this.#over
  }

  /** New documents get the guard of this call from now on. */
  use(call: number): void {
    const isMissing = this.#call === null || this.#isNarrow
    this.#call = call
    if (this.#over) return
    this.#isNarrow = false
    this.#registerAgain()
    if (!isMissing) return
    const opening = new Set(this.#pending.values())
    for (const frame of this.#page.frames()) if (!opening.has(frame) && this.#placesOf(frame).length === 0) this.#track(frame, this.#open(frame))
  }

  /** From now on only a new page gets the guard and no new document in a frame. For the time in which the user has the tab. */
  narrow(): void {
    if (this.#call === null || this.#over) return
    this.#isNarrow = true
    // Each new page would leave the sessions of its frames open. `use` opens those that are missing.
    for (const place of this.#places) if (place.frame !== this.#page.mainFrame() && this.#places.delete(place)) void takeAway(place)
    this.#registerAgain()
  }

  #registerAgain(): void {
    for (const place of this.#places) this.#track(place.frame, this.#register(place).catch((error: unknown) => this.#failed(error)))
  }

  /**
   * Resolves when the browser has answered what is under way now or when the time is up. With a frame only what is
   * for that one counts. Never rejects.
   */
  async ready(limitMs: number, frame?: Frame): Promise<void> {
    const pending = [...this.#pending.keys()].filter((one) => !frame || this.#pending.get(one) === frame)
    if (this.#over || pending.length === 0) return
    const wasLeaving = this.#isLeaving()
    if (await within(Promise.race([Promise.all(pending), this.#stopped.promise]), limitMs)) return
    // Those that have been answered are not in there any more.
    const isPageLate = pending.some((one) => this.#pending.get(one) === this.#page.mainFrame())
    // What hangs must not make every step of the call slow.
    for (const one of pending) this.#pending.delete(one)
    if (isPageLate && !wasLeaving && !this.#isLeaving() && !(await this.#hasLeft()) && !this.#over && !this.#page.isClosed()) this.#warn()
  }

  /** Whether the tab was on its way before the call began. The call has not heard of that request, but the browser library has. */
  async #hasLeft(): Promise<boolean> {
    try {
      const last = (await this.#page.requests()).findLast((request) => request.isNavigationRequest() && request.frame() === this.#page.mainFrame())
      return last !== undefined && last.existingResponse() === null && last.failure() === null
    } catch {
      // The library gives no frame to a request for a page that is not there yet.
      return true
    }
  }

  /** Takes the script out of the browser. Documents that have the guard keep it. Never rejects. */
  async end(): Promise<void> {
    this.#over = true
    this.#page.off('framenavigated', this.#arrived)
    this.#endReplaced()
    this.#stopped.resolve()
    const places = [...this.#places]
    this.#places.clear()
    await within(Promise.all(places.map(takeAway)), LOOK_MS)
  }

  readonly #arrived = (frame: Frame): void => {
    if (this.#call === null) return
    // The page keeps its session wherever the tab goes.
    if (frame === this.#page.mainFrame() && this.#placesOf(frame).length > 0) return
    if (!this.#isWanted(frame)) return
    this.#track(frame, this.#open(frame))
  }

  #track(frame: Frame, work: Promise<void>): void {
    const pending = work.finally(() => this.#pending.delete(pending))
    this.#pending.set(pending, frame)
  }

  #placesOf(frame: Frame): Place[] {
    return [...this.#places].filter((place) => place.frame === frame)
  }

  /**
   * Opens a session to the frame and registers the script there. Those that the frame had before end only
   * after that, so that there is no moment without a script. Never rejects.
   */
  async #open(frame: Frame, tries = 1): Promise<void> {
    const before = this.#placesOf(frame)
    const session = await this.#newSession(frame)
    if (session && this.#over) return void detach(session)
    if (session) {
      const place: Place = { frame, session, script: null }
      this.#places.add(place)
      if (frame === this.#page.mainFrame()) {
        session.on('Page.frameNavigated', ({ frame: { parentId } }) => {
          if (parentId === undefined && !this.#over) this.#came()
        })
      }
      session.on('close', () => {
        // One that has no script yet is opened again below.
        if (this.#places.delete(place) && place.script !== null && this.#isWanted(frame)) this.#track(frame, this.#open(frame))
      })
      try {
        // Without the first one the browser takes the script and never runs it.
        await Promise.all([session.send('Page.enable'), this.#register(place)])
      } catch (error) {
        this.#places.delete(place)
        void takeAway(place)
        this.#failed(error)
        if (tries < TRIES && this.#isWanted(frame)) await this.#open(frame, tries + 1)
        return
      }
    }
    for (const place of before) if (this.#places.delete(place)) void takeAway(place)
  }

  /** Whether the frame is there and is to have a session now. */
  #isWanted(frame: Frame): boolean {
    return !this.#over && !frame.isDetached() && !this.#page.isClosed() && (!this.#isNarrow || frame === this.#page.mainFrame())
  }

  /** Null for a frame that is a part of the session around it and for one that is gone. */
  async #newSession(frame: Frame): Promise<CDPSession | null> {
    const context = this.#page.context()
    if (frame !== this.#page.mainFrame()) return context.newCDPSession(frame).catch(() => null)
    try {
      return await context.newCDPSession(this.#page)
    } catch (error) {
      this.#failed(error)
      return null
    }
  }

  /** The script of an earlier guard goes when the browser has the new one. The other order leaves a gap. */
  async #register(place: Place): Promise<void> {
    const { session } = place
    const source = earlyScript(this.#call ?? 0, this.#leaseMs, this.#isNarrow)
    const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', { source, worldName: WORLD })
    const before = place.script
    place.script = identifier
    if (before !== null) await session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: before })
  }

  /** Something that is gone is no failure. After a refusal the rest of the call goes on with `Guard` alone. */
  #failed(error: unknown): void {
    if (this.#over || this.#page.isClosed() || isGone(error)) return
    void this.end()
    this.#warn()
  }
}

/**
 * Takes the script out of the browser and ends the session. The script goes first: while the page is on its way to
 * another one, the browser ends the session only when that one is there, and that one would still get the script.
 * The browser can answer that there is no such script although it has just taken it out. Never rejects.
 */
export async function takeAway({ session, script }: Pick<Place, 'session' | 'script'>): Promise<void> {
  const removed = script === null ? null : session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script }).catch(() => {})
  await Promise.all([removed, detach(session)])
}

/** Never rejects. */
export async function detach(session: CDPSession): Promise<void> {
  await session.detach().catch(() => {})
}

/** Whether the browser says that the page, the frame, the session or the script is not there any more. */
export function isGone(error: unknown): boolean {
  return error instanceof Error && /\b(closed|detached|crashed|not found|no target)\b/i.test(error.message)
}
