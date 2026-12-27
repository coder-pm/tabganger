import type { ElementHandle } from 'patchright'
import type { ActionTools, FieldKind, Target } from './actions.ts'
import { count, hasLineBreak, known, Runner } from './actions.ts'
import { ApiError } from './api/errors.ts'
import type { Happened } from './happenings.ts'
import type { Difference } from './page-tools.ts'
import type { Hit } from './submits.ts'

const CHECK_TRIES = 2

export type FormField = Target & { value: string | boolean }

export interface FormCall {
  fields: FormField[]
  /** True for the button of the form itself. */
  submit: boolean | Target
}

export type FormResult<T> = {
  /** A submit of the form has reached the page. */
  submitted: boolean
  /** The positions of the inputs and textareas that do not hold what was typed. The form is not sent then. */
  differs?: number[]
  /** The same for editable elements. They do not stop the form. */
  differsInEditors?: Array<{ index: number; differs: Difference }>
} & Happened<T>

interface Found {
  element: ElementHandle
  kind: Exclude<FieldKind, null>
  value: string | boolean
}

/** Fails when the elements are not named clearly, before anything runs. */
export function checkForm({ fields, submit }: FormCall): void {
  for (const [index, { ref, selector }] of fields.entries()) {
    if (count(ref, selector) !== 1) {
      throw new ApiError('bad_request', 'The field needs one element. Send either "ref" or "selector".', { index })
    }
  }
  if (typeof submit !== 'boolean' && count(submit.ref, submit.selector) !== 1) {
    throw new ApiError('bad_request', 'The button in "submit" needs one element. Send either "ref" or "selector".')
  }
}

/** Fills the fields in their order and sends the form if the call says so. */
export async function runForm<T extends object>(call: FormCall, tools: ActionTools<T>): Promise<FormResult<T>> {
  let part: 'form.fill' | 'form.submit' = 'form.fill'
  try {
    await tools.passChallenge()
    const result = await fillAndSend(call, tools, () => {
      tools.note(part)
      part = 'form.submit'
    })
    if (result.submitted) tools.note('form.submit')
    return result
  } catch (error) {
    const failure = await known(error, 'form', tools.step)
    tools.note(part, failure)
    throw failure
  }
}

async function fillAndSend<T extends object>({ fields, submit }: FormCall, tools: ActionTools<T>, filled: () => void): Promise<FormResult<T>> {
  const { step, happenings, submits, passChallenge } = tools
  const runner = new Runner(tools)
  /** Errors about a field have its position. */
  const at = async <R>(index: number, work: () => Promise<R>): Promise<R> => {
    try {
      return await work()
    } catch (error) {
      throw (await known(error, 'form', step)).with({ index })
    }
  }

  // All of them first, so that nothing is typed when one is wrong.
  const found: Found[] = []
  for (const [index, field] of fields.entries()) found.push(await at(index, () => look(runner, field)))
  const [first] = found
  if (!first) return { submitted: false }
  try {
    if (submit !== false) {
      if (!(await submits.oneForm(found.map(({ element }) => element)))) {
        throw new ApiError(
          'bad_request',
          'The fields are not all in one form, so nothing was typed. Send the fields of one form or leave out "submit".',
        )
      }
      if (!(await findButton(runner, first, submit, tools))) lineOf(found)
    }
  } catch (error) {
    throw await known(error, 'form', step)
  }

  let submitted = false
  const differs: number[] = []
  const differsInEditors: Array<{ index: number; differs: Difference }> = []
  for (const [index, field] of found.entries()) {
    const isLast = submit === false && index === found.length - 1
    const one = await at(index, async () => {
      // The field before can have led to one.
      await passChallenge()
      return runner.act(() => fill(runner, field), isLast)
    })
    if (one.submitted) submitted = true
    if (one.done && field.kind === 'editable') differsInEditors.push({ index, differs: one.done })
    else if (one.done) differs.push(index)
  }
  filled()
  try {
    // With a wrong value the form is not sent. What the page may send now is waited for as at every end.
    if (submit !== false && differs.length > 0) submitted = (await runner.act(() => Promise.resolve(), true)).submitted || submitted
    // A page can send its form by itself when the last field is full. Then it is gone.
    else if (submit !== false && !(submitted && (await isGone(runner, first)))) submitted = (await send(runner, found, submit, tools)) || submitted
  } catch (error) {
    throw await known(error, 'form', step)
  }
  return {
    submitted,
    ...(differs.length > 0 ? { differs } : {}),
    ...(differsInEditors.length > 0 ? { differsInEditors } : {}),
    ...happenings.take(),
  }
}

