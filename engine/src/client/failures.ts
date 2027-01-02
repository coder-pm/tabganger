// What an agent reads when a tool failed.
import { actionLines } from './action-lines.ts'
import type { Action } from './action-schema.ts'
import type { NoAnswer } from './http.ts'
import { ANSWER_TIMEOUT, ANSWER_TOO_LARGE } from './http.ts'
import type { Visible } from './page-text.ts'
import { fitted, oneLine, result } from './page-text.ts'
import type { Failure } from './shapes.ts'

export type ToolName = 'profiles' | 'open' | 'read' | 'act' | 'close' | 'capture'

/** The end of a call that did not work, in words for the agent. */
export class ToolError extends Error {}

const MAX_MESSAGE = 1_000

export const NOT_RUNNING =
  "Tabganger is not running on the host, or this place can't reach it. Tell the user. They can run `tabganger doctor` here. Do not start or stop it yourself."
export const NOT_TABGANGER =
  'The program at the address is not Tabganger or refused the request. Tell the user to run `tabganger doctor` here.'
export const STILL_ACTING = 'A call of act on this tab is not over. It may be waiting for the answer of the user. Wait for that call to end.'

const PENDING = 'The user has not answered the question on this tab yet. Wait for that call to end.'
const HELD = 'If it runs in a terminal window, its output may be held. Tell the user to run `tabganger doctor` here.'
const PAGE_TOO_LARGE = "The content of this page is larger than 64 MB. These tools can't read it."
const FILE_TOO_LARGE = 'The file is larger than 64 MB. This tool can\'t save it and no file was written. For a PNG of less, send `fullPage` false.'
/** The tools whose answer can be so large. */
const TOO_LARGE: Partial<Record<ToolName, string>> = { read: PAGE_TOO_LARGE, capture: FILE_TOO_LARGE }

/** What the engine says when the time of a call is over. The second is for a call that takes no `timeoutMs`. */
const DEADLINES = ['The call did not finish in time. Try again or send a larger timeoutMs.', 'The call did not finish in time. Try again.']
/** The tools have no such time to send. What else the engine advises stays. */
const WITHOUT_TIME: Record<string, string> = {
  'Send a larger timeoutMs or split the text.': 'Split the text and send each piece in a call of its own. Send every piece after the first with `clear` false, or it replaces the one before.',
  'Send a larger timeoutMs or a shorter wait.': 'Send a shorter wait.',
}

const MAY_HAVE_SENT = 'This call may have sent data to the site before that.'
/** What the engine puts behind its own message together with `mayHaveSent`. It must be the text of the engine. */
const WARNING = ` ${MAY_HAVE_SENT} Read the content of the page before you repeat anything.`
/** What the engine puts behind its own message when it has closed the tab after the call. It must be the text of the engine. */
const CLOSED = ' The page did not answer after that and the tab was closed. Open the page again first.'

const TRY_AGAIN = 'The connection broke. Try again.'
const BROKEN: Record<ToolName, string> = {
  profiles: TRY_AGAIN,
  open: 'The connection broke. A tab may have been opened.',
  read: TRY_AGAIN,
  act: 'The connection broke while Tabganger worked. A form may have been sent. Read the tab before you do anything else. Do not repeat the call.',
  close: TRY_AGAIN,
  capture: 'The connection broke. No file was written. Try again.',
}

/** For the call without the token that got no answer in its time. */
export function silent(ms: number): ToolError {
  return new ToolError(`Tabganger took the connection and gave no answer in ${seconds(ms)}. ${HELD}`)
}

/** For a call that got no whole answer in its time. Without a connection nothing has reached the engine. */
export function noAnswer(tool: ToolName, { isConnected, code }: NoAnswer, ms: number): ToolError {
  if (!isConnected) return new ToolError(NOT_RUNNING)
  if (code === ANSWER_TOO_LARGE) return new ToolError(TOO_LARGE[tool] ?? NOT_TABGANGER)
  if (code !== ANSWER_TIMEOUT) return new ToolError(BROKEN[tool])
  const form = tool === 'act' ? ' A form may have been sent. Read the tab before you act again.' : ''
  return new ToolError(`Tabganger gave no answer in ${seconds(ms)}. ${HELD}${form}`)
}

interface Context {
  /** Those of the call, for `act`. */
  actions: Action[]
  /** What the user has to know when the browser is missing. */
  browser: string
  visible: Visible
}

/** For an error that the engine answered. */
export function failed(tool: ToolName, answered: Failure, { actions, browser, visible }: Context): ToolError {
  const failure = withoutWarning(answered)
  const isTold = tellsItself(answered)
  if (failure.code === 'forbidden') return new ToolError(NOT_TABGANGER)
  const isAct = tool === 'act'
  const { results, happened } = isAct ? failure : {}
  const { own, page } = actionLines(results, actions, visible, happened)
  const texts = [isAct ? whichFailed(failure) : '', messageOf(failure, visible), sentenceFor(failure, browser), aboutSending(failure, isTold), aboutTab(failure, isTold)]
  const lines = [...own, texts.filter((text) => text !== '').join(' ')]
  return new ToolError(page.length === 0 ? lines.join('\n') : result(lines, fitted(page)))
}

