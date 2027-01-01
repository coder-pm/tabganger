import { setTimeout as sleep } from 'node:timers/promises'
import type { ElementHandle, Frame, Page } from 'patchright'
import { ApiError, EndedError } from './api/errors.ts'
import { notAnswered } from './approvals.ts'
import { isOfService, isPartOfService, isServiceFrame, lookForChallenge, mustNotBeService, takesWholePage } from './challenge.ts'
import { EarlyGuard } from './early-guard.ts'
import { isMoving } from './frame-moves.ts'
import { FrameWaits, LOOK_MS } from './frame-waits.ts'
import { Guard } from './guard.ts'
import { Happenings } from './happenings.ts'
import type { Box, Point } from './human.ts'
import type { Job, Step } from './jobs.ts'
import { log } from './log.ts'
import { callIfThere, callPage, findInPage } from './page-call.ts'
import type { CountOptions } from './page-presses.ts'
import type { CountedFields, Found, PageTools, SubmitFacts } from './page-tools.ts'
import type { Presses } from './presses.ts'
import { pressKeyOf } from './presses.ts'
import { Sending } from './sending.ts'
import { Slices } from './slices.ts'
import type { SubmitSummary } from './submit-summary.ts'
import { submitSummary } from './submit-summary.ts'
import { within } from './time.ts'
import { innerFrame, wheelField } from './wheel-field.ts'

const END_LIMIT_MS = 1_000
/** How long a page may take at the end of a call to say whether it got the form. */
const SENT_LIMIT_MS = 500
/** The time between two looks at the pages that the guard stays for and between two looks for a challenge in them. */
const STAY_STEP_MS = 10
const STAY_LOOK_MS = 100
/** How long a page may take after a call for the look at its challenge. */
const STAY_LIMIT_MS = 500
/** The time between two looks for a held form in a wait and between two looks at the form of its question. */
export const HELD_LOOK_MS = 500
/** How long a page may take in a wait to say whether it holds a form. */
const HOLDING_LIMIT_MS = 1_000
/**
 * How long a page may take to say whether a press counts as sending when nobody is asked. An answer comes within a few
 * milliseconds. The press goes on without it.
 */
const NOTE_LIMIT_MS = 300
/** The most fields of other frames in a question. */
const MAX_ADDED = 500

/** What an action is about to hit and in which frame. */
export type Hit = Found & { frame: Frame }

/** A submit that the user has allowed. `passed` resolves to true when the page got it and to null when it can't tell. */
interface Allowed {
  frame: Frame
  /** The number of the question in the page. */
  id: number
  /** Of the page and the frame when the user was asked. */
  addresses: string
  passed: Promise<boolean | 'out' | null>
  /** The engine has done something in the page since then, so the form can be on its way. */
  isPressed: boolean
  /** What the question showed of other frames. */
  beside: Beside
  /** A script sent the form and the guard held it, so the engine sends it and presses nothing. */
  isHeld: boolean
}

/** The fields that count outside of the frame of a press or of a form. */
interface Beside {
  count: CountOptions
  /** Only the frames that have some. */
  fields: Map<Frame, CountedFields>
  /** Those that the engine wrote into and that went away with their frame. */
  gone: Map<Frame, CountedFields>
}

/** The frame with the focus right before a key. */
interface Focused {
  frame: Frame
  hasField: boolean
  /** Of the main document, for a frame inside of the page. */
  documentId: number | null
}

/** Ends a question of a wait whose form is gone. The wait goes on, so no agent gets this error. */
class TakenBack extends EndedError {
  constructor() {
    super('stale', 'approval_stale', STALE)
  }
}

/** The question that is open now. */
interface Asking {
  page: Page
  end: AbortController
}

interface Options {
  page: Page
  /** The setting of the profile. Without it nothing is guarded and nobody is asked. */
  asks: boolean
  /** Whether the user can do something in the page. */
  hasWindow: boolean
  step: Step
  job: Job
  /** What the user has answered about presses in this tab. */
  presses: Presses
  /** What the errors of the call say about data that may have gone out. */
  sending?: Sending
  /** How long after an input a submit still counts as its effect. */
  submitMs: number
  /** How long the guard stays after the call for a page that is on its way. Without it, it does not wait for one. */
  stayMs?: number
  /** How long a new document that the engine does not reach holds forms. */
  leaseMs: number
  /**
   * Resolves when the user allows the submit in this page. The signal withdraws the question. `leftMs` is its time
   * to answer when that is not the one of every question.
   */
  ask: (summary: SubmitSummary, url: string, page: Page, signal: AbortSignal, leftMs?: number) => Promise<void>
  /**
   * How long a question stays open. Those in waits that are taken back share this time. Null when the call has one
   * time for all of its questions.
   */
  answerMs?: number | null
  /** The most that a wait for the user can add to the time of the call: for an answer and for a challenge. */
  waitMs: () => number
  /** Whether the tab is on its way to another page. */
  isLeaving: () => boolean
  /**
   * When the content of the last new page of the tab was there, on the clock of `performance.now()`. Infinity while it
   * is not. Without it, no page has come.
   */
  loadedAt?: () => number
  /** When the way of the tab to another page ended last without a page, on the same clock. Without it, that is never. */
  stoppedAt?: () => number
  /** Hands this page to the user when it shows a challenge. Resolves to true when it had to wait for the end of it. */
  passChallenge: (page: Page) => Promise<boolean>
}

/**
 * Keeps a call from sending a form that the user has not allowed. It says what a click or a key is
 * about to hit, so that the user is asked before. And it guards every frame: a submit that comes in
 * another way is stopped there and the user is asked then.
 */
