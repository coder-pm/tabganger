import type { CDPSession, Page } from 'patchright'
import { detach, isGone, LEAVES_SERVICES, takeAway, TRIES, WORLD } from './early-guard.ts'
import { FIRST_LISTENER } from './page-tools.ts'
import { within } from './time.ts'

/**
 * The longest that the first page of a new tab waits for the browser to take the script. A change of the setting waits
 * as long for a tab that is open.
 */
export const LIMIT_MS = 2_000

/** What puts the listener into a new document. It runs in every document of the tab, so it is short. */
export const FIRST_SCRIPT = `(() => {
  ${LEAVES_SERVICES}
  ${FIRST_LISTENER}
})()`

interface Place {
  session: CDPSession
  /** The name that the browser gave the script. Null until it has answered. */
  script: string | null
}

/**
 * Has the browser put the listener for the reading of a form into every new document of a tab before the first script of
 * that document, also when no call runs. The browser forgets the script with the session, so that one stays open as long
 * as the tab. A frame with a process of its own is not covered.
 */
export class FirstListener {
  readonly #page: Page
  readonly #warn: () => void
  readonly #opening: Promise<void>
  /** Set from the moment the session is open, so that `end` reaches it before the browser has answered. */
  #place: Place | null = null
  readonly #ended = Promise.withResolvers<void>()
  #hasWarned = false
  #over = false

  constructor(page: Page, warn: () => void) {
    this.#page = page
    this.#warn = warn
    this.#opening = this.#open()
  }

  /** Resolves when the browser has answered or takes too long, or when the listener has ended. Never rejects. */
  async ready(): Promise<void> {
    if (!(await within(Promise.race([this.#opening, this.#ended.promise]), LIMIT_MS))) this.#failed()
  }

  /**
   * Ends the session and with it the script. Documents that have the listener keep it. While the tab is on its way to
   * a page the browser takes the script and the end only when that page is there, so that page can still get the
   * listener. It does nothing there.
   */
  end(): void {
    this.#over = true
    this.#ended.resolve()
    const place = this.#place
    this.#place = null
    if (place) void takeAway(place)
  }

  get #isWanted(): boolean {
    return !this.#over && !this.#page.isClosed()
  }

  /** Never rejects. */
  async #open(): Promise<void> {
    for (let n = 0; n < TRIES && this.#isWanted; n++) {
      let session: CDPSession | null = null
      try {
        session = await this.#page.context().newCDPSession(this.#page)
        if (this.#over) return void detach(session)
        if (await this.#register(session)) return
      } catch (error) {
        if (session) void detach(session)
        // A session that ended gets another try. The browser says no only once.
        if (!isGone(error)) return this.#failed()
      }
    }
    this.#failed()
  }

  /** Returns false when the session has ended by then. */
  async #register(session: CDPSession): Promise<boolean> {
    const place: Place = { session, script: null }
    let isOpen = true
    let isRegistered = false
    this.#place = place
    session.on('close', () => {
      isOpen = false
      if (this.#place !== place) return
      this.#place = null
      // One that is not registered yet is opened again above.
      if (isRegistered) void this.#open()
    })
    const add = async (): Promise<void> => {
      const { identifier } = await session.send('Page.addScriptToEvaluateOnNewDocument', { source: FIRST_SCRIPT, worldName: WORLD })
      place.script = identifier
      // While the page is on its way to another one, the session does not end at once and the script has to go by itself.
      if (this.#over) void takeAway(place)
    }
    // Without the first one the browser takes the script and never runs it.
    await Promise.all([session.send('Page.enable'), add()])
    isRegistered = isOpen
    return isOpen
  }

  #failed(): void {
    if (this.#hasWarned || !this.#isWanted) return
    this.#hasWarned = true
    this.#warn()
  }
}
