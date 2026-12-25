import type { CDPSession, Frame, Page } from 'patchright'
import { addressFacts } from './challenge.ts'
import { LOOK_MS } from './frame-waits.ts'
import { PAGE_TOOLS, TOOLS_KEY } from './page-tools.ts'
import { within } from './time.ts'

/** The name of the world in which the library evaluates. What the script sets there is what `callPage` finds. */
const WORLD = 'utility'
/** How often a session that ends before it has the script is opened again. */
const TRIES = 3

interface Options {
  page: Page
  /** How long the guard holds forms in a document that nobody reaches. */
  leaseMs: number
  /** Called when the browser refuses the script or takes too long to answer. */
  warn: () => void
}

/** A session that has the script or is about to get it. */
interface Place {
  /** The frame that the session was opened for. The main one stands for the page. */
  frame: Frame
  session: CDPSession
  /** The name that the browser gave the script that counts. Null until it has answered. */
  script: string | null
}

/**
 * What puts the guard of this call into a new document. The time is taken from the clock of the page when the
 * document begins, so that nobody has to register the script again while a call goes on.
 *
 * A frame of a service gets nothing. A blank one inside of it has no address that says whose it is, so its origin
 * decides: a frame that the service made can read the service around it. One that the page sent there can not.
 */
export function earlyScript(call: number, leaseMs: number): string {
  return `(() => {
  const factsOf = ${String(addressFacts)};
  const isOfService = () => {
    for (let one = window; one !== one.top; one = one.parent) {
      let address;
      try { address = one.location.href } catch { return false }
      if (factsOf(address).service !== null) return true;
      if (!/^about:(blank|srcdoc)/.test(address)) return false;
    }
    return false;
  };
  if (isOfService()) return;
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
  readonly #warn: () => void
  readonly #places = new Set<Place>()
  /** The registrations that are under way and worth waiting for. None of them rejects. */
  readonly #pending = new Set<Promise<void>>()
  readonly #stopped = Promise.withResolvers<void>()
  /** The number of the guard that new documents get. */
  #call: number | null = null
  #over = false

  constructor({ page, leaseMs, warn }: Options) {
    this.#page = page
    this.#leaseMs = leaseMs
    this.#warn = warn
    page.on('framenavigated', this.#arrived)
  }

  /** New documents get the guard of this call from now on. */
  use(call: number): void {
    if (this.#over) return
    const isFirst = this.#call === null
    this.#call = call
    if (isFirst) for (const frame of this.#page.frames()) this.#track(this.#open(frame))
    else for (const place of this.#places) this.#track(this.#register(place).catch((error: unknown) => this.#failed(error)))
  }

  /** Resolves when the browser has answered what is under way now or when the time is up. Never rejects. */
  async ready(limitMs: number): Promise<void> {
    const pending = [...this.#pending]
    if (this.#over || pending.length === 0) return
    if (await within(Promise.race([Promise.all(pending), this.#stopped.promise]), limitMs)) return
    // A frame that hangs must not make every step of the call slow.
    for (const one of pending) this.#pending.delete(one)
    if (!this.#page.isClosed()) this.#warn()
  }

  /** Takes the script out of the browser. Documents that have the guard keep it. Never rejects. */
  async end(): Promise<void> {
    this.#over = true
    this.#page.off('framenavigated', this.#arrived)
    this.#stopped.resolve()
    const places = [...this.#places]
    this.#places.clear()
    await within(Promise.all(places.map(({ session }) => detach(session))), LOOK_MS)
  }

  readonly #arrived = (frame: Frame): void => {
    if (this.#call === null) return
    // The page keeps its session wherever the tab goes.
    if (frame === this.#page.mainFrame() && this.#placesOf(frame).length > 0) return
    this.#track(this.#open(frame))
  }

  #track(work: Promise<void>): void {
    const pending = work.finally(() => this.#pending.delete(pending))
    this.#pending.add(pending)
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
      session.on('close', () => {
        // One that has no script yet is opened again below.
        if (this.#places.delete(place) && place.script !== null && this.#isThere(frame)) this.#track(this.#open(frame))
      })
      try {
        // Without the first one the browser takes the script and never runs it.
        await Promise.all([session.send('Page.enable'), this.#register(place)])
      } catch (error) {
        this.#places.delete(place)
        void detach(session)
        this.#failed(error)
        if (tries < TRIES && this.#isThere(frame)) await this.#open(frame, tries + 1)
        return
      }
    }
    for (const place of before) if (this.#places.delete(place)) void detach(place.session)
  }

  #isThere(frame: Frame): boolean {
    return !this.#over && !frame.isDetached() && !this.#page.isClosed()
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
    const source = earlyScript(this.#call ?? 0, this.#leaseMs)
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

/** Never rejects. */
async function detach(session: CDPSession): Promise<void> {
  await session.detach().catch(() => {})
}

/** Whether the browser says that the page, the frame, the session or the script is not there any more. */
function isGone(error: unknown): boolean {
  return error instanceof Error && /\b(closed|detached|crashed|not found|no target)\b/i.test(error.message)
}
