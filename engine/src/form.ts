import type { ElementHandle } from 'patchright'
import type { ActionTools, FieldKind, Target } from './actions.ts'
import { count, hasLineBreak, known, Runner } from './actions.ts'
import { ApiError } from './api/errors.ts'
import type { Happened } from './happenings.ts'

const CHECK_TRIES = 2

export type FormField = Target & { value: string | boolean }

export interface FormCall {
  fields: FormField[]
  /** True for the button of the form itself. */
  submit: boolean | Target
}

export type FormResult<T> = { submitted: boolean } & Happened<T>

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
export async function runForm<T extends object>({ fields, submit }: FormCall, tools: ActionTools<T>): Promise<FormResult<T>> {
  const { step, happenings, submits } = tools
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
  let submitted = false
  try {
    if (submit !== false && !(await submits.oneForm(found.map(({ element }) => element)))) {
      throw new ApiError(
        'bad_request',
        'The fields are not all in one form, so nothing was typed. Send the fields of one form or leave out "submit".',
      )
    }
  } catch (error) {
    throw await known(error, 'form', step)
  }

  for (const [index, field] of found.entries()) {
    const isLast = submit === false && index === found.length - 1
    if (await at(index, () => runner.act(() => fill(runner, field), isLast))) submitted = true
  }
  if (submit !== false) {
    try {
      if (await send(runner, found, submit, tools)) submitted = true
    } catch (error) {
      throw await known(error, 'form', step)
    }
  }
  return { submitted, ...happenings.take() }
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
  return { element, kind, value }
}

async function fill<T>(runner: Runner<T>, { element, kind, value }: Found): Promise<void> {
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

/** Returns whether the form was sent. */
async function send<T>(runner: Runner<T>, fields: Found[], submit: true | Target, { submits }: ActionTools<T>): Promise<boolean> {
  const [first] = fields
  if (!first) return false
  const { element } = first
  const button = submit === true ? await submits.defaultButton(element) : await runner.find(submit)
  const hit = button && (await submits.button(element, button))
  if (button && !hit) {
    throw new ApiError('bad_request', 'The button in "submit" belongs to another form. Choose one of the form with the fields.')
  }
  const isPlain = hit?.kind === 'submit' && !hit.sends
  const isRefused = !submits.asks && (await submits.isInvalid(element, button))
  const allowed = await runner.act(async () => {
    if (!button) return pressEnter(runner, fields)
    if (isPlain && submits.asks) {
      // The button does not send the form by itself, so nothing else would ask.
      const now = await submits.button(element, button)
      if (now) await submits.approve(now)
    }
    await runner.hand.click(button)
  }, true)
  // For a button with a script of its own, all that is known is that it was pressed.
  return allowed || (submits.asks ? isPlain : !isRefused)
}

async function pressEnter<T>(runner: Runner<T>, fields: Found[]): Promise<void> {
  const last = fields.findLast(({ kind }) => kind === 'text')
  if (!last) {
    throw new ApiError(
      'bad_request',
      'The form has no button that can be seen and no text field with one line to press Enter in. Send the button as "submit".',
    )
  }
  await runner.hand.focus(last.element)
  await runner.hand.pressKey('Enter')
}
