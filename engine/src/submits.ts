import { setTimeout as sleep } from 'node:timers/promises'
import type { ElementHandle, Frame, Page } from 'patchright'
import { ApiError } from './api/errors.ts'
import { FRAME_LIMIT_MS, Guard, LOOK_MS } from './guard.ts'
import { Happenings } from './happenings.ts'
import type { Box, Point } from './human.ts'
import type { Job, Step } from './jobs.ts'
import { callPage, findInPage } from './page-call.ts'
import type { Found, PageTools } from './page-tools.ts'
import type { SubmitSummary } from './submit-summary.ts'
import { submitSummary } from './submit-summary.ts'
import { within } from './time.ts'
import { withoutQuery } from './urls.ts'

const END_LIMIT_MS = 1_000

/** What an action is about to hit and in which frame. */
export type Hit = Found & { frame: Frame }

/** A submit that the user has allowed. `passed` resolves to true when the page got it. */
interface Allowed {
  frame: Frame
  passed: Promise<boolean>
}

interface Options {
  page: Page
  /** The setting of the profile. Without it nothing is guarded and nobody is asked. */
  asks: boolean
  step: Step
  job: Job
  /** How long after an input a submit still counts as its effect. */
  submitMs: number
  /** Resolves when the user allows the submit. */
  ask: (summary: SubmitSummary, url: string) => Promise<void>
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
  readonly #page: Page
  readonly #step: Step
  readonly #job: Job
  readonly #submitMs: number
  readonly #ask: Options['ask']
  readonly #isLeaving: () => boolean
  /** For the tab of the call and the tabs that it has opened. */
  readonly #guards = new Map<Page, Guard>()
  /** What tells whether an opened tab is leaving. */
  readonly #watched = new Map<Page, Happenings<never>>()
  /** What the user has allowed and the action has not finished yet. */
  #allowed: Allowed | null = null
  /** The frame that watches for the submit of a form. */
  #expecting: Frame | null = null
  /** When the engine did something in the page for the last time. */
  #lastInput = -Infinity
  #over = false

  constructor({ page, asks, step, job, submitMs, ask, isLeaving }: Options) {
    this.asks = asks
    this.#page = page
    this.#step = step
    this.#job = job
    this.#submitMs = submitMs
    this.#ask = ask
    this.#isLeaving = isLeaving
    if (asks) this.#guards.set(page, new Guard({ page, isLeaving }))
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
    const happenings = new Happenings<never>(page, () => false)
    this.#watched.set(page, happenings)
    this.#guards.set(page, new Guard({ page, isLeaving: () => happenings.leaving }))
  }

