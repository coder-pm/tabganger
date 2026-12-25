// What an agent reads when a tool failed.
import * as z from 'zod'
import type { Visible } from './page-text.ts'

export type ToolName = 'profiles' | 'open' | 'read' | 'act' | 'close'

/** The end of a call that did not work, in words for the agent. */
export class ToolError extends Error {}

/** An error of the engine. */
export const FAILURE = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    /** A tab that the call left open. */
    tabId: z.string().optional(),
    /** The action that failed, from 0. */
    index: z.number().optional(),
    /** One for each action that was done before. Without them none has run. */
    results: z.array(z.unknown()).optional(),
    /** The call had sent a form before the error. */
    submitted: z.boolean().optional(),
  }),
})

export type Failure = z.infer<typeof FAILURE>['error']

/** What an action that was done says about the tabs that it opened. */
const OPENED = z.object({ openedTabs: z.array(z.object({ id: z.string() })) })

export const NOT_RUNNING =
  "Tabganger is not running on the host, or this place can't reach it. Tell the user. They can run `tabganger doctor` here. Do not start or stop it yourself."
export const NOT_TABGANGER =
  'The program at the address is not Tabganger or refused the request. Tell the user to run `tabganger doctor` here.'
export const PENDING = 'The user has not answered the question on this tab yet. Wait for that call to end.'

const LOOK_FIRST = 'The tab was closed. Open the page again and look whether the post is there before you send anything.'

const TRY_AGAIN = 'The connection broke. Try again.'
const BROKEN: Record<ToolName, string> = {
  profiles: TRY_AGAIN,
  open: 'The connection broke. A tab may have been opened.',
  read: TRY_AGAIN,
  act: 'The connection broke while Tabganger worked. A form may have been sent. Read the tab before you do anything else. Do not repeat the call.',
  close: TRY_AGAIN,
}

/** For a call that got no whole answer. Without a connection nothing has reached the engine. */
export function noAnswer(tool: ToolName, isConnected: boolean): ToolError {
  return new ToolError(isConnected ? BROKEN[tool] : NOT_RUNNING)
}

/** For an error that the engine answered. `browser` is what the user has to know when the browser is missing. */
export function failed(tool: ToolName, failure: Failure, browser: string, visible: Visible): ToolError {
  const { code, tabId, submitted = false } = failure
  if (code === 'forbidden') return new ToolError(NOT_TABGANGER)
  const tab = tabId !== undefined ? `Tab ${visible(tabId)} is still open.` : submitted ? LOOK_FIRST : ''
  const texts = [tool === 'act' ? whatWasDone(failure) : '', visible(messageOf(failure)), sentenceFor(code, browser), tab, openedBefore(failure, visible)]
  return new ToolError(texts.filter((text) => text !== '').join(' '))
}

/** The agent has to know these tabs to close them. */
function openedBefore({ results = [] }: Failure, visible: Visible): string {
  const ids = results.flatMap((one) => {
    const known = OPENED.safeParse(one)
    return known.success ? known.data.openedTabs.map(({ id }) => visible(id)) : []
  })
  return ids.length === 0 ? '' : `The actions before it opened these tabs: ${ids.join(', ')}.`
}

function whatWasDone({ index, results }: Failure): string {
  if (results === undefined) return index === undefined ? '' : `Nothing was done. Action ${index + 1} is not valid.`
  return `Action ${results.length + 1} failed.${results.length > 0 ? ' The actions before it were done.' : ''}`
}

/** The message of the engine, unless it names something that the tools do not have. */
function messageOf({ code, message, tabId, submitted = false }: Failure): string {
  if (code === 'login_required') return ''
  // It names a header. After a form it says that the form was sent.
  if (code === 'unauthorized' && !submitted) return ''
  // The engine has an action for a file. These tools do not, because its path names a file of the other computer.
  if (message.includes('"upload"')) return `${message} These tools have no action "upload". Tell the user that the page wants a file.`
  if (!message.includes('timeoutMs')) return message
  return tabId === undefined ? 'The call took too long and the tab was closed.' : 'The call took too long.'
}

function sentenceFor(code: string, browser: string): string {
  switch (code) {
    case 'unauthorized':
      return 'Tabganger refused the token. Tell the user to run `tabganger doctor` here.'
    case 'browser_missing':
      return browser
    case 'login_required':
      return 'This page asks for a login. Tell the user to log in in the window of the profile, then read the tab again.'
    case 'challenge_required':
      return 'Tell the user. Do not try to pass the check yourself.'
    case 'approval_pending':
      return PENDING
    case 'too_many_tabs':
      return 'Close a tab that you opened. If you know none, tell the user to type `profile close <name>` at the terminal of Tabganger.'
    default:
      return ''
  }
}
