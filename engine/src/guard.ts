import type { CDPSession, Frame, Page } from 'patchright'
import { ApiError } from './api/errors.ts'
import { isPartOfService } from './challenge.ts'
import type { EarlyGuard } from './early-guard.ts'
import { isMoving } from './frame-moves.ts'
import type { FrameWaits } from './frame-waits.ts'
import { LOOK_MS } from './frame-waits.ts'
import { callIfThere, callPage, install } from './page-call.ts'
import type { PageTools } from './page-tools.ts'
import { TOOLS_KEY } from './page-tools.ts'
import { within } from './time.ts'

/** Two rounds are never further apart than 100 ms, with the time that the page needs to answer. */
const BEAT_MS = 75
const TRIES = 3
const END_LIMIT_MS = 3_000
const SEARCH_LIMIT_MS = 2_000
/** With more new places than this at once, nobody looks at each of them. */
const MANY_HITS = 100

let calls = 0

interface Options {
  page: Page
  /** Whether the tab is on its way to another page. */
  isLeaving: () => boolean
  /** The moment until which the call can still go on, as known now. */
  until: () => number
  waits: FrameWaits
  /** Puts the guard into new documents. It can outlive this guard. */
  early: EarlyGuard
  /** Called when a frame that was too slow for `leave` says that it still held a form. */
  lost: () => void
  /** When the call of the API began. */
  since: number
}

/** What the last search in a frame and the frames inside of it has found. */
interface Finds {
  /** Forms that the guard does not know of although it has looked for them. */
  surplus: number
  /** Every place that has been looked at and whether it is a form. */
  hits: Map<number, boolean>
}

/**
 * Takes the guard of every call so far out of these frames. For pages that come back when no call runs. A frame of a
 * service can have got the guard as the last call ended, so what the service has sent there goes out.
 */
export function takeGuardsOut(frames: Frame[]): void {
  for (const frame of frames) {
    const ended = isPartOfService(frame) ? callIfThere(frame, 'disarmService', calls, frame.url()) : callIfThere(frame, 'disarm', calls)
    ended.catch(() => {})
  }
}

/**
 * Takes the guard out of a frame that is part of a service and sends what it held there. The address goes along,
 * because the frame can have another document when the call gets there. When that one is part of a service too, it is
 * the next to be asked. Never rejects.
 */
async function freeService(frame: Frame, call: number): Promise<void> {
  for (let n = 0; n < TRIES; n++) {
    const address = frame.url()
    const isRight = await callIfThere(frame, 'disarmService', call, address).catch(() => undefined)
    if (isRight !== false || !isPartOfService(frame) || frame.url() === address) return
  }
}

/**
 * Keeps the guard in every frame of one tab. A page can lose it at any time: frames come and go, a
 * script can write a page anew or make a shadow root. So it is put in again and again until the end. The
 * frames of the challenge services are left alone.
 */
export class Guard {
  readonly isLeaving: () => boolean
  readonly #page: Page
  /** So that what is late in one call does not put the guard back in after its end. */
  readonly call = ++calls
  /** How many forms the guard knows of in each frame. */
  readonly #forms = new Map<Frame, number>()
  readonly #arming = new Set<Frame>()
  /** The sessions for the search. Null for a frame that is a part of the session around it. */
  readonly #sessions = new Map<Frame, CDPSession | null>()
  readonly #opening = new Map<Frame, Promise<CDPSession | null>>()
  /** The searches that are under way, each by the frame of its session. None of them rejects. */
  readonly #searching = new Map<Frame, Promise<void>>()
  readonly #finds = new Map<Frame, Finds>()
  readonly #until: () => number
  readonly #waits: FrameWaits
  readonly #early: EarlyGuard
  readonly #lost: () => void
  readonly #since: number
  readonly #beat: NodeJS.Timeout
  #over = false