async function look<T>(runner: Runner<T>, { value, ...target }: FormField): Promise<Found> {
  const element = await runner.find(target)
  const kind = await runner.kindOf(element)
  if (kind === null) {
    throw new ApiError(
      'bad_request',
      'The element can not be filled in. Use a text field, a check box, a radio button or a select. For a file use the action "upload".',
    )
  }
  const isBox = kind === 'checkbox' || kind === 'radio'
  if (isBox !== (typeof value === 'boolean')) {
    throw new ApiError('bad_request', isBox ? 'The value of a check box or a radio button is true or false.' : 'The value of this field must be a text.')
  }
  if (kind === 'text' && /[\r\n]/.test(String(value))) throw hasLineBreak()
  if (kind === 'radio' && value === false && (await runner.isChecked(element))) {
    throw new ApiError('bad_request', 'A radio button can not be turned off. Send true for another one of its group.')
  }
  await runner.hand.mustBe(element, kind === 'text' || kind === 'lines' || kind === 'editable' ? 'editable' : 'enabled')
  if (kind === 'text') await runner.checkNumber(element, String(value), true)
  if (kind === 'select') await runner.findOption({ value: String(value), label: String(value) }, element)
  return { element, kind, value }
}

/** Returns how the field does not hold the value after that. */
async function fill<T>(runner: Runner<T>, { element, kind, value }: Found): Promise<Difference | void> {
  await runner.hand.stay(element)
  if (typeof value === 'string') {
    return kind === 'select' ? runner.select({ value, label: value }, element) : runner.type({ text: value }, element)
  }
  for (let n = 0; n < CHECK_TRIES; n++) {
    if ((await runner.isChecked(element)) === value) return
    await runner.hand.click(element)
  }
  if ((await runner.isChecked(element)) !== value) {
    throw new ApiError('bad_request', 'The box did not take the value. The page may not allow it now. Read the content again.')
  }
}

async function isGone<T>(runner: Runner<T>, { element }: Found): Promise<boolean> {
  try {
    await runner.hand.stay(element)
    return false
  } catch (error) {
    if (error instanceof ApiError && error.code === 'page_changed') return true
    throw error
  }
}

/** The button that is to send the form. Null when Enter has to do it. */
async function findButton<T>(runner: Runner<T>, { element }: Found, submit: true | Target, { submits, keep }: ActionTools<T>): Promise<{ button: ElementHandle; hit: Hit } | null> {
  const button = submit === true ? await submits.defaultButton(element) : await runner.find(submit)
  if (!button) return null
  const hit = await submits.button(element, keep(button))
  if (!hit) {
    throw new ApiError('bad_request', 'The button in "submit" belongs to another form or to none. Choose one of the form with the fields.')
  }
  return { button, hit }
}

/** Returns whether a submit of the form has reached the page. */
async function send<T>(runner: Runner<T>, fields: Found[], submit: true | Target, tools: ActionTools<T>): Promise<boolean> {
  const { submits, passChallenge } = tools
  const [first] = fields
  if (!first) return false
  await passChallenge()
  await runner.hand.stay(first.element)
  // Once more, because a page can have made its button anew.
  const found = await findButton(runner, first, submit, tools)
  const reached = await submits.expect(first.element)
  await runner.act(async () => {
    if (!found) {
      const { element } = lineOf(fields)
      await runner.hand.focus(element)
      return runner.hand.pressKey('Enter')
    }
    const { button, hit } = found
    if (submits.asks && hit.kind === 'submit' && !hit.sends) {
      // The button does not send the form by itself, so nothing else would ask.
      do {
        await runner.hand.stay(first.element)
        const now = await submits.button(first.element, button)
        if (now) await submits.approve(now)
        // What the user has allowed does not outlast a challenge that took the page.
      } while ((await passChallenge()) && !(await submits.hasPassed()))
      // The page has sent it by itself.
      if (await submits.hasPassed()) return
    }
    await runner.hand.click(button)
  }, true)
  return reached()
}

/** The field to press Enter in. */
function lineOf(fields: Found[]): Found {
  const last = fields.findLast(({ kind }) => kind === 'text')
  if (last) return last
  throw new ApiError(
    'bad_request',
    'The form has no button that can be seen and no text field with one line to press Enter in. Send the button as "submit".',
  )
}
