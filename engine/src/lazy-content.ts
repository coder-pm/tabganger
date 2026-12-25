import { setTimeout as sleep } from 'node:timers/promises'
import type { Page, Request } from 'patchright'
import { ApiError } from './api/errors.ts'
import { askPage } from './ask-page.ts'
import type { PassChallenge } from './handoff.ts'
import type { Box } from './human.ts'
import type { Step } from './jobs.ts'
import type { Limits } from './limits.ts'
import type { Pointer } from './pointer.ts'
import { restore } from './restore.ts'
import { wheelField } from './wheel-field.ts'

const POLL_MS = 50
/** How long a turn of the wheel may take to move the page. */
const SCROLL_MS = 500
/** A page can hold its place for a moment, for example while an intro runs. */
const STILL_STEPS = 3
/** Time for the page to react, for example with a header that comes back at the top. */
const REACT_MS = 200
/** How long the way back may take on a page that does not stay where it was put. */
const BACK_LIMIT_MS = 1_500
/** So often in a row the page has to be in its place. */
const BACK_LOOKS = 2

/** Sizes in CSS pixels. */
export interface PageSize {
  height: number
  /** The window with its scrollbars. */
  windowWidth: number
  windowHeight: number
  left: number
  top: number
  /** Device pixels per CSS pixel, with the zoom of the browser in it. */
  scale: number
}

type Place = Pick<PageSize, 'left' | 'top'>

const PAGE_SIZE = `({
  height: (document.scrollingElement ?? document.documentElement).scrollHeight,
  windowWidth: innerWidth,
  windowHeight: innerHeight,
  left: scrollX,
  top: scrollY,
  scale: devicePixelRatio,
})`

// An image with loading="lazy" that is not near the window never starts. The network tells about
// those that did.
const IMAGES_DONE = `[...document.images].every((image) => image.complete || image.loading === 'lazy')`

/** Lives in the page while it is scrolled, apart from the scripts of the page. */
interface Scroller {
  /** A point in the window where the wheel turns the page and not a box in it. Never over the field. */
  point(field: Box | null): { x: number; y: number } | null
  scrollBy(distance: number): void
  /** Scrolls the page to the place and every box that got the wheel to where it was. */
  putBack(place: Place): void
  /** Whether all of them are still where `putBack` got them to. */
  isBack(): boolean
  /** Leaves the page as it is now. */
  leave(): void
}

const SCROLLER = `(() => {
  const root = document.documentElement
  const boxes = new Map()
  const isPage = (box) => box === root || box === document.scrollingElement ||
    (box === document.body && getComputedStyle(root).overflowY === 'visible')
  const takesWheel = (box) => !isPage(box) && box.scrollHeight > box.clientHeight &&
    ['auto', 'scroll'].includes(getComputedStyle(box).overflowY)
  // What is inside of a frame can't be seen from here.
  const isFrame = (box) => ['iframe', 'frame', 'object', 'embed'].includes(box.localName)
  const elementAt = (x, y) => {
    let found = null
    for (let tree = document; tree; tree = found.shadowRoot) {
      const next = tree.elementFromPoint(x, y)
      if (!next || next === found) break
      found = next
    }
    return found
  }
  const turnsPage = (x, y) => {
    const first = elementAt(x, y)
    if (!first || isFrame(first)) return false
    for (let box = first; box; box = box.assignedSlot ?? box.parentElement ?? box.getRootNode().host) {
      if (takesWheel(box)) return false
    }
    return true
  }
  // The middle first. A box can still come under the mouse, for example a menu that opens there.
  const parts = [0.5, 0.25, 0.75, 0.05, 0.95]
  const note = (event) => {
    for (const box of event.composedPath()) {
      if (box instanceof Element && !boxes.has(box) && takesWheel(box)) boxes.set(box, { left: box.scrollLeft, top: box.scrollTop })
    }
  }
  // Not passive, so that it runs before the box moves.
  addEventListener('wheel', note, { capture: true, passive: false })
  const leave = () => removeEventListener('wheel', note, { capture: true })
  const page = document.scrollingElement ?? root
  const placesNow = () => [page, ...boxes.keys()].flatMap((box) => [box.scrollLeft, box.scrollTop])
  let places = []
  return {
    point: (field) => {
      const isOver = (x, y) => field && x > field.left - 1 && x < field.right + 1 && y > field.top - 1 && y < field.bottom + 1
      for (const down of parts) for (const right of parts) {
        const [x, y] = [Math.floor(root.clientWidth * right), Math.floor(innerHeight * down)]
        if (!isOver(x, y) && turnsPage(x, y)) return { x, y }
      }
      return null
    },
    // At once, also on a page that asks for smooth scrolling.
    scrollBy: (distance) => scrollBy({ top: distance, behavior: 'instant' }),
    putBack: (place) => {
      leave()
      for (const [box, was] of boxes) box.scrollTo({ ...was, behavior: 'instant' })
      scrollTo({ ...place, behavior: 'instant' })
      // Not the place itself: a page can be too short for it by now.
      places = placesNow()
    },
    isBack: () => placesNow().every((now, n) => Math.abs(now - places[n]) < 1),
    leave,
  }
})()`

export function pageSize(page: Page): Promise<PageSize> {
  return askPage(page, PAGE_SIZE)
}

/**
 * Scrolls through the page from its top like a user, so that it loads what it holds back until it is
 * seen. Waits for that and goes back to the given place, also when it fails.
 */
