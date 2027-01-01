import { setTimeout as sleep } from 'node:timers/promises'
import type { ElementHandle, Frame, Page } from 'patchright'
import { ApiError, GaveUpError } from './api/errors.ts'
import { askPage } from './ask-page.ts'
import { isOfService, isServiceFrame } from './challenge.ts'
import { errorFields } from './errors.ts'
import { isBesideService } from './frame-moves.ts'
import type { PassChallenge } from './handoff.ts'
import type { Point, Random, Size } from './human.ts'
import { between, isOver, keyPauses, mousePath, pointBeside, wheelSteps } from './human.ts'
import type { Job, Step } from './jobs.ts'
import { needsShift } from './keys.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import { callPage } from './page-call.ts'
import type { Pointer } from './pointer.ts'
import type { Hit, Submits } from './submits.ts'
import { within } from './time.ts'

/** A tab that closes fails the browser calls a moment before the news arrives. */
export const NEWS_MS = 250
/** The client of the MCP server knows these words. */
export const TEXT_TOO_LONG = 'The text is too long for the time that is left. Send a larger timeoutMs or split the text. Nothing was typed.'
const AIM_TRIES = 3
/** The least time one key takes on its way to the page. */
const KEY_COST_MS = 2
/** Shorter pauses than this are kept on average. The timer is not exact enough for each of them. */
const EXACT_PAUSE_MS = 20
const POLL_MS = 10
/** A page that is drawn says within this time whether an element stands still. */
const DRAWN_MS = 150
/** How long the engine compares the places of an element on a page that is not drawn. */
const UNDRAWN_MS = 50
/** How long a page on the way of the mouse may take to answer. After that the mouse goes on. */
const MOVE_LIMIT_MS = 500
/** Kept from the time of a call for the answer after a question about an element that was not ready. A call that runs out of time loses its tab. */
const LOOK_SPARE_MS = 100
/** A wait for a drawn frame that took this long or longer gets a line in the log. */
const LONG_WAIT_MS = 1_000
/** How long the page may take to say whether it is hidden. After that the line in the log does not have it. */
const HIDDEN_LIMIT_MS = 100

/** For a click that has waited as long as a click may. More time for the call would not change that. */
export const NOT_DRAWN_AT_ALL = 'The browser did not draw the page in this time, so nothing was clicked. Try again.'
/** The tools of the MCP server leave out the sentence that names timeoutMs. */
export const NOT_DRAWN = `${NOT_DRAWN_AT_ALL} A larger timeoutMs can help.`

/** The keys of the browser library for names that differ from ours or from system to system. */
const KEY_PRESSES: Record<string, string> = {
  'Meta+A': 'ControlOrMeta+a',
  'Control+A': 'ControlOrMeta+a',
}

type State = 'visible' | 'enabled' | 'editable' | 'stable'

const NOT_READY: Record<State, string> = {
  visible: 'The element is not visible. Wait for it or read the content again, then try again.',
  enabled: 'The element is disabled. Do first what the page needs to enable it, then try again.',
  editable: 'The element can not be edited, because it is disabled or read only. Choose another one.',
  stable: 'The element does not stop moving. Wait a moment, then try again.',
}
const HIDDEN_OR_MOVING = 'The element is hidden or does not stop moving. The page was too busy to say which. Wait a moment or read the content again, then try again.'
/** The tools of the MCP server leave out a sentence that names timeoutMs, so it has one of its own. */
export const TOO_LITTLE_TIME = 'The element is hidden or does not stop moving. The call had too little time left to see which. Read the content again, then try again. A larger timeoutMs can help.'

/** The part of an element in the page that the functions here use. */
interface PageNode {
  getBoundingClientRect(): Point & Size
  getClientRects(): Iterable<Point & Size>
  scrollIntoView(how: { behavior: 'instant'; block: 'nearest' | 'center'; inline: 'nearest' | 'center' }): void
}

/** In the page: where an element was and whether the page has drawn a frame since. */
interface PlaceMark {
  hasDrawn: boolean
  was: string
  now(): string
}

/** In the page. An element can be a form, whose fields take the place of its own functions and properties. */
declare const Node: { prototype: object }
declare const Element: { prototype: PageNode }
declare const getComputedStyle: (node: PageNode) => { borderLeftWidth: string; borderTopWidth: string }
declare const requestAnimationFrame: (work: () => void) => number
declare const self: { parent: unknown }

