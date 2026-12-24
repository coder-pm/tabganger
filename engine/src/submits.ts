import { setTimeout as sleep } from 'node:timers/promises'
import type { ElementHandle, Frame, Page } from 'patchright'
import { ApiError, EndedError } from './api/errors.ts'
import { isServiceFrame } from './challenge.ts'
import { FrameWaits, LOOK_MS } from './frame-waits.ts'
import { Guard } from './guard.ts'
import { Happenings } from './happenings.ts'
import type { Box, Point } from './human.ts'
import type { Job, Step } from './jobs.ts'
import { callPage, findInPage } from './page-call.ts'
import type { Found, PageTools } from './page-tools.ts'
import { Slices } from './slices.ts'
import type { SubmitSummary } from './submit-summary.ts'
import { submitSummary } from './submit-summary.ts'
import { within } from './time.ts'
import { shownAddress } from './urls.ts'
import { innerFrame, wheelField } from './wheel-field.ts'

const END_LIMIT_MS = 1_000
/** How long a page may take to say what the guard has held while the clock of the call stands still. */
const HELD_LIMIT_MS = 3_000

/** What an action is about to hit and in which frame. */
export type Hit = Found & { frame: Frame }

/** A submit that the user has allowed. `passed` resolves to true when the page got it. */
interface Allowed {
  frame: Frame
  /** The number of the question in the page. */
  id: number
  passed: Promise<boolean>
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
  step: Step
  job: Job
  /** How long after an input a submit still counts as its effect. */
  submitMs: number
  /** Resolves when the user allows the submit in this page. The signal withdraws the question. */
  ask: (summary: SubmitSummary, url: string, page: Page, signal: AbortSignal) => Promise<void>
  /** The most that a wait for the user can add to the time of the call: for an answer and for a challenge. */
  waitMs: () => number
  /** Whether the tab is on its way to another page. */
  isLeaving: () => boolean
}

/**
 * Keeps a call from sending a form that the user has not allowed. It says what a click or a key is
 * about to hit, so that the user is asked before. And it guards every frame: a submit that comes in
 * another way is stopped there and the user is asked then.
 */
export class Submits {
  readonly asks: boolean
  readonly waits: FrameWaits
  readonly #page: Page
  readonly #step: Step
  readonly #job: Job
  readonly #submitMs: number
  readonly #ask: Options['ask']
  readonly #waitMs: () => number
  readonly #isLeaving: () => boolean
  /** For the tab of the call and the tabs that it has opened. */
  readonly #guards = new Map<Page, Guard>()
  /** What tells whether an opened tab is leaving. */
  readonly #watched = new Map<Page, Happenings<never>>()
  /** What the user has allowed and the action has not finished yet. */
  #allowed: Allowed | null = null
  #asking: Asking | null = null
  /** A form has gone out in this call. */
  #sent = false
  /** The frame that watches for the submit of a form. */
  #expecting: Frame | null = null
  /** When the engine did something in the page for the last time. */
  #lastInput = -Infinity
  /** The user has the page for themselves, so no tab of the call has the guard. */
  #isOut = false
  /** A form has gone out while the call waited for the user and no action has told that yet. */
  #sentInWait = false
  #over = false

  constructor({ page, asks, step, job, submitMs, ask, waitMs, isLeaving }: Options) {
    this.asks = asks
    this.waits = new FrameWaits(page.mainFrame())
    this.#page = page
    this.#step = step
    this.#job = job
    this.#submitMs = submitMs
    this.#ask = ask
    this.#waitMs = waitMs
    this.#isLeaving = isLeaving
    if (asks) this.#guard(page)
  }