/** Without the warning of the engine. The agent reads it once, from `aboutSending`, also when the message is not told. */
function withoutWarning(failure: Failure): Failure {
  const { message, mayHaveSent = false } = failure
  return mayHaveSent && message.endsWith(WARNING) ? { ...failure, message: message.slice(0, -WARNING.length) } : failure
}

/** Whether the agent reads in the message of the engine itself that data may have gone out. Then nothing says it again. */
function tellsItself(answered: Failure): boolean {
  const { message, mayHaveSent = false } = answered
  return mayHaveSent && !message.endsWith(WARNING) && isShown(answered)
}

function whichFailed({ index, results }: Failure): string {
  if (results !== undefined) return `Action ${results.length + 1} failed.`
  return index === undefined ? '' : `Nothing was done. Action ${index + 1} is not valid.`
}

/** Whether the agent reads the message of the engine. */
function isShown({ code, message, submitted = false }: Failure): boolean {
  // What the server says about these is all that the agent needs. The engine would tell it to do the work of the user.
  if (code === 'login_required' || code === 'browser_missing' || code === 'shutting_down') return false
  // It names a header. After a form it says that a form can have been sent.
  if (code === 'unauthorized' && !submitted) return false
  return !DEADLINES.includes(message)
}

/** The message of the engine, unless it names something that the tools do not have. */
function messageOf(failure: Failure, visible: Visible): string {
  const { code, message, tabId } = failure
  if (!isShown(failure)) {
    if (!DEADLINES.includes(message)) return ''
    return tabId === undefined ? 'The call took too long and the tab was closed.' : 'The call took too long.'
  }
  return [oneLine(withoutTime(message), MAX_MESSAGE, visible), insteadOf(code, message)].filter((text) => text !== '').join(' ')
}

/** A sentence ends with a full stop and a space. */
function withoutTime(message: string): string {
  const sentences = message.split(/(?<=\.) /).map((one) => (one.includes('timeoutMs') ? (WITHOUT_TIME[one] ?? '') : one))
  return sentences.filter((one) => one !== '').join(' ')
}

/** What the agent can do when the message names something of the HTTP API that these tools do not have. */
function insteadOf(code: string, message: string): string {
  // Its path names a file of the other computer.
  if (message.includes('"upload"')) return 'These tools have no action "upload". Tell the user that the page wants a file.'
  if (message.includes('"navigate"')) return 'These tools have no "navigate". Use open with `tab` and the address of the page.'
  if (code === 'too_large') return 'These tools have no body and no headers. Send less in one call.'
  return ''
}

function sentenceFor({ code, submitted = false, headless = false }: Failure, browser: string): string {
  switch (code) {
    case 'unauthorized':
      return 'Tabganger refused the token. Tell the user to run `tabganger doctor` here.'
    case 'browser_missing':
      return browser
    case 'shutting_down': {
      const form = ' A form can have been sent before that. When Tabganger runs again, open the page and look whether the post is there before you send anything.'
      return `Tabganger is stopping or was stopped. Its tabs are closed. Tell the user. Do not start it yourself.${submitted ? form : ''}`
    }
    case 'login_required':
      if (headless) {
        return 'This page asks for a login and the profile runs without a window. Tell the user to type `profile open` with the name of the profile at the terminal of Tabganger, to log in in the window and to type `profile close` with the name. Then open the page again.'
      }
      return 'This page asks for a login. Tell the user to log in in the window of the profile, then read the tab again.'
    case 'challenge_required':
      if (headless) {
        // The message of the engine says what the user has to do there. This names the commands.
        return 'The user opens the profile in a window with `profile open` and its name at the terminal of Tabganger and closes it with `profile close` and its name. Do not try to pass the check yourself.'
      }
      return 'Tell the user. Do not try to pass the check yourself.'
    case 'approval_pending':
      return PENDING
    case 'too_many_tabs':
      return 'Close a tab that you opened. If you know none, tell the user to type `profile close <name>` at the terminal of Tabganger.'
    default:
      return ''
  }
}

/** A form that went out says more, so nothing is said about other data then. */
function aboutSending({ code, submitted = false, mayHaveSent = false }: Failure, isTold: boolean): string {
  if (submitted || !mayHaveSent || isTold) return ''
  // The tabs are closed then, so nothing else says what to do.
  return code === 'shutting_down' ? `${MAY_HAVE_SENT} When Tabganger runs again, open the page and look whether the post is there before you send anything.` : MAY_HAVE_SENT
}

function aboutTab(failure: Failure, isTold: boolean): string {
  const { code, message, tabId, submitted = false, mayHaveSent = false } = failure
  if (code === 'shutting_down') return ''
  if (tabId !== undefined) return `Tab ${tabId} is still open.${mayHaveSent && !submitted && !isTold ? ' Read it before you repeat anything.' : ''}`
  if (!submitted && !mayHaveSent) return ''
  // The one answer that can leave a tab open without its id.
  if (code === 'unauthorized') return 'The tab may still be open. When the token works again, look whether the post is there before you send anything.'
  const look = 'Open the page again and look whether the post is there before you send anything.'
  // What stands for that message has said already that the tab was closed. The engine can have said it too.
  return DEADLINES.includes(message) || (message.endsWith(CLOSED) && isShown(failure)) ? look : `The tab was closed. ${look}`
}

export function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} seconds`
}
