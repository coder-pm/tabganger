import { randomBytes } from 'node:crypto'
import { ApiError, EndedError } from './api/errors.ts'
import type { ApproveMode } from './args.ts'
import { EngineError } from './errors.ts'
import type { ApprovalRequest, EngineMessage } from './protocol.ts'

export interface Question extends Pick<ApprovalRequest, 'kind' | 'profileId' | 'profileName' | 'url' | 'summary'> {
  /** For a question about a tab. Each tab can have one open question. */
  tabId?: string
  /** The address of the page as it is, for the activity log. */
  pageUrl?: string
}

/** What the activity log needs besides the question itself. */
type About = Pick<Question, 'tabId' | 'pageUrl'>

interface Options {
  mode: ApproveMode
  /** How long a question stays open when it names no time. */
  timeoutMs: number
  /** The time of day. */
  now?: () => number
  send: (message: EngineMessage) => void
  /** Called after the list of open questions has changed. */
  changed: () => void
  /** Called when the user is asked and when the user has answered. */
  note: (action: 'approval.asked' | 'approval.allowed' | 'approval.denied', request: ApprovalRequest, about: About) => void
}

interface OpenQuestion {
  request: ApprovalRequest
  about: About
  /** The time of day at which it is over. */
  end: number
  /** Settles the question once and takes it off the list. */
  settle: (error: ApiError | null) => void
}

/** Questions to the user. Each can be answered once and only while it is open. */
export class Approvals {
  readonly #options: Options
  readonly #open = new Map<string, OpenQuestion>()

  constructor(options: Options) {
    this.#options = options
  }

  /** The open questions. What a form holds is only in the message that asks about it. */
  get requests(): ApprovalRequest[] {
    return [...this.#open.values()].map(({ request }) => (request.kind === 'submit' ? { ...request, summary: {} } : request))
  }

  /** Resolves when the user allows it. Rejects in every other case. */
  async ask(question: Question, signal: AbortSignal, timeoutMs = this.#options.timeoutMs): Promise<void> {
    const { mode, send, changed, note } = this.#options
    signal.throwIfAborted()
    if (mode === 'allow') return
    if (mode === 'deny') throw denied()
    const { kind, profileId, tabId, pageUrl } = question
    for (const open of this.#open.values()) {
      if (open.about.tabId !== tabId) continue
      if (tabId !== undefined) throw tabPending()
      if (open.request.kind !== kind || open.request.profileId !== profileId) continue
      throw new ApiError(
        'approval_pending',
        'The user is already being asked the same about this profile. Wait for the answer, then try again if you still need to.',
      )
    }
    const end = this.#now() + timeoutMs
    const request: ApprovalRequest = {
      requestId: `r_${randomBytes(16).toString('base64url')}`,
      kind,
      profileId,
      profileName: question.profileName,
      url: question.url,
      expiresAt: new Date(end).toISOString(),
      summary: question.summary,
    }
    const { requestId } = request
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const abort = (): void => this.#withdraw(requestId, signal.reason as EndedError)
    const timer = setTimeout(() => this.#withdraw(requestId, notAnswered()), timeoutMs)
    const settle = (error: ApiError | null): void => {
      this.#open.delete(requestId)
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve()
    }
    signal.addEventListener('abort', abort, { once: true })
    const about = { tabId, pageUrl }
    this.#open.set(requestId, { request, about, end, settle })
    note('approval.asked', request, about)
    send({ type: 'approval.request', ...request })
    changed()
    await promise
    // The call can end between the user's answer and this line.
    signal.throwIfAborted()
  }

  /** The user's answer. */
  resolve(requestId: string, allow: boolean): void {
    const question = this.#open.get(requestId)
    if (!question) throw notOpen()
    // The timer stands still while the computer sleeps, so it can be late.
    if (allow && this.#now() > question.end) {
      this.#withdraw(requestId, notAnswered())
      throw notOpen()
    }
    question.settle(allow ? null : denied())
    this.#options.note(allow ? 'approval.allowed' : 'approval.denied', question.request, question.about)
    this.#options.changed()
  }

  /** Ends the open questions about a profile, because what they show is no longer true. */
  withdrawAll(profileId: string, reason: EndedError): void {
    for (const request of this.requests) {
      if (request.profileId === profileId) this.#withdraw(request.requestId, reason)
    }
  }

  #now(): number {
    return (this.#options.now ?? Date.now)()
  }

  #withdraw(requestId: string, error: EndedError): void {
    const question = this.#open.get(requestId)
    if (!question) return
    question.settle(error)
    this.#options.send({ type: 'approval.closed', requestId, reason: error.reason })
    this.#options.changed()
  }
}

function notOpen(): EngineError {
  return new EngineError('approval_not_found', 'This question is no longer open. Nothing was done.')
}

export function notAnswered(): EndedError {
  return new EndedError('timeout', 'approval_timeout', 'The user did not answer in time. Ask the user, then try again.')
}

function denied(): ApiError {
  return new ApiError('approval_denied', 'The user did not allow this. Ask the user before you try again.')
}

export function tabPending(): ApiError {
  return new ApiError(
    'approval_pending',
    'The user is being asked about another call on this tab. Wait for the answer, then try again if you still need to.',
  )
}