  #guard(page: Page): void {
    // A page that waits for its next one can't be reached any more. So this has every wait in it that can
    // still come and not only the one that is under way.
    const until = (): number => Date.now() + this.#job.remainingMs + this.#waitMs() + this.#submitMs
    this.#guards.set(page, new Guard({ page, isLeaving: () => this.#leaves(page), until, waits: this.waits }))
  }

  /** Whether the guard of this call is in the page. */
  guards(page: Page): boolean {
    return this.#guards.has(page)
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
    if (!this.asks || this.#over) return
    this.#watched.set(page, new Happenings<never>(page, () => false))
    if (!this.#isOut) this.#guard(page)
  }

  /** Stops to guard a tab that this call has opened. An open question about its page is over. */
  async letGo(page: Page): Promise<void> {
    const guard = this.#guards.get(page)
    this.#guards.delete(page)
    if (this.#asking?.page === page) this.#asking.end.abort(new EndedError('stale', 'approval_stale', STALE))
    await guard?.end()
    this.#watched.get(page)?.stop()
    this.#watched.delete(page)
  }

  /**
   * For the time in which the user solves a challenge. With `isUsers` the page belongs to the user, so the
   * guard comes out of all tabs of the call. It would hold the forms that the user sends. Else it goes back
   * in. The user is asked about what was held until now. Returns whether there was something.
   */
  async handOver(isUsers: boolean, settle: () => Promise<void>): Promise<boolean> {
    if (!this.asks) return false
    if (this.#isOut) {
      if (!isUsers) {
        this.#isOut = false
        for (const page of [this.#page, ...this.#watched.keys()]) if (!page.isClosed()) this.#guard(page)
        // The action that waited goes on right after this.
        await this.arm()
      }
      return false
    }
    // Until then a submit can still come from the last action.
    if (isUsers) await this.#step(() => sleep(this.lingerMs))
    const { asked, sent } = await this.#askAboutHeld(settle, HELD_LIMIT_MS)
    if (sent) this.#sentInWait = true
    if (!isUsers) return asked
    this.#isOut = true
    // It goes with the guard.
    this.#allowed = null
    const guards = [...this.#guards.values()]
    this.#guards.clear()
    await this.#step(() => Promise.all(guards.map((guard) => guard.end())))
    return asked
  }

  /** Does something in the page that can lead to a submit. */
  async input<T>(work: () => Promise<T>): Promise<T> {
    this.#lastInput = performance.now()
    try {
      return await work()
    } finally {
      this.#lastInput = performance.now()
    }
  }

  /** What a click at this point of the frame hits. */
  at(frame: Frame, point: Point): Promise<Hit> {
    return this.#search(frame, point, (frame, { x, y }) => callPage(frame, 'at', x, y))
  }

  /** What this key hits. */
  focused(key: string): Promise<Hit> {
    return this.#search(this.#page.mainFrame(), { x: 0, y: 0 }, (frame) => callPage(frame, 'focused', key))
  }

  /** Where the field with the focus is, when turning the wheel over it would change its value. */
  wheelField(): Promise<Box | null> {
    return wheelField(this.#page, this.#step)
  }

  /**
   * Asks the user about the submit that was found last in the frame. When this resolves, the guard lets
   * that one pass once.
   */
  async approve({ frame }: Hit): Promise<void> {
    this.#allowed = await this.#askAbout(frame)
  }

  /** `gone`: the error when there is nothing to ask about any more. */
  async #askAbout(frame: Frame, gone = stale): Promise<Allowed> {
    const question = await this.#read(frame, 'question')
    const before = await this.#addresses(frame)
    if (!question || !before) throw gone()
    const [page, inside] = before
    const { id, facts } = question
    const summary = await submitSummary(facts, page, inside, new Slices(this.#step))
    // Another call can have begun on this page.
    if (!this.guards(frame.page())) throw stale()
    const asking = { page: frame.page(), end: new AbortController() }
    this.#asking = asking
    try {
      await this.#job.offTheClock(() => this.#ask(summary, shownAddress(page), asking.page, asking.end.signal))
    } finally {
      this.#asking = null
    }
    // The user has allowed what the question showed and nothing else.
    const after = await this.#addresses(frame)
    if (!after || after.join('\n') !== before.join('\n')) throw stale()
    if (!(await this.#read(frame, 'allow', id))) throw stale()
    // Asked for now, because a page that has left can't tell any more what it got.
    const passed = callPage(frame, 'passed', id).catch(() => false)
    void passed.then((has) => this.#noteSent(has))
    return { frame, id, passed }
  }

  #noteSent(has: boolean): void {
    if (has) this.#sent = true
  }

  /**
   * Whether the page has already got the submit that the user has allowed last. A page can send its form
   * by itself before the button is pressed, for example when the mouse comes over it.
   */
  async hasPassed(): Promise<boolean> {
    if (!this.#allowed) return false
    const { frame, id, passed } = this.#allowed
    return (await this.#read(frame, 'hasPassed', id)) ?? this.#soon(passed)
  }

  /** Whether a form of this call has gone out, for an error. Also works after the call has ended. */
  async hasSent(): Promise<boolean> {
    if (this.#allowed && !this.#sent) await within(this.#allowed.passed, LOOK_MS)
    return this.#sent
  }

  /**
   * Ends an action: what the user has allowed is over and the user is asked about each submit that was
   * held. Returns whether a form was sent after a question.
   */
  async finish(settle: () => Promise<void>): Promise<boolean> {
    if (!this.asks) return false
    let sent = this.#sentInWait
    this.#sentInWait = false
    if (this.#allowed) {
      const { frame, id, passed } = this.#allowed
      if (await this.#read(frame, 'settle', id)) throw stale()
      if (await this.#soon(passed)) sent = true
      this.#allowed = null
    }
    return (await this.#askAboutHeld(settle)).sent || sent
  }

  /** Asks the user about each submit that was held and lets it go out when the user allows it. */
  async #askAboutHeld(settle: () => Promise<void>, limitMs?: number): Promise<{ asked: boolean; sent: boolean }> {
    let [asked, sent] = [false, false]
    for (;;) {
      const frame = await this.#nextHeld(limitMs)
      if (!frame) return { asked, sent }
      asked = true
      this.#allowed = await this.#askAbout(frame, lost)
      const { id, passed } = this.#allowed
      await this.#step(() => this.#giveGesture(frame))
      if (this.#leaves(frame.page())) throw stale()
      const outcome = await this.input(() => this.#read(frame, 'release', id))
      // Without an outcome the page has left, with the form or without it.
      if (outcome === 'stale' || (outcome === null && !(await this.#soon(passed)))) throw stale()
      this.#allowed = null
      if (outcome !== 'refused') sent = this.#sent = true
      await settle()
    }
  }

  /** The time until nothing that the engine did can lead to a submit any more. */
  get lingerMs(): number {
    return this.asks ? Math.max(0, this.#lastInput + this.#submitMs - performance.now()) : 0
  }

  /** Takes the guard out of every frame when `lingerMs` is over. What it has held by then is not sent. */
  async end(): Promise<void> {
    await sleep(this.lingerMs)
    this.#over = true
    const expecting = this.#expecting
    if (expecting && !this.asks) await within(callPage(expecting, 'unexpect').catch(() => {}), END_LIMIT_MS)
    await Promise.all([...this.#guards.keys()].map((page) => this.letGo(page)))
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
  async #soon(answer: Promise<boolean>): Promise<boolean> {
    let result = false
    const answered = answer.then((value) => {
      result = value
    })
    await this.#step(() => within(answered, LOOK_MS))
    return result
  }

  /** Looks in the frame and goes on in the frames inside of it. */
  async #search(start: Frame, from: Point, look: (frame: Frame, point: Point) => Promise<Found>): Promise<Hit> {
    let [frame, point] = [start, from]
    for (;;) {
      const found = await this.#step(() => look(frame, point))
      if (found.kind !== 'frame') return { ...found, frame }
      const inner = await innerFrame(frame, this.#step)
      if (!inner) return { ...found, kind: 'other', frame }
      frame = inner
      point = found.point ?? point
    }
  }

  async #nextHeld(limitMs = Infinity): Promise<Frame | null> {
    for (const page of this.#guards.keys()) {
      for (const frame of page.frames()) {
        if (this.#leaves(page) || isServiceFrame(frame)) continue
        let next: 'held' | 'lost' | 'none' | null = null
        const reading = this.#read(frame, 'next').then((value) => {
          next = value
        })
        if (limitMs === Infinity) await reading
        else await this.#step(() => within(reading, limitMs))
        if (next === 'held') return frame
        if (next === 'lost') throw lost()
      }
    }
    return null
  }

  #leaves(page: Page): boolean {
    return this.#watched.get(page)?.leaving ?? this.#isLeaving()
  }

  /** The addresses of the page and of the frame as they are right now. */
  async #addresses(frame: Frame): Promise<[string, string] | null> {
    const main = frame.page().mainFrame()
    const page = await this.#read(main, 'address')
    const inside = frame === main ? page : await this.#read(frame, 'address')
    return page === null || inside === null ? null : [page, inside]
  }

  /** Null when the page is gone or on its way to another one, in which case it does not answer. */
  async #read<N extends keyof PageTools>(frame: Frame, name: N, ...args: Parameters<PageTools[N]>): Promise<Awaited<ReturnType<PageTools[N]>> | null> {
    let result: Awaited<ReturnType<PageTools[N]>> | null = null
    const reading = callPage(frame, name, ...args).then((value) => {
      result = value
    })
    try {
      await this.#step(() => this.waits.answers(frame, reading, { isLeaving: () => this.#leaves(frame.page()) }))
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

async function frameOf(element: ElementHandle): Promise<Frame> {
  const frame = await element.ownerFrame()
  if (!frame) throw new Error('the frame is gone')
  return frame
}

const STALE = 'The form or the page changed after the user was asked. Nothing was sent. Read the content again, then try again.'

export function stale(): ApiError {
  return new ApiError('approval_stale', STALE)
}

function lost(): ApiError {
  return new ApiError(
    'approval_stale',
    'The page tried to send a form and changed it before the user could be asked, so this form was not sent. Read the content, then decide how to go on.',
  )
}
