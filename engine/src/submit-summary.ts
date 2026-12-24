import { cut } from './cut.ts'
import { hiding } from './hide.ts'
import type { SubmitFacts } from './page-tools.ts'
import { hasSecretName, isSecret } from './secrets.ts'
import { shownAddress } from './urls.ts'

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
  /** Values are shorter than usual, because the message would be too long. */
  cut?: true
}

/**
 * `page` and `frame` are the addresses of the page and of the frame with the form. The value of a secret
 * field is in no part of the summary.
 */
export function submitSummary(facts: SubmitFacts, page: string, frame: string): SubmitSummary {
  const clean = withoutSecrets(facts, shownAddress(frame))
  for (let limit = MAX_VALUE; ; limit = Math.floor(limit / 2)) {
    const summary = shortened(clean, frame !== page, limit)
    if (limit === 0 || Buffer.byteLength(JSON.stringify(summary)) <= MAX_BYTES) return summary
  }
}

type CleanFacts = Omit<SubmitFacts, 'fields' | 'target'> & {
  target: string
  frame: string
  fields: Array<SubmitFacts['fields'][number] & { masked: boolean }>
}

function withoutSecrets({ target, button, fields, ...rest }: SubmitFacts, frame: string): CleanFacts {
  // Nobody sees what is in a hidden field, so there the name alone decides.
  const masked = fields.map((field) => isSecret(field) || (field.type === 'hidden' && hasSecretName(field)))
  const values = new Set(fields.flatMap(({ value, values = [] }, n) => (masked[n] ? [value ?? '', ...values] : [])).filter((value) => value !== ''))
  const { hide, hideInLines, hideInUrl } = hiding([...values])
  return {
    ...rest,
    target: hideInUrl(target ?? frame),
    frame: hideInUrl(frame),
    button: button && { label: hide(button.label), name: hide(button.name), value: hideInLines(button.value) },
    fields: fields.map((field, n) => {
      const { name, label, value, values: list, files } = field
      return {
        ...field,
        name: hide(name),
        label: hide(label),
        value: value === null ? null : hideInLines(value),
        ...(list ? { values: list.map(hideInLines) } : {}),
        ...(files ? { files: files.map(({ name, size }) => ({ name: hide(name), size })) } : {}),
        // A copy of a secret is one too.
        masked: masked[n] === true || (value !== null && values.has(value)),
      }
    }),
  }
}

function shortened({ target, frame, method, button, fields, more }: CleanFacts, isInFrame: boolean, limit: number): SubmitSummary {
  const value = (text: string): string => cut(text, limit)
  const label = (text: string): string => cut(text, Math.min(limit, MAX_LABEL))
  return {
    target: value(target),
    method,
    submitter: button && { label: label(button.label), name: label(button.name), value: value(button.value) },
    fields: fields.map((field) => {
      const { type, length, values, masked, hidden, disabled, checked, files } = field
      return {
        name: label(field.name),
        label: label(field.label),
        type: cut(type, MAX_LABEL),
        ...(masked || field.value === null ? {} : { value: value(field.value) }),
        ...(masked || !values ? {} : { values: values.slice(0, limit).map(value) }),
        length,
        masked,
        hidden,
        ...(checked === undefined ? {} : { checked }),
        ...(disabled ? { disabled } : {}),
        ...(files === undefined ? {} : { files: files.slice(0, limit).map(({ name, size }) => ({ name: label(name), size })) }),
      }
    }),
    ...(more > 0 ? { moreFields: more } : {}),
    ...(isInFrame ? { frame } : {}),
    ...(limit < MAX_VALUE ? { cut: true as const } : {}),
  }
}
