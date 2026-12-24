import { setImmediate as othersFirst } from 'node:timers/promises'
import type { Step } from './jobs.ts'

const SLICE_MS = 10

/** Cuts long work into slices, so that the rest of the engine goes on in between. */
export class Slices {
  readonly #step: Step
  #since = performance.now()

  /** The step ends the work with its job. */
  constructor(step: Step = (work) => work()) {
    this.#step = step
  }

  /** The work has to call `next` now. Cheap enough for every round of a loop. */
  get isOver(): boolean {
    return performance.now() - this.#since > SLICE_MS
  }

  /** Lets everything else run that waits. */
  async next(): Promise<void> {
    await this.#step(() => othersFirst())
    this.#since = performance.now()
  }
}