/** Where a click goes. All places are in CSS pixels. */
export interface ClickSpot {
  frame: Frame
  element: ElementHandle
  /** In the window. */
  point: Point
  /** The same point from the inner edge of the border of the element. */
  position: Point
  /** Where the element was when the point was chosen. */
  box: Point
}

/** A frame of the page that the engine has asked for. */
interface DrawnFrame {
  /** Becomes true when the frame comes, also when nobody waits for it. */
  hasCome: boolean
  came: Promise<void>
}

interface HandOptions {
  pointer: Pointer
  step: Step
  job: Job
  limits: Limits
  random: Random
  submits: Submits
  passChallenge: PassChallenge
  /** Whether the tab is on its way to another page. */
  isLeaving: () => boolean
  /** Goes up when a frame goes to another page or another place of its page. */
  navigations: () => number
}

/** Moves the mouse and presses the keys of one tab at the pace of a person. */
export class Hand {
  readonly #page: Page
  readonly #pointer: Pointer
  readonly #step: Step
  readonly #job: Job
  readonly #limits: Limits
  readonly #random: Random
  readonly #submits: Submits
  readonly #passChallenge: PassChallenge
  readonly #isLeaving: () => boolean
  readonly #navigations: () => number
  /** The element that was typed into and what `#navigations` said when it was still there. */
  #here: { element: ElementHandle; navigations: number } | null = null

  constructor({ pointer, step, job, limits, random, submits, passChallenge, isLeaving, navigations }: HandOptions) {
    this.#page = pointer.page
    this.#pointer = pointer
    this.#step = step
    this.#job = job
    this.#limits = limits
    this.#random = random
    this.#submits = submits
    this.#passChallenge = passChallenge
    this.#isLeaving = isLeaving
    this.#navigations = navigations
  }

