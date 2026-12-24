import { setTimeout as sleep } from 'node:timers/promises'
import type { Page } from 'patchright'
import { ApiError } from './api/errors.ts'
import type { BrowserSession } from './browser/driver.ts'
import type { ChallengeKind } from './challenge.ts'
import { lookForChallenge } from './challenge.ts'
import { errorFields } from './errors.ts'
import type { Job, Step } from './jobs.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import type { AttentionEntry } from './protocol.ts'
import { shownAddress } from './urls.ts'

interface ChallengedTab {
  readonly id: string
  readonly profileId: string
  readonly session: BrowserSession
  readonly page: Page
}

/** What a call brings along when it checks its tab. */
export interface Visitor {
  step: Step
  job: Job
  /** How long this call still waits for the user, in all of its checks together. */
  patience: { leftMs: number }
  /** Runs around every wait. For what has to be out of the page while the user is in it. */
  around?: (wait: () => Promise<void>) => Promise<void>
}

interface Mark<T> {
  readonly tab: T
  entry: AttentionEntry
  /** A call waits for the end of the challenge. */
  isHeld: boolean
  /** When the engine gives up after the last call has. */
  lateEnd: number
  late: NodeJS.Timeout | undefined
}

interface Options<T> {
  limits: Limits
  /** Called after the list of entries has changed. */
  changed: () => void
  note: (tab: T, action: 'challenge.seen' | 'challenge.cleared', challenge: ChallengeKind) => void
  /** Called when nobody has solved the challenge in the time after the call. */
  gaveUp: (tab: T) => void
}

/**
 * The tabs in which the user has to solve a challenge. The engine only looks at such a page. It never
 * does anything in it.
 */
export class Handoffs<T extends ChallengedTab> {
  readonly #options: Options<T>
  readonly #marks = new Map<string, Mark<T>>()
  #isOver = false

  constructor(options: Options<T>) {
    this.#options = options
  }

