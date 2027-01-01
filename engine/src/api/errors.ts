import { EngineError, errorFields } from '../errors.ts'
import type { Happened } from '../happenings.ts'
import { log } from '../log.ts'
import type { ApprovalClosedReason } from '../protocol.ts'

/** Every error code of the API with its HTTP status. The order is the order of the statuses. */
export const API_ERRORS = {
  bad_request: 400,
  name_invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  approval_denied: 403,
  not_found: 404,
  profile_not_found: 404,
  tab_not_found: 404,
  element_not_found: 404,
  approval_timeout: 408,
  name_taken: 409,
  login_required: 409,
  challenge_required: 409,
  approval_stale: 409,
  approval_pending: 409,
  page_changed: 409,
  frame_unreachable: 409,
  too_large: 413,
  unsupported_media_type: 415,
  too_many_tabs: 429,
  too_many_profiles: 429,
  internal: 500,
  delete_incomplete: 500,
  navigation_failed: 502,
  browser_launch_failed: 502,
  browser_ended: 502,
  browser_missing: 503,
  shutting_down: 503,
  timeout: 504,
} as const

export type ApiErrorCode = keyof typeof API_ERRORS

/** What an error can carry besides its code and message. */
interface ErrorDetails {
  /** A tab the call left open. */
  tabId?: string
  /** The position of the action that failed. */
  index?: number
  /** The results of the actions before it. */
  results?: object[]
  /** What the page did after the last action that finished. Only there when it did something. */
  happened?: Happened<object>
  /** The call had sent a form before the error, or can have: the page did not say in time whether it got the form. */
  submitted?: true
  /** The call may have sent data in another way before the error. Not beside `submitted`, which says more. */
  mayHaveSent?: true
  /** The user has to do something in a window and the browser of the profile has none. */
  headless?: true
}

/** A sentence ends with a full stop and a space. An address or a number can have a full stop inside. */
const FIRST_SENTENCE = /^[^]*?\.(?= |$)/

/** An error an agent gets. The message must not repeat a URL, a token or a value from the call. */
export class ApiError extends Error {
  readonly code: ApiErrorCode
  readonly details: ErrorDetails

  constructor(code: ApiErrorCode, message: string, details: ErrorDetails = {}) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.details = details
  }

  get status(): number {
    return API_ERRORS[this.code]
  }

  with(details: ErrorDetails): ApiError {
    return this.copy(this.message, { ...this.details, ...details })
  }

  /**
   * The same error for a call that had sent a form before, or can have. The engine does not always know which of the
   * two it is, so the sentence claims the weaker one. What the message says after its first sentence
   * goes: it can say that nothing was sent or to try again and an agent would send the form twice. `submitted` says
   * more than `mayHaveSent`, so that one goes too.
   */
  afterSubmit(): ApiError {
    const [what = this.message] = FIRST_SENTENCE.exec(this.message) ?? []
    const message = `${what} This call can have sent a form before that. Read the content of the page before you do anything else.`
    const details: ErrorDetails = { ...this.details, submitted: true }
    delete details.mayHaveSent
    return this.copy(message, details)
  }

  /**
   * The same error for a call that may have sent data in another way than with a form that it knows of. The message
   * keeps all its words: this can be a false alarm and the agent needs the advice in them. The last sentence says
   * what to do first. The client of the MCP server knows the new words. An error that has the detail already says it in
   * its own words and stays as it is.
   */
  afterMaybeSending(): ApiError {
    if (this.details.mayHaveSent) return this
    const message = `${this.message} This call may have sent data to the site before that. Read the content of the page before you repeat anything.`
    return this.copy(message, { ...this.details, mayHaveSent: true })
  }

  /**
   * The same error for a call whose tab the engine has closed after it, because the page did not answer any more. The
   * message keeps all its words: a later sentence can say whether something was sent. The last sentence says what to do
   * first.
   */
  afterClose(): ApiError {
    return this.copy(`${this.message} The page did not answer after that and the tab was closed. Open the page again first.`, this.details)
  }

  /** The same error with other words. It stays one of its class. */
  protected copy(message: string, details: ErrorDetails): ApiError {
    return new ApiError(this.code, message, details)
  }
}

/** The reason of an abort signal: work that something outside of it has ended. */
export class EndedError extends ApiError {
  readonly reason: ApprovalClosedReason

  constructor(reason: ApprovalClosedReason, code: ApiErrorCode, message: string, details: ErrorDetails = {}) {
    super(code, message, details)
    this.name = 'EndedError'
    this.reason = reason
  }

  protected override copy(message: string, details: ErrorDetails): EndedError {
    return new EndedError(this.reason, this.code, message, details)
  }
}

/**
 * The error of an action that ended by itself before the time of the call was up, so nothing of it is left under way. A
 * wait whose last look crosses that time has it too. The engine waits for the end of that look.
 */
export class GaveUpError extends ApiError {
  constructor(message: string, details: ErrorDetails = {}) {
    super('timeout', message, details)
    this.name = 'GaveUpError'
  }

  protected override copy(message: string, details: ErrorDetails): GaveUpError {
    return new GaveUpError(message, details)
  }
}

export function errorBody({ code, message, details: { tabId, index, results, happened, submitted, mayHaveSent, headless } }: ApiError): Record<string, unknown> {
  // JSON leaves out the fields that are undefined.
  return { error: { code, message, tabId, index, results, happened, submitted, mayHaveSent, headless } }
}

/** The code of any error, without its message. */
export function codeOf(error: unknown): string {
  // Nobody gets an answer to such a call, so the API has no code for it.
  if (error instanceof EndedError && error.reason === 'client_gone') return 'client_gone'
  return error instanceof ApiError || error instanceof EngineError ? error.code : 'internal'
}

/** What an agent may know about any error. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error
  if (error instanceof EngineError) {
    if (error.code === 'delete_incomplete') {
      // The engine's own message has the path of the folder. That is for the user.
      return new ApiError(
        'delete_incomplete',
        'The profile is deleted but its folder could not be removed. The engine tries again at its next start.',
      )
    }
    if (Object.hasOwn(API_ERRORS, error.code)) return new ApiError(error.code as ApiErrorCode, error.message)
  }
  log.error('an API call failed', errorFields(error))
  return new ApiError('internal', 'Something went wrong in the engine. Its log has the details.')
}
