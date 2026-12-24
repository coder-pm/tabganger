import type { Frame } from 'patchright'
import { within } from './time.ts'

export const LOOK_MS = 100
/** How long a frame other than the main one of the call may take to answer. */
const FRAME_LIMIT_MS = 2_000

interface WaitOptions {
  /** For the main frame, which has no limit of its own. */
  limitMs?: number
  /** Ends the wait when it is true: the page is on its way to another one and does not answer. */
  isLeaving?: () => boolean
}

/**
 * Waits for the frames of one call. Each frame is judged alone. One that did not answer in time once
 * is not waited for again, so that a frame that hangs does not make every step of the call slow.
 */
export class FrameWaits {
  readonly #main: Frame
  /** The frames that were too slow, with what they still have to answer. Null when that has come. */
  readonly #late = new Map<Frame, Promise<void> | null>()

  constructor(main: Frame) {
    this.#main = main
  }

  /** Resolves to false when the frame takes too long. A rejection of the work passes through. */
  async answers(frame: Frame, work: Promise<unknown>, { limitMs = Infinity, isLeaving }: WaitOptions = {}): Promise<boolean> {
    const limit = Math.min(limitMs, this.#limit(frame))
    if (limit === Infinity && !isLeaving) return work.then(() => true)
    const end = performance.now() + limit
    for (;;) {
      const left = end - performance.now()
      if (await within(work, Math.max(0, Math.min(LOOK_MS, left)))) return true
      if (isLeaving?.()) return false
      if (performance.now() < end) continue
      this.#giveUp(frame, work)
      return false
    }
  }

  #limit(frame: Frame): number {
    if (frame === this.#main) return Infinity
    const rest = this.#late.get(frame)
    if (rest === undefined) return FRAME_LIMIT_MS
    // One that answers again is asked as before. It only gets less time.
    return rest ? 0 : LOOK_MS
  }

  #giveUp(frame: Frame, work: Promise<unknown>): void {
    if (frame === this.#main || this.#late.get(frame)) return
    const rest = work.then(
      () => void this.#late.set(frame, null),
      () => void this.#late.set(frame, null),
    )
    this.#late.set(frame, rest)
  }
}