  get entries(): AttentionEntry[] {
    return [...this.#marks.values()].map(({ entry }) => ({ ...entry }))
  }

  has(tabId: string): boolean {
    return this.#marks.has(tabId)
  }

  /**
   * Resolves when the page shows no challenge: to true when it had to wait for that. Rejects with
   * `challenge_required` when the challenge is still there after the time of the call.
   */
  async pass(tab: T, visitor: Visitor): Promise<boolean> {
    const { step, job, around = (wait) => wait() } = visitor
    const known = this.#marks.get(tab.id)
    const kind = await step(() => lookForChallenge(tab.page))
    if (known && kind === null && (await step(() => this.#isGone(tab.page)))) {
      this.#clear(known)
      return false
    }
    // A page that does not answer counts as one without a challenge until one was seen.
    const challenge = kind ?? known?.entry.challenge
    if (!challenge) return false
    if (!known) this.#options.note(tab, 'challenge.seen', challenge)
    await job.offTheClock(() => around(() => this.#wait(tab, challenge, visitor)))
    return true
  }

  /** The tab is gone. */
  forget(tabId: string): void {
    const mark = this.#marks.get(tabId)
    if (mark) this.#remove(mark)
  }

  /** Ends every watch. After that no tab is marked any more. */
  stop(): void {
    this.#isOver = true
    for (const mark of this.#marks.values()) this.#remove(mark)
  }

  async #wait(tab: T, challenge: ChallengeKind, { step, patience }: Visitor): Promise<void> {
    const { limits, note } = this.#options
    let mark = this.#marks.get(tab.id)
    if (mark) this.#hold(mark)
    try {
      // Many of them pass without the user.
      if (await this.#waitUntilGone(tab.page, step, limits.challengeGraceMs)) {
        if (mark) this.#clear(mark)
        else note(tab, 'challenge.cleared', challenge)
        return
      }
      mark = this.#mark(tab, challenge)
      const started = performance.now()
      const isGone = await this.#waitUntilGone(tab.page, step, patience.leftMs)
      patience.leftMs = Math.max(0, patience.leftMs - (performance.now() - started))
      if (isGone) return this.#clear(mark)
    } finally {
      if (mark) this.#letGo(mark)
    }
    throw new ApiError(
      'challenge_required',
      'The site shows a check that only a person can pass, such as a CAPTCHA. Ask the user to solve it in the browser window, then repeat the call on this tab.',
    )
  }

  async #waitUntilGone(page: Page, step: Step, ms: number): Promise<boolean> {
    const end = performance.now() + ms
    for (let left = ms; left > 0; left = end - performance.now()) {
      await step(() => sleep(Math.min(this.#options.limits.challengeLookMs, left)))
      if (await step(() => this.#isGone(page))) return true
    }
    return false
  }

  /** A page that does not answer may still show it. One that has just come may not show it yet. */
  async #isGone(page: Page): Promise<boolean> {
    if ((await lookForChallenge(page)) !== null) return false
    await page.waitForLoadState('load', { timeout: this.#options.limits.arriveMs }).catch(() => {})
    return (await lookForChallenge(page)) === null
  }

  /** Tells the user. A tab that is marked already gets the challenge and the address it has now. */
  #mark(tab: T, challenge: ChallengeKind): Mark<T> {
    const { id: tabId, profileId, page, session } = tab
    const known = this.#marks.get(tabId)
    const since = known?.entry.since ?? new Date().toISOString()
    const entry: AttentionEntry = { kind: 'challenge', challenge, profileId, tabId, url: shownAddress(page.url()), since }
    if (known) {
      const isSame = known.entry.challenge === challenge && known.entry.url === entry.url
      known.entry = entry
      if (!isSame) this.#options.changed()
      return known
    }
    const mark: Mark<T> = { tab, entry, isHeld: true, lateEnd: 0, late: undefined }
    if (this.#isOver) return mark
    this.#marks.set(tabId, mark)
    this.#options.changed()
    session.showTab(page).catch((error: unknown) => {
      if (this.#isCurrent(mark)) log.warn('a tab with a challenge was not shown', errorFields(error))
    })
    return mark
  }

  /** While a call looks at the page, nothing else does. */
  #hold(mark: Mark<T>): void {
    clearTimeout(mark.late)
    mark.isHeld = true
  }

  #letGo(mark: Mark<T>): void {
    mark.isHeld = false
    mark.lateEnd = performance.now() + this.#options.limits.challengeLateMs
    this.#watch(mark)
  }

  /** Looks now and then after the last call has given up. */
  #watch(mark: Mark<T>): void {
    clearTimeout(mark.late)
    if (!this.#isCurrent(mark)) return
    const wait = Math.min(this.#options.limits.challengeLateLookMs, Math.max(0, mark.lateEnd - performance.now()))
    mark.late = setTimeout(() => void this.#lookLate(mark), wait).unref()
  }

  async #lookLate(mark: Mark<T>): Promise<void> {
    const isGone = await this.#isGone(mark.tab.page)
    // A call that has come in between looks by itself.
    if (!this.#isCurrent(mark) || mark.isHeld) return
    if (isGone) return this.#clear(mark)
    if (performance.now() < mark.lateEnd) return this.#watch(mark)
    this.#remove(mark)
    this.#options.gaveUp(mark.tab)
  }

  #clear(mark: Mark<T>): void {
    if (!this.#isCurrent(mark)) return
    this.#options.note(mark.tab, 'challenge.cleared', mark.entry.challenge)
    this.#remove(mark)
  }

  #remove(mark: Mark<T>): void {
    clearTimeout(mark.late)
    this.#marks.delete(mark.entry.tabId)
    this.#options.changed()
  }

  #isCurrent(mark: Mark<T>): boolean {
    return this.#marks.get(mark.entry.tabId) === mark
  }
}
