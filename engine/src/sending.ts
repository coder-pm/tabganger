import type { Frame, Page, Request } from 'patchright'
import { isIn } from './happenings.ts'
import { registeredName } from './urls.ts'

/** Many pages fetch a token after a press and send only after that. So an error of a call waits this long after its last input. */
export const SEND_MS = 500
/** These methods only read. */
const READS = new Set(['GET', 'HEAD', 'OPTIONS'])
/** Beacons and reports. The library has a name of its own for a report, but the browser calls it "other". */
const NO_POSTS = new Set(['ping', 'cspreport', 'other'])
/** Scripts that count visits use none of these. */
const CHANGES = new Set(['PUT', 'PATCH', 'DELETE'])

/** What a request says about itself. */
export interface RequestFacts {
  method: string
  resourceType: string
  /** It is for the next page of the tab. */
  isNavigation: boolean
  url: string
}

/**
 * Whether a request can carry a post of the user. `sites` are the registered names of the sites that the call worked on.
 * Without any, as in a window that a script wrote, nobody knows which site is a foreign one.
 */
export function canCarryPost({ method, resourceType, isNavigation, url }: RequestFacts, sites: ReadonlySet<string>): boolean {
  if (READS.has(method) || NO_POSTS.has(resourceType)) return false
  if (isNavigation || CHANGES.has(method) || sites.size === 0) return true
  const site = registeredName(url)
  return site !== null && sites.has(site)
}

/** Notes whether a call may have made a page send data. Only an error of the call tells it. */
export class Sending {
  readonly #sendMs: number
  /** Of the frames that the call did something in. */
  readonly #sites = new Set<string>()
  /** The tabs that the call has opened, with what listens there. */
  readonly #watched = new Map<Page, (request: Request) => void>()
  #lastInput = -Infinity
  #hasPressed = false
  #hasRequested = false
  #isOver = false

  constructor(sendMs = SEND_MS) {
    this.#sendMs = sendMs
  }

  get mayHaveSent(): boolean {
    return this.#hasPressed || this.#hasRequested
  }

  /** How long the page can still send because of the last input, within the time that is left. 0 when that would change nothing. */
  waitMs(leftMs: number): number {
    return this.mayHaveSent ? 0 : Math.max(0, Math.min(leftMs, this.#lastInput + this.#sendMs - performance.now()))
  }

  /** The page has something that counts like a press that sends. */
  notePress(): void {
    this.#hasPressed = true
  }

  /** Does something that can make the page send. `sends` says that it is a press that counts as sending. */
  async input<T>(work: () => Promise<T>, sends: boolean): Promise<T> {
    this.#lastInput = performance.now()
    if (sends) this.notePress()
    try {
      return await work()
    } finally {
      // The browser library can wait for a while before it presses.
      this.#lastInput = performance.now()
    }
  }

  /** The call does something in this frame. One without an address of its own is of the site around it. */
  worksIn(frame: Frame): void {
    for (let one: Frame | null = frame; one; one = one.parentFrame()) {
      const site = registeredName(one.url())
      if (site !== null) return void this.#sites.add(site)
    }
  }

  /** The page of the call or of a tab that it has opened makes a request. What comes before the first input is not because of the call. */
  requested(page: Page, request: Request): void {
    if (this.#hasRequested || this.#lastInput === -Infinity) return
    const own = registeredName(page.url())
    const facts = {
      method: request.method(),
      resourceType: request.resourceType(),
      isNavigation: request.isNavigationRequest() && isIn(page.mainFrame(), request),
      url: request.url(),
    }
    this.#hasRequested = canCarryPost(facts, own === null ? new Set() : new Set([...this.#sites, own]))
  }

  /** Listens to a tab that the call has opened. */
  watch(page: Page): void {
    if (this.#isOver) return
    const listener = (request: Request): void => this.requested(page, request)
    this.#watched.set(page, listener)
    page.on('request', listener)
  }

  /** Listens to no opened tab any more. */
  stop(): void {
    this.#isOver = true
    for (const [page, listener] of this.#watched) page.off('request', listener)
    this.#watched.clear()
  }
}
