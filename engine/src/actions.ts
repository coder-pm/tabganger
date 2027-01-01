import { randomInt } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ElementHandle, Frame, JSHandle, Page } from 'patchright'
import type { ActivityAction } from './activity.ts'
import { ApiError, GaveUpError } from './api/errors.ts'
import { mustNotBeService } from './challenge.ts'
import type { GivenRefs } from './content.ts'
import { documentOf, hasSecretField, readDrawn, rememberPasswords } from './content.ts'
import { cut } from './cut.ts'
import { errorFields } from './errors.ts'
import type { PassChallenge } from './handoff.ts'
import { elementGone, Hand, isTimeoutError, NEWS_MS } from './hand.ts'
import type { Happened, Happenings } from './happenings.ts'
import { oneLine, withoutCase } from './hide.ts'
import { seededRandom } from './human.ts'
import type { Job, Step } from './jobs.ts'
import { parseKey, textEndKey } from './keys.ts'
import type { Limits } from './limits.ts'
import { log } from './log.ts'
import { callPage, PAGE_KEEPS_CHANGING } from './page-call.ts'
import type { Difference } from './page-tools.ts'
import type { Pointer } from './pointer.ts'
import { mayTestValue } from './selectors.ts'
import type { Submits } from './submits.ts'
import { HELD_LOOK_MS } from './submits.ts'
import { within } from './time.ts'
import { UploadFile } from './upload.ts'
import { shownAddress } from './urls.ts'

/** The client of the MCP server knows these words. */
export const WAIT_TOO_LONG = 'The wait is longer than the time that is left. Send a larger timeoutMs or a shorter wait.'
const STILL_LOADING = 'The page is still loading.'
const NOT_IN_STATE = 'The page did not get into this state.'
const POLL_MS = 50
/** The same for a text, for which the whole page is read. */
const TEXT_POLL_MS = 250
/**
 * What a call keeps of its time when it waits for a page after its last action. After that wait the engine can still
 * wait 2 seconds for a frame that does not answer and 1 second for a look at the tab.
 */
const SECOND_SETTLE_SPARE_MS = 3_500
/** How long an action waits for the pages in the tab to look at their password fields. */
const REMEMBER_MS = 2_000
/** How long an upload waits for the page to say what it got. */
const WATCH_END_MS = 1_000
/** Longer than any path that the system takes. */
const MAX_SHOWN_PATH = 4_096
/** What an input of the type "number" can hold. The browser empties it for everything else. */
const NUMBER = String.raw`^-?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$`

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
  | ({ type: 'wait'; ms?: number; text?: string; state?: WaitState; for?: 'load' } & Target)

type Of<T extends Action['type']> = Extract<Action, { type: T }>

export type ActionResult<T> = {
  type: Action['type']
  /** The action sent a form after the user allowed it. */
  submitted?: true
  /** The field does not hold what was typed. */
  differs?: Difference
} & Happened<T>

/** The copies of uploaded files that go when the tab closes. */
export interface TabCopies {
  /** Makes a place for the copy and returns its path. */
  add: (file: UploadFile) => Promise<string>
  /** Removes the one that was added last. */
  drop: () => Promise<void>
}

/** What the question about an upload shows. */
export interface UploadSummary {
  path: string
  size: number
  /** Origin and path of the frame with the file input. Only the scheme when it is not a web address. */
  target: string
  /** The same of the page, when it is another one. */
  page?: string
}

