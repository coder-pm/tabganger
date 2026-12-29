import { ApiError } from './api/errors.ts'

/** The client of the MCP server knows these words. */
export const DEADLINE = 'The call did not finish in time. Try again or send a larger timeoutMs.'

/** Settles like the work, or rejects with the reason of the signal if that comes first. */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason as Error)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    // Also when it is too late: a rejection that nobody handles would end the engine.
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/** One API call that works on a tab. Its time runs from the start, also while it waits for other calls. */
export class Job {
  readonly signal: AbortSignal
  readonly #deadline = new AbortController()
  #timer: NodeJS.Timeout | undefined
  /** When the time is up, or null while the clock stands still. */
  #end: number | null = null
  /** What was left when the clock stopped. */
  #left: number
  /** How many waits for the user are under way. One can be inside of another. */
  #waits = 0

  constructor(caller: AbortSignal, timeoutMs: number) {
    this.signal = AbortSignal.any([caller, this.#deadline.signal])
    this.#left = timeoutMs
    this.#start()
  }

  get remainingMs(): number {
    return this.#end === null ? this.#left : Math.max(0, this.#end - performance.now())
  }

  /** Waits for the user. That time does not count. */
  async offTheClock<T>(work: () => Promise<T>): Promise<T> {
    if (this.#waits++ === 0) this.#stop()
    try {
      return await work()
    } finally {
      if (--this.#waits === 0) this.#start()
    }
  }

  end(): void {
    clearTimeout(this.#timer)
  }

  #start(): void {
    this.#end = performance.now() + this.#left
    this.#timer = setTimeout(() => {
      this.#deadline.abort(new ApiError('timeout', DEADLINE))
    }, this.#left)
  }

  #stop(): void {
    this.#left = this.remainingMs
    this.#end = null
    clearTimeout(this.#timer)
  }
}

/**
 * Starts one piece of work of a job. Several calls to the browser never return while a script of
 * the page loops, so each of them goes through here and ends with the job.
 */
export type Step = <T>(work: () => Promise<T>) => Promise<T>

export type Later = (rest: Promise<unknown>) => void

/** The jobs of one tab, one after another. Two at once would mix their mouse and key events. */
export class JobQueue {
  readonly #closed = new AbortController()
  /** Why the queue ends, from the moment that it is ending. Never rejects. */
  #ending: Promise<ApiError> | null = null
  /** Settles when every job so far is over. Never rejects. */
  #last: Promise<unknown> = Promise.resolve()

  /**
   * The signal fires when the job must end, whoever ends it. The next job waits also for what the work
   * hands to `later`. The caller does not. That must not reject.
   */
  run<T>(job: Job, work: (step: Step, signal: AbortSignal, later: Later) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([job.signal, this.#closed.signal])
    // Also ends with the job, whose own end does not wait for the reason of the queue.
    const failWithReason = async (): Promise<never> => {
      throw await unlessAborted(this.#ending as Promise<ApiError>, signal)
    }
    const step: Step = async <R>(start: () => Promise<R>) => {
      signal.throwIfAborted()
      if (this.#ending) return failWithReason()
      let result: R
      try {
        result = await unlessAborted(start(), signal)
      } catch (error) {
        // It can fail because of what ends the queue. Its own error says less then.
        if (this.#ending) return failWithReason()
        throw error
      }
      // What it found out is about a tab that is gone.
      if (this.#ending) return failWithReason()
      return result
    }
    const previous = this.#last
    let rest: Promise<unknown> = Promise.resolve()
    const running = step(() => previous).then(() => {
      return work(step, signal, (more) => {
        rest = more
      })
    })
    this.#last = Promise.allSettled([previous, running]).then(() => rest)
    return running
  }

  /** Ends the running job and every waiting one. */
  close(reason: ApiError): void {
    this.#closed.abort(reason)
  }

  /**
   * The same when the reason is not known yet. Until it is there, no step answers with a result or an error of its
   * own and none starts its work. The promise must not reject.
   */
  closing(reason: Promise<ApiError>): void {
    if (this.#ending || this.#closed.signal.aborted) return
    this.#ending = reason
    void reason.then((known) => this.close(known))
  }
}

/** Lets a number of works run at the same time, whatever tab they are on. The others wait in line. */
export class Line {
  #free: number
  readonly #waiting: Array<() => void> = []

  constructor(places: number) {
    this.#free = places
  }

  /** The step ends the wait with its job. */
  async run<T>(step: Step, work: () => Promise<T>): Promise<T> {
    const { promise: turn, resolve: start } = Promise.withResolvers<void>()
    this.#waiting.push(start)
    this.#next()
    try {
      await step(() => turn)
      return await work()
    } finally {
      const place = this.#waiting.indexOf(start)
      if (place >= 0) this.#waiting.splice(place, 1)
      else this.#free++
      this.#next()
    }
  }

  #next(): void {
    while (this.#free > 0) {
      const start = this.#waiting.shift()
      if (!start) return
      this.#free--
      start()
    }
  }
}
