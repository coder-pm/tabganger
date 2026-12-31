import type { CDPSession, Page } from 'patchright'
import { detach, isGone, LEAVES_SERVICES, takeAway, TRIES, WORLD } from './early-guard.ts'
import { FIRST_LISTENER } from './page-tools.ts'
import { within } from './time.ts'

/** The longest that the first page of a new tab waits for the browser to take the script. */
const LIMIT_MS = 2_000

/** What puts the listener into a new document. It runs in every document of the tab, so it is short. */
export const FIRST_SCRIPT = `(() => {
  ${LEAVES_SERVICES}
  ${FIRST_LISTENER}
})()`

/**
 * Has the browser put the listener for the reading of a form into every new document of a tab before the first script of
 * that document, also when no call runs. The browser forgets the script with the session, so that one stays open as long
 * as the tab. A frame with a process of its own is not covered.
 */
export class FirstListener {
  readonly #page: Page
  readonly #warn: () => void
  readonly #opening: Promise<void>
  #place: { session: CDPSession; script: string } | null = null
  #hasWarned = false
  #over = false

  constructor(page: Page, warn: () => void) {
    this.#page = page
    this.#warn = warn
    this.#opening = this.#open()
  }

  /** Resolves when the browser has answered or takes too long. Never rejects. */
  async ready(): Promise<void> {
    if (!(await within(this.#opening, LIMIT_MS))) this.#failed()
  }

  /** Takes the script out of the browser. Documents that have the listener keep it. */
  end(): void {
    this.#over = true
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
    let isOpen = true
    session.on('close', () => {
      isOpen = false
      // One that has no script yet is opened again above.
      if (this.#place?.session !== session) return
      this.#place = null
      void this.#open()
    })
    // Without the first one the browser takes the script and never runs it.
    const [, { identifier }] = await Promise.all([session.send('Page.enable'), session.send('Page.addScriptToEvaluateOnNewDocument', { source: FIRST_SCRIPT, worldName: WORLD })])
    const place = { session, script: identifier }
    if (this.#over) void takeAway(place)
    else if (isOpen) this.#place = place
    return isOpen
  }

  #failed(): void {
    if (this.#hasWarned || !this.#isWanted) return
    this.#hasWarned = true
    this.#warn()
  }
}
