import { setTimeout as sleep } from 'node:timers/promises'
import type { Page, Request } from 'patchright'
import { askPage } from './ask-page.ts'
import type { Step } from './jobs.ts'
import type { Limits } from './limits.ts'

const POLL_MS = 50
/** How long a turn of the wheel may take to move the page. */
const SCROLL_MS = 500
/** A box in the page can take the wheel until it is at its own end. */
const STILL_STEPS = 3
/** Time for the page to react, for example with a header that comes back at the top. */
const REACT_MS = 200

/** Sizes in CSS pixels. The page is as wide and high as a full-page picture of it. */
export interface PageSize {
  width: number
  height: number
  /** The window with its scrollbars. */
  windowWidth: number
  windowHeight: number
  /** The window without the vertical scrollbar. */
  clientWidth: number
  left: number
  top: number
  /** Device pixels per CSS pixel. */
  scale: number
}

const PAGE_SIZE = `(() => {
  const { documentElement: root, body } = document
  const most = (side) => Math.max(...[root, body].flatMap((element) =>
    element ? [element['scroll' + side], element['offset' + side] ?? 0, element['client' + side]] : []))
  return {
    width: most('Width'),
    height: most('Height'),
    windowWidth: innerWidth,
    windowHeight: innerHeight,
    clientWidth: root.clientWidth,
    left: scrollX,
    top: scrollY,
    scale: devicePixelRatio,
  }
})()`

// An image with loading="lazy" that is not near the window never starts. The network tells about
// those that did.
const IMAGES_DONE = `[...document.images].every((image) => image.complete || image.loading === 'lazy')`

export function pageSize(page: Page): Promise<PageSize> {
  return askPage(page, PAGE_SIZE)
}

/**
 * Scrolls through the page from its top like a user, so that it loads what it holds back until it is
 * seen. Waits for that and goes back to the given place.
 */
export async function loadLazyContent(
  page: Page,
  step: Step,
  limits: Limits,
  back: { left: number; top: number },
): Promise<void> {
  const network = new Network(page)
  try {
    const end = Date.now() + limits.lazyMs
    let steps = limits.lazySteps
    await scrollTo(page, step, { left: 0, top: 0 })
    let size = await step(() => pageSize(page))
    // The wheel turns where the mouse is.
    await step(() => page.mouse.move(size.windowWidth / 2, size.windowHeight / 2))
    for (;;) {
      const { height } = size
      let still = 0
      while (steps > 0 && still < STILL_STEPS && Date.now() < end) {
        const left = size.height - size.windowHeight - size.top
        if (left < 1) break
        // Larger steps on a page that would not be done otherwise.
        const wanted = Math.min(size.height, limits.maxCaptureHeight) - size.windowHeight - size.top
        const distance = Math.ceil(Math.max(size.windowHeight, wanted / steps))
        steps--
        const before = size.top
        await step(() => page.mouse.wheel(0, distance))
        size = await scrolled(page, step, before)
        still = size.top === before ? still + 1 : 0
      }
      await settle(page, step, limits, network)
      size = await step(() => pageSize(page))
      // A page that loads more at its end has grown by now.
      if (size.height <= height || steps === 0 || Date.now() >= end) break
    }
    // In the middle it could keep a menu or a preview open in the picture.
    await step(() => page.mouse.move(0, 0))
    await scrollTo(page, step, back)
  } finally {
    network.stop()
  }
}

async function scrollTo(page: Page, step: Step, place: { left: number; top: number }): Promise<void> {
  // At once, also on a page that asks for smooth scrolling.
  await step(() => askPage(page, `scrollTo(${JSON.stringify({ ...place, behavior: 'instant' })})`))
  await step(() => sleep(REACT_MS))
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