  async click(element: ElementHandle): Promise<void> {
    try {
      await this.#click(element)
    } catch (error) {
      // Once the page has sent the allowed form by itself, nothing is allowed any more and the button is not
      // pressed. The page can also have changed or left because of that.
      if (!(await this.#submits.hasPassed())) throw error
    }
  }

  async #click(element: ElementHandle): Promise<void> {
    // Asked first, so that on a page that is drawn the frame has come by the time the element is ready.
    const drawn = this.#askForFrame()
    await this.ready(element, 'enabled')
    const frame = await this.with(element, () => element.ownerFrame())
    if (!frame) throw elementGone()
    await this.#waitForFrame(element, drawn)
    let [asked, waited] = [false, false]
    for (let n = 0; n < AIM_TRIES; n++) {
      // The user can have sent the form in the wait, with the page that the element was in.
      if (waited) await this.#mustBeThere(element)
      await this.bring(element)
      const spot = await this.#aim(frame, element)
      const first = spot && (await this.#checkClick(spot))
      if (!spot || !first) continue
      if (asked && !first.allowed) throw this.#submits.stale()
      if (this.#mustAsk(first)) {
        await this.#submits.approve(first)
        // What the user has allowed does not outlast a challenge that took the page. The next try asks again.
        if (await this.#passChallenge()) {
          if (await this.#submits.hasPassed()) return
          waited = true
          continue
        }
        asked = true
      }
      await this.#moveTo(spot.point)
      // The page can have changed while the mouse was on its way.
      await this.#submits.arm()
      const last = await this.#checkClick(spot)
      if (!last) continue
      if (asked && !last.allowed) throw this.#submits.stale()
      // A button can become one that sends the form when the mouse is over it. The next try asks.
      if (this.#mustAsk(last)) continue
      if (last.allowed) await this.#submits.confirm(last)
      return this.#pressButton(spot, last, drawn)
    }
    throw notReady('stable')
  }

  async #mustBeThere(element: ElementHandle): Promise<void> {
    let isThere = false
    try {
      // An element that the page has taken out still answers.
      isThere = await this.with(element, () => element.evaluate((node: PageNode) => Reflect.get(Node.prototype, 'isConnected', node) as boolean))
    } catch (error) {
      if (error instanceof ApiError && error.code !== 'element_not_found') throw error
    }
    if (!isThere) throw this.#submits.stale()
  }

  /**
   * Every click comes through here twice: when its point is chosen and again right before the button
   * goes down. Returns what is at the point or null when the element is not where it was.
   */
  async #checkClick({ frame, element, point, box }: ClickSpot): Promise<Hit | null> {
    const now = await this.with(element, () => element.boundingBox())
    if (!now || Math.abs(now.x - box.x) >= 1 || Math.abs(now.y - box.y) >= 1) return null
    const inside = await this.with(element, () =>
      element.evaluate((node: PageNode) => {
        const { x, y } = Element.prototype.getBoundingClientRect.call(node)
        return { x, y }
      }),
    )
    const hit = await this.#submits.at(frame, { x: inside.x + point.x - now.x, y: inside.y + point.y - now.y })
    if (hit.kind === 'file') {
      throw new ApiError('bad_request', 'A click on a file input opens a window of the system. Use the action "upload" for it.')
    }
    return hit
  }

  #mustAsk({ kind, allowed }: Hit): boolean {
    return this.#submits.asks && (kind === 'submit' || kind === 'press') && !allowed
  }

  /** Every key comes through here under its one name, as `parseKey` returns it. */
  async pressKey(key: string, holdMs = 0): Promise<void> {
    const isPress = key === 'Enter' || key === 'Space'
    const canSend = this.#submits.asks && isPress
    let sends = false
    // Also fails when the key would go into the check of a service.
    if (canSend || this.#page.frames().some(isServiceFrame)) {
      const hit = await this.#submits.focused(key)
      if (canSend && this.#mustAsk(hit)) {
        if (await this.#approveKey(hit)) return (await this.#submits.hasPassed()) ? undefined : this.pressKey(key, holdMs)
        try {
          const last = await this.#submits.focused(key)
          if (!last.allowed) throw this.#submits.stale()
          await this.#submits.confirm(last)
        } catch (error) {
          // As for a click.
          if (await this.#submits.hasPassed()) return
          throw error
        }
      }
      sends = await this.#submits.sends(hit)
    } else if (isPress) sends = await this.#submits.keySends(key)
    const { keyboard } = this.#page
    const options = { delay: holdMs }
    // A single character may be one that the keyboard has no key for. Only `type` takes those.
    const single = [...key].length === 1 && !needsShift(key)
    const name = needsShift(key) ? `Shift+${key}` : (KEY_PRESSES[key] ?? key)
    await this.#step(() => this.#submits.sendingInput(() => (single ? keyboard.type(key, options) : keyboard.press(name, options)), { sends }))
  }

  /** Returns true when the user had to solve a challenge after the answer. What was allowed may be over then. */
  async #approveKey(hit: Hit): Promise<boolean> {
    const document = await this.#step(() => hit.frame.evaluateHandle('document'))
    try {
      await this.#submits.approve(hit)
      if (!(await this.#passChallenge())) return false
      if (await this.#submits.hasPassed()) return true
      // The key was meant for the page that the user was asked about.
      if (!(await this.#step(() => document.evaluate(() => true).catch(() => false)))) throw this.#submits.stale()
      return true
    } finally {
      document.dispose().catch(() => {})
    }
  }

  /** Presses a key that is meant for the element and for no other page. */
  async pressKeyIn(element: ElementHandle, key: string, holdMs = 0): Promise<void> {
    await this.stay(element)
    await this.pressKey(key, holdMs)
  }

  /**
   * Fails with `page_changed` when the page of the element is gone. While the tab is on its way to
   * another page, waits to see whether it gets there: a download, for example, leaves the page.
   */
  async stay(element: ElementHandle): Promise<void> {
    const end = Date.now() + this.#limits.arriveMs
    while (this.#isLeaving()) {
      if (Date.now() > end) throw pageChanged()
      await this.#step(() => sleep(POLL_MS))
    }
    const navigations = this.#navigations()
    if (this.#here?.element === element && this.#here.navigations === navigations) return
    // Many pages change their address and stay the same.
    if (!(await this.#step(() => element.evaluate(() => true).catch(() => false)))) {
      // A tab that closes looks the same for a moment.
      await this.#step(() => sleep(NEWS_MS))
      throw pageChanged()
    }
    this.#here = { element, navigations }
  }

  /** Every choice in a select comes through here. The browser sets it, because its list is no part of the page. */
  async choose(element: ElementHandle, index: number): Promise<void> {
    await this.ready(element, 'enabled')
    const frame = await this.with(element, () => element.ownerFrame())
    await this.with(element, () => this.#submits.sendingInput(() => element.selectOption({ index }, { timeout: this.#patience() }), { frame }))
  }

  /** Fails at once when the time of the call is not enough for the text. */
  planText(text: string): number[] {
    const pauses = keyPauses([...text].length, this.#random).map((pause) => pause * this.#limits.pace)
    const needed = pauses.reduce((sum, pause) => sum + Math.max(pause, KEY_COST_MS), 0)
    this.needs(needed, TEXT_TOO_LONG)
    return pauses
  }

  /**
   * Types into whatever has the focus in the page of the element. That can be another field by then, as
   * with a code that has a field for each digit. A line break is a new line and never sends a form. With
   * `insertsBreaks` it goes in as text, so that the page gets no key for it. `atBreak` gets what was typed before
   * a line break and what makes the break.
   */
  async typeText(element: ElementHandle, text: string, pauses: number[], insertsBreaks: boolean, atBreak: (typed: string, press: () => Promise<void>) => Promise<void>): Promise<void> {
    let due = performance.now()
    const characters = [...text]
    for (const [n, character] of characters.entries()) {
      await this.#pause(due - performance.now())
      if (await this.#passChallenge('now and then')) {
        await this.stay(element)
        // The user had the mouse and the keyboard.
        await this.focus(element)
        due = performance.now()
      }
      const pause = pauses[n] ?? 0
      const started = performance.now()
      const key = character === '\n' ? 'Shift+Enter' : character === ' ' ? 'Space' : character
      const press = (): Promise<void> => this.pressKeyIn(element, key, pause < EXACT_PAUSE_MS ? 0 : pause * between(0.25, 0.45, this.#random))
      if (character === '\n') await atBreak(characters.slice(0, n).join(''), insertsBreaks ? () => this.#insertBreak(element) : press)
      else await press()
      due = (pause < EXACT_PAUSE_MS ? due : started) + pause
    }
  }

  async #insertBreak(element: ElementHandle): Promise<void> {
    await this.stay(element)
    // Fails when it would go into the check of a service, as for a key.
    if (this.#page.frames().some(isServiceFrame)) await this.#submits.focused('Shift+Enter')
    await this.#step(() => this.#submits.sendingInput(() => this.#page.keyboard.insertText('\n')))
  }

  /** Gives the element the focus if a click has not done that. */
  async focus(element: ElementHandle): Promise<void> {
    const focused = (): Promise<boolean> =>
      this.with(element, async () => {
        const frame = await element.ownerFrame()
        return frame !== null && callPage(frame, 'hasFocus', element)
      })
    if (await focused()) return
    await this.with(element, () => this.#submits.input(() => element.focus()))
    if (!(await focused())) {
      if (await this.with(element, () => needsWindow(element))) {
        throw new ApiError(
          'bad_request',
          'The page has a check of the same site as this frame, such as reCAPTCHA. The engine can type into the frame only while the browser window is in front. Nothing was typed. Ask the user to bring the window of the tab to the front, then repeat the call.',
        )
      }
      throw new ApiError('bad_request', 'The element does not take the focus, so nothing was typed. Choose another one.')
    }
  }

  /**
   * Turns the wheel where the mouse is. Returns false when it can't without changing the value of the
   * field with the focus.
   */
  async turnWheel(distance: number): Promise<boolean> {
    if (!this.#pointer.at) {
      const { width, height } = await this.#window()
      await this.#moveTo({
        x: Math.round(width * between(0.4, 0.6, this.#random)),
        y: Math.round(height * between(0.4, 0.6, this.#random)),
      })
    }
    for (const turn of wheelSteps(distance, this.#random)) {
      await this.#passChallenge('now and then')
      // The page may still be moving from the turn before.
      if (!(await this.#leaveField(2 * Math.abs(turn)))) return false
      await this.#step(() => this.#submits.sendingInput(() => this.#page.mouse.wheel(0, turn)))
      await this.#pause(between(20, 70, this.#random) * this.#limits.pace)
    }
    return true
  }

  /**
   * Moves the mouse off a field whose value the wheel would change: a number or a date with the focus.
   * Also when the page brings the field under the mouse. Returns false when there is no other place.
   */
  async #leaveField(reach: number): Promise<boolean> {
    const field = await this.#submits.wheelField()
    const { at } = this.#pointer
    if (!field || !at) return true
    const window = await this.#window()
    for (const margin of [reach, 0]) {
      if (!isOver(at, field, margin)) return true
      const place = pointBeside(at, field, window, margin)
      if (!place) continue
      await this.#moveTo(place)
      return true
    }
    return false
  }

  /** Asks the page for a frame and does not wait for it. */
  #askForFrame(): DrawnFrame {
    const drawn: DrawnFrame = {
      hasCome: false,
      came: askPage(this.#page, 'new Promise((resolve) => requestAnimationFrame(() => resolve()))').then(() => {
        drawn.hasCome = true
      }),
    }
    // It can fail when nobody waits for it.
    drawn.came.catch(() => {})
    return drawn
  }

  /**
   * The library presses the button only after drawn frames have shown the element, and it waits for them no longer than
   * `readyMs`. A browser that has just started can take seconds until its first frame. So the engine waits here for the
   * frame, for as long as the call can spare. It keeps the time for the press and for its answer. When the frame does not
   * come in that time, the click ends here: a move of the mouse can hold for seconds on a page that is not drawn, and a
   * call that runs out of time loses its tab.
   *
   * A call that can spare less than `readyMs` goes on without a wait. A wait shorter than that of the press would refuse
   * a click that the press would have made. That can still happen a little above this border: without this wait a move
   * of the mouse holds for some seconds on a page that is not drawn, and the press waits after that. A call with a lot of
   * time waits no longer than `drawnMs`, because a page that is not drawn for that long is not worth all the time of a
   * long call.
   */
  async #waitForFrame(element: ElementHandle, { came }: DrawnFrame): Promise<void> {
    const spareMs = this.#job.remainingMs - this.#limits.readyMs - this.#limits.spareMs
    if (spareMs < this.#limits.readyMs) return
    const { drawnMs } = this.#limits
    const began = performance.now()
    const isDrawn = await this.with(element, () => within(came, Math.min(spareMs, drawnMs)))
    const ms = Math.round(performance.now() - began)
    if (!isDrawn) {
      log.warn('the browser did not draw a page before a click', { ms, ...(await this.#hidden()) })
      throw new ApiError('bad_request', spareMs >= drawnMs ? NOT_DRAWN_AT_ALL : NOT_DRAWN)
    }
    if (ms >= LONG_WAIT_MS) log.info('a click waited for the browser to draw the page', { ms, ...(await this.#hidden()) })
  }

  /** For the log: whether the page is hidden. Empty when it does not say so in a moment. */
  async #hidden(): Promise<{ hidden?: boolean }> {
    const answer: { hidden?: boolean } = {}
    const asked = askPage<boolean>(this.#page, `document.visibilityState === 'hidden'`).then(
      (hidden) => (answer.hidden = hidden),
      () => {},
    )
    await this.#step(() => within(asked, HIDDEN_LIMIT_MS))
    return { ...answer }
  }

  /** Scrolls until the element is in the window. */
  async bring(element: ElementHandle): Promise<void> {
    const box = await this.with(element, () => element.boundingBox())
    const { height } = await this.#window()
    const middle = box ? box.y + box.height / 2 : 0
    if (box && (middle < 0 || middle > height)) {
      await this.turnWheel(Math.round(middle - height / 2))
      await this.ready(element, 'stable')
    }
    // For boxes with their own scrollbar and for what the wheel did not reach.
    await this.#scrollTo(element)
  }

  /**
   * The library scrolls in one step, whatever the page says about smooth scrolling, once two drawn frames have shown
   * the element at one place. A page that is not drawn has no frames, so there the engine waits and scrolls itself.
   */
  async #scrollTo(element: ElementHandle): Promise<void> {
    let hasScrolled = false
    const scrolled = this.with(element, () => element.scrollIntoViewIfNeeded({ timeout: this.#patience() }), { isLook: true }).then(
      () => (hasScrolled = true),
      async (error: unknown) => {
        if (!isTimeoutError(error)) throw error
        // An element can hide itself when it comes into view. Waiting for it to stand still would not help then.
        let isVisible = true
        const look = async (): Promise<void> => {
          try {
            isVisible = await this.with(element, () => element.isVisible(), { isLook: true })
            // The library says of an element that the page has removed that it is not visible.
            if (!isVisible && !(await this.with(element, () => isConnected(element), { isLook: true }))) throw elementGone()
          } catch (error) {
            // It has the reason, such as a tab or an element that is gone. Any other error says nothing about the element.
            if (error instanceof ApiError) throw error
          }
        }
        const { lookMs } = this.#limits
        const leftMs = this.#job.remainingMs - LOOK_SPARE_MS
        // The clock starts first and the look one step later, so that what holds the engine up at its start counts too.
        const hasLooked = leftMs > 0 && (await within(Promise.resolve().then(look), Math.min(lookMs, leftMs)))
        // Only a look that had all of its time says that the page was busy.
        if (!hasLooked) throw new ApiError('bad_request', leftMs < lookMs ? TOO_LITTLE_TIME : HIDDEN_OR_MOVING)
        throw notReady(isVisible ? 'stable' : 'visible')
      },
    )
    if (await within(scrolled, DRAWN_MS)) return
    while (!(await Promise.race([scrolled, this.#isStillUndrawn(element)]))) {
      // The answer of the library ends this, also when it is that the time is up.
    }
    if (hasScrolled) return
    // The library scrolls when frames come again. The element is in view by then, so nothing moves.
    scrolled.catch(() => {})
    const isThere = await this.with(element, () =>
      element.evaluate((node: PageNode) => {
        const place = (): string => {
          const { x, y } = Element.prototype.getBoundingClientRect.call(node)
          return `${x} ${y}`
        }
        const was = place()
        Element.prototype.scrollIntoView.call(node, { behavior: 'instant', block: 'nearest', inline: 'nearest' })
        // To the middle, as the library does, when a scroll was needed. In a frame only the page around it knows that.
        if (place() !== was || self !== self.parent) Element.prototype.scrollIntoView.call(node, { behavior: 'instant', block: 'center', inline: 'center' })
        return Reflect.get(Node.prototype, 'isConnected', node) as boolean
      }),
    )
    // The page answered, so the tab is there and only the element is gone.
    if (!isThere) throw elementGone()
  }

  /** Waits until the element is visible, stands still and has the state. */
  async ready(element: ElementHandle, state: State): Promise<void> {
    const end = Date.now() + this.#patience()
    for (const one of new Set<State>(['visible', state, 'stable'])) {
      try {
        if (one === 'stable') await this.#standStill(element, end)
        else await this.with(element, () => element.waitForElementState(one, { timeout: Math.max(1, end - Date.now()) }), { isLook: true })
      } catch (error) {
        throw isTimeoutError(error) ? notReady(one) : error
      }
    }
  }

  /**
   * The library says that an element stands still when two drawn frames show it at the same place. A page that is not
   * drawn has no frames, so there the engine compares the places itself. Rejects as the library does when the time is up.
   */
  async #standStill(element: ElementHandle, end: number): Promise<void> {
    const drawn = this.with(element, () => element.waitForElementState('stable', { timeout: Math.max(1, end - Date.now()) }), { isLook: true })
    // A page that is drawn answers after a few frames, and nothing else is asked then.
    if (await within(drawn, DRAWN_MS)) return
    const said = drawn.then(() => true)
    while (!(await Promise.race([said, this.#isStillUndrawn(element)]))) {
      // The answer of the library ends this, also when it is that the time is up.
    }
  }

  /** Whether the page drew no frame for a moment and the element kept its place in that time. */
  async #isStillUndrawn(element: ElementHandle): Promise<boolean> {
    const mark = await this.with(element, () =>
      element.evaluateHandle((node: PageNode): PlaceMark => {
        const now = (): string => {
          const { x, y, width, height } = Element.prototype.getBoundingClientRect.call(node)
          return [x, y, width, height, Reflect.get(Node.prototype, 'isConnected', node)].join()
        }
        const mark = { hasDrawn: false, was: now(), now }
        requestAnimationFrame(() => {
          mark.hasDrawn = true
        })
        return mark
      }),
    )
    try {
      await this.#step(() => sleep(UNDRAWN_MS))
      return await this.with(element, () => mark.evaluate((mark) => !mark.hasDrawn && mark.now() === mark.was))
    } finally {
      await mark.dispose().catch(() => {})
    }
  }

  /** Fails when the element can't be changed now. Does not wait. */
  async mustBe(element: ElementHandle, state: 'enabled' | 'editable'): Promise<void> {
    const isIt = await this.with(element, () => (state === 'enabled' ? element.isEnabled() : element.isEditable()))
    if (!isIt) throw notReady(state)
  }

  /**
   * Does something with an element. Fails with `element_not_found` when the page has removed it. `isLook` is for work that
   * sends nothing to the page and only waits for the element or looks at it. A page that is busy then costs the call no
   * more than a moment. That goes only for a work that ran out of its own time: only then does a caller know what to
   * answer without the question. When the library says of such a work that the element is not in the page, the page is not
   * asked at all. After an input, a page that does not answer costs the call its tab, because the input can have arrived.
   * The library can say that the element is not in the page also after a part of an input.
   */
  async with<T>(element: ElementHandle, work: () => Promise<T>, { isLook = false } = {}): Promise<T> {
    try {
      return await this.#step(work)
    } catch (error) {
      if (error instanceof ApiError) throw error
      // While the tab waits for another page, this one does not answer the question below.
      if (isTimeoutError(error) && this.#isLeaving()) throw error
      let connected = true
      const ask = async (): Promise<void> => {
        connected = await this.#step(() => isConnected(element).catch(() => false))
      }
      if (isLook && isNotAttachedError(error)) connected = false
      else if (isLook && isTimeoutError(error)) {
        const limitMs = Math.min(this.#limits.lookMs, this.#job.remainingMs - LOOK_SPARE_MS)
        // A page that is busy does not answer in this time. Nothing is known about the element then.
        if (limitMs <= 0 || !(await within(ask(), limitMs))) throw error
      } else await ask()
      if (connected) throw error
      // A tab that closes looks the same for a moment.
      await this.#step(() => sleep(NEWS_MS))
      throw elementGone()
    }
  }

  /** Fails when the call has less time left than this. The tab stays open, because nothing has started. */
  needs(ms: number, message: string): void {
    if (ms > this.#job.remainingMs) throw new GaveUpError(message)
  }

  /** Picks a random point in the middle part of what can be seen of the element. Null when nothing can. */
  async #aim(frame: Frame, element: ElementHandle): Promise<ClickSpot | null> {
    const box = await this.with(element, () => element.boundingBox())
    if (!box) return null
    const { border, parts } = await this.with(element, () =>
      element.evaluate((node: PageNode) => {
        const outer = Element.prototype.getBoundingClientRect.call(node)
        const style = getComputedStyle(node)
        return {
          border: { x: parseInt(style.borderLeftWidth) || 0, y: parseInt(style.borderTopWidth) || 0 },
          // A link that goes over several lines has one part on each.
          parts: [...Element.prototype.getClientRects.call(node)].map(({ x, y, width, height }) => ({ x: x - outer.x, y: y - outer.y, width, height })),
        }
      }),
    )
    const window = await this.#window()
    const seen = parts.map((part) => {
      const [left, top] = [Math.max(0, box.x + part.x), Math.max(0, box.y + part.y)]
      return {
        left,
        top,
        width: Math.min(window.width, box.x + part.x + part.width) - left,
        height: Math.min(window.height, box.y + part.y + part.height) - top,
      }
    })
    const [largest] = seen
      .filter(({ width, height }) => width > 0 && height > 0)
      .sort((a, b) => b.width * b.height - a.width * a.height)
    if (!largest) return null
    const point = {
      x: largest.left + largest.width * between(0.3, 0.7, this.#random),
      y: largest.top + largest.height * between(0.3, 0.7, this.#random),
    }
    const position = { x: point.x - box.x - border.x, y: point.y - box.y - border.y }
    return { frame, element, point, position, box: { x: box.x, y: box.y } }
  }

  /**
   * The browser library checks once more that the element can be clicked at this point. It needs drawn frames for that. A
   * call with no time to wait for one comes here without it, and a press that runs out of time then has not begun.
   */
  async #pressButton({ element, position }: ClickSpot, hit: Hit, drawn: DrawnFrame): Promise<void> {
    const sends = await this.#submits.sends(hit)
    const delay = between(40, 110, this.#random) * this.#limits.pace
    try {
      // The call counts as one with an input from here on. The library first checks the element and its place, so that is
      // a little before the button goes down.
      await this.with(element, () => this.#submits.sendingInput(() => element.click({ position, delay, timeout: this.#patience() }), { frame: hit.frame, sends }))
    } catch (error) {
      if (!isTimeoutError(error)) throw error
      // The click is done and the next page is slow.
      if (this.#isLeaving()) return
      if (!drawn.hasCome) throw new ApiError('bad_request', NOT_DRAWN)
      throw new ApiError(
        'bad_request',
        'The click did not get through. Something covers the element or the page is busy. Read the content again before you repeat it.',
      )
    }
  }

  async #moveTo(to: Point): Promise<void> {
    const window = await this.#window()
    const { at } = this.#pointer
    // From outside, the mouse comes in over an edge.
    const from = at && at.x < window.width && at.y < window.height ? at : this.#edge(window)
    const path = mousePath(from, to, window, this.#random).slice(at === from ? 1 : 0)
    let patience = MOVE_LIMIT_MS
    for (const [n, point] of path.entries()) {
      const due = performance.now() + between(8, 20, this.#random) * this.#limits.pace
      await this.#step(() =>
        this.#submits.sendingInput(async () => {
          const moved = this.#pointer.move(point)
          // The page at the end of the way has to know. A frame on the way can hang.
          if (n === path.length - 1) return moved
          moved.catch(() => {})
          if (!(await within(moved, patience))) patience = 0
        }),
      )
      await this.#pause(due - performance.now())
    }
  }

  #edge({ width, height }: Size): Point {
    const along = this.#random()
    return this.#random() < 0.5
      ? { x: Math.floor(along * width), y: 0 }
      : { x: this.#random() < 0.5 ? 0 : width - 1, y: Math.floor(along * height) }
  }

  #window(): Promise<Size> {
    return this.#step(() => askPage<Size>(this.#page, '({ width: innerWidth, height: innerHeight })'))
  }

  /** How long to wait for an element, within the time of the call. */
  #patience(): number {
    return Math.max(1, Math.min(this.#limits.readyMs, this.#job.remainingMs - this.#limits.spareMs))
  }

  async #pause(ms: number): Promise<void> {
    if (ms >= 1) await this.#step(() => sleep(ms))
  }
}

/** Whether the element is in the page. One that the page has taken out still answers. */
function isConnected(element: ElementHandle): Promise<boolean> {
  return element.evaluate((node: PageNode) => Reflect.get(Node.prototype, 'isConnected', node) as boolean)
}

/** Whether only the window in front can give the frame of the element the focus, because the engine must not emulate it there. */
async function needsWindow(element: ElementHandle): Promise<boolean> {
  const frame = await element.ownerFrame()
  return frame !== null && isBesideService(frame, isOfService) && !(await frame.evaluate<boolean>('Document.prototype.hasFocus.call(document)'))
}

export function elementGone(): ApiError {
  return new ApiError(
    'element_not_found',
    'The page does not have this element, or no longer. Read the content again and use a ref from there.',
  )
}

function pageChanged(): ApiError {
  return new ApiError(
    'page_changed',
    'The page went away before the text was typed, so the rest of it was not typed. Read the content of the tab, then decide how to go on.',
  )
}

export function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError'
}

/** Whether the library found that the element is not in the page. It puts the name of the call before these words. */
function isNotAttachedError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Element is not attached to the DOM')
}

function notReady(state: State): ApiError {
  return new ApiError('bad_request', NOT_READY[state])
}

/**
 * Lets a tab draw at full speed also when it is not in front. The browser draws such a tab about once
 * a second and each move of the mouse waits for that. A recording of a few pixels, which nobody looks
 * at and the page can't see, keeps it awake. Returns what ends it.
 */
export async function keepDrawing(page: Page): Promise<() => Promise<void>> {
  const protocol = await page.context().newCDPSession(page)
  protocol.on('Page.screencastFrame', ({ sessionId }) => {
    // Fails when the recording has just ended.
    protocol.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
  })
  try {
    await protocol.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16 })
  } catch (error) {
    if (!page.isClosed()) log.warn('a tab may react slowly', errorFields(error))
  }
  return () => protocol.detach()
}
