import { randomInt } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ElementHandle, Page } from 'patchright'
import { ApiError } from './api/errors.ts'
import { errorFields } from './errors.ts'
import { elementGone, Hand, isTimeoutError, NEWS_MS, SPARE_MS } from './hand.ts'
import type { Happened, Happenings } from './happenings.ts'
import { seededRandom } from './human.ts'
import type { Job, Step } from './jobs.ts'
import { parseKey } from './keys.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import type { Pointer } from './pointer.ts'
import type { UploadFile } from './upload.ts'
import { checkUpload } from './upload.ts'

const POLL_MS = 50

/** An element by its ref in the last content or by a CSS selector for the main frame. */
export interface Target {
  ref?: string
  selector?: string
}

type WaitState = 'attached' | 'detached' | 'visible' | 'hidden'

/** An action as it is in a call. `checkActions` looks at what the schema can't tell. */
export type Action =
  | ({ type: 'click' } & Target)
  | ({ type: 'type'; text: string; clear?: boolean } & Target)
  | ({ type: 'select'; value?: string; label?: string } & Target)
  | ({ type: 'upload'; path: string } & Target)
  | ({ type: 'scroll'; dy?: number } & Target)
  | { type: 'press'; key: string }
  | { type: 'wait'; ms?: number; selector?: string; state?: WaitState; for?: 'load' }

type Of<T extends Action['type']> = Extract<Action, { type: T }>

export type ActionResult<T> = { type: Action['type'] } & Happened<T>

/** What the question about an upload shows. */
export interface UploadSummary {
  path: string
  size: number
  /** Origin and path of the page. */
  target: string
}

export interface ActionTools<T> {
  pointer: Pointer
  step: Step
  job: Job
  limits: Limits
  happenings: Happenings<T>
  dataDir: string
  /** Resolves when the user allows the upload. */
  askUpload: (summary: UploadSummary) => Promise<void>
}

/** Fails on the first action whose fields do not fit together, before any of them runs. */
export function checkActions(actions: Action[]): void {
  for (const [index, action] of actions.entries()) {
    const problem = problemOf(action)
    if (problem !== null) throw new ApiError('bad_request', problem, { index })
  }
}

function problemOf(action: Action): string | null {
  const { ref, selector } = action as Target
  const targets = count(ref, selector)
  switch (action.type) {
    case 'press':
      return parseKey(action.key) === null
        ? 'This key can not be pressed. Use Enter, Tab, Shift+Tab, Escape, Backspace, Delete, Space, an arrow key, Home, End, PageUp, PageDown, one character or Control+A.'
        : null
    case 'wait':
      if (count(action.ms, action.selector, action.for) !== 1) {
        return 'A wait takes one of "ms", "selector" or "for". Send exactly one of them.'
      }
      return action.state !== undefined && action.selector === undefined
        ? 'The field "state" needs a "selector". Add one or remove it.'
        : null
    case 'scroll':
      return targets + count(action.dy) === 1 ? null : 'A scroll takes one of "dy", "ref" or "selector". Send exactly one of them.'
    default:
      if (targets !== 1) return 'The action needs one element. Send either "ref" or "selector".'
      if (action.type === 'select' && count(action.value, action.label) !== 1) {
        return 'A select takes either "value" or "label". Send exactly one of them.'
      }
      if (action.type === 'upload' && !isAbsolute(action.path)) return 'The path of the file must be absolute. Send the full path.'
      return null
  }
}

function count(...values: unknown[]): number {
  return values.filter((value) => value !== undefined).length
}

/** Runs the actions in their order and stops at the first that fails. Its error has the results so far. */
export async function runActions<T extends object>(actions: Action[], tools: ActionTools<T>): Promise<Array<ActionResult<T>>> {
  const { pointer, step, job, limits, happenings } = tools
  const random = seededRandom(randomInt(2 ** 32))
  const hand = new Hand({ pointer, step, job, limits, random, isLeaving: () => happenings.leaving })
  const results: Array<ActionResult<T>> = []
  for (const [index, action] of actions.entries()) {
    try {
      await new Runner(hand, tools).run(action)
      await happenings.settle(step, limits)
      results.push({ type: action.type, ...happenings.take() })
    } catch (error) {
      throw (await known(error, action, step)).with({ index, results })
    }
  }
  return results
}

