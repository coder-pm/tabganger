import type { ElementHandle, Frame, JSHandle, Page } from 'patchright'
import { ApiError } from './api/errors.ts'
import type { Job, Step } from './jobs.ts'
import type { Point } from './human.ts'
import type { Found, PageTools } from './page-tools.ts'
import { PAGE_TOOLS, TOOLS_KEY } from './page-tools.ts'
import type { SubmitSummary } from './submit-summary.ts'
import { submitSummary } from './submit-summary.ts'
import { within } from './time.ts'
import { withoutQuery } from './urls.ts'

const ARM_TRIES = 3
/** A frame other than the main one that does not answer in this time is not waited for. */
const FRAME_LIMIT_MS = 2_000
const END_LIMIT_MS = 3_000
const LOOK_MS = 100

type Tools = JSHandle<PageTools>

/** What an action is about to hit and in which frame. */
export type Hit = Found & { frame: Frame }

interface Options {
  page: Page
  /** The setting of the profile. Without it nothing is guarded and nobody is asked. */
  asks: boolean
  step: Step
  job: Job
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
  readonly #ask: Options['ask']
  readonly #isLeaving: () => boolean
  /** The frames that have the guard. */
  readonly #guarded = new Map<Frame, Tools>()
  /** What the user has allowed and the action has not finished yet. */
  #allowed: { frame: Frame; tools: Tools; sends: boolean } | null = null
  #over = false