export interface ActionTools<T> {
  pointer: Pointer
  step: Step
  job: Job
  limits: Limits
  happenings: Happenings<T>
  submits: Submits
  /** The refs of the last content of this tab. */
  given: GivenRefs
  dataDir: string
  copies: TabCopies
  /** Gives the handle back at the end of the call. */
  keep: <H extends JSHandle>(handle: H) => H
  /** Resolves when the user allows the upload. The address is the one of the page. */
  askUpload: (summary: UploadSummary, url: string) => Promise<void>
  passChallenge: PassChallenge
  /** For the activity log. Without an error it went well. */
  note: (action: ActivityAction, error?: unknown) => void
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
      if (count(action.ms, action.text, action.for) + targets !== 1) {
        return 'A wait takes one of "ms", "text", "selector", "ref" or "for". Send exactly one of them.'
      }
      if (action.text?.trim() === '') return 'The text to wait for has only spaces. Send a text with other characters.'
      if (ref !== undefined) {
        return action.state === 'hidden' || action.state === 'detached' ? null : 'A wait for a "ref" needs the "state" "hidden" or "detached". For an element that comes later use a "selector" or a "text".'
      }
      return action.state !== undefined && selector === undefined
        ? 'The field "state" needs a "selector" or a "ref". Add one or remove it.'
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

export function count(...values: unknown[]): number {
  return values.filter((value) => value !== undefined).length
}

/** Runs the actions in their order and stops at the first that fails. Its error has the results so far. */
export async function runActions<T extends object>(actions: Action[], tools: ActionTools<T>): Promise<Array<ActionResult<T>>> {
  const { step, happenings } = tools
  const runner = new Runner(tools)
  const results: Array<ActionResult<T>> = []
  for (const [index, action] of actions.entries()) {
    try {
      // The action before can have led to one.
      await tools.passChallenge()
      const { submitted, done: differs } = await runner.act(() => runner.run(action), index === actions.length - 1)
      results.push({ type: action.type, ...(submitted ? { submitted } : {}), ...(differs ? { differs } : {}), ...happenings.take() })
      tools.note(`action.${action.type}`)
    } catch (error) {
      const failure = await known(error, action.type, step)
      tools.note(`action.${action.type}`, failure)
      throw failure.with({ index, results })
    }
  }
  return results
}

/**
 * What the library says when the document of an element went away during a call. A frame can do that at any time. The
 * last one is the engine's own.
 */
const DOCUMENT_GONE = [
  'Target page, context or browser has been closed',
  'Execution context was destroyed',
  'Cannot find context with specified id',
  'Frame was detached',
  'Frame has been detached',
  PAGE_KEEPS_CHANGING,
]

/** The browser library's own errors quote selectors and texts, so none of them goes any further. */
export async function known(error: unknown, type: string, step: Step): Promise<ApiError> {
  if (error instanceof ApiError) return error
  try {
    // A tab that closes fails the browser calls a moment before the news arrives.
    await step(() => sleep(NEWS_MS))
  } catch (news) {
    if (news instanceof ApiError) return news
  }
  const text = 'The action could not be finished. The page may have changed at that moment. Read the content again, then decide how to go on.'
  // The tab is still open here, so only the page or the frame has changed.
  if (error instanceof Error && DOCUMENT_GONE.some((one) => error.message.includes(one))) return new ApiError('page_changed', text)
  log.error('an action failed', { type, ...errorFields(error) })
  return new ApiError('internal', text)
}

/** The part of an element in the page that the functions here use. */
interface PageNode {
  type?: string
  value?: string
  checked?: boolean
  disabled?: boolean
  validity?: { badInput: boolean }
  options: Iterable<{ value: string; label: string; matches(selector: string): boolean }>
}

/** In the page. An element can be a form, whose fields take the place of its own properties. */
declare const Node: { prototype: object }
declare const Element: {
  prototype: { checkVisibility(options: { visibilityProperty: boolean }): boolean; getClientRects(): { length: number } }
}
declare const HTMLElement: { prototype: object }

/** Runs in the page. */
function placeOf(node: PageNode): { attached: boolean; visible: boolean } {
  return {
    attached: Reflect.get(Node.prototype, 'isConnected', node) as boolean,
    visible: Element.prototype.checkVisibility.call(node, { visibilityProperty: true }) && Element.prototype.getClientRects.call(node).length > 0,
  }
}

/** Inputs without a text to type. A date or a colour is picked in a window of the browser. */
const NO_TEXT = ['button', 'checkbox', 'color', 'date', 'datetime-local', 'file', 'image', 'month', 'radio', 'range', 'reset', 'submit', 'time', 'week']

/** What a field takes. `lines` is a `textarea` and `editable` an editable element. Both take line breaks. */
export type FieldKind = 'text' | 'lines' | 'editable' | 'checkbox' | 'radio' | 'select' | null

export class Runner<T> {
  readonly hand: Hand
  readonly #tools: ActionTools<T>
  readonly #page: Page
  readonly #step: Step
  /** When a wait looked for a held form for the last time without a question. */
  #lastHeldLook = -Infinity

