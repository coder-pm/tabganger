import { setTimeout as sleep } from 'node:timers/promises'
import type { Page } from 'patchright'
import { ApiError } from './api/errors.ts'
import type { BrowserSession } from './browser/driver.ts'
import type { ChallengeKind } from './challenge.ts'
import { lookForChallenge, takesWholePage } from './challenge.ts'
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
  /**
   * Called when a wait begins and after each look that got an answer, with what the page shows then. For
   * what must be out of the page while the user is in it. `isStill` looks once more whether a challenge takes the
   * whole page. It resolves to undefined when the page does not answer. Returns true when the page can be another
   * one after that.
   */
  shown?: (challenge: ChallengeKind | null, isStill: () => Promise<boolean | undefined>) => Promise<boolean>
  /** The time that the user has taken for questions in this call so far. */
  askedMs?: () => number
  /** Called when the page is with the user, after `shown`. */
  handed?: () => Promise<void>
}

/**
 * Resolves when the page shows no challenge, to true when it had to wait for that. Nothing is done in a
 * page with one. With `now and then`, it only looks when the last look of the call was a while ago.
 */
export type PassChallenge = (when?: 'now' | 'now and then') => Promise<boolean>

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

  /** The looks of one call at its tab. */
  passer(tab: T, visitor: Visitor): PassChallenge {
    let last = -Infinity
    return async (when = 'now') => {
      if (when === 'now and then' && performance.now() - last < this.#options.limits.challengeLookMs) return false
      try {
        return await this.pass(tab, visitor)
      } finally {
        last = performance.now()
      }
    }
  }

  /**
   * Resolves when the page shows no challenge: to true when it had to wait for that. Rejects with
   * `challenge_required` when the challenge is still there after the time of the call. Without a window nobody
   * can solve it, so the call does not wait for the user then.
   */
  async pass(tab: T, visitor: Visitor): Promise<boolean> {
    const { step } = visitor
    const known = this.#marks.get(tab.id)
    let kind = await step(() => lookForChallenge(tab.page))
    if (known && kind === null) {
      kind = await step(() => this.#look(tab.page))
      if (kind === null) {
        this.#clear(known)
        return false
      }
    }
    // A page that does not answer counts as one without a challenge until one was seen.
    const challenge = kind ?? known?.entry.challenge
    if (!challenge) return false
    if (!known) this.#options.note(tab, 'challenge.seen', challenge)
    await this.#wait(tab, challenge, visitor, Boolean(kind))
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

  /** Without `hasSeen` the page has not answered yet and `first` is what it showed in an earlier call. */
  async #wait(tab: T, first: ChallengeKind, visitor: Visitor, hasSeen: boolean): Promise<void> {
    const { limits, note } = this.#options
    const { patience, shown, handed } = visitor
    let challenge = first
    let mark = this.#marks.get(tab.id)
    if (mark) this.#hold(mark)
    const wasMarked = mark !== undefined
    let isShown = hasSeen
    const watching: Visitor = {
      ...visitor,
      shown: async (kind, isStill) => {
        const canBeOther = (await shown?.(kind, isStill)) ?? false
        if (kind !== null && !isShown) {
          isShown = true
          if (wasMarked) await handed?.()
        }
        return canBeOther
      },
    }
    const seen = (kind: ChallengeKind): void => {
      challenge = kind
      if (mark && this.#isCurrent(mark)) this.#mark(tab, kind)
    }
    try {
      if (hasSeen) await shown?.(first, isStillWhole(tab.page, visitor.step))
      if (hasSeen && mark) await handed?.()
      // Many of them pass without the user.
      if ((await this.#waitUntilGone(tab.page, watching, limits.challengeGraceMs, seen)).isGone) {
        if (mark) this.#clear(mark)
        else note(tab, 'challenge.cleared', challenge)
        return
      }
      if (!tab.session.hasWindow) throw windowlessChallenge()
      const isNew = mark === undefined
      mark = this.#mark(tab, challenge)
      if (isNew) await handed?.()
      const { isGone, tookMs } = await this.#waitUntilGone(tab.page, watching, patience.leftMs, seen)
      patience.leftMs = Math.max(0, patience.leftMs - tookMs)
      if (isGone) return this.#clear(mark)
    } finally {
      if (mark) this.#letGo(mark)
    }
    throw new ApiError(
      'challenge_required',
      'The site shows a check that only a person can pass, such as a CAPTCHA. Ask the user to solve it in the browser window, then repeat the call on this tab.',
    )
  }

  /**
   * The time that the user takes for a question about a form is not in `tookMs`. All other time is. The clock of the
   * call only stands still between two looks and during a question, so that a page that hangs in a look ends the call.
   */
  async #waitUntilGone(page: Page, { step, job, shown, askedMs }: Visitor, ms: number, seen: (kind: ChallengeKind) => void): Promise<{ isGone: boolean; tookMs: number }> {
    let started = performance.now()
    const tell = async (kind: ChallengeKind | null): Promise<boolean> => {
      const before = askedMs?.() ?? 0
      const canBeOther = (await shown?.(kind, isStillWhole(page, step))) ?? false
      started += (askedMs?.() ?? 0) - before
      return canBeOther
    }
    for (let left = ms; left > 0; left = started + ms - performance.now()) {
      await job.offTheClock(() => step(() => sleep(Math.min(this.#options.limits.challengeLookMs, left))))
      const look = async (): Promise<ChallengeKind | null | undefined> => {
        const kind = await step(() => this.#look(page))
        if (kind) seen(kind)
        return kind
      }
      let kind = await look()
      if (kind !== undefined && (await tell(kind))) {
        const first = kind
        kind = await look()
        // The guard stayed in for a challenge that has gone since. `shown` hears of that before the wait ends.
        if (first !== null && kind === null && (await tell(null))) kind = await look()
      }
      if (kind === null) return { isGone: true, tookMs: performance.now() - started }
    }
    return { isGone: false, tookMs: ms }
  }

  /**
   * What `lookForChallenge` returns. A page that does not answer may still show it. One that has just
   * come may not show it yet, so it is asked once more.
   */
  async #look(page: Page): Promise<ChallengeKind | null | undefined> {
    const kind = await lookForChallenge(page)
    if (kind !== null) return kind
    await page.waitForLoadState('load', { timeout: this.#options.limits.arriveMs }).catch(() => {})
    return lookForChallenge(page)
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
    const kind = await this.#look(mark.tab.page)
    // A call that has come in between looks by itself.
    if (!this.#isCurrent(mark) || mark.isHeld) return
    if (kind === null) return this.#clear(mark)
    if (kind) this.#mark(mark.tab, kind)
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

/** One plain look, which does not wait for the load. Undefined when the page does not answer. */
function isStillWhole(page: Page, step: Step): () => Promise<boolean | undefined> {
  return () =>
    step(async () => {
      const kind = await lookForChallenge(page)
      return kind === undefined ? undefined : Boolean(kind && takesWholePage(kind))
    })
}

function windowlessChallenge(): ApiError {
  return new ApiError(
    'challenge_required',
    'The site shows a check that only a person can pass (such as a CAPTCHA) and this profile runs without a window. Ask the user to open the profile in a window, to pass the check on this site there and to close the profile again. Then open the page again. The tab is closed when the window opens.',
    { headless: true },
  )
}
