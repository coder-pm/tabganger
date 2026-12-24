import { randomBytes } from 'node:crypto'
import { ApiError, EndedError } from './api/errors.ts'
import type { ApproveMode } from './args.ts'
import { EngineError } from './errors.ts'
import type { ApprovalRequest, EngineMessage } from './protocol.ts'

export type Question = Pick<ApprovalRequest, 'kind' | 'profileId' | 'profileName' | 'url' | 'summary'>

interface Options {
  mode: ApproveMode
  timeoutMs: number
  send: (message: EngineMessage) => void
  /** Called after the list of open questions has changed. */
  changed: () => void
}

interface OpenQuestion {
  request: ApprovalRequest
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

  get requests(): ApprovalRequest[] {
    return [...this.#open.values()].map(({ request }) => request)
  }

  /** Resolves when the user allows it. Rejects in every other case. */
  async ask(question: Question, signal: AbortSignal): Promise<void> {
    const { mode, timeoutMs, send, changed } = this.#options
    signal.throwIfAborted()
    if (mode === 'allow') return
    if (mode === 'deny') throw denied()
    if (this.requests.some(({ kind, profileId }) => kind === question.kind && profileId === question.profileId)) {
      throw new ApiError(
        'approval_pending',
        'The user is already being asked the same about this profile. Wait for the answer, then try again if you still need to.',
      )
    }
    const request: ApprovalRequest = {
      requestId: `r_${randomBytes(16).toString('base64url')}`,
      kind: question.kind,
      profileId: question.profileId,
      profileName: question.profileName,
      url: question.url,
      expiresAt: new Date(Date.now() + timeoutMs).toISOString(),
      summary: question.summary,
    }
    const { requestId } = request
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const abort = (): void => this.#withdraw(requestId, signal.reason as EndedError)
    const timer = setTimeout(() => {
      this.#withdraw(requestId, new EndedError('timeout', 'approval_timeout', 'The user did not answer in time. Ask the user, then try again.'))
    }, timeoutMs)
    const settle = (error: ApiError | null): void => {
      this.#open.delete(requestId)
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve()
    }
    signal.addEventListener('abort', abort, { once: true })
    this.#open.set(requestId, { request, settle })
    send({ type: 'approval.request', ...request })
    changed()
    await promise
    // The call can end between the user's answer and this line.
    signal.throwIfAborted()
  }

  /** The user's answer. */
  resolve(requestId: string, allow: boolean): void {
    const question = this.#open.get(requestId)
    if (!question) {
      throw new EngineError('approval_not_found', 'This question is no longer open. Nothing was done.')
    }
    question.settle(allow ? null : denied())
    this.#options.changed()
  }

  /** Ends the open questions about a profile, because what they show is no longer true. */
  withdrawAll(profileId: string, reason: EndedError): void {
    for (const request of this.requests) {
      if (request.profileId === profileId) this.#withdraw(request.requestId, reason)
    }
  }

  #withdraw(requestId: string, error: EndedError): void {
    const question = this.#open.get(requestId)
    if (!question) return
    question.settle(error)
    this.#options.send({ type: 'approval.closed', requestId, reason: error.reason })
    this.#options.changed()
  }
}

function denied(): ApiError {
  return new ApiError('approval_denied', 'The user did not allow this. Ask the user before you try again.')
}