/** The browser library's own errors quote selectors and texts, so none of them goes any further. */
async function known(error: unknown, { type }: Action, step: Step): Promise<ApiError> {
  if (error instanceof ApiError) return error
  try {
    // A tab that closes fails the browser calls a moment before the news arrives.
    await step(() => sleep(NEWS_MS))
  } catch (news) {
    if (news instanceof ApiError) return news
  }
  log.error('an action failed', { type, ...errorFields(error) })
  return new ApiError(
    'internal',
    'The action could not be finished. The page may have changed at that moment. Read the content again, then decide how to go on.',
  )
}

/** The part of an element in the page that the functions here use. */
interface PageNode {
  localName: string
  type?: string
  value?: string
  textContent: string
  isContentEditable: boolean
  disabled?: boolean
  webkitdirectory?: boolean
  validity?: { badInput: boolean }
  options: Iterable<{ value: string; label: string; disabled: boolean }>
}

/** Inputs without a text to type. A date or a colour is picked in a window of the browser. */
const NO_TEXT = ['button', 'checkbox', 'color', 'date', 'datetime-local', 'file', 'image', 'month', 'radio', 'range', 'reset', 'submit', 'time', 'week']

class Runner<T> {
  readonly #hand: Hand
  readonly #tools: ActionTools<T>
  readonly #page: Page
  readonly #step: Step

  constructor(hand: Hand, tools: ActionTools<T>) {
    this.#hand = hand
    this.#tools = tools
    this.#page = tools.pointer.page
    this.#step = tools.step
  }

  async run(action: Action): Promise<void> {
    switch (action.type) {
      case 'click':
        return this.#hand.click(await this.#find(action))
      case 'type':
        return this.#type(action, await this.#find(action))
      case 'select':
        return this.#select(action, await this.#find(action))
      case 'upload':
        return this.#upload(action)
      case 'scroll': {
        if (action.dy !== undefined) return this.#hand.turnWheel(action.dy)
        const element = await this.#find(action)
        await this.#hand.ready(element, 'visible')
        return this.#hand.bring(element)
      }
      case 'press':
        return this.#hand.pressKey(parseKey(action.key) ?? '')
      case 'wait':
        return this.#wait(action)
    }
  }

