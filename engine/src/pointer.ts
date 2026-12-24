import type { Page } from 'patchright'
import type { Point } from './human.ts'

/** The mouse of one tab. Remembers where it is, so that the next way starts there. */
export class Pointer {
  readonly page: Page
  #at: Point | null = null

  constructor(page: Page) {
    this.page = page
  }

  /** Null when the mouse is outside of the window. */
  get at(): Point | null {
    return this.#at
  }

  /** Goes there in one step. */
  async move(point: Point): Promise<void> {
    // Before the call: it can reach the browser also when nobody waits for its end any more.
    this.#at = point.x < 0 || point.y < 0 ? null : point
    await this.page.mouse.move(point.x, point.y)
  }
}
