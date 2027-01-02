import { setTimeout as sleep } from 'node:timers/promises'
import type { Dialog, Download, Frame, Page, Request } from 'patchright'
import { onReplacedDocument } from './browser/replaced-documents.ts'
import { cut } from './cut.ts'
import type { Step } from './jobs.ts'
import type { Limits } from './limits.ts'
import { within } from './time.ts'

const POLL_MS = 10
const MAX_MESSAGE = 500
const MAX_FILE_NAME = 200

/** What a page did because of an action. A field is there when it happened. */
export interface Happened<T> {
  /** They have been answered already. */
  dialogs?: Array<{ type: string; message: string }>
  /** The names of files whose download was cancelled. */
  downloads?: string[]
  openedTabs?: T[]
}

/** How a wait for the tab ended. */
export interface Settled {
  /** False when the time was over while the tab was still on its way or a page had only just come. */
  isQuiet: boolean
  /** False when a page had come and its content was not there in time. */
  isLoaded: boolean
  /** True when another page came while the content of the first one was waited for. */
  isRestless: boolean
}

/** Notes what a page does while a list of actions runs. */
export class Happenings<T> {
  readonly #page: Page
  readonly #isOpening: () => boolean
  readonly #sent: (request: Request) => void
  readonly #endReplaced: () => void
  #dialogs: Array<{ type: string; message: string }> = []
  #downloads: string[] = []
  #tabs: T[] = []
  /** The request for the page that comes next. */
  #next: Request | null = null
  #arrived = false
  #loadedAt = -Infinity
  #stoppedAt = -Infinity
  /** How many pages have come. */
  #pages = 0
  #navigations = 0

  /** `sent` gets every request. */
  constructor(page: Page, isOpening: () => boolean, sent: (request: Request) => void = () => {}) {
    this.#page = page
    this.#sent = sent
    this.#isOpening = isOpening
    page.on('dialog', this.#asked)
    page.on('download', this.#offered)
    page.on('request', this.#requested)
    page.on('requestfailed', this.#failed)
    page.on('framenavigated', this.#navigated)
    page.on('domcontentloaded', this.#parsed)
    this.#endReplaced = onReplacedDocument(page, {
      came: ({ isMain }) => {
        // For every frame: a key that is typed must not go on into the new document. When the library was told, its own
        // event for the same document counts once more.
        this.#navigations++
        // No request was made for this document. A page that is on its way still comes.
        if (isMain) this.#came()
      },
      // The library sends no event for the content of a document that it was not told of.
      parsed: ({ isMain }) => {
        if (isMain) this.#parsed()
      },
    })
  }

  stop(): void {
    this.#page.off('dialog', this.#asked)
    this.#page.off('download', this.#offered)
    this.#page.off('request', this.#requested)
    this.#page.off('requestfailed', this.#failed)
    this.#page.off('framenavigated', this.#navigated)
    this.#page.off('domcontentloaded', this.#parsed)
    this.#endReplaced()
  }

  /** The tab is on its way to another page. */
  get leaving(): boolean {
    return this.#next !== null
  }

  /** A page has come since the last settle. */
  get arrived(): boolean {
    return this.#arrived
  }

  /**
   * When the content of the page that came last was there, on the clock of `performance.now()`. Infinity while it is
   * not: the browser tells of a page before the page can run, and work that the page before had waiting comes first.
   */
  get loadedAt(): number {
    return this.#loadedAt
  }

  /** When the way to another page has ended last without a page, on the same clock. */
  get stoppedAt(): number {
    return this.#stoppedAt
  }

  /** Goes up when a frame goes to another page or another place of its page or gets another document. One change can count twice. */
  get navigations(): number {
    return this.#navigations
  }

  opened(tab: T): void {
    this.#tabs.push(tab)
  }

  /** Waits until the page has reacted to an action and a page or a tab it opened has come. */
  async settle(step: Step, { reactMs, arriveMs }: Limits): Promise<Settled> {
    let quietSince = Date.now()
    const end = quietSince + arriveMs
    while (Date.now() - quietSince < reactMs && Date.now() < end) {
      await step(() => sleep(POLL_MS))
      if (this.leaving || this.#isOpening()) quietSince = Date.now()
    }
    // Not by the clock alone: on a busy machine the last pause can end long after the time was over.
    const isQuiet = Math.min(Date.now(), end) - quietSince >= reactMs
    if (!this.#arrived) return { isQuiet, isLoaded: true, isRestless: false }
    this.#arrived = false
    // The next action needs the elements of the new page.
    const timeout = Math.max(1, end - Date.now())
    const pages = this.#pages
    const isLoaded = await step(() => this.#page.waitForLoadState('domcontentloaded', { timeout }).then(() => true, () => false))
    return { isQuiet, isLoaded, isRestless: this.#pages !== pages }
  }

  /**
   * Waits for the content of the page that is there, for this long at most. Ends as soon as the tab is leaving
   * again: a page that goes on to itself all the time would take all of it. What the page does never makes it reject.
   */
  async loaded(step: Step, ms: number): Promise<void> {
    this.#arrived = false
    const loading = this.#page.waitForLoadState('domcontentloaded', { timeout: Math.max(1, ms) }).catch(() => {})
    await step(async () => {
      while (!(await within(loading, POLL_MS))) if (this.leaving) return
    })
  }

  /** What has happened since the last call. */
  take(): Happened<T> {
    const [dialogs, downloads, openedTabs] = [this.#dialogs, this.#downloads, this.#tabs]
    this.#dialogs = []
    this.#downloads = []
    this.#tabs = []
    return {
      ...(dialogs.length > 0 ? { dialogs } : {}),
      ...(downloads.length > 0 ? { downloads } : {}),
      ...(openedTabs.length > 0 ? { openedTabs } : {}),
    }
  }

  readonly #asked = (dialog: Dialog): void => {
    this.#dialogs.push({ type: dialog.type(), message: cut(dialog.message(), MAX_MESSAGE) })
  }

  readonly #offered = (download: Download): void => {
    this.#downloads.push(cut(download.suggestedFilename(), MAX_FILE_NAME))
  }

  readonly #requested = (request: Request): void => {
    this.#sent(request)
    if (request.isNavigationRequest() && isIn(this.#page.mainFrame(), request)) this.#next = request
  }

  readonly #failed = (request: Request): void => {
    if (request !== this.#next) return
    this.#next = null
    this.#stoppedAt = performance.now()
    // A way that ends without a page also ends the loading of the page that is there. Its content is as far as it gets.
    this.#parsed()
  }

  readonly #navigated = (frame: Frame): void => {
    this.#navigations++
    if (frame !== this.#page.mainFrame()) return
    if (!this.#next) return
    // The page has changed its own address while the answer to the request is on its way. The next page still comes.
    if (this.#next.existingResponse() === null) return
    this.#came()
    this.#next = null
  }

  #came(): void {
    this.#arrived = true
    this.#pages++
    this.#loadedAt = Infinity
  }

  readonly #parsed = (): void => {
    if (this.#loadedAt === Infinity) this.#loadedAt = performance.now()
  }
}

/** Whether the request is one of this frame. */
export function isIn(frame: Frame, request: Request): boolean {
  try {
    return request.frame() === frame
  } catch {
    // The frame of a request can be gone already.
    return false
  }
}