export class Submits {
  readonly asks: boolean
  readonly hasWindow: boolean
  readonly waits: FrameWaits
  readonly #page: Page
  readonly #step: Step
  readonly #job: Job
  readonly #submitMs: number
  readonly #stayMs: number
  readonly #leaseMs: number
  readonly #presses: Presses
  readonly #sending: Sending
  readonly #ask: Options['ask']
  readonly #answerMs: number | null
  readonly #waitMs: () => number
  readonly #isLeaving: () => boolean
  readonly #loadedAt: () => number
  readonly #stoppedAt: () => number
  readonly #passChallenge: Options['passChallenge']
  /** For the tab of the call and the tabs that it has opened. */
  readonly #guards = new Map<Page, Guard>()
  /** What puts the guard into new documents. It stays when another guard takes over. */
  readonly #early = new Map<Page, EarlyGuard>()
  /** What tells whether an opened tab is leaving. */
  readonly #watched = new Map<Page, Happenings<never>>()
  /** What the user has allowed and the action has not finished yet. */
  #allowed: Allowed | null = null
  #asking: Asking | null = null
  /**
   * What is left for the next question in a wait. Else a page that makes its form anew again and again would keep
   * the call running while nobody is there to answer.
   */
  #leftMs: number | null
  /** The page changed a form that the user had allowed and the guard could not keep it from going. */
  #hasEscaped = false
  /** A form has gone out in this call. */
  #sent = false
  /** The frame that watches for the submit of a form. */
  #expecting: Frame | null = null
  /** When the engine did something in the page for the last time. */
  #lastInput = -Infinity
  /** When it began to do that. A page that is younger did not get it. */
  #inputBegan = performance.now()
  /** The user has the page for themselves, so no tab of the call has the guard. */
  #isOut = false
  /** The guard was put back and nobody has waited yet until it is in every frame. */
  #isNew = false
  /** How many new pages the tabs of the call have had. */
  #arrivals = 0
  /** The tabs that this call is giving away right now. */
  readonly #lettingGo = new Set<Page>()
  /** The time that the user has taken for all questions so far. */
  #askedMs = 0
  /** A form has gone out while the call waited for the user and no action has told that yet. */
  #sentInWait = false
  /** In this action the guard came out after a form was allowed, so nobody knows what has become of the form. */
  #wasOut = false
  /** The user got a page of the call in this action. */
  #wasHanded = false
  /** The form that was allowed when the guard came out. `passed` resolves to true when the page sends it then. */
  #parked: { frame: Frame; passed: Promise<boolean | null> } | null = null
  /** The page had sent that form before. */
  #hadPassed = false
  /** The documents in which the user was asked about a form. */
  readonly #askedIn = new Set<number>()
  /** A form was held in a frame that said so too late to ask about it. */
  #hasLost = false
  /** The log knows that new documents get the guard late in this call. */
  #hasWarned = false
  /** When the signal of the call fired, for example because its client went away. What is left of its work can take longer. */
  #abortedAt = Infinity
  #over = false
  /** When this call began. */
  readonly #since = Date.now()