  /** Stops to guard a tab that this call has opened. Returns false when its page did not answer. */
  async letGo(page: Page): Promise<boolean> {
    const guard = this.#guards.get(page)
    this.#guards.delete(page)
    const isDone = (await guard?.end()) ?? true
    this.#watched.get(page)?.stop()
    this.#watched.delete(page)
    return isDone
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
  async wheelField(): Promise<Box | null> {
    let [frame, x, y] = [this.#page.mainFrame(), 0, 0]
    for (;;) {
      const field = await this.#step(() => callPage(frame, 'wheelField'))
      if (!field) return null
      const { isFrame, left, top, right, bottom } = field
      if (!isFrame) return { left: x + left, top: y + top, right: x + right, bottom: y + bottom }
      const inner = await this.#innerFrame(frame)
      if (!inner) return null
      ;[frame, x, y] = [inner, x + left, y + top]
    }
  }

  /**
   * Asks the user about the submit that was found last in the frame. When this resolves, the guard lets
   * that one pass once.
   */
  async approve({ frame }: Hit): Promise<void> {
    this.#allowed = await this.#askAbout(frame)
  }

  async #askAbout(frame: Frame): Promise<Allowed> {
    const facts = await this.#read(frame, 'question')
    const before = await this.#addresses(frame)
    if (!facts || !before) throw stale()
    const [page, inside] = before
    await this.#job.offTheClock(() => this.#ask(submitSummary(facts, page, inside), withoutQuery(page)))
    // The user has allowed what the question showed and nothing else.
    const after = await this.#addresses(frame)
    if (!after || after.join('\n') !== before.join('\n')) throw stale()
    if (!(await this.#read(frame, 'allow'))) throw stale()
    // Asked for now, because a page that has left can't tell any more what it got.
    return { frame, passed: callPage(frame, 'passed').catch(() => false) }
  }

  /**
   * Ends an action: what the user has allowed is over and the user is asked about each submit that was
   * held. Returns whether a form was sent after a question.
   */
  async finish(settle: () => Promise<void>): Promise<boolean> {
    if (!this.asks) return false
    let sent = false
    if (this.#allowed) {
      const { frame, passed } = this.#allowed
      this.#allowed = null
      if (await this.#read(frame, 'settle')) throw stale()
      sent = await this.#soon(passed)
    }
    for (;;) {
      const frame = await this.#nextHeld()
      if (!frame) return sent
      const { passed } = await this.#askAbout(frame)
      await this.#step(() => this.#giveGesture(frame))
      if (this.#leaves(frame)) throw stale()
      const outcome = await this.input(() => this.#read(frame, 'release'))
      // Without an outcome the page has left, with the form or without it.
      if (outcome === 'stale' || (outcome === null && !(await this.#soon(passed)))) throw stale()
      if (outcome !== 'refused') sent = true
      await settle()
    }
  }

  /** The time until nothing that the engine did can lead to a submit any more. */
  get lingerMs(): number {
    return this.asks ? Math.max(0, this.#lastInput + this.#submitMs - performance.now()) : 0
  }

  /**
   * Takes the guard out of every frame when `lingerMs` is over. What it has held by then is not sent.
   * Resolves to the tabs whose page did not answer, so that it may still have the guard.
   */
  async end(): Promise<Page[]> {
    await sleep(this.lingerMs)
    this.#over = true
    const expecting = this.#expecting
    if (expecting && !this.asks) await within(callPage(expecting, 'unexpect').catch(() => {}), END_LIMIT_MS)
    const pages = [...this.#guards.keys()]
    const done = await Promise.all(pages.map((page) => this.letGo(page)))
    return pages.filter((_page, n) => !done[n])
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
      const inner = await this.#innerFrame(frame)
      if (!inner) return { ...found, kind: 'other', frame }
      frame = inner
      point = found.point ?? point
    }
  }

  /** The frame that was found last in this one. */
  #innerFrame(frame: Frame): Promise<Frame | null> {
    return this.#step(async () => {
      const element = await findInPage(frame, 'inner')
      const inner = await element?.contentFrame()
      await element?.dispose()
      return inner ?? null
    })
  }

  async #nextHeld(): Promise<Frame | null> {
    for (const page of this.#guards.keys()) {
      for (const frame of page.frames()) if (!this.#leaves(frame) && (await this.#read(frame, 'next'))) return frame
    }
    return null
  }

  #leaves(frame: Frame): boolean {
    return (this.#guards.get(frame.page())?.isLeaving ?? this.#isLeaving)()
  }

  /** The addresses of the page and of the frame as they are right now. */
  async #addresses(frame: Frame): Promise<[string, string] | null> {
    const main = frame.page().mainFrame()
    const page = await this.#read(main, 'address')
    const inside = frame === main ? page : await this.#read(frame, 'address')
    return page === null || inside === null ? null : [page, inside]
  }

  /** Null when the page is gone or on its way to another one, in which case it does not answer. */
  async #read<N extends keyof PageTools>(frame: Frame, name: N): Promise<Awaited<ReturnType<PageTools[N]>> | null> {
    let result: Awaited<ReturnType<PageTools[N]>> | null = null
    const reading = callPage(frame, name, ...([] as unknown as Parameters<PageTools[N]>)).then((value) => {
      result = value
    })
    const end = frame === this.#page.mainFrame() ? Infinity : Date.now() + FRAME_LIMIT_MS
    try {
      await this.#step(async () => {
        while (!(await within(reading, LOOK_MS))) if (this.#leaves(frame) || Date.now() > end) return
      })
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

export function stale(): ApiError {
  return new ApiError(
    'approval_stale',
    'The form or the page changed after the user was asked. Nothing was sent. Read the content again, then try again.',
  )
}
