import { cut } from './cut.ts'
import type { SubmitFacts } from './page-tools.ts'
import { isSecret } from './secrets.ts'
import { withoutQuery } from './urls.ts'

const MAX_VALUE = 10_000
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

/** `page` and `frame` are the addresses of the page and of the frame with the form. */
export function submitSummary(facts: SubmitFacts, page: string, frame: string): SubmitSummary {
  for (let limit = MAX_VALUE; ; limit = Math.floor(limit / 2)) {
    const summary = shortened(facts, page, frame, limit)
    if (limit === 0 || Buffer.byteLength(JSON.stringify(summary)) <= MAX_BYTES) return summary
  }
}

function shortened({ target, method, button, fields, more }: SubmitFacts, page: string, frame: string, limit: number): SubmitSummary {
  const value = (text: string): string => cut(text, limit)
  const label = (text: string): string => cut(text, Math.min(limit, MAX_LABEL))
  return {
    target: value(target ?? withoutQuery(frame)),
    method,
    submitter: button && { label: label(button.label), name: label(button.name), value: value(button.value) },
    fields: fields.map((field) => {
      const { type, length, values, hidden, disabled, checked, files } = field
      const masked = isSecret(field)
      return {
        name: label(field.name),
        label: label(field.label),
        type,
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
    ...(frame === page ? {} : { frame: value(withoutQuery(frame)) }),
    ...(limit < MAX_VALUE ? { cut: true as const } : {}),
  }
}
