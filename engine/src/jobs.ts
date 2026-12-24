import { ApiError } from './api/errors.ts'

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

/** One API call that works on a tab. Its time runs from the start, also while it waits. */
export class Job {
  readonly signal: AbortSignal
  readonly #timer: NodeJS.Timeout

  constructor(caller: AbortSignal, timeoutMs: number) {
    const deadline = new AbortController()
    this.#timer = setTimeout(() => {
      deadline.abort(
        new ApiError('timeout', 'The call did not finish in time. Try again or send a larger timeoutMs.'),
      )
    }, timeoutMs)
    this.signal = AbortSignal.any([caller, deadline.signal])
  }

  end(): void {
    clearTimeout(this.#timer)
  }
}

/**
 * Starts one piece of work of a job. Several calls to the browser never return while a script of
 * the page loops, so each of them goes through here and ends with the job.
 */
export type Step = <T>(work: () => Promise<T>) => Promise<T>

/** The jobs of one tab, one after another. Two at once would mix their mouse and key events. */
export class JobQueue {
  readonly #closed = new AbortController()
  /** Settles when every job so far is over. Never rejects. */
  #last: Promise<unknown> = Promise.resolve()

  run<T>(job: Job, work: (step: Step) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([job.signal, this.#closed.signal])
    const step: Step = async (start) => {
      signal.throwIfAborted()
      return unlessAborted(start(), signal)
    }
    const previous = this.#last
    const running = step(() => previous).then(() => work(step))
    this.#last = Promise.allSettled([previous, running])
    return running
  }

  /** Ends the running job and every waiting one. */
  close(reason: ApiError): void {
    this.#closed.abort(reason)
  }
}