  constructor({ page, asks, step, job, ask, isLeaving }: Options) {
    this.asks = asks
    this.#page = page
    this.#step = step
    this.#job = job
    this.#ask = ask
    this.#isLeaving = isLeaving
    // A page or a frame can come in the middle of an action.
    if (asks) page.on('framenavigated', this.#arrived)
  }

  /** Puts the guard into every frame. Repeated before each action, because frames and shadow roots come and go. */
  async arm(): Promise<void> {
    if (!this.asks) return
    await this.#step(() => Promise.all(this.#page.frames().map((frame) => this.#untilArmed(frame))))
  }

  /** What a click at this point of the frame hits. */
  at(frame: Frame, point: Point): Promise<Hit> {
    return this.#search(frame, point, (tools, { x, y }) => tools.evaluate((tools, [x, y]) => tools.at(x, y), [x, y] as const))
  }

  /** What this key hits. */
  focused(key: string): Promise<Hit> {
    return this.#search(this.#page.mainFrame(), { x: 0, y: 0 }, (tools) => tools.evaluate((tools, key) => tools.focused(key), key))
  }

  /**
   * Asks the user about the submit that was found last in the frame. When this resolves, the guard lets
   * that one pass once.
   */
  async approve({ frame, sends }: Pick<Hit, 'frame' | 'sends'>): Promise<void> {
    const tools = await this.#step(() => toolsOf(frame))
    const facts = await this.#read(frame, tools, (tools) => tools.question())
    const before = await this.#addresses(frame)
    if (!facts || !before) throw stale()
    const [page, inside] = before
    await this.#job.offTheClock(() => this.#ask(submitSummary(facts, page, inside), withoutQuery(page)))
    // The user has allowed what the question showed and nothing else.
    const after = await this.#addresses(frame)
    if (!after || after.join('\n') !== before.join('\n')) throw stale()
    if (!(await this.#read(frame, tools, (tools) => tools.allow()))) throw stale()
    this.#allowed = { frame, tools, sends }
  }

  /**
   * Ends an action: what the user has allowed is over and the user is asked about each submit that was
   * held. Returns whether a form was sent after a question.
   */
  async finish(settle: () => Promise<void>): Promise<boolean> {
    if (!this.asks) return false
    let sent = false
    if (this.#allowed) {
      const { frame, tools, sends } = this.#allowed
      this.#allowed = null
      // A page that is gone or leaves has sent it.
      sent = (await this.#read(frame, tools, (tools) => tools.settle())) ?? sends
    }
    for (;;) {
      const held = await this.#nextHeld()
      if (!held) return sent
      await this.approve({ ...held, sends: true })
      this.#allowed = null
      await this.#step(() => this.#giveGesture(held.frame))
      if (this.#isLeaving()) throw stale()
      if ((await this.#read(held.frame, held.tools, (tools) => tools.release())) !== false) sent = true
      await settle()
    }
  }

  /**
   * Takes the guard out of every frame. Resolves to false when a page did not answer, so that it may
   * still have it.
   */
  async end(): Promise<boolean> {
    this.#over = true
    if (!this.asks) return true
    this.#page.off('framenavigated', this.#arrived)
    const ended = Promise.allSettled([...this.#guarded.values()].map((tools) => tools.evaluate((tools) => tools.disarm())))
    const end = Date.now() + END_LIMIT_MS
    // While the tab leaves, the browser keeps this for later: it runs when the page stays after all.
    while (!(await within(ended, LOOK_MS)) && !this.#isLeaving()) if (Date.now() > end) return false
    return true
  }

  // Forms, for the call that fills one

  /** Whether all of them are in one form. */
  async oneForm(elements: ElementHandle[]): Promise<boolean> {
    const frames = await this.#step(() => Promise.all(elements.map((element) => element.ownerFrame())))
    const [frame] = frames
    if (!frame || frames.some((other) => other !== frame)) return false
    return this.#step(async () => (await toolsOf(frame)).evaluate((tools, nodes) => tools.oneForm(nodes), elements))
  }

  async defaultButton(field: ElementHandle): Promise<ElementHandle | null> {
    const tools = await this.#toolsFor(field)
    return this.#step(async () => (await tools.evaluateHandle((tools, node) => tools.defaultButton(node), field)).asElement() as ElementHandle | null)
  }

  /** Looks at the button that is to send the form of the field. Null when it belongs to another form. */
  async button(field: ElementHandle, button: ElementHandle): Promise<Hit | null> {
    const [frame, other] = await this.#step(() => Promise.all([field.ownerFrame(), button.ownerFrame()]))
    if (!frame || frame !== other) return null
    const tools = await this.#toolsFor(field)
    const { foreign, ...found } = await this.#step(() => tools.evaluate((tools, [field, button]) => tools.button(field, button), [field, button] as const))
    return foreign ? null : { ...found, frame }
  }

  async isInvalid(field: ElementHandle, button: ElementHandle | null): Promise<boolean> {
    const tools = await this.#toolsFor(field)
    return this.#step(() => tools.evaluate((tools, [field, button]) => tools.isInvalid(field, button), [field, button] as const))
  }

  async #toolsFor(element: ElementHandle): Promise<Tools> {
    return this.#step(async () => {
      const frame = await element.ownerFrame()
      if (!frame) throw new Error('the frame is gone')
      return toolsOf(frame)
    })
  }

  /** Looks in the frame and goes on in the frames inside of it. */
  async #search(start: Frame, from: Point, look: (tools: Tools, point: Point) => Promise<Found>): Promise<Hit> {
    let [frame, point] = [start, from]
    for (;;) {
      const tools = await this.#step(() => toolsOf(frame))
      const found = await this.#step(() => look(tools, point))
      if (found.kind !== 'frame') return { ...found, frame }
      const inner = await this.#step(async () => (await tools.evaluateHandle((tools) => tools.inner())).asElement()?.contentFrame())
      if (!inner) return { ...found, kind: 'other', frame }
      frame = inner
      point = found.point ?? point
    }
  }

  readonly #arrived = (frame: Frame): void => void this.#armFrame(frame)

  async #untilArmed(frame: Frame): Promise<void> {
    const armed = this.#armFrame(frame)
    // While the page leaves, it does not answer and still has the guard.
    if (!(await this.#answers(frame, armed))) return
    if (!(await armed)) throw new Error('a frame did not take the guard')
  }

  /** Waits for a frame. Returns false when it is not worth waiting any longer. */
  async #answers(frame: Frame, work: Promise<unknown>): Promise<boolean> {
    const end = frame === this.#page.mainFrame() ? Infinity : Date.now() + FRAME_LIMIT_MS
    while (!(await within(work, LOOK_MS))) if (this.#isLeaving() || Date.now() > end) return false
    return true
  }

  /** Never rejects. Returns false when the frame is there and has no guard. */
  async #armFrame(frame: Frame): Promise<boolean> {
    for (let n = 0; n < ARM_TRIES; n++) {
      try {
        const tools = await toolsOf(frame)
        // A frame that answers after the call must not get a guard that nobody takes away.
        if (this.#over) return true
        this.#guarded.set(frame, tools)
        await tools.evaluate((tools) => tools.arm())
        // Finds the forms in closed shadow roots too.
        await frame.$$eval(
          'form',
          (forms, key) => (globalThis as unknown as Record<symbol, PageTools | undefined>)[Symbol.for(key)]?.watch(forms),
          TOOLS_KEY,
        )
        return true
      } catch {
        // The frame is changing, so it is asked again, or it is gone.
        if (frame.isDetached() || this.#page.isClosed()) return true
      }
    }
    return false
  }

  async #nextHeld(): Promise<{ frame: Frame; tools: Tools } | null> {
    for (const frame of this.#page.frames()) {
      if (this.#isLeaving()) return null
      const tools = this.#guarded.get(frame)
      if (tools && (await this.#read(frame, tools, (tools) => tools.next()))) return { frame, tools }
    }
    return null
  }

  /** The addresses of the page and of the frame as they are right now. */
  async #addresses(frame: Frame): Promise<[string, string] | null> {
    const address = async (one: Frame): Promise<string | null> =>
      this.#read(one, await this.#step(() => toolsOf(one).catch(() => null)), () => String((globalThis as unknown as { location: unknown }).location))
    const main = this.#page.mainFrame()
    const page = await address(main)
    const inside = frame === main ? page : await address(frame)
    return page === null || inside === null ? null : [page, inside]
  }

  /** Null when the page is gone or on its way to another one, in which case it does not answer. */
  async #read<T>(frame: Frame, tools: Tools | null, look: (tools: PageTools) => T): Promise<T | null> {
    if (!tools) return null
    let result: T | null = null
    const reading = tools.evaluate(look).then((value) => {
      result = value
    })
    try {
      return (await this.#step(() => this.#answers(frame, reading))) ? result : null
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
    const context = this.#page.context()
    // Only a frame of another site has a session of its own.
    const protocol = await context.newCDPSession(frame).catch(() => context.newCDPSession(this.#page))
    try {
      const { frameTree } = await protocol.send('Page.getFrameTree')
      const { executionContextId: contextId } = await protocol.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id })
      await protocol.send('Runtime.evaluate', { expression: '0', contextId, userGesture: true })
    } finally {
      await protocol.detach()
    }
  }
}

function toolsOf(frame: Frame): Promise<Tools> {
  return frame.evaluateHandle<PageTools>(PAGE_TOOLS)
}

export function stale(): ApiError {
  return new ApiError(
    'approval_stale',
    'The form or the page changed while the user was asked. Nothing was sent. Read the content again, then try again.',
  )
}
