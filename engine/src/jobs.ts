import type { ApiErrorCode } from './api/errors.ts'
import { ApiError, EndedError } from './api/errors.ts'

/** The client of the MCP server knows these words. */
export const DEADLINE = 'The call did not finish in time. Try again or send a larger timeoutMs.'
/** The same for the calls that take no `timeoutMs`, such as reading the content of a page. The client knows it too. */
export const FIXED_DEADLINE = 'The call did not finish in time. Try again.'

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
  readonly #deadlineText: string
  #timer: NodeJS.Timeout | undefined
  /** When the time is up, or null while the clock stands still. */
  #end: number | null = null
  /** What was left when the clock stopped. */
  #left: number
  /** How many waits for the user are under way. One can be inside of another. */
  #waits = 0

  constructor(caller: AbortSignal, timeoutMs: number, deadlineText = DEADLINE) {
    this.#deadlineText = deadlineText
    this.signal = AbortSignal.any([caller, this.#deadline.signal])
    this.#left = timeoutMs
    this.#start()
  }

  /** The error of a job whose time is up. */
  get outOfTime(): ApiError | undefined {
    return this.#deadline.signal.reason as ApiError | undefined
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
      this.#deadline.abort(new ApiError('timeout', this.#deadlineText))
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

/**
 * The user said no. A call answers this also when its tab closes right after: it was true before that and tells the
 * agent more. An agent that only hears of a closed tab opens the page again and asks the user the same again.
 */
const USER_SAID_NO: ApiErrorCode = 'approval_denied'

interface Ending {
  /** Why the queue ends. Never rejects. */
  reason: Promise<ApiError>
  /** The error of a job whose own time ends before that is known. */
  late: ApiError
}

/** The same reason with what the work knew when it failed, above all that it had sent a form. */
function withFacts(reason: unknown, error: unknown): unknown {
  if (!(reason instanceof ApiError) || !(error instanceof ApiError)) return reason
  const { index, results, happened, submitted, mayHaveSent } = error.details
  const known = Object.keys(error.details).length > 0 ? reason.with({ index, results, happened }) : reason
  if (submitted) return known.afterSubmit()
  return mayHaveSent ? known.afterMaybeSending() : known
}

/** The jobs of one tab, one after another. Two at once would mix their mouse and key events. */
export class JobQueue {
  readonly #closed = new AbortController()
  /** Fires in `closing()` only. `close()` leaves it alone. */
  readonly #leaving = new AbortController()
  /** Set from the moment that the queue is ending. */
  #ending: Ending | null = null
  /** Settles when every job so far is over. Never rejects. */
  #last: Promise<unknown> = Promise.resolve()

  /**
   * The signal fires when the job must end, whoever ends it, also when the reason is not known yet. The next job
   * waits also for what the work hands to `later`. The caller does not. That must not reject.
   */
  run<T>(job: Job, work: (step: Step, signal: AbortSignal, later: Later) => Promise<T>): Promise<T> {
    const over = AbortSignal.any([job.signal, this.#closed.signal])
    // Without a listener Node works out the reason only when it is asked for and then takes the first signal in the
    // list that has fired, even when another one fired before it.
    const listener = (): void => {}
    over.addEventListener('abort', listener, { once: true })
    const signal = AbortSignal.any([over, this.#leaving.signal])
    /** Also comes with the end of the job, which does not wait for the reason of the queue. */
    const whyOver = async ({ reason, late }: Ending): Promise<unknown> => {
      try {
        return await unlessAborted(reason, over)
      } catch (own) {
        return own === job.outOfTime ? late : own
      }
    }
    const step: Step = async <R>(start: () => Promise<R>) => {
      if (this.#ending) throw await whyOver(this.#ending)
      over.throwIfAborted()
      let result: R
      try {
        result = await unlessAborted(start(), signal)
      } catch (error) {
        // It can fail because of what ends the queue. Its own error says less then.
        if (this.#ending) throw await whyOver(this.#ending)
        throw error
      }
      // What it found out is about a tab that is gone.
      if (this.#ending) throw await whyOver(this.#ending)
      return result
    }
    const previous = this.#last
    let rest: Promise<unknown> = Promise.resolve()
    const running = step(() => previous)
      .then(() => {
        return work(step, signal, (more) => {
          rest = more
        })
      })
      .catch(async (error: unknown) => {
        if (error instanceof ApiError && error.code === USER_SAID_NO) throw error
        // It can come from outside of a step.
        throw this.#ending ? withFacts(await whyOver(this.#ending), error) : error
      })
    this.#last = Promise.allSettled([previous, running]).then(() => {
      // Node keeps a signal with a listener for as long as the queue is there.
      over.removeEventListener('abort', listener)
      return rest
    })
    return running
  }

  /** Ends the running job and every waiting one. */
  close(reason: ApiError): void {
    this.#closed.abort(reason)
  }

  /**
   * The same when the reason is not known yet. The signal of the work fires at once. The answer waits for the reason:
   * until it is there, no step answers with a result or an error of its own and none starts its work. A job whose own
   * time is up before that answers `late` without a wait. The promise must not reject.
   */
  closing(reason: Promise<ApiError>, late: ApiError): void {
    if (this.#ending || this.#closed.signal.aborted) return
    this.#ending = { reason, late }
    // A question to the user passes the reason of its signal on to the app.
    this.#leaving.abort(new EndedError('tab_closed', 'tab_not_found', 'The tab of this call has closed.'))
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