  constructor({ page, asks, hasWindow, step, job, submitMs, stayMs = 0, leaseMs, presses, sending = new Sending(), ask, answerMs = null, waitMs, isLeaving, loadedAt = () => -Infinity, stoppedAt = () => -Infinity, passChallenge }: Options) {
    this.asks = asks
    this.hasWindow = hasWindow
    this.waits = new FrameWaits(page.mainFrame())
    this.#page = page
    this.#step = step
    this.#job = job
    this.#submitMs = submitMs
    this.#stayMs = stayMs
    this.#leaseMs = leaseMs
    this.#presses = presses
    this.#sending = sending
    this.#ask = ask
    this.#answerMs = this.#leftMs = answerMs
    this.#waitMs = waitMs
    this.#isLeaving = isLeaving
    this.#loadedAt = loadedAt
    this.#stoppedAt = stoppedAt
    this.#passChallenge = passChallenge
    if (asks) this.#guard(page)
    // The call ends a moment after its signal. Nobody can be asked about a form of a page that comes in between.
    job.signal.addEventListener(
      'abort',
      () => {
        this.#abortedAt = performance.now()
        if (this.#isOut) this.#endAllEarly()
      },
      { once: true },
    )
  }

  #guard(page: Page): void {
    // A page that waits for its next one can't be reached any more. So this has every wait in it that can
    // still come and not only the one that is under way.
    const until = (): number => Date.now() + this.#job.remainingMs + this.#waitMs() + this.#submitMs
    const lost = (): void => {
      // A newer guard takes over what an old one still held.
      if (!this.#guards.has(page)) this.#hasLost = true
    }
    const isLeaving = (): boolean => this.#leaves(page)
    const early = this.#early.get(page) ?? new EarlyGuard({ page, leaseMs: this.#leaseMs, isLeaving, warn: () => this.#warn(), came: () => this.#came() })
    this.#early.set(page, early)
    const guard = new Guard({ page, isLeaving, until, waits: this.waits, early, lost, since: this.#since })
    this.#guards.set(page, guard)
    early.use(guard.call)
  }

  /** A tab of the call has a new page. */
  #came(): void {
    this.#arrivals++
    if (this.#isOut && !this.#over && !this.#job.signal.aborted) this.#guardAgain()
  }

  #warn(): void {
    if (!this.#hasWarned) log.warn('the browser did not take the guard for new pages in time, so they get it a moment after they begin')
    this.#hasWarned = true
  }

  async #endEarly(page: Page): Promise<void> {
    const early = this.#early.get(page)
    this.#early.delete(page)
    await early?.end()
  }

  /** No new document gets the guard from now on. The pages stay known, so that the end of the call takes the guard out of them. */
  #endAllEarly(): void {
    for (const early of this.#early.values()) void early.end()
  }

  /**
   * Whether the guard of this call is in the page. With `isPage` also whether a new page of the tab has it from its
   * beginning while the guard is out.
   */
  guards(page: Page, isPage = false): boolean {
    return this.#guards.has(page) || (isPage && this.#isOut && this.#early.get(page)?.isOver === false)
  }

  /** The time that the user has taken for questions in this call so far. */
  get askedMs(): number {
    return this.#askedMs
  }

  /** Makes sure that every frame has the guard, before each action. */
  async arm(): Promise<void> {
    const arm = async ([page, guard]: [Page, Guard]): Promise<void> => {
      try {
        await guard.arm()
      } catch (error) {
        // The other tabs come and go without the call.
        if (page === this.#page) throw error
      }
    }
    await this.#step(() => Promise.all([...this.#guards].map(arm)))
  }

  /** Also guards a tab that a page of this call has opened. */
  adopt(page: Page): void {
    this.#sending.watch(page)
    if (!this.asks || this.#over) return
    this.#watched.set(page, new Happenings<never>(page, () => false))
    if (!this.#isOut) this.#guard(page)
  }

  /** Stops to guard a tab that this call has opened. An open question about its page is over. */
  async letGo(page: Page): Promise<void> {
    this.#lettingGo.add(page)
    const guard = this.#guards.get(page)
    const call = this.#early.get(page)?.call
    this.#guards.delete(page)
    if (this.#asking?.page === page) this.#asking.end.abort(new EndedError('stale', 'approval_stale', STALE))
    // First, so that no document gets the guard when nobody takes it out any more.
    await this.#endEarly(page)
    if (guard) await guard.end()
    // A new page can have the guard from its beginning although the call has none in the tab.
    else if (typeof call === 'number') for (const frame of page.frames()) callIfThere(frame, 'disarm', call).catch(() => {})
    this.#watched.get(page)?.stop()
    this.#watched.delete(page)
    this.#lettingGo.delete(page)
  }

  /**
   * For the time in which the user solves a challenge. With `isUsers` the page belongs to the user, so the
   * guard comes out of all tabs of the call. It would hold the forms that the user sends. Else it goes back
   * in. The user is asked about what was held until now, except for the form of the challenge itself.
   * The guard only comes out right after `isStill` has said that the challenge is still there. A new page in a tab of
   * the call brings it back.
   * Returns true when the page can be another one after that. The guard is in every tab of the call then. With
   * `isUsers`, false says that it is out.
   */
  async handOver(isUsers: boolean, settle: () => Promise<void>, isStill: () => Promise<boolean | undefined>): Promise<boolean> {
    if (!this.asks) return false
    if (this.#isOut) {
      if (isUsers) return false
      this.#guardAgain()
    }
    if (!isUsers && this.#isNew) {
      this.#isNew = false
      // The action that waited goes on right after this.
      await this.arm()
    }
    // The form that the user has allowed goes out first. Then the user is asked about the next one.
    if (!isUsers && this.#allowed?.isHeld) return false
    // Until then a submit can still come from the last action.
    if (isUsers) await this.#step(() => sleep(this.lingerMs))
    if (isUsers) await this.#dropAllowed()
    let hasAsked = false
    for (;;) {
      const { asked, sent } = await this.#askAboutHeld(settle, false)
      if (sent) this.#sentInWait = true
      if (asked) hasAsked = true
      if (!isUsers) return hasAsked
      // A form that went out in this round can lead to another one.
      await this.#step(() => sleep(this.lingerMs))
      const arrivals = this.#arrivals
      // The challenge can be over by now, or the page is another one. Then the guard stays and the caller looks again.
      if (!(await isStill()) || this.#arrivals !== arrivals) return true
      this.#isOut = true
      const guards = [...this.#guards.values()]
      this.#guards.clear()
      const areOut = await this.#step(() => Promise.all(guards.map((guard) => guard.leave())))
      // A page that came in that time has brought the guard back.
      if (!this.#isOut) return true
      if (areOut.every(Boolean)) {
        for (const early of this.#early.values()) early.narrow()
        return false
      }
      // One has held another form since the question whether there is any.
      this.#guardAgain()
    }
  }

  #guardAgain(): void {
    this.#isOut = false
    this.#isNew = true
    for (const page of [this.#page, ...this.#watched.keys()]) if (!page.isClosed() && !this.#lettingGo.has(page)) this.#guard(page)
  }

  /** What the user has allowed goes with the guard. The page can have sent it by itself until now. */
  async #dropAllowed(): Promise<void> {
    if (!this.#allowed) return
    const { frame, id, passed } = this.#allowed
    // What goes out while the page is with the user can come from the user.
    await this.#read(frame, this.#wasHanded ? 'settle' : 'park', id)
    if (await this.#soon(passed)) this.#sentInWait = this.#hadPassed = true
    else if (!this.#wasHanded) {
      const later = callPage(frame, 'parkedPassed').catch(() => null)
      void later.then((has) => this.#noteSent(has))
      this.#parked = { frame, passed: later }
    }
    this.#allowed = null
    this.#wasOut = true
  }

  /** The page is with the user from now on. What the page sends then can come from the user. */
  async handed(): Promise<void> {
    this.#wasHanded = true
    await this.#unpark(false)
  }

  /**
   * Ends the watch over the form that was allowed when the guard came out. With `holds`, which is only for one
   * that was held before, it is held again if the page has not sent it. Returns whether it is.
   */
  async #unpark(holds: boolean): Promise<boolean> {
    if (!this.#parked) return false
    const { frame, passed } = this.#parked
    this.#parked = null
    const state = await this.#read(frame, 'unpark', holds)
    // A page that has left can have sent it before.
    if (state === 'sent' || (state !== 'held' && (await this.#soon(passed)))) this.#sentInWait = this.#hadPassed = true
    return state === 'held'
  }

  /** Does something in the page that can lead to a submit. */
  async input<T>(work: () => Promise<T>): Promise<T> {
    this.#lastInput = this.#inputBegan = performance.now()
    if (this.#allowed) this.#allowed.isPressed = true
    try {
      return await work()
    } finally {
      this.#lastInput = performance.now()
    }
  }

  /**
   * The same for what can make a page send data without a form: a move of the mouse, a key, a press of the mouse
   * button, a turn of the wheel, a choice and a file. A focus is none of these. `frame` is where it is done, if the
   * call knows it from this alone. `sends` is what `sends` or `keySends` said about it.
   */
  async sendingInput<T>(work: () => Promise<T>, { frame, sends = false }: { frame?: Frame | null; sends?: boolean } = {}): Promise<T> {
    if (frame) this.#sending.worksIn(frame)
    return this.#sending.input(() => this.input(work), sends)
  }

  /** The page has a file of the user. Many pages send it at once and often to a host for files. */
  noteFile(): void {
    this.#sending.notePress()
  }

  /** What a click at this point of the frame hits. */
  async at(frame: Frame, point: Point): Promise<Hit> {
    return this.#judge(await this.#search(frame, point, (frame, { x, y }) => callPage(frame, 'at', x, y)))
  }

  /** What this key hits. */
  async focused(key: string): Promise<Hit> {
    return this.#judge(await this.#searchFocus(key))
  }

  #searchFocus(key: string): Promise<Hit> {
    return this.#search(this.#page.mainFrame(), { x: 0, y: 0 }, (frame) => callPage(frame, 'focused', key))
  }

  /** Whether the press of what was found counts as sending. When the page does not say which texts it has, it can have one. Never fails. */
  async sends(hit: Hit): Promise<boolean> {
    return isSending(this.asks ? hit : ((await this.#forNote(() => this.#count(hit))) ?? hit))
  }

  /** The same for a key when nothing has looked at what it hits. Without an answer nobody knows, so the key counts. */
  async keySends(key: string): Promise<boolean> {
    const hit = await this.#forNote(async () => this.#count(await this.#searchFocus(key)))
    return hit === null || isSending(hit)
  }

  /**
   * Looks at a press only for what an error would say about it. Whatever goes wrong here is no reason to hold the
   * press. When the call has ended, the next step says so. Null without an answer in time.
   */
  async #forNote(look: () => Promise<Hit>): Promise<Hit | null> {
    let hit: Hit | null = null
    const looking = look().then((found) => {
      hit = found
    })
    await within(looking, NOTE_LIMIT_MS).catch(() => {})
    return hit
  }

  /** Without questions nothing depends on the fields. */
  async #judge(hit: Hit): Promise<Hit> {
    return this.asks ? this.#count(hit) : hit
  }

  /** A press sends nothing while no field of the tab has a text that counts. */
  async #count(hit: Hit): Promise<Hit> {
    if (hit.kind !== 'press' || hit.allowed) return hit
    const { frame, inPart } = hit
    const nothing: Hit = { ...hit, kind: 'other' }
    const count = this.#countOptions(frame.page())
    const [own, { fields, gone }] = await Promise.all([this.#read(frame, 'counted', count, true), this.#countBeside(frame, count)])
    // Without the answer nobody knows whether there is a text, so the press must not go on.
    if (!own && !this.#leaves(frame.page())) throw noAnswer()
    if (own) this.#presses.looked(frame, own.fields)
    if (!own?.fields.length && fields.size === 0 && gone.size === 0) return nothing
    if (!inPart) return hit
    const isExempt = await this.#withElements(frame, fields, (elements, areAll) => this.#read(frame, 'isExempt', count, elements, gone.size > 0 || !areAll))
    return isExempt ? nothing : hit
  }

  /** A tab that the call has opened has its own numbers for its presses. */
  #countOptions(page: Page): CountOptions {
    return page === this.#page ? this.#presses.countOptions(page.url()) : { press: null, hasMoved: false, hasSent: false }
  }

  /**
   * The fields that count in all frames of the page except this one. A frame inside of the page that does
   * not answer has none. With `mustAnswer` the page itself has to.
   */
  async #countBeside(frame: Frame, count: CountOptions, mustAnswer = true): Promise<Beside> {
    const found = new Map<Frame, CountedFields>()
    const frames = frame.page().frames().filter((one) => one !== frame && !isOfService(one))
    const answers = await Promise.all(frames.map((one) => this.#read(one, 'counted', count, false)))
    for (const [n, one] of frames.entries()) {
      const answer = answers[n]
      if (answer) this.#presses.looked(one, answer.fields)
      if (answer && answer.fields.length > 0) found.set(one, answer)
      if (!answer && mustAnswer && one === frame.page().mainFrame() && !this.#leaves(frame.page())) throw noAnswer()
    }
    const hasGone = frame.page() === this.#page && this.#presses.hasGone
    const gone = hasGone ? this.#presses.gone(count, await this.#read(this.#page.mainFrame(), 'documentId')) : new Map<Frame, CountedFields>()
    return { count, fields: found, gone }
  }

  /**
   * Does something with the elements of this frame that have fields inside of them. `areAll` is false when
   * other fields are not inside of this frame.
   */
  async #withElements<T>(frame: Frame, fields: Map<Frame, CountedFields>, work: (elements: ElementHandle[], areAll: boolean) => Promise<T>): Promise<T> {
    const inner = new Set<Frame>()
    let areInside = true
    for (let one of fields.keys()) {
      for (let around = one.parentFrame(); around && around !== frame; around = one.parentFrame()) one = around
      if (one.parentFrame() === frame) inner.add(one)
      else areInside = false
    }
    const elements: ElementHandle[] = []
    try {
      for (const one of inner) {
        // One that is gone by now has no place in the page.
        const finding = one.frameElement().then((element) => void elements.push(element))
        await this.#step(() => this.waits.answers(one, finding).catch(() => false))
      }
      return await work([...elements], areInside && elements.length === inner.size)
    } finally {
      for (const element of elements) element.dispose().catch(() => {})
    }
  }

  /** The engine is about to type into this frame. The page can remove it with the text at any key. */
  async noteTyping(frame: Frame): Promise<void> {
    this.#sending.worksIn(frame)
    const main = this.#page.mainFrame()
    if (frame !== main) this.#presses.writes(frame, await this.#read(main, 'documentId'))
  }

  /** The engine has written into this frame. */
  async noteTyped(frame: Frame): Promise<void> {
    if (frame === this.#page.mainFrame()) return
    const counted = await this.#read(frame, 'counted', this.#countOptions(this.#page), false)
    if (!counted) return
    if (counted.fields.some(({ byAgent }) => byAgent)) await this.noteTyping(frame)
    this.#presses.looked(frame, counted.fields)
  }

  /** Remembers the field with the focus and what it holds, right before a key. Null when the page does not answer. */
  async beforeKey(): Promise<Focused | null> {
    const main = this.#page.mainFrame()
    let frame: Frame | null = main
    while (frame && !isServiceFrame(frame)) {
      const found: Awaited<ReturnType<PageTools['beforeKey']>> | null = await this.#read(frame, 'beforeKey', this.lastPress)
      if (found === null) return null
      if (found !== 'frame') {
        this.#sending.worksIn(frame)
        return { frame, hasField: found === 'field', documentId: frame === main ? null : await this.#read(main, 'documentId') }
      }
      frame = await innerFrame(frame, this.#step).catch((error: unknown) => {
        if (error instanceof ApiError) throw error
        return null
      })
    }
    return null
  }

  /** Marks that field when the key wrote into it or when the page took its text. */
  async afterKey(key: string, focused: Focused | null): Promise<void> {
    // The user has allowed this key, so what it did to the field needs no other question.
    if (!focused || this.#allowed || this.#hadPassed) return
    const { frame, hasField, documentId } = focused
    const hasChanged = await this.#read(frame, 'afterKey', key)
    // A frame that went away at the key has the character with it.
    if (hasField && frame.isDetached() && ([...key].length === 1 || key === 'Space')) this.#presses.writes(frame, documentId)
    else if (hasChanged) await this.noteTyped(frame)
  }

  /** The number of the last press that the user allowed in this tab. */
  get lastPress(): number | null {
    return this.#countOptions(this.#page).press
  }

  /** Where the field with the focus is, when turning the wheel over it would change its value. */
  wheelField(): Promise<Box | null> {
    return wheelField(this.#page, this.#step)
  }

  /**
   * Asks the user about the submit or the press that was found last in the frame. When this resolves, the
   * guard lets that one pass once.
   */
  async approve({ frame }: Hit): Promise<void> {
    // What the user did with the page before this question is no part of its answer.
    this.#wasHanded = false
    this.#allowed = await this.#askAbout(frame, await this.#countBeside(frame, this.#countOptions(frame.page())))
  }

  /**
   * The last look before the button or the key goes down. Fails when anything differs from what the user
   * was asked about.
   */
  async confirm({ frame }: Hit): Promise<void> {
    if (!this.#allowed) throw this.stale()
    const { id, addresses, beside } = this.#allowed
    const press = this.#presses.next()
    const others = [...new Set([...beside.fields.keys(), ...frame.page().frames()])].filter((one) => one !== frame && !isOfService(one))
    const [now, isSame, ...areSame] = await Promise.all([
      this.#addresses(frame),
      this.#read(frame, 'confirm', id, press),
      ...others.map(async (one) => {
        const fields = beside.fields.get(one)
        // One that does not answer had nothing in the question either.
        return (await this.#read(one, 'confirmCounted', beside.count, fields?.hash ?? null, press)) ?? !fields
      }),
    ])
    if (now?.join('\n') !== addresses || !isSame || !areSame.every(Boolean)) throw this.stale()
    this.#presses.began(press, this.#page.url(), [frame, ...beside.fields.keys()], beside.gone.keys())
  }

  /**
   * `gone`: the error when there is nothing to ask about any more. With `inWait` the question is taken back when its
   * form goes away while the user is asked. A frame that only gives no answer in time still has its form then, and the
   * form is not held any more. So that ends the action.
   */
  async #askAbout(frame: Frame, beside: Beside, gone = (): ApiError => this.stale(), inWait = false): Promise<Allowed> {
    const others = new Map([...beside.fields, ...beside.gone])
    let isLate = false
    const late = (): void => {
      isLate = true
    }
    const question = await this.#withElements(frame, beside.fields, (elements) => this.#readInTime(late, frame, 'question', beside.count, elements))
    // A frame that has said that the form is gone may be late with the rest.
    const before = await this.#addresses(frame, question ? late : undefined)
    const secrets = await this.#secrets(frame.page(), question && before ? late : undefined)
    // One that was late can be gone by now, and its form with it.
    if (!question || !before || !secrets) throw inWait && isLate && !this.#isGoing(frame) ? lost() : gone()
    const [page, inside] = before
    const { id, facts, hash } = question
    const { summary, url } = await submitSummary(withFields(facts, others, secrets), page, inside, new Slices(this.#step))
    const key = facts.post ? pressKeyOf([...before, hash, ...[...others.values()].map((one) => one.hash)]) : null
    if (key !== null && this.#presses.isDenied(key)) throw deniedBefore()
    const document = await this.#read(frame.page().mainFrame(), 'documentId')
    if (document !== null) this.#askedIn.add(document)
    // Another call can have begun on this page.
    if (!this.guards(frame.page())) throw this.stale()
    const leftMs = inWait ? (this.#leftMs ?? undefined) : undefined
    if (leftMs !== undefined && leftMs <= 0) throw notAnswered()
    const asking = { page: frame.page(), end: new AbortController() }
    this.#asking = asking
    if (inWait) void this.#watchForm(asking, frame, id)
    const began = performance.now()
    try {
      await this.#job.offTheClock(() => this.#ask(summary, url, asking.page, asking.end.signal, leftMs))
      this.#leftMs = this.#answerMs
    } catch (error) {
      if (error instanceof TakenBack && this.#leftMs !== null) this.#leftMs -= performance.now() - began
      if (key !== null && error instanceof ApiError && error.code === 'approval_denied') this.#presses.deny(key)
      throw error
    } finally {
      this.#askedMs += performance.now() - began
      this.#asking = null
    }
    // The user has allowed what the question showed and nothing else.
    const after = await this.#addresses(frame)
    if (!after || after.join('\n') !== before.join('\n')) throw this.stale()
    if (!(await this.#read(frame, 'allow', id, [...others.values()].flatMap(({ letters }) => letters)))) throw this.stale()
    // Asked for now, because a page that has left can't tell any more what it got.
    const passed = callPage(frame, 'passed', id).catch(() => null)
    void passed.then((has) => this.#noteSent(has))
    return { frame, id, passed, isPressed: false, addresses: before.join('\n'), beside, isHeld: false }
  }

  /** Takes the question back when the page does not hold its form any more. Never rejects. */
  async #watchForm(asking: Asking, frame: Frame, id: number): Promise<void> {
    while (this.#asking === asking) {
      // Without a limit and not with `#read`: a frame that is slow now would get less time to take the answer. A page
      // that says nothing can still hold the form.
      const isAsking = await callPage(frame, 'asks', id).catch(() => null)
      if (isAsking === false || frame.isDetached() || asking.page.isClosed()) return asking.end.abort(new TakenBack())
      await sleep(HELD_LOOK_MS, undefined, { ref: false })
    }
  }

  #noteSent(has: boolean | 'out' | null): void {
    if (has) this.#sent = true
    if (has === 'out') this.#hasEscaped = true
  }

  /**
   * The error of an action. After the guard was out, one that says only that the element or the page is gone would
   * hide that the form can have gone out.
   */
  explain(error: unknown): unknown {
    const isGone = error instanceof ApiError && (error.code === 'element_not_found' || error.code === 'page_changed')
    return this.#wasOut && isGone ? this.stale() : error
  }

  /** The error for a page that is not as it was when the user was asked. */
  stale(): ApiError {
    if (this.#hasEscaped) return new ApiError('approval_stale', ESCAPED)
    return new ApiError('approval_stale', !this.#wasOut ? STALE : this.#wasHanded ? UNKNOWN : UNSURE)
  }

  /**
   * Whether the page has already got the submit that the user has allowed last. A page can send its form
   * by itself before the button is pressed, for example when the mouse comes over it.
   */
  async hasPassed(): Promise<boolean> {
    if (!this.#allowed) {
      await this.#unpark(false)
      return this.#hadPassed
    }
    const { frame, id, passed } = this.#allowed
    // The page that comes after a form knows nothing of it.
    return (await this.#read(frame, 'hasPassed', id)) || this.#soon(passed)
  }

  /**
   * Whether a form of this call has gone out, for an error. A page that can't tell any more counts as one
   * that got the form. Also works after the call has ended.
   */
  async hasSent(): Promise<boolean> {
    const allowed = this.#allowed
    if (this.#sent || !allowed) return this.#sent
    // Nothing is allowed any more after this, so the answer stays true.
    callPage(allowed.frame, 'settle', allowed.id).catch(() => {})
    let has: boolean | 'out' | null = null
    const told = allowed.passed.then((value) => {
      has = value
    })
    await within(told, SENT_LIMIT_MS)
    return Boolean(has ?? allowed.isPressed)
  }

  /** Whether the user has allowed a form and the engine does not know that it was held back. */
  get sentForm(): boolean {
    return this.#sent || this.#allowed !== null || this.#wasOut
  }

  /**
   * Ends an action: what the user has allowed is over and the user is asked about each submit that was
   * held. Returns whether a form was sent after a question.
   */
  async finish(settle: () => Promise<void>): Promise<boolean> {
    if (!this.asks) return false
    if (this.#hasLost) throw lost()
    await this.#unpark(false)
    let sent = this.#sentInWait
    this.#sentInWait = this.#wasOut = this.#wasHanded = this.#hadPassed = false
    if (this.#allowed) {
      const { frame, id, passed } = this.#allowed
      const settled = await this.#read(frame, 'settle', id)
      if (settled === 'out') this.#noteSent(settled)
      if (settled) throw this.stale()
      if (await this.#soon(passed)) sent = true
      // A page that the changed form has taken away could only say so before it went.
      if (this.#hasEscaped) throw this.stale()
      this.#allowed = null
    }
    sent = (await this.#askAboutHeld(settle, true)).sent || sent
    // A challenge can have come in there.
    if (this.#sentInWait) sent = true
    this.#sentInWait = false
    return sent
  }

  /**
   * For an action that only waits. What it waits for can come after a form that is held, so the user is asked about
   * one now and not when the action ends. The wait looks for what it waits for before it asks about the next one.
   * `isOver` says whether the wait has what it waits for, when it waits for something on the page. Returns whether
   * somebody was asked or a challenge had to pass.
   */
  async whileWaiting(settle: () => Promise<void>, isOver?: () => Promise<boolean>): Promise<boolean> {
    if (!this.asks) return false
    let isHolding = false
    const looking = this.#holding().then((frame) => {
      isHolding = frame !== null
    })
    // A page that hangs has no limit of its own, so the next look asks it again.
    await within(looking, HOLDING_LIMIT_MS)
    if (!isHolding) return false
    // The page can still be loading. The question shows it as it is after that.
    await settle()
    // It can have come with the form, after the last look for it. After a yes the page would be gone, so the user is
    // asked at the end of the action.
    if (await isOver?.()) return false
    const { asked, sent, waited } = await this.#askAboutHeld(settle, true, true)
    if (sent) this.#sentInWait = true
    return asked || waited
  }

  /**
   * Asks the user about each submit that was held and lets it go out when the user allows it. Nobody is
   * asked about the form that a challenge sends by itself. With `handsOver` its page is given to the user.
   * With `inWait` it returns after one question and a form that is gone before its answer ends nothing. `waited` says
   * whether it had to wait for the end of a challenge.
   */
  async #askAboutHeld(settle: () => Promise<void>, handsOver: boolean, inWait = false): Promise<{ asked: boolean; sent: boolean; waited: boolean }> {
    let [asked, sent, waited] = [false, false, false]
    for (;;) {
      const frame = await this.#holding()
      if (!frame) return { asked, sent, waited }
      if (await this.#isOfChallenge(frame.page())) {
        // That lets the form go too.
        if (handsOver) waited = (await this.#passChallenge(frame.page())) || waited
        else await this.#read(frame, 'letGo')
        continue
      }
      const next = await this.#read(frame, 'next')
      if (next === 'lost' && !inWait) throw lost()
      // Back to the wait, which ends at its own time. A page that sends a form and takes it away all the time would
      // keep this loop until the call runs out.
      if (next === 'lost') return { asked, sent, waited }
      if (next !== 'held') continue
      asked = true
      try {
        const beside = await this.#countBeside(frame, this.#countOptions(frame.page()), false)
        this.#allowed = { ...(await this.#askAbout(frame, beside, inWait ? () => new TakenBack() : lost, inWait)), isHeld: true }
      } catch (error) {
        if (!(error instanceof TakenBack)) throw error
        return { asked, sent, waited }
      }
      let hasPassed = false
      if (handsOver) {
        this.#wasHanded = false
        // One can have come while the user was asked. What the user has allowed does not outlast it when the
        // guard came out.
        const hasWaited = await this.#passChallenge(frame.page())
        if (hasWaited && this.#wasOut) {
          // The next round asks again, unless the user got the page. Nobody knows then what has become of the form.
          if (!(await this.#unpark(true)) && !this.#hadPassed) throw this.stale()
          this.#wasOut = this.#hadPassed = false
          continue
        }
        // Over a picture task the guard stays. The page can have sent the form by itself and be gone with it.
        hasPassed = hasWaited && (await this.hasPassed())
      }
      const isSent = hasPassed || (await this.#release(this.#allowed))
      this.#allowed = null
      if (isSent) sent = this.#sent = true
      await settle()
      // The page that came can have what the wait waits for and can be gone after the next question.
      if (inWait) return { asked, sent, waited }
    }
  }

  /** Sends the held form that the user has allowed. Returns false when the browser did not send it. */
  async #release({ frame, id, passed }: Allowed): Promise<boolean> {
    await this.#step(() => this.#giveGesture(frame))
    if (this.#leaves(frame.page())) throw this.stale()
    const outcome = await this.input(() => this.#read(frame, 'release', id))
    if (outcome === 'out') this.#noteSent(outcome)
    // Without an outcome the page has left, with the form or without it.
    if (outcome === 'stale' || outcome === 'out' || (outcome === null && !(await this.#soon(passed)))) throw this.stale()
    return outcome !== 'refused'
  }

  /** The time until nothing that the engine did can lead to a submit any more. */
  get lingerMs(): number {
    return this.asks ? Math.max(0, this.#lastInput + this.#submitMs - performance.now()) : 0
  }

  /**
   * Whether the guard has to stay after the call, for a page that is on its way, that has only just come or whose way
   * has only just ended.
   */
  get stays(): boolean {
    return this.asks && !this.#over && this.#openPages().some((page) => this.#leaves(page) || this.#hasJustCome(page) || this.#hasJustStopped(page))
  }

  #openPages(): Page[] {
    return [...this.#guards.keys()].filter((page) => !page.isClosed())
  }

  /**
   * What a page sends by itself often goes out a moment after it has come. The moment begins when its content is
   * there, because until then its own scripts may not have run.
   */
  #hasJustCome(page: Page): boolean {
    return performance.now() - (this.#watched.get(page)?.loadedAt ?? this.#loadedAt()) < this.#submitMs
  }

  /**
   * A page that changes its mind about where it goes ends one way and begins the next. The browser tells the end
   * first, so a way that has only just ended can still have one behind it.
   */
  #hasJustStopped(page: Page): boolean {
    return performance.now() - (this.#watched.get(page)?.stoppedAt ?? this.#stoppedAt()) < this.#submitMs
  }

  /**
   * Waits while the guard has to stay. A page that comes before `stayMs` is over keeps it until `submitMs` after its
   * content is there, but no longer than `submitMs` after that limit. `stayMs` counts from the signal of the call
   * when that fired before, so that the work that was left then does not add to it. Nothing here is a step of the
   * call: its signal can fire when the client goes away right after the answer, and the guard stays then too.
   */
  async #stay(): Promise<void> {
    if (!this.stays) return
    let lookedAt = performance.now()
    const limit = Math.min(lookedAt, this.#abortedAt) + this.#stayMs
    const isInTime = (now: number): boolean => now < limit || (now < limit + this.#submitMs && this.#openPages().some((page) => this.#hasJustCome(page)))
    while (this.stays && isInTime(performance.now())) {
      await sleep(STAY_STEP_MS)
      if (performance.now() - lookedAt < STAY_LOOK_MS) continue
      await this.#freeChallenge()
      lookedAt = performance.now()
    }
    await this.#freeChallenge()
  }

  /** Lets the form go that a challenge sends by itself after the call, as `#askAboutHeld` does during it. Never rejects. */
  async #freeChallenge(): Promise<void> {
    const free = async (page: Page): Promise<void> => {
      const main = page.mainFrame()
      if (!(await callPage(main, 'holds'))) return
      if (await this.#isOfChallenge(page, (name) => callPage(main, name), (work) => work())) await callPage(main, 'letGo')
    }
    const pages = this.#openPages().filter((page) => !this.#leaves(page))
    await Promise.all(pages.map((page) => within(free(page).catch(() => {}), STAY_LIMIT_MS)))
  }

  /**
   * Takes the guard out of every frame when `lingerMs` is over and no page needs it any more. What it has held by then
   * is not sent.
   */
  async end(): Promise<void> {
    await sleep(this.lingerMs)
    await this.#stay()
    this.#over = true
    const expecting = this.#expecting
    if (expecting && !this.asks) await within(callPage(expecting, 'unexpect').catch(() => {}), END_LIMIT_MS)
    if (this.#parked) await within(callPage(this.#parked.frame, 'unpark', false).catch(() => {}), END_LIMIT_MS)
    // A page that is with the user can still have the early guard without the other one.
    await Promise.all([...new Set([...this.#guards.keys(), ...this.#early.keys()])].map((page) => this.letGo(page)))
  }

  // Forms, for the call that fills one

  /** Whether all of them are in one form. */
  async oneForm(elements: ElementHandle[]): Promise<boolean> {
    const frames = await this.#step(() => Promise.all(elements.map((element) => element.ownerFrame())))
    const [frame] = frames
    if (!frame || frames.some((other) => other !== frame)) return false
    return this.#step(() => callPage(frame, 'oneForm', elements))
  }

  async defaultButton(field: ElementHandle): Promise<ElementHandle | null> {
    return this.#step(async () => findInPage(await frameOf(field), 'defaultButton', field))
  }

  /** Looks at the button that is to send the form of the field. Null when it is not in that form. */
  async button(field: ElementHandle, button: ElementHandle): Promise<Hit | null> {
    const [frame, other] = await this.#step(() => Promise.all([field.ownerFrame(), button.ownerFrame()]))
    if (!frame || frame !== other) return null
    const { foreign, ...found } = await this.#step(() => callPage(frame, 'button', field, button))
    return foreign ? null : { ...found, frame }
  }

  /**
   * Watches the form of the field. The function that comes back ends that and says whether a submit of
   * the form has reached the page.
   */
  async expect(field: ElementHandle): Promise<() => Promise<boolean>> {
    const frame = await this.#step(() => frameOf(field))
    this.#expecting = frame
    await this.#step(() => callPage(frame, 'expect', field, this.asks))
    const reached = callPage(frame, 'expected').catch(() => false)
    // With the guard, that knows better what has gone out.
    if (!this.asks) void reached.then((has) => this.#noteSent(has))
    return async () => {
      await this.#read(frame, 'unexpect')
      this.#expecting = null
      return this.#soon(reached)
    }
  }

  /** What a page that has just left has said. False when it has said nothing. */
  async #soon(answer: Promise<boolean | 'out' | null>): Promise<boolean> {
    let result = false
    const answered = answer.then((value) => {
      result = value === true
    })
    await this.#step(() => within(answered, LOOK_MS))
    return result
  }

  /**
   * Looks in the frame and goes on in the frames inside of it. Fails when it gets to the frame of a
   * challenge service, because what is done there is up to the user.
   */
  async #search(start: Frame, from: Point, look: (frame: Frame, point: Point) => Promise<Found>): Promise<Hit> {
    let [frame, point] = [start, from]
    for (;;) {
      mustNotBeService(frame, this.hasWindow)
      const found = await this.#step(() => look(frame, point))
      if (found.kind !== 'frame') return { ...found, frame }
      const inner = await innerFrame(frame, this.#step)
      if (!inner) return { ...found, kind: 'other', frame }
      frame = inner
      point = found.point ?? point
    }
  }

  /** The first frame in which a submit is held. All are asked at the same time. */
  async #holding(): Promise<Frame | null> {
    const pages = [...this.#guards.keys()].filter((page) => !this.#leaves(page))
    const frames = pages.flatMap((page) => page.frames()).filter((frame) => !isPartOfService(frame))
    const answers = await Promise.all(frames.map((frame) => this.#read(frame, 'holds')))
    return frames.find((_frame, n) => answers[n]) ?? null
  }

  /**
   * Whether the page is a challenge that sends its form by itself. It has to be younger than the last thing
   * that the engine did: a form in a page that got a click or a key can be the effect of that. A page in which the
   * user was already asked about a form was an ordinary one before. After the call, `ask` and `step` are others.
   */
  async #isOfChallenge(
    page: Page,
    ask = (name: 'age' | 'documentId'): Promise<number | null> => this.#read(page.mainFrame(), name),
    step: Step = this.#step,
  ): Promise<boolean> {
    const since = performance.now() - this.#inputBegan
    const age = await ask('age')
    if (age === null || age >= since) return false
    const document = await ask('documentId')
    if (document !== null && this.#askedIn.has(document)) return false
    const kind = await step(() => lookForChallenge(page))
    return Boolean(kind && takesWholePage(kind))
  }

  #leaves(page: Page): boolean {
    return this.#watched.get(page)?.leaving ?? this.#isLeaving()
  }

  /**
   * The values of the secret fields in all frames of the page. Null when the page itself does not answer. `late` is
   * called for the page itself.
   */
  async #secrets(page: Page, late?: () => void): Promise<string[] | null> {
    const main = page.mainFrame()
    const frames = page.frames().filter((frame) => !isPartOfService(frame))
    const answers = await Promise.all(frames.map((frame) => this.#readInTime(frame === main ? late : undefined, frame, 'secrets')))
    if (!answers[frames.indexOf(main)]) return null
    return answers.flatMap((secrets) => secrets ?? [])
  }

  /** The addresses of the page and of the frame as they are right now. `late` is called for each of the two. */
  async #addresses(frame: Frame, late?: () => void): Promise<[string, string] | null> {
    const main = frame.page().mainFrame()
    const page = await this.#readInTime(late, main, 'address')
    const inside = frame === main ? page : await this.#readInTime(late, frame, 'address')
    return page === null || inside === null ? null : [page, inside]
  }

  /** Whether the document of the frame is gone or about to go. */
  #isGoing(frame: Frame): boolean {
    if (frame.isDetached() || frame.page().isClosed() || this.#leaves(frame.page())) return true
    for (let one: Frame | null = frame; one; one = one.parentFrame()) if (isMoving(one)) return true
    return false
  }

  /** Null when the page is gone or on its way to another one, in which case it does not answer. */
  #read<N extends keyof PageTools>(frame: Frame, name: N, ...args: Parameters<PageTools[N]>): Promise<Awaited<ReturnType<PageTools[N]>> | null> {
    return this.#readInTime(undefined, frame, name, ...args)
  }

  /** The same. Calls `late` when the document is still there and has only not answered in time. */
  async #readInTime<N extends keyof PageTools>(
    late: (() => void) | undefined,
    frame: Frame,
    name: N,
    ...args: Parameters<PageTools[N]>
  ): Promise<Awaited<ReturnType<PageTools[N]>> | null> {
    let result: Awaited<ReturnType<PageTools[N]>> | null = null
    try {
      // Asked inside of the step: one that throws at once would leave the failure of the question to nobody.
      const isInTime = await this.#step(() => {
        const reading = callPage(frame, name, ...args).then((value) => {
          result = value
        })
        return this.waits.answers(frame, reading, { isLeaving: () => this.#leaves(frame.page()) })
      })
      if (!isInTime && !this.#isGoing(frame)) late?.()
      return result
    } catch (error) {
      if (error instanceof ApiError) throw error
      return null
    }
  }

  /**
   * The browser lets a page open a tab only right after a person did something. The user has just said
   * yes, so a form that opens its answer in a new tab may do that.
   */
  async #giveGesture(frame: Frame): Promise<void> {
    const page = frame.page()
    const context = page.context()
    // Only a frame of another site has a session of its own.
    const protocol = await context.newCDPSession(frame).catch(() => context.newCDPSession(page))
    try {
      const { frameTree } = await protocol.send('Page.getFrameTree')
      const { executionContextId: contextId } = await protocol.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id })
      await protocol.send('Runtime.evaluate', { expression: '0', contextId, userGesture: true })
    } finally {
      await protocol.detach()
    }
  }
}

function isSending({ kind }: Hit): boolean {
  return kind === 'submit' || kind === 'press'
}

/** What the question shows of all frames. */
function withFields(facts: SubmitFacts, others: Map<Frame, CountedFields>, secrets: string[]): SubmitFacts {
  const added = [...others].flatMap(([frame, { fields }]) => fields.map((field) => ({ ...field, frame: frame.url() })))
  const more = [...others.values()].reduce((sum, one) => sum + one.more, facts.more) + Math.max(0, added.length - MAX_ADDED)
  return { ...facts, fields: [...facts.fields, ...added.slice(0, MAX_ADDED)], more, secrets: [...facts.secrets, ...secrets] }
}

function deniedBefore(): ApiError {
  return new ApiError(
    'approval_denied',
    'The user did not allow this press a moment ago, so nothing was pressed and the user was not asked again. Ask the user before you try again. The same press can be asked about again one minute after the no.',
  )
}

function noAnswer(): ApiError {
  return new ApiError('frame_unreachable', 'The page did not answer, so nothing was pressed. Read the content and try again.')
}

async function frameOf(element: ElementHandle): Promise<Frame> {
  const frame = await element.ownerFrame()
  if (!frame) throw new Error('the frame is gone')
  return frame
}

// The places that use the next two texts know different things: something differs, something is gone, no answer came in
// time or another call has the tab. So neither text names one cause. The first sentence says nothing about sending,
// because the error of a call that had sent a form before keeps only that one.
export const STALE =
  'The form or the page did not stay the same during this call, or the engine could not check that. This call sent nothing after that. A script of the page can have sent the data or can still send it. Read the content again before you try again.'

const ESCAPED =
  'The page changed the form after the user was asked and the engine could not hold it back, so the changed form can have been sent. Read the content before you do anything else.'

const UNKNOWN =
  'The page was with the user because of a check, so the engine does not know whether the form that the user had allowed was sent. Read the content before you do anything else.'

const UNSURE =
  'A check came up after the user had allowed the form, so the engine does not know whether the form was sent. Read the content before you do anything else.'

/** The user can have been asked about that form and have allowed it, when a challenge came after the answer. */
export function lost(): ApiError {
  return new ApiError(
    'approval_stale',
    'The page tried to send a form that did not stay the same or that the engine could not check. The engine did not let that form go. A script of the page can have sent the data or can still send it. Read the content, then decide how to go on.',
  )
}