  constructor({ page, isLeaving, until, waits, early, lost, since }: Options) {
    this.#page = page
    this.isLeaving = isLeaving
    this.#until = until
    this.#waits = waits
    this.#early = early
    this.#lost = lost
    this.#since = since
    page.on('framenavigated', this.#arrived)
    this.#beat = setInterval(this.#round, BEAT_MS)
    this.#round()
  }

  /**
   * Resolves when every frame has the guard as the page is now. Rejects when one that answers does not
   * take it.
   */
  async arm(): Promise<void> {
    const { isLeaving } = this
    const main = this.#page.mainFrame()
    // Before the look at the frames, so that a document that comes after it has the guard from its beginning.
    await this.#waits.answers(main, this.#early.ready(SEARCH_LIMIT_MS, main), { isLeaving })
    await Promise.all(
      this.#page.frames().map(async (frame) => {
        // The same in each frame. Both together have one limit there, so that a frame that hangs costs it once.
        const armed = frame === main ? this.#armFrame(frame) : this.#early.ready(SEARCH_LIMIT_MS, frame).then(() => (isPartOfService(frame) ? null : this.#armFrame(frame)))
        // While the page leaves, it does not answer and still has the guard.
        if (!(await this.#waits.answers(frame, armed, { isLeaving }))) return
        const failure = await armed
        if (failure === null) return
        // Nothing may be done beside a frame without the guard.
        throw frame === main ? failure : unreachable()
      }),
    )
    // Those that are under way may have begun too early.
    await this.#searched()
    this.#search(true)
    await this.#searched()
  }

  /**
   * Takes the guard out. A frame that does not answer now does it as soon as it answers again. Until then
   * its guard stops by itself, because nobody moves its end on any more.
   */
  async end(): Promise<void> {
    await this.#stop((frame) => callPage(frame, 'disarm', this.call))
  }

  /**
   * The same but leaves the guard where it holds a form. Returns whether it is out of every frame. If it is
   * not, another guard has to take over.
   */
  async leave(): Promise<boolean> {
    const holding = new Set<Frame>()
    let isOver = false
    await this.#stop(async (frame) => {
      if (await callPage(frame, 'disarm', this.call, true)) return
      holding.add(frame)
      if (!isOver) return
      // Nobody waits for this answer any more, so nobody can be asked about the form.
      this.#lost()
      await callPage(frame, 'disarm', this.call)
    })
    isOver = true
    return holding.size === 0
  }

  async #stop(takeOut: (frame: Frame) => Promise<unknown>): Promise<void> {
    this.#over = true
    clearInterval(this.#beat)
    this.#page.off('framenavigated', this.#arrived)
    const { isLeaving } = this
    await Promise.all(
      [...this.#forms.keys()].map((frame) => {
        const ended = takeOut(frame).catch(() => {})
        return this.#waits.answers(frame, ended, { limitMs: END_LIMIT_MS, isLeaving })
      }),
    )
    const closed = Promise.allSettled([...this.#sessions.values()].map(async (session) => session?.detach()))
    await within(closed, LOOK_MS)
  }

  readonly #arrived = (frame: Frame): void => {
    // It can belong to another process now. The main frame keeps its session wherever the tab goes.
    if (frame !== this.#page.mainFrame()) this.#drop(frame)
    this.#finds.delete(frame)
    if (!isPartOfService(frame)) return void this.#armFrame(frame)
    // The guard for new pages can not tell each of these frames and what was on its way to the page before can have
    // reached this one. What the service has sent by now was held, so it goes out.
    this.#leaveToService(frame)
  }

  /** The end of this guard must not put the functions into the frame again. */
  #leaveToService(frame: Frame): void {
    this.#forms.delete(frame)
    void freeService(frame, this.call)
  }

  /** The frames that get the guard. */
  #frames(): Frame[] {
    return this.#page.frames().filter((frame) => !isPartOfService(frame))
  }

  /**
   * Leaves out what has not answered since the last round. Also what is on its way to another page, so that
   * no question meets the moment of its arrival. The page that is still there has the guard.
   */
  readonly #round = (): void => {
    for (const frame of this.#frames()) if (!this.#arming.has(frame) && !isMoving(frame)) void this.#armFrame(frame)
    this.#search()
  }

  /** Never rejects. Returns the error of the last try when the frame is there, has no guard and is to have one. */
  async #armFrame(frame: Frame): Promise<Error | null> {
    this.#arming.add(frame)
    let failure: Error | null = null
    try {
      for (let n = 0; n < TRIES; n++) {
        // A frame that answers after the call must not get a guard that nobody takes away.
        if (this.#over) return null
        // The try before can have failed because the frame went to a service.
        if (isPartOfService(frame)) {
          this.#forms.delete(frame)
          return null
        }
        try {
          if (!this.#forms.has(frame)) this.#forms.set(frame, 0)
          this.#forms.set(frame, await callPage(frame, 'arm', this.call, this.#until(), [], this.#since))
          // It can have gone there while this was on its way.
          if (isPartOfService(frame)) this.#leaveToService(frame)
          return null
        } catch (error) {
          // The library throws nothing else.
          failure = error as Error
          // The frame is changing, so it is asked again, or it is gone.
          if (frame.isDetached() || this.#page.isClosed()) {
            this.#forms.delete(frame)
            this.#drop(frame)
            return null
          }
        }
      }
      // The last try can have failed for the same reason. Nobody has looked since.
      if (isPartOfService(frame)) {
        this.#leaveToService(frame)
        return null
      }
      return failure
    } finally {
      this.#arming.delete(frame)
    }
  }

  // Closed shadow roots

  /**
   * Begins a search in every frame with a session of its own where none is under way. A frame that hangs
   * holds only its own.
   */
  #search(isThorough = false): void {
    for (const root of this.#frames()) {
      if (this.#searching.has(root)) continue
      const searching = this.#sessionOf(root)
        .then((session) => (session && !this.#over ? this.#findClosed(root, session, isThorough) : undefined))
        // The page is changing or gone. The next round tries again.
        .catch(() => this.#drop(root))
        .finally(() => this.#searching.delete(root))
      this.#searching.set(root, searching)
    }
  }

  /** Waits for the searches that are under way. */
  async #searched(): Promise<void> {
    const { isLeaving } = this
    await Promise.all([...this.#searching].map(([frame, searching]) => this.#waits.answers(frame, searching, { limitMs: SEARCH_LIMIT_MS, isLeaving })))
  }

  /**
   * No script can see a closed shadow root. The browser finds the forms in all of them, which is fast
   * also in a large page. Only when there are more than the guard knows of or others than before, the
   * slow way is taken.
   */
  async #findClosed(root: Frame, session: CDPSession, isThorough: boolean): Promise<void> {
    const before = this.#finds.get(root)?.surplus ?? 0
    const { surplus, isNew } = await this.#lookIn(root, session)
    if (surplus <= before && !isNew && !isThorough) return
    await Promise.all(
      this.#framesOf(root).map(async (frame) => {
        await install(frame)
        if (this.#over) return
        // Since the list was made, the frame can have gone to a service.
        if (isPartOfService(frame)) return void this.#forms.delete(frame)
        const known = await frame.$$eval(
          'form',
          (forms, [key, call, until, since]) => (globalThis as unknown as Record<symbol, PageTools | undefined>)[Symbol.for(key)]?.arm(call, until, forms, since),
          [TOOLS_KEY, this.call, this.#until(), this.#since] as const,
        )
        this.#forms.set(frame, known ?? 0)
        if (isPartOfService(frame)) this.#leaveToService(frame)
      }),
    )
    await this.#lookIn(root, session)
  }

  /** How many forms are there that the guard does not know of and whether one of them is new. */
  async #lookIn(root: Frame, session: CDPSession): Promise<{ surplus: number; isNew: boolean }> {
    const finds = this.#finds.get(root) ?? { surplus: 0, hits: new Map<number, boolean>() }
    this.#finds.set(root, finds)
    const known = (): number => this.#framesOf(root).reduce((sum, frame) => sum + (this.#forms.get(frame) ?? 0), 0)
    const { searchId, resultCount } = await session.send('DOM.performSearch', { query: '<form>' })
    if (resultCount <= known()) {
      await session.send('DOM.discardSearchResults', { searchId })
      finds.surplus = 0
      return { surplus: 0, isNew: false }
    }
    // The search also finds the word in a text and in an attribute.
    const nodes = await this.#nodesOf(session, finds, searchId, resultCount)
    const unknown = nodes.filter((node) => !finds.hits.has(node))
    if (unknown.length > MANY_HITS) for (const node of unknown) finds.hits.set(node, true)
    else await Promise.all(unknown.map(async (node) => finds.hits.set(node, await isForm(session, node))))
    const isOne = (node: number): boolean => finds.hits.get(node) === true
    finds.surplus = nodes.filter(isOne).length - known()
    return { surplus: finds.surplus, isNew: finds.surplus > 0 && unknown.some(isOne) }
  }

  /** The numbers that the browser gives the nodes. A node keeps its number while its page is there. */
  async #nodesOf(session: CDPSession, { hits }: Finds, searchId: string, resultCount: number): Promise<number[]> {
    const read = async (searchId: string, toIndex: number): Promise<number[]> => {
      const { nodeIds } = toIndex === 0 ? { nodeIds: [] } : await session.send('DOM.getSearchResults', { searchId, fromIndex: 0, toIndex })
      await session.send('DOM.discardSearchResults', { searchId })
      return nodeIds
    }
    const nodes = await read(searchId, resultCount)
    if (!nodes.includes(0)) return nodes
    // The browser numbers no node before someone has asked for the document.
    await session.send('DOM.getDocument', { depth: 0 })
    hits.clear()
    const again = await session.send('DOM.performSearch', { query: '<form>' })
    return read(again.searchId, again.resultCount)
  }

  /** The frame and those inside of it that its session covers. */
  #framesOf(root: Frame): Frame[] {
    return this.#frames().filter((frame) => {
      let one: Frame | null = frame
      // Of one whose session is not there yet nobody knows whether it hangs.
      while (one && this.#sessions.get(one) === null) one = one.parentFrame()
      return one === root
    })
  }

  #sessionOf(frame: Frame): Promise<CDPSession | null> {
    const known = this.#sessions.get(frame)
    if (known !== undefined) return Promise.resolve(known)
    const opening = this.#opening.get(frame) ?? this.#openSession(frame).finally(() => this.#opening.delete(frame))
    this.#opening.set(frame, opening)
    return opening
  }

  async #openSession(frame: Frame): Promise<CDPSession | null> {
    const context = this.#page.context()
    const isMain = frame === this.#page.mainFrame()
    // Only a frame of another site has a session of its own.
    const session = isMain ? await context.newCDPSession(this.#page) : await context.newCDPSession(frame).catch(() => null)
    if (this.#over) {
      await session?.detach()
      return null
    }
    this.#sessions.set(frame, session)
    // Not waited for: a frame that hangs does not answer. What is asked next comes after it.
    session?.send('DOM.enable').catch(() => {})
    return session
  }

  #drop(frame: Frame): void {
    const session = this.#sessions.get(frame)
    this.#sessions.delete(frame)
    this.#finds.delete(frame)
    session?.detach().catch(() => {})
  }
}

/** The client of the MCP server knows the word "navigate". */
export const UNREACHABLE =
  'The engine can not reach a frame of this page any more, so it can not watch the forms in it. Load the page again with "navigate", then read the content.'

function unreachable(): ApiError {
  return new ApiError('frame_unreachable', UNREACHABLE)
}

async function isForm(session: CDPSession, nodeId: number): Promise<boolean> {
  try {
    const { node } = await session.send('DOM.describeNode', { nodeId })
    return node.nodeType === 1 && node.nodeName.toLowerCase() === 'form'
  } catch {
    // It is gone.
    return false
  }
}