  async #type({ text, clear = true }: Of<'type'>, element: ElementHandle): Promise<void> {
    const kind = await this.#hand.with(element, () =>
      element.evaluate((node: PageNode) => (node.localName === 'textarea' || node.isContentEditable ? 'lines' : node.localName === 'input' ? node.type : null)),
    )
    if (kind == null || NO_TEXT.includes(kind)) {
      throw new ApiError('bad_request', 'The element does not take text. Choose a text box, or use click and press for this one.')
    }
    const lines = text.replace(/\r\n?/g, '\n')
    if (kind !== 'lines' && lines.includes('\n')) {
      throw new ApiError(
        'bad_request',
        'The text has a line break and the field has only one line. Remove it. To send the form, use the action "press" with the key Enter.',
      )
    }
    const pauses = this.#hand.planText(lines)
    await this.#hand.ready(element, 'editable')
    await this.#hand.click(element)
    await this.#hand.focus(element)
    if (!clear) await this.#hand.pressKey('TextEnd')
    else if (await this.#hasText(element)) {
      await this.#hand.pressKey('Control+A')
      await this.#hand.pressKey('Backspace')
    }
    await this.#hand.typeText(lines, pauses)
  }

  #hasText(element: ElementHandle): Promise<boolean> {
    return this.#hand.with(element, () =>
      element.evaluate((node: PageNode) => (node.value ?? node.textContent) !== '' || Boolean(node.validity?.badInput)),
    )
  }

  async #select({ value, label }: Of<'select'>, element: ElementHandle): Promise<void> {
    const options = await this.#hand.with(element, () =>
      element.evaluate((node: PageNode) =>
        node.localName === 'select' ? [...node.options].map(({ value, label, disabled }) => ({ value, label, disabled })) : null,
      ),
    )
    if (!options) {
      throw new ApiError('bad_request', 'The element is not a select. Open other lists with a click and click the entry.')
    }
    const index = options.findIndex((option) => (label === undefined ? option.value === value : option.label.trim() === label.trim()))
    const option = options[index]
    if (!option) throw new ApiError('bad_request', 'The select has no such option. Read the content for its options, then try again.')
    if (option.disabled) throw new ApiError('bad_request', 'This option is disabled. Choose another one.')
    await this.#hand.choose(element, index)
  }

  async #upload({ path, ...target }: Of<'upload'>): Promise<void> {
    const { job, limits, dataDir, askUpload } = this.#tools
    const check = (): Promise<UploadFile> => this.#step(() => checkUpload(path, dataDir, limits.uploadBytes))
    const element = await this.#find(target)
    const isFileInput = await this.#hand.with(element, () =>
      element.evaluate((node: PageNode) => node.localName === 'input' && node.type === 'file' && !node.disabled && !node.webkitdirectory),
    )
    if (!isFileInput) {
      throw new ApiError('bad_request', 'The element is not a file input that takes a file now. Choose an enabled input of the type "file".')
    }
    const file = await check()
    const url = this.#page.url()
    const { size } = file
    await job.offTheClock(() => askUpload({ path: file.path, size, target: withoutQuery(url) }))
    // The user has allowed this file for this page and nothing else.
    const now = await check().catch((error: unknown) => {
      if (error instanceof ApiError && error.code !== 'bad_request') throw error
      return null
    })
    if (now?.path !== file.path || now.size !== size || now.modifiedMs !== file.modifiedMs || this.#page.url() !== url) throw stale()
    try {
      await this.#hand.with(element, () => element.setInputFiles(file.path))
    } catch (error) {
      throw error instanceof ApiError && error.code === 'element_not_found' ? stale() : error
    }
  }

  async #wait(action: Of<'wait'>): Promise<void> {
    const { ms, selector, state = 'visible' } = action
    if (ms !== undefined) {
      this.#hand.needs(ms, 'The wait is longer than the time that is left. Send a larger timeoutMs or a shorter wait.')
      await this.#step(() => sleep(ms))
      return
    }
    const { job, limits } = this.#tools
    const limit = Math.max(1, Math.min(limits.waitMs, job.remainingMs - SPARE_MS))
    if (selector === undefined) {
      try {
        await this.#step(() => this.#page.waitForLoadState('load', { timeout: limit }))
      } catch (error) {
        throw isTimeoutError(error) ? waitedInVain('The page is still loading.') : error
      }
      return
    }
    const end = Date.now() + limit
    for (;;) {
      // A page that changes at this moment is asked again.
      const found = await this.#step(() => this.#count(selector).catch((error: unknown) => (error instanceof ApiError ? Promise.reject(error) : null)))
      const [attached, visible] = [(found?.all ?? 0) > 0, (found?.visible ?? 0) > 0]
      if (found && { attached, detached: !attached, visible, hidden: !visible }[state]) return
      if (Date.now() >= end) throw waitedInVain('The page did not get into this state.')
      await this.#step(() => sleep(POLL_MS))
    }
  }

  /** The element an action names. Never waits: a ref that is gone would hold the call until its end. */
  async #find({ ref, selector }: Target): Promise<ElementHandle> {
    if (selector !== undefined) {
      const { all } = await this.#step(() => this.#count(selector))
      if (all > 1) {
        throw new ApiError(
          'bad_request',
          `The selector matches ${all} elements. Use a ref from the content or a selector that matches only one.`,
        )
      }
      const found = await this.#step(() => this.#page.evaluateHandle(`document.querySelector(${JSON.stringify(selector)})`))
      const element = found.asElement()
      if (!element) throw elementGone()
      return element
    }
    if (ref === undefined || !/^(f\d+)?e\d+$/.test(ref)) throw elementGone()
    // Also fails when the frame of the ref is gone.
    const element = await this.#step(() => this.#page.$(`aria-ref=${ref}`).catch(() => null))
    if (element) return element
    await this.#step(() => sleep(NEWS_MS))
    throw elementGone()
  }

  async #count(selector: string): Promise<{ all: number; visible: number }> {
    const found = await this.#page.evaluate<{ all: number; visible: number } | null>(`(() => {
      let all
      try {
        all = [...document.querySelectorAll(${JSON.stringify(selector)})]
      } catch {
        return null
      }
      const visible = all.filter((one) => one.checkVisibility({ visibilityProperty: true }) && one.getClientRects().length > 0)
      return { all: all.length, visible: visible.length }
    })()`)
    if (!found) throw new ApiError('bad_request', 'The selector is not valid CSS. Correct it or use a ref from the content.')
    return found
  }
}

/** Where the file goes, as the user is shown it. A query can hold private data and hide the rest. */
function withoutQuery(address: string): string {
  const url = URL.parse(address)
  return url && url.origin !== 'null' ? url.origin + url.pathname : address.replace(/[?#].*$/s, '')
}

function stale(): ApiError {
  return new ApiError(
    'approval_stale',
    'The file or the page changed while the user was asked. Nothing was uploaded. Read the content again, then try again.',
  )
}

function waitedInVain(what: string): ApiError {
  return new ApiError('timeout', `${what} Read the content to see how it is now, or wait again.`)
}