  constructor(tools: ActionTools<T>) {
    const { pointer, step, job, limits, submits, happenings, passChallenge } = tools
    const random = seededRandom(randomInt(2 ** 32))
    this.hand = new Hand({ pointer, step, job, limits, random, submits, passChallenge, isLeaving: () => happenings.leaving, navigations: () => happenings.navigations })
    this.#tools = tools
    this.#page = tools.pointer.page
    this.#step = tools.step
  }

  /**
   * Does one thing under the guard and waits for what comes of it. `submitted` says whether it sent a
   * form after a question.
   */
  async act<R>(work: () => Promise<R>, isLast: boolean): Promise<{ submitted: boolean; done: R }> {
    const { submits, happenings, limits, job } = this.#tools
    const settle = async (afterAnswer = false): Promise<void> => {
      // How long the call can still wait for a page.
      const spare = (): number => Math.min(limits.arriveMs, job.remainingMs - SECOND_SETTLE_SPARE_MS)
      // The form that the user has allowed is on its way. When the call runs out before the site answers, its tab is
      // closed. Between two actions all of the time stays, because the next action needs the page that comes.
      const isCut = afterAnswer && isLast
      const first = await happenings.settle(this.#step, { ...limits, arriveMs: isCut ? Math.max(limits.reactMs, spare()) : limits.arriveMs })
      // A script can send the form a moment later. Between two actions the guard stays where it is.
      if (!isLast || !submits.asks) return
      await this.#step(() => sleep(limits.submitMs))
      let { isLoaded } = first
      // The tab can have left since then and the first script of the next page can send a form too. A tab that was
      // still on its way gets no second wait, because a page can go on to itself all the time. One to which another
      // page came while the content of the first one was waited for is only watched for a moment, for the same reason.
      if (first.isQuiet && spare() > 0 && (happenings.arrived || happenings.leaving)) {
        isLoaded = (await happenings.settle(this.#step, { ...limits, arriveMs: first.isRestless ? Math.min(limits.reactMs, spare()) : spare() })).isLoaded
      }
      // The question would show half a form when the page is still loading, whichever wait has found it.
      if (spare() > 0 && !happenings.leaving && (happenings.arrived || !isLoaded)) await happenings.loaded(this.#step, spare())
    }
    await this.#remember()
    await submits.arm()
    const done = await work().catch((error: unknown) => {
      throw submits.explain(error)
    })
    await settle()
    return { submitted: await submits.finish(() => settle(true)), done }
  }

  /** What the action does can make the text of a password field visible. */
  async #remember(): Promise<void> {
    const end = Date.now() + REMEMBER_MS
    // A page that is on its way to another one does not answer.
    await this.#step(async () => {
      const remembering = rememberPasswords(this.#page, this.#tools.submits.waits)
      while (!(await within(remembering, POLL_MS))) if (this.#tools.happenings.leaving || Date.now() > end) return
    })
  }

  /** Returns how a field does not hold what was typed. */
  async run(action: Action): Promise<Difference | void> {
    switch (action.type) {
      case 'click':
        return this.hand.click(await this.find(action))
      case 'type':
        return this.type(action, await this.find(action))
      case 'select':
        return this.select(action, await this.find(action))
      case 'upload':
        return this.#upload(action)
      case 'scroll': {
        if (action.dy !== undefined) {
          if (await this.hand.turnWheel(action.dy)) return
          throw new ApiError('bad_request', 'The field with the focus fills the window, so the wheel would change its value. Press Tab first, then scroll.')
        }
        const element = await this.find(action)
        await this.hand.ready(element, 'visible')
        return this.hand.bring(element)
      }
      case 'press': {
        const key = parseKey(action.key) ?? ''
        const focused = await this.#tools.submits.beforeKey()
        await this.hand.pressKey(key)
        return this.#tools.submits.afterKey(key, focused)
      }
      case 'wait':
        return this.#wait(action)
    }
  }

  async kindOf(element: ElementHandle): Promise<FieldKind> {
    const kind = await this.hand.with(element, () =>
      element.evaluate((node: PageNode) => {
        const name = Reflect.get(Element.prototype, 'localName', node) as string
        const isHtml = Reflect.get(Element.prototype, 'namespaceURI', node) === 'http://www.w3.org/1999/xhtml'
        if (name === 'input') return node.type ?? 'text'
        if (name === 'textarea') return 'lines'
        if (name === 'select') return 'select'
        return isHtml && Reflect.get(HTMLElement.prototype, 'isContentEditable', node) ? 'editable' : null
      }),
    )
    if (kind === null || kind === 'lines' || kind === 'editable' || kind === 'select' || kind === 'checkbox' || kind === 'radio') return kind
    return NO_TEXT.includes(kind) ? null : 'text'
  }

  isChecked(element: ElementHandle): Promise<boolean> {
    return this.hand.with(element, () => element.evaluate((node: PageNode) => node.checked === true))
  }

  /** Returns how the field does not hold the text after that. */
  async type({ text, clear = true }: Pick<Of<'type'>, 'text' | 'clear'>, element: ElementHandle): Promise<Difference | void> {
    const kind = await this.kindOf(element)
    if (kind !== 'text' && kind !== 'lines' && kind !== 'editable') {
      throw new ApiError('bad_request', 'The element does not take text. Choose a text box, or use click and press for this one.')
    }
    const lines = text.replace(/\r\n?/g, '\n')
    if (kind === 'text' && lines.includes('\n')) throw hasLineBreak()
    const isNumber = await this.checkNumber(element, lines, clear)
    const pauses = this.hand.planText(lines)
    await this.hand.ready(element, 'editable')
    await this.hand.click(element)
    await this.hand.focus(element)
    const frame = await this.hand.with(element, () => element.ownerFrame())
    if (!frame) throw elementGone()
    const { submits } = this.#tools
    await submits.noteTyping(frame)
    await this.hand.with(element, () => callPage(frame, 'beforeTyping', element, clear, submits.lastPress))
    if (!clear) await this.hand.pressKeyIn(element, textEndKey(process.platform, isNumber))
    else if (await this.#hasText(element)) {
      await this.hand.pressKeyIn(element, 'Control+A')
      await this.hand.with(element, () => callPage(frame, 'lookAtSelected'))
      await this.hand.pressKeyIn(element, 'Backspace')
    }
    const look = this.#watchTyped(frame)
    await this.hand.typeText(element, lines, pauses, kind === 'lines', async (typed, press) => {
      await look(typed)
      await press()
      await look(typed)
    })
    // The page can have taken the text a moment after the last line break.
    if (lines.includes('\n')) await look(lines, true)
    // The last character may have led to another page.
    if (this.#tools.happenings.leaving) return
    const differs = await this.#step(() => callPage(frame, 'afterTyping', lines).catch(() => null))
    await submits.noteTyped(frame)
    return differs ?? undefined
  }

  /**
   * Many pages send at Enter, some of them also with Shift and some of them empty the field a moment later.
   * Returns what looks at the field and gets the text typed so far. It fails when a text that the field held at
   * an earlier look has left it, so that the rest is not sent as another one. A field that never held the text
   * is that of an editor that takes each key. One that lacks only the last words is that of a page that
   * corrects them.
   */
  #watchTyped(frame: Frame): (typed: string, isAll?: boolean) => Promise<void> {
    return async (typed, isAll = false) => {
      // A page that is gone is noticed at the next key.
      if (this.#tools.happenings.leaving) return
      if (!(await this.#step(() => callPage(frame, 'lookAtTyped', typed).catch(() => false)))) return
      await this.#step(() => callPage(frame, 'afterTyping', typed, true).catch(() => null))
      await this.#tools.submits.noteTyped(frame)
      throw new ApiError(
        'page_changed',
        isAll
          ? 'The page took a part of the text after it was typed and may have sent it. All of it was typed. Read the content of the page before you do anything else.'
          : 'The page took the text at a line break and may have sent it. The rest was not typed. Read the content of the page before you do anything else.',
        { mayHaveSent: true },
      )
    }
  }

  /**
   * Returns whether the element is an input for a number. Fails when that can't hold the text. It would show
   * it and send nothing.
   */
  async checkNumber(element: ElementHandle, text: string, clear: boolean): Promise<boolean> {
    const { isNumber, fits } = await this.hand.with(element, () =>
      element.evaluate(
        (node: PageNode, [text, clear, number]) => {
          if (Reflect.get(Element.prototype, 'localName', node) !== 'input' || node.type !== 'number') return { isNumber: false, fits: true }
          const whole = (clear ? '' : (node.value ?? '')) + text
          return { isNumber: true, fits: whole === '' || new RegExp(number).test(whole) }
        },
        [text, clear, NUMBER] as const,
      ),
    )
    if (!fits) throw new ApiError('bad_request', 'The field takes only a number, for example -12.5. Nothing was typed.')
    return isNumber
  }

  #hasText(element: ElementHandle): Promise<boolean> {
    return this.hand.with(element, () =>
      element.evaluate((node: PageNode) => {
        const isForm = Reflect.get(Element.prototype, 'localName', node) === 'form'
        const text = (isForm ? undefined : node.value) ?? (Reflect.get(Node.prototype, 'textContent', node) as string)
        return text !== '' || (!isForm && Boolean(node.validity?.badInput))
      }),
    )
  }

  async select(choice: Pick<Of<'select'>, 'value' | 'label'>, element: ElementHandle): Promise<void> {
    await this.hand.choose(element, await this.findOption(choice, element))
  }

  /** The position of an option that can be chosen. With both, the label counts when no option has the value. */
  async findOption({ value, label }: Pick<Of<'select'>, 'value' | 'label'>, element: ElementHandle): Promise<number> {
    const options = await this.hand.with(element, () =>
      element.evaluate((node: PageNode) =>
        Reflect.get(Element.prototype, 'localName', node) === 'select' ? [...node.options].map((option) => ({ value: option.value, label: option.label, disabled: option.matches(':disabled') })) : null,
      ),
    )
    if (!options) {
      throw new ApiError('bad_request', 'The element is not a select. Open other lists with a click and click the entry.')
    }
    const byValue = options.findIndex((option) => option.value === value)
    const index = byValue >= 0 ? byValue : options.findIndex((option) => option.label.trim() === label?.trim())
    const option = options[index]
    if (!option) throw new ApiError('bad_request', 'The select has no such option. Read the content for its options, then try again.')
    if (option.disabled) throw new ApiError('bad_request', 'This option is disabled. Choose another one.')
    return index
  }

  async #upload({ path, ...target }: Of<'upload'>): Promise<void> {
    const { limits, dataDir } = this.#tools
    const element = await this.find(target)
    const frame = await this.hand.with(element, () => element.ownerFrame())
    if (!frame) throw elementGone()
    if (!(await this.hand.with(element, () => callPage(frame, 'takesFile', element)))) {
      throw new ApiError('bad_request', 'The element is not a file input that takes a file now. Choose an enabled input of the type "file".')
    }
    const opening = UploadFile.open(path, dataDir, limits, this.#step)
    opening.catch(() => {})
    try {
      await this.#attach(await this.#step(() => opening), element, frame)
    } finally {
      // Also when the call ended while the file was being opened.
      await opening.then((file) => file.close(), () => {})
    }
  }

  async #attach(file: UploadFile, element: ElementHandle, frame: Frame): Promise<void> {
    const { job, askUpload, copies, passChallenge } = this.#tools
    const before = this.#addresses(frame)
    const [page, place] = before.map(shownAddress) as [string, string]
    const shown = { path: cut(file.path, MAX_SHOWN_PATH), size: file.size, target: place, ...(place === page ? {} : { page }) }
    await job.offTheClock(() => askUpload(shown, page))
    // One can have come while the user was asked.
    await passChallenge()
    // The user has allowed this file for this page and nothing else.
    if (!(await this.#step(() => file.isSame())) || this.#addresses(frame).join('\n') !== before.join('\n')) throw stale()
    const copy = await copies.add(file)
    try {
      if (!(await file.copyTo(copy, this.#step))) throw stale()
      const takesFile = await this.#step(() => callPage(frame, 'takesFile', element).catch(() => false))
      if (!takesFile || this.#addresses(frame).join('\n') !== before.join('\n')) throw stale()
      if (!(await this.#putFile(copy, element, frame))) {
        throw new ApiError(
          'approval_stale',
          'The page took the file input away before the file reached it. Read the content, then decide how to go on.',
        )
      }
    } catch (error) {
      await copies.drop()
      throw error instanceof ApiError && error.code === 'element_not_found' ? stale() : error
    }
  }

  /**
   * Returns whether the file was in the input when the page was told about it, or is there now. What the page does with
   * the input after that is its own business: many empty or replace it as soon as they have the file.
   */
  async #putFile(copy: string, element: ElementHandle, frame: Frame): Promise<boolean> {
    if (!(await this.#step(() => callPage(frame, 'watchFile', element).catch(() => false)))) throw stale()
    // Asked for now, because a page that has left with the file can't tell any more what it got.
    const watched = callPage(frame, 'watchedFile').catch(() => null)
    try {
      const { submits } = this.#tools
      await this.hand.with(element, () =>
        submits.sendingInput(() => {
          // From here on the page can have the file, whatever it says afterwards.
          submits.noteFile()
          return element.setInputFiles(copy)
        }, { frame }),
      )
    } finally {
      await within(callPage(frame, 'unwatchFile').catch(() => {}), WATCH_END_MS)
    }
    const seen = await this.#step(() => Promise.race([watched, sleep(WATCH_END_MS, null, { ref: false })]))
    // A listener of the page can keep the event to itself. Then the input is asked.
    const file = seen ?? (await this.#step(() => callPage(frame, 'fileIn', element).catch(() => null)))
    return file !== null && file.connected && file.count === 1 && file.name.normalize() === basename(copy).normalize()
  }

  #addresses(frame: Frame): [string, string] {
    return [this.#page.url(), frame.url()]
  }

  async #wait(action: Of<'wait'>): Promise<void> {
    const { ms, text, ref, selector, state = 'visible' } = action
    const { job, limits } = this.#tools
    if (ms !== undefined) {
      this.hand.needs(ms, WAIT_TOO_LONG)
      let end = performance.now() + ms
      for (let left = ms; left > 0; left = end - performance.now()) {
        end += await this.#lookAround()
        await this.#step(() => sleep(Math.max(0, Math.min(this.#lookMs, end - performance.now()))))
      }
      return
    }
    const limit = Math.max(1, Math.min(limits.waitMs, job.remainingMs - limits.spareMs))
    let end = performance.now() + limit
    /** A look of the wait itself only reads the page. When the time of the call ends during it, the wait was in vain. */
    const inTime = async <R>(look: () => Promise<R>, what: string): Promise<R> => {
      try {
        return await look()
      } catch (error) {
        throw error === job.outOfTime ? waitedInVain(what) : error
      }
    }
    if (action.for !== undefined) {
      for (;;) {
        end += await this.#lookAround()
        const left = Math.max(1, end - performance.now())
        try {
          return await inTime(() => this.#step(() => this.#page.waitForLoadState('load', { timeout: Math.min(this.#lookMs, left) })), STILL_LOADING)
        } catch (error) {
          if (!isTimeoutError(error)) throw error
          if (performance.now() >= end) throw waitedInVain(STILL_LOADING)
        }
      }
    }
    const look = text !== undefined ? () => this.#shows(text) : ref !== undefined ? await this.#endOf(ref, state) : () => this.#isIn(selector ?? '', state)
    const isThere = (): Promise<boolean> => inTime(look, NOT_IN_STATE)
    const pause = text === undefined ? POLL_MS : TEXT_POLL_MS
    for (;;) {
      end += await this.#passChallenge()
      // First, because the page that has it can send a form too and is gone after a yes.
      if (await isThere()) return
      // Before the question, so that the page after an allowed form gets one more look.
      if (performance.now() >= end) throw waitedInVain(NOT_IN_STATE)
      let isOver = false
      end += await this.#askAboutHeld(async () => (isOver = await isThere()))
      // What it waits for can be gone at the next look.
      if (isOver) return
      await inTime(() => this.#step(() => sleep(Math.max(0, Math.min(pause, end - performance.now())))), NOT_IN_STATE)
    }
  }

  async #isIn(selector: string, state: WaitState): Promise<boolean> {
    // A page that changes at this moment is asked again.
    const found = await this.#mustNotTell(selector)
      .then(() => this.#step(() => this.#count(selector)))
      .catch((error: unknown) => (error instanceof ApiError ? Promise.reject(error) : null))
    const [attached, visible] = [(found?.all ?? 0) > 0, (found?.visible ?? 0) > 0]
    return found !== null && { attached, detached: !attached, visible, hidden: !visible }[state]
  }

  async #shows(text: string): Promise<boolean> {
    const drawn = await readDrawn(this.#page, this.#step, this.#tools.submits.waits)
    const wanted = withoutCase(oneLine(text))
    return drawn?.some((one) => withoutCase(one).includes(wanted)) ?? false
  }

  /** Returns what tells whether the element of a ref of the last content is gone or, for "hidden", can't be seen. */
  async #endOf(ref: string, state: WaitState): Promise<() => Promise<boolean>> {
    const { refs, documentId } = this.#tools.given
    if (!refs.has(ref) || documentId === null || (await this.#step(() => documentOf(this.#page))) !== documentId) {
      throw new ApiError('element_not_found', 'The last content of this page did not have this ref. Read the content first, then wait with a ref from there.')
    }
    const element = await this.#resolve(ref)
    return async () => {
      const now = element && (await this.#step(() => element.evaluate(placeOf).catch(() => null)))
      if (now?.attached) return state === 'hidden' && !now.visible
      // A tab that closes looks the same for a moment.
      await this.#step(() => sleep(NEWS_MS))
      return true
    }
  }

  /** How long a wait may go on without a look. */
  get #lookMs(): number {
    return Math.min(HELD_LOOK_MS, this.#tools.limits.challengeLookMs)
  }

  /** What a wait does now and then. Returns the time that is not a part of the wait. */
  async #lookAround(): Promise<number> {
    return (await this.#passChallenge()) + (await this.#askAboutHeld())
  }

  /**
   * Has the user asked about a form that the page has sent in the meantime. Returns the time that the user took. What
   * the page did with the answer is a part of the wait, so that it still ends before the call does. With `isOver`
   * nobody is asked when the wait has what it waits for by then.
   */
  async #askAboutHeld(isOver?: () => Promise<boolean>): Promise<number> {
    const { submits, happenings, limits, job } = this.#tools
    const [began, left] = [performance.now(), job.remainingMs]
    if (began - this.#lastHeldLook < HELD_LOOK_MS) return 0
    const hasAsked = await submits.whileWaiting(async () => {
      await happenings.settle(this.#step, limits)
    }, isOver)
    const ended = performance.now()
    // The page can hold the next form already.
    this.#lastHeldLook = hasAsked ? -Infinity : ended
    return hasAsked ? ended - began - (left - job.remainingMs) : 0
  }

  /** Looks for a challenge now and then in a wait. Returns the time that the end of one took, which is not a part of the wait. */
  async #passChallenge(): Promise<number> {
    const began = performance.now()
    return (await this.#tools.passChallenge('now and then')) ? performance.now() - began : 0
  }

  /** The element an action names. Never waits: a ref that is gone would hold the call until its end. */
  async find({ ref, selector }: Target): Promise<ElementHandle> {
    if (selector !== undefined) {
      await this.#mustNotTell(selector)
      const { all } = await this.#step(() => this.#count(selector))
      if (all > 1) {
        throw new ApiError(
          'bad_request',
          `The selector matches ${all} elements. Use a ref from the content or a selector that matches only one.`,
        )
      }
      const found = await this.#step(() => this.#page.evaluateHandle(`Document.prototype.querySelector.call(document, ${JSON.stringify(selector)})`))
      const element = this.#tools.keep(found).asElement()
      if (!element) throw elementGone()
      return element
    }
    if (ref === undefined || !/^(f\d+)?e\d+$/.test(ref)) throw elementGone()
    const element = await this.#resolve(ref)
    if (element) {
      const frame = await this.#step(() => element.ownerFrame().catch(() => null))
      if (frame) mustNotBeService(frame, this.#tools.submits.hasWindow)
      return element
    }
    await this.#step(() => sleep(NEWS_MS))
    throw elementGone()
  }

  /** Null when the element or its frame is gone. */
  async #resolve(ref: string): Promise<ElementHandle | null> {
    const element = await this.#step(() => this.#page.$(`aria-ref=${ref}`).catch(() => null))
    return element && this.#tools.keep(element)
  }

  /** A selector that is found or not found would tell what a secret field holds. */
  async #mustNotTell(selector: string): Promise<void> {
    if (!mayTestValue(selector) || !(await this.#step(() => hasSecretField(this.#page, this.#tools.submits.waits)))) return
    throw new ApiError(
      'bad_request',
      'The selector has the word "value" in it or a pseudo class that depends on a value, such as ":invalid". That is not allowed on a page with a secret field, so use a ref or another selector.',
    )
  }

  async #count(selector: string): Promise<{ all: number; visible: number }> {
    const found = await this.#page.evaluate<{ all: number; visible: number } | null>(`(() => {
      let all
      try {
        all = [...Document.prototype.querySelectorAll.call(document, ${JSON.stringify(selector)})]
      } catch {
        return null
      }
      const visible = all.filter((one) => Element.prototype.checkVisibility.call(one, { visibilityProperty: true }) && Element.prototype.getClientRects.call(one).length > 0)
      return { all: all.length, visible: visible.length }
    })()`)
    if (!found) throw new ApiError('bad_request', 'The selector is not valid CSS. Correct it or use a ref from the content.')
    return found
  }
}

export function hasLineBreak(): ApiError {
  return new ApiError(
    'bad_request',
    'The text has a line break and the field has only one line. Remove it. To send the form, use the action "press" with the key Enter.',
  )
}

/** An earlier action of the same call can have uploaded the same file, so the text speaks only of this one. */
function stale(): ApiError {
  return new ApiError(
    'approval_stale',
    'The file or the page did not stay the same during this call, or the engine could not check that. This action uploaded nothing. Read the content again, then try again.',
  )
}

function waitedInVain(what: string): GaveUpError {
  return new GaveUpError(`${what} Read the content to see how it is now, or wait again.`)
}
