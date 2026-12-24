import type { CDPSession, Frame, Page } from 'patchright'
import { callPage, install } from './page-call.ts'
import type { PageTools } from './page-tools.ts'
import { TOOLS_KEY } from './page-tools.ts'
import { within } from './time.ts'

/** Two rounds are never further apart than 100 ms, with the time that the page needs to answer. */
const BEAT_MS = 75
const TRIES = 3
/** A frame other than the main one that does not answer in this time is not waited for. */
export const FRAME_LIMIT_MS = 2_000
const END_LIMIT_MS = 3_000
export const LOOK_MS = 100

let calls = 0

interface Options {
  page: Page
  /** Whether the tab is on its way to another page. */
  isLeaving: () => boolean
}

/**
 * Keeps the guard in every frame of one tab. A page can lose it at any time: frames come and go, a
 * script can write a page anew or make a shadow root. So it is put in again and again until the end.
 */
export class Guard {
  readonly isLeaving: () => boolean
  readonly #page: Page
  /** So that what is late in one call does not put the guard back in after its end. */
  readonly #call = ++calls
  /** How many forms the guard knows of in each frame. */
  readonly #forms = new Map<Frame, number>()
  readonly #arming = new Set<Frame>()
  /** The sessions for the search. Null for a frame that is a part of the session around it. */
  readonly #sessions = new Map<Frame, CDPSession | null>()
  /** The search that is under way. Never rejects. */
  #searching: Promise<void> | null = null
  /** What the search finds too many without a form in a closed shadow root. */
  #surplus = 0
  readonly #beat: NodeJS.Timeout
  #over = false

  constructor({ page, isLeaving }: Options) {
    this.#page = page
    this.isLeaving = isLeaving
    page.on('framenavigated', this.#arrived)
    this.#beat = setInterval(this.#round, BEAT_MS)
    this.#round()
  }

  /** Resolves when every frame has the guard as the page is now. Rejects when the main one does not take it. */
  async arm(): Promise<void> {
    const main = this.#page.mainFrame()
    await Promise.all(
      this.#page.frames().map(async (frame) => {
        const armed = this.#armFrame(frame)
        // While the page leaves, it does not answer and still has the guard.
        if (!(await this.answers(armed, frame === main ? Infinity : FRAME_LIMIT_MS))) return
        if (!(await armed)) throw new Error('a frame did not take the guard')
      }),
    )
    // One that is under way may have begun too early.
    if (this.#searching) await this.answers(this.#searching, FRAME_LIMIT_MS)
    await this.answers(this.#search(true), FRAME_LIMIT_MS)
  }

  /** Waits for the page. Returns false when it is not worth waiting any longer. */
  async answers(work: Promise<unknown>, limitMs = Infinity): Promise<boolean> {
    const end = Date.now() + limitMs
    while (!(await within(work, LOOK_MS))) if (this.isLeaving() || Date.now() > end) return false
    return true
  }

  /** Takes the guard out. Resolves to false when the page did not answer, so that it may still have it. */
  async end(): Promise<boolean> {
    this.#over = true
    clearInterval(this.#beat)
    this.#page.off('framenavigated', this.#arrived)
    const ended = Promise.allSettled([...this.#forms.keys()].map((frame) => callPage(frame, 'disarm', this.#call)))
    // While the tab leaves, the browser keeps this for later: it runs when the page stays after all.
    const isDone = (await this.answers(ended, END_LIMIT_MS)) || this.isLeaving() || this.#page.isClosed()
    const closed = Promise.allSettled([...this.#sessions.values()].map(async (session) => session?.detach()))
    await within(closed, LOOK_MS)
    return isDone
  }

  readonly #arrived = (frame: Frame): void => {
    // It can belong to another process now. The main frame keeps its session wherever the tab goes.
    if (frame !== this.#page.mainFrame()) this.#drop(frame)
    void this.#armFrame(frame)
  }

  /** Leaves out what has not answered since the last round. */
  readonly #round = (): void => {
    for (const frame of this.#page.frames()) if (!this.#arming.has(frame)) void this.#armFrame(frame)
    if (!this.#searching) void this.#search()
  }

  /** Never rejects. Returns false when the frame is there and has no guard. */
  async #armFrame(frame: Frame): Promise<boolean> {
    this.#arming.add(frame)
    try {
      for (let n = 0; n < TRIES; n++) {
        // A frame that answers after the call must not get a guard that nobody takes away.
        if (this.#over) return true
        try {
          if (!this.#forms.has(frame)) this.#forms.set(frame, 0)
          this.#forms.set(frame, await callPage(frame, 'arm', this.#call))
          return true
        } catch {
          // The frame is changing, so it is asked again, or it is gone.
          if (frame.isDetached() || this.#page.isClosed()) {
            this.#forms.delete(frame)
            this.#drop(frame)
            return true
          }
        }
      }
      return false
    } finally {
      this.#arming.delete(frame)
    }
  }

  // Closed shadow roots

  #search(isThorough = false): Promise<void> {
    const searching = this.#findClosed(isThorough)
      // The page is changing or gone. The next round tries again.
      .catch(() => {})
      .finally(() => {
        if (this.#searching === searching) this.#searching = null
      })
    this.#searching = searching
    return searching
  }

  /**
   * No script can see a closed shadow root. The browser counts the forms in all of them, which is fast
   * also in a large page. Only when there are more than the guard knows of, the slow way is taken.
   */
  async #findClosed(isThorough: boolean): Promise<void> {
    const surplus = await this.#countSurplus()
    if (surplus <= this.#surplus && !isThorough) {
      this.#surplus = surplus
      return
    }
    await Promise.all(
      this.#page.frames().map(async (frame) => {
        await install(frame)
        if (this.#over) return
        const known = await frame.$$eval(
          'form',
          (forms, [key, call]) => (globalThis as unknown as Record<symbol, PageTools | undefined>)[Symbol.for(key)]?.arm(call, forms),
          [TOOLS_KEY, this.#call] as const,
        )
        this.#forms.set(frame, known ?? 0)
      }),
    )
    // The search also finds the word in a text.
    this.#surplus = await this.#countSurplus()
  }

  async #countSurplus(): Promise<number> {
    const frames = this.#page.frames()
    const found = await Promise.all(frames.map((frame) => this.#count(frame)))
    const known = frames.map((frame) => this.#forms.get(frame) ?? 0)
    const sum = (numbers: number[]): number => numbers.reduce((all, one) => all + one, 0)
    return sum(found) - sum(known)
  }

  async #count(frame: Frame): Promise<number> {
    const session = await this.#sessionOf(frame)
    if (!session) return 0
    try {
      const { searchId, resultCount } = await session.send('DOM.performSearch', { query: '<form>' })
      await session.send('DOM.discardSearchResults', { searchId })
      return resultCount
    } catch (error) {
      // The next round begins with a new one.
      this.#drop(frame)
      throw error
    }
  }

  async #sessionOf(frame: Frame): Promise<CDPSession | null> {
    const known = this.#sessions.get(frame)
    if (known !== undefined) return known
    const context = this.#page.context()
    const isMain = frame === this.#page.mainFrame()
    // Only a frame of another site has a session of its own.
    const session = isMain ? await context.newCDPSession(this.#page) : await context.newCDPSession(frame).catch(() => null)
    if (this.#over) {
      await session?.detach()
      return null
    }
    this.#sessions.set(frame, session)
    await session?.send('DOM.enable')
    return session
  }

  #drop(frame: Frame): void {
    const session = this.#sessions.get(frame)
    this.#sessions.delete(frame)
    session?.detach().catch(() => {})
  }
}