export async function loadLazyContent(pointer: Pointer, step: Step, limits: Limits, back: Place, passChallenge: PassChallenge): Promise<void> {
  const { page } = pointer
  const network = new Network(page)
  const scroller = await step(() => page.evaluateHandle<Scroller>(SCROLLER))
  let pointed = false
  /** The page can have a challenge now. */
  let isHeldUp = false
  const putBack = (): Promise<void> => page.evaluate(([scroller, place]) => scroller.putBack(place), [scroller, back] as const)
  /** Some systems apply the last turn of the wheel only after the way back, so the page has to stay there. */
  const goBack = async (step: Step): Promise<void> => {
    const end = Date.now() + BACK_LIMIT_MS
    // Out of the window. In it, the mouse could keep a menu or a preview open in the picture.
    if (pointed) await step(() => pointer.move({ x: -1, y: -1 }))
    await step(putBack)
    for (let looks = 0; looks < BACK_LOOKS && Date.now() + REACT_MS <= end; looks++) {
      await step(() => sleep(REACT_MS))
      if (await step(() => page.evaluate((scroller) => scroller.isBack(), scroller))) continue
      await step(putBack)
      looks = -1
    }
  }
  try {
    let end = Date.now() + limits.lazyMs
    /** The time that the user needs for a challenge does not count. */
    const pass = async (): Promise<void> => {
      const started = Date.now()
      isHeldUp = true
      const hasWaited = await passChallenge('now and then')
      isHeldUp = false
      if (!hasWaited) return
      end += Date.now() - started
      size = await step(() => pageSize(page))
    }
    let steps = limits.lazySteps
    let wheel = true
    await step(() => askPage(page, `scrollTo({ left: 0, top: 0, behavior: 'instant' })`))
    await step(() => sleep(REACT_MS))
    let size = await step(() => pageSize(page))
    for (;;) {
      const { height } = size
      let still = 0
      while (steps > 0 && still < STILL_STEPS && Date.now() < end) {
        await pass()
        const left = size.height - size.windowHeight - size.top
        if (left < 1) break
        // Larger steps on a page that would not be done otherwise.
        const wanted = Math.min(size.height, limits.maxCaptureHeight) - size.windowHeight - size.top
        const distance = Math.ceil(Math.max(size.windowHeight, wanted / steps))
        steps--
        const before = size.top
        // The wheel would change a number or a date with the focus that is under the mouse.
        const field = wheel ? await wheelField(page, step) : null
        const point = wheel ? await step(() => page.evaluate(([scroller, field]) => scroller.point(field), [scroller, field] as const)) : null
        if (point) {
          pointed = true
          await step(() => pointer.move(point))
          await step(() => page.mouse.wheel(0, distance))
          size = await scrolled(page, step, before)
        }
        if (size.top === before) {
          await step(() => page.evaluate(([scroller, distance]) => scroller.scrollBy(distance), [scroller, distance] as const))
          size = await scrolled(page, step, before)
          // Something in this page keeps the wheel. Each more turn of it would cost time.
          if (point && size.top !== before) wheel = false
        }
        still = size.top === before ? still + 1 : 0
      }
      await settle(page, step, limits, network)
      size = await step(() => pageSize(page))
      // A page that loads more at its end has grown by now.
      if (size.height <= height || steps === 0 || Date.now() >= end) break
    }
    await pass()
    await goBack(step)
  } catch (error) {
    // Nothing is scrolled in a page with a challenge.
    if (isHeldUp) await restore(page, scroller.evaluate((scroller) => scroller.leave()))
    // Another page has a place of its own.
    else if (!(error instanceof ApiError && error.code === 'page_changed')) await restore(page, goBack((work) => work()), BACK_LIMIT_MS + REACT_MS)
    throw error
  } finally {
    network.stop()
    scroller.dispose().catch(() => {})
  }
}

/** Waits until the page has moved and stands still again. */
async function scrolled(page: Page, step: Step, before: number): Promise<PageSize> {
  const end = Date.now() + SCROLL_MS
  let last = before
  for (;;) {
    await step(() => sleep(POLL_MS))
    const size = await step(() => pageSize(page))
    if (Date.now() >= end || (size.top !== before && size.top === last)) return size
    last = size.top
  }
}

async function settle(page: Page, step: Step, limits: Limits, network: Network): Promise<void> {
  const end = Date.now() + limits.settleMs
  while (Date.now() < end) {
    if (network.quietFor >= limits.quietMs && (await step(() => askPage<boolean>(page, IMAGES_DONE)))) return
    await step(() => sleep(POLL_MS))
  }
}

/** The requests that a page makes from now on. */
class Network {
  readonly #page: Page
  readonly #running = new Set<Request>()
  #last = Date.now()

  constructor(page: Page) {
    this.#page = page
    page.on('request', this.#started)
    page.on('requestfinished', this.#ended)
    page.on('requestfailed', this.#ended)
  }

  /** Milliseconds since the last request ended. 0 while one runs. */
  get quietFor(): number {
    return this.#running.size > 0 ? 0 : Date.now() - this.#last
  }

  stop(): void {
    this.#page.off('request', this.#started)
    this.#page.off('requestfinished', this.#ended)
    this.#page.off('requestfailed', this.#ended)
  }

  readonly #started = (request: Request): void => {
    this.#running.add(request)
  }

  readonly #ended = (request: Request): void => {
    if (this.#running.delete(request)) this.#last = Date.now()
  }
}
