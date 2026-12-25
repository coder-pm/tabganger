import { cut } from './cut.ts'
import { Hiding, MAX_SECRETS } from './hide.ts'
import type { SubmitFacts } from './page-tools.ts'
import { isSecretInForm } from './secrets.ts'
import { Slices } from './slices.ts'
import { cutAddress, shownAddress } from './urls.ts'

const MAX_VALUE = 10_000
/** Also for names and types. */
const MAX_LABEL = 200
/** The app takes lines of 1 MB. The rest is for the names and addresses around the summary. */
const MAX_BYTES = 900_000

/** A field in the question about a submit. */
export interface SummaryField {
  name: string
  label: string
  type: string
  /** Not there for a secret and for a value that only the page knows. */
  value?: string
  /** The chosen values one by one, for a list with several choices. `value` has them as one text. */
  values?: string[]
  /** The length of the whole value. */
  length: number
  masked: boolean
  hidden: boolean
  checked?: boolean
  /** Only there when it is true. The browser does not send such a field. */
  disabled?: true
  files?: Array<{ name: string; size: number }>
  /** The engine wrote into it. */
  byAgent?: true
  /** It is not on the page any more. `value` is what it held. */
  gone?: true
  /** The page took the text or a part of it. With a `value` the field holds that now. */
  taken?: true
  /** The address of its frame, when that is another one than the frame of the question. */
  frame?: string
}

/** What the question about a submit shows. */
export interface SubmitSummary {
  target: string
  method: string | null
  submitter: { label: string; name: string; value: string } | null
  fields: SummaryField[]
  /** How many fields are not in the list. */
  moreFields?: number
  /** The address of the frame with the form, when it is not the page itself. */
  frame?: string
  /** Values are shorter than usual, because the message would be too long, or not there, because there are too many secrets. */
  cut?: true
  /** The end of a name, a label, a type, a role, `near`, the value of the button or the target is missing, because the text is over its limit. */
  cutTexts?: true
  /** It is a press that sends no form by itself. A script of the page can send the fields. */
  post?: true
  /** What is pressed then. The role is empty when the element has none. */
  pressed?: { role: string; label: string }
  /** The name of the dialog around it or the heading before the first field with a text. */
  near?: string
}

/**
 * `page` and `frame` are the addresses of the page and of the frame with the form. The value of a secret
 * field is in no part of the summary and not in the `url`, which is the address of the page.
 */
export async function submitSummary(facts: SubmitFacts, page: string, frame: string, slices = new Slices()): Promise<{ summary: SubmitSummary; url: string }> {
  const { url, ...clean } = await withoutSecrets(facts, shownAddress(page), shownAddress(frame), slices)
  for (let limit = MAX_VALUE; ; limit = Math.floor(limit / 2)) {
    if (slices.isOver) await slices.next()
    const summary = shortened(clean, frame !== page, limit)
    if (limit === 0 || Buffer.byteLength(JSON.stringify(summary)) <= MAX_BYTES) return { summary, url }
  }
}

type CleanFacts = Omit<SubmitFacts, 'fields' | 'target' | 'secrets'> & {
  target: string
  url: string
  frame: string
  fields: Array<SubmitFacts['fields'][number] & { masked: boolean }>
  isCut: boolean
}

/** With too many secret values to look for, every field counts as secret and no text is left. The host stays. */
async function withoutSecrets({ target, button, fields, secrets, pressed, near, ...rest }: SubmitFacts, page: string, frame: string, slices: Slices): Promise<CleanFacts> {
  const masked = fields.map((field) => isSecretInForm({ ...field, name: field.names }))
  const values = new Set([...secrets, ...fields.flatMap(({ value, values = [] }, n) => (masked[n] ? [value ?? '', ...values] : []))].filter((value) => value !== ''))
  const hiding = new Hiding(values, slices, MAX_SECRETS)
  const all = async <T, R>(list: T[], work: (one: T, n: number) => Promise<R>): Promise<R[]> => {
    const done: R[] = []
    for (const [n, one] of list.entries()) done.push(await work(one, n))
    return done
  }
  return {
    ...rest,
    isCut: hiding.isTooMuch,
    target: await hiding.hideInUrl(target ?? frame),
    url: await hiding.hideInUrl(page),
    frame: await hiding.hideInUrl(frame),
    ...(pressed ? { pressed: { role: await hiding.hide(pressed.role), label: await hiding.hide(pressed.label) } } : {}),
    ...(near === undefined ? {} : { near: await hiding.hide(near) }),
    button: button && { label: await hiding.hide(button.label), name: await hiding.hide(button.name), value: await hiding.hideInLines(button.value) },
    fields: await all(fields, async (field, n) => {
      const { name, label, value, values: list, files, frame: place } = field
      return {
        ...field,
        name: await hiding.hide(name),
        label: await hiding.hide(label),
        value: value === null ? null : await hiding.hideInLines(value),
        ...(list ? { values: await all(list, (one) => hiding.hideInLines(one)) } : {}),
        ...(files ? { files: await all(files, async ({ name, size }) => ({ name: await hiding.hide(name), size })) } : {}),
        ...(place === undefined ? {} : { frame: await hiding.hideInUrl(shownAddress(place)) }),
        // A copy of a secret is one too.
        masked: hiding.isTooMuch || masked[n] === true || (value !== null && values.has(value)),
      }
    }),
  }
}

function shortened({ target, frame, method, button, fields, more, isCut, post, pressed, near }: Omit<CleanFacts, 'url'>, isInFrame: boolean, limit: number): SubmitSummary {
  const value = (text: string): string => cut(text, limit)
  // The length of these texts is not in the summary, so it says when one of them is cut.
  let hasCutText = false
  const noted = (text: string, shown: string): string => {
    if (shown !== text) hasCutText = true
    return shown
  }
  const label = (text: string, most = Math.min(limit, MAX_LABEL)): string => noted(text, cut(text, most))
  const summary: SubmitSummary = {
    target: noted(target, cutAddress(target, limit)),
    method,
    submitter: button && { label: label(button.label), name: label(button.name), value: noted(button.value, value(button.value)) },
    fields: fields.map((field) => {
      const { type, length, values, masked, hidden, disabled, checked, files, byAgent, gone, taken } = field
      return {
        name: label(field.name),
        label: label(field.label),
        type: label(type, MAX_LABEL),
        ...(masked || field.value === null || (taken && field.value.trim() === '') ? {} : { value: value(field.value) }),
        ...(masked || !values ? {} : { values: values.slice(0, limit).map(value) }),
        length,
        masked,
        hidden,
        ...(checked === undefined ? {} : { checked }),
        ...(disabled ? { disabled } : {}),
        ...(files === undefined ? {} : { files: files.slice(0, limit).map(({ name, size }) => ({ name: label(name), size })) }),
        ...(byAgent ? { byAgent } : {}),
        ...(gone ? { gone } : {}),
        ...(taken ? { taken } : {}),
        ...(field.frame === undefined ? {} : { frame: cutAddress(field.frame, limit) }),
      }
    }),
    ...(more > 0 ? { moreFields: more } : {}),
    ...(isInFrame ? { frame } : {}),
    ...(isCut || limit < MAX_VALUE ? { cut: true as const } : {}),
    ...(post ? { post } : {}),
    ...(pressed ? { pressed: { role: label(pressed.role), label: label(pressed.label) } } : {}),
    ...(near ? { near: label(near) } : {}),
  }
  return hasCutText ? { ...summary, cutTexts: true } : summary
}
