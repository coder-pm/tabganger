import type { UploadSummary } from '../actions.ts'
import { cut } from '../cut.ts'
import type { ApprovalRequest } from '../protocol.ts'
import type { SubmitSummary, SummaryField } from '../submit-summary.ts'
import { quoted, sentence } from './visible.ts'

/** A hidden field that the agent did not write is cut after this many characters. */
const HIDDEN_CHARACTERS = 300

/** What the engine calls a field of HTML. An element that a page has made itself has a name that the page chose. */
const FIELD_TYPES = new Set([
  ...['text', 'search', 'tel', 'url', 'email', 'password', 'number', 'range', 'color', 'checkbox', 'radio', 'file', 'hidden'],
  ...['date', 'month', 'week', 'time', 'datetime-local', 'submit', 'image', 'reset', 'button'],
  ...['textarea', 'select-one', 'select-multiple', 'editable'],
])

export interface NumberedQuestion {
  number: number
  request: ApprovalRequest
}

interface View {
  /** Of the window, in characters. */
  width: number
  /** Also hidden fields as far as the engine sent them. */
  full: boolean
}

/** Without its details nobody can know what an Allow would do. */
export function hasDetails({ summary }: ApprovalRequest): boolean {
  return Object.keys(summary).length > 0
}

/** Everything the user has to know about a question. */
export function questionLines(question: NumberedQuestion, view: View): string[] {
  return new QuestionText(question, view).lines
}

/** For a question that is not on the screen. */
export function waitingLine({ number, request }: NumberedQuestion, width: number): string {
  const { profileName, url, expiresAt } = request
  const start = `Question ${number} waits until ${timeOf(expiresAt)}. It is ${kindOf(request)} of the profile `
  const host = hostOf(url)
  const line = host === null ? sentence(width, [start, '.'], profileName) : sentence(width, [start, ' on ', '.'], profileName, { host })
  return `${line}\nType \`show ${number}\` to read it.`
}

/** A sentence about a question that names its profile and its site. */
export function endedLine({ number, request }: NumberedQuestion, width: number, what: string): string {
  const host = hostOf(request.url)
  if (host === null) return sentence(width, [`Question ${number} for the profile `, ` ${what}`], request.profileName)
  return sentence(width, [`Question ${number} for the profile `, ' on ', ` ${what}`], request.profileName, { host })
}

function kindOf({ kind, summary }: ApprovalRequest): string {
  switch (kind) {
    case 'submit':
      return summary.post === true ? 'a press that can send texts' : 'a form'
    case 'upload':
      return 'an upload'
    case 'profile.rename':
      return 'a new name'
    case 'profile.delete':
      return 'the deletion'
  }
}

/** Where something goes, as far as it is known, and where the page is. */
interface Destination {
  what: string
  target: string | null
  page: string | null
}

class QuestionText {
  readonly lines: string[] = []
  readonly #number: number
  readonly #request: ApprovalRequest
  readonly #width: number
  readonly #full: boolean
  #destination: Destination | null = null
  /** The engine has left something out. */
  #isCut = false
  /** This function has. */
  #isShortened = false

  constructor({ number, request }: NumberedQuestion, { width, full }: View) {
    this.#number = number
    this.#request = request
    this.#width = width
    this.#full = full
    this.lines.push('', `Question ${number}: ${kindOf(request)}`)
    if (hasDetails(request)) this.#details()
    this.#end()
  }

  #details(): void {
    const { kind, summary, profileName, url } = this.#request
    switch (kind) {
      case 'submit':
        return this.#submit(summary as unknown as SubmitSummary)
      case 'upload': {
        const { path, size, target, page = url } = summary as unknown as UploadSummary
        this.lines.push('An agent wants to put this file into a page. The page can read the file as soon as you allow it.')
        this.#fact('Profile', profileName)
        this.#fact('File', path)
        this.lines.push(`Size: ${sizeOf(size)}`)
        if (page !== null) this.#fact('Address of the page', page)
        this.#goesTo({ what: 'The file', target, page })
        return
      }
      case 'profile.rename': {
        const { from, to } = summary as { from: string; to: string }
        this.lines.push('An agent wants to rename this profile.')
        this.#fact('From', from)
        this.#fact('To', to)
        return
      }
      case 'profile.delete': {
        const { name, createdAt } = summary as { name: string; createdAt: string }
        this.lines.push(
          "An agent wants to delete this profile. This removes its logins and all its other browser data from this computer. It can't be undone.",
        )
        this.#fact('Profile', name)
        this.lines.push(`Made on: ${new Date(createdAt).toLocaleDateString('en-GB', { dateStyle: 'long' })}`)
      }
    }
  }

  #submit({ target, method, submitter, fields, moreFields = 0, frame, cut, cutTexts, post, pressed, near }: SubmitSummary): void {
    const { profileName, url } = this.#request
    this.lines.push(
      post ? 'An agent wants to press this. The page can then send the texts below.' : 'An agent wants to send this form.',
    )
    if (post) {
      this.#fact('Pressed', pressed?.label ?? '', 'no label')
      if (pressed?.role) this.#fact('Role', pressed.role)
      if (near) this.#fact('Near', near)
    }
    this.#fact('Profile', profileName)
    this.#fact('Site', hostOf(url) ?? '', 'not known')
    if (url !== null) this.#fact('Address of the page', url)
    if (frame !== undefined) this.#fact(post ? 'In the frame' : 'Form in the frame', frame)
    // A press sends no form by itself. The pressed control or one of the texts can still belong to one.
    if (!post || method !== null) {
      this.#goesTo({ what: 'The data', target, page: url })
      if (method === null) this.lines.push('Method: decided by the page')
      else this.#fact('Method', method)
    }
    if (!post) this.#submitter(submitter)

    this.lines.push('', post ? 'What the page can send:' : 'What the form sends:')
    if (fields.length === 0) this.lines.push('No fields.')
    for (const [n, field] of fields.entries()) this.#field(field, n + 1, post === true)
    const place = post ? 'page' : 'form'
    if (moreFields === 1) this.lines.push('', `The ${place} has 1 more field that is not shown here.`)
    if (moreFields > 1) this.lines.push('', `The ${place} has ${counted(moreFields)} more fields that are not shown here.`)
    if (cut) this.lines.push('', `The ${place} holds a lot of text, so long texts are shortened here.`)
    if (cutTexts) {
      this.lines.push('', 'A name, a label, an address or the value of the button is longer than the question can hold. Its end is not shown.')
    }
    if (cut || cutTexts || moreFields > 0) this.#isCut = true
  }

  #submitter(submitter: SubmitSummary['submitter']): void {
    if (!submitter) {
      this.lines.push('Button: none, sent with the Enter key')
      return
    }
    this.#fact('Button', submitter.label, 'no label')
    if (submitter.name === '') return
    this.#fact('The button sends the field', submitter.name)
    this.#fact('With the value', submitter.value)
  }

  #field(field: SummaryField, number: number, isPress: boolean): void {
    const { name, label, type, hidden, byAgent, gone, taken, disabled, frame, checked } = field
    const hasValue = field.value !== undefined
    const marks = [
      ...(byAgent ? ['written by the agent'] : isPress ? ['was already there'] : []),
      ...(hidden ? ['hidden on the page'] : []),
      ...(gone ? [hasValue ? 'no longer on the page, the value is what it held' : 'no longer on the page'] : []),
      ...(taken ? [hasValue ? 'the page took a part of this text' : 'the page took this text'] : []),
      ...(checked === undefined ? [] : [checked ? 'ticked' : 'not ticked']),
      ...(disabled ? ['not sent because it is turned off'] : []),
      ...(name === '' && label === '' ? ['no name'] : []),
    ]
    const isKnown = FIELD_TYPES.has(type)
    this.lines.push('', `Field ${number}, ${isKnown ? type : 'an element of the page'}:`)
    if (marks.length > 0) this.lines.push(`Note: ${marks.join(', ')}`)
    if (!isKnown) this.#fact('Element', type)
    if (label !== '') this.#fact('Label', label)
    if (name !== '') this.#fact('Name', name)
    if (frame !== undefined) this.#fact('In a frame of', frame)
    this.#value(field)
  }

  #value(field: SummaryField): void {
    const { type, value, values, files, length, masked, checked, gone, taken } = field
    if (masked || type === 'password') {
      this.lines.push('Value: a secret, which is never shown')
    } else if (checked === false) {
      return
    } else if (files) {
      if (files.length === 0) this.lines.push('File: none')
      for (const { name, size } of files) this.#fact(`File, ${sizeOf(size)}`, name)
    } else if (value === undefined && !values) {
      if (gone || taken) return
      this.lines.push('Value: could not be shown')
      this.#isCut = true
    } else {
      this.#texts(values ?? [value ?? ''], length, field.hidden && !field.byAgent && !this.#full)
    }
  }

  /** `length` counts all texts, with a comma and a space between two of them. */
  #texts(texts: string[], length: number, isShort: boolean): void {
    const sent = texts.join(', ').length
    const total = Math.max(length, sent)
    let left = isShort ? HIDDEN_CHARACTERS : Infinity
    const shown: string[] = []
    for (const text of texts) {
      if (left <= 0 && shown.length > 0) break
      shown.push(cut(text, left))
      left -= text.length + 2
    }
    const shownLength = shown.join(', ').length
    if (sent < total) this.#isCut = true
    if (shownLength < sent) this.#isShortened = true
    const note =
      shownLength < total ? `, the first ${counted(shownLength)} of ${counted(total)} characters` : isShort ? `, ${counted(total)} characters` : ''
    if (shown.length < 2) return this.#fact(`Value${note}`, shown[0] ?? '')
    if (note !== '') this.lines.push(`${counted(texts.length)} values${note}`)
    for (const [n, text] of shown.entries()) this.#fact(`Value ${n + 1} of ${texts.length}`, text)
  }

  #goesTo(destination: Destination): void {
    this.#destination = destination
    this.#fact(`${destination.what} goes to`, destination.target ?? '', 'not known')
  }

  /** What the terminal itself knows, once more below everything that a page chose. */
  #end(): void {
    const [request, number] = [this.#request, this.#number]
    this.lines.push('', endedLine({ number, request }, this.#width, `is about ${kindOf(request)}.`))
    if (this.#destination) this.#whereTo(this.#destination)
    else if (request.kind === 'submit' && hasDetails(request)) {
      this.lines.push('There is no form, so nobody can tell in advance where the texts go.')
    }
    const end = `The question ends at ${timeOf(request.expiresAt)}.`
    if (!hasDetails(request)) {
      this.lines.push('The details of this question did not arrive, so you can only deny it.', `Type \`deny ${number}\`. ${end}`)
      return
    }
    if (this.#isCut) this.lines.push('Not everything is shown here. The notes above say what is missing.')
    if (this.#isShortened) this.lines.push(`Not everything is shown here. \`show ${number}\` prints the hidden fields in full.`)
    this.lines.push(`Type \`allow ${number}\` or \`deny ${number}\`. ${end}`)
  }

  #whereTo({ what, target, page }: Destination): void {
    const [host, pageHost] = [hostOf(target), hostOf(page)]
    if (host === null || pageHost === null) {
      this.lines.push(
        `Warning: Tabganger could not tell whether ${what.toLowerCase()} stays on the site of the page. Check the address.`,
      )
    } else if (host === pageHost) {
      this.lines.push(sentence(this.#width, [`${what} goes to `, ', the site of the page.'], { host }))
    } else {
      this.lines.push(
        sentence(this.#width, [`Warning: ${what.toLowerCase()} goes to `, ', which is another site than the page: ', '.'], { host }, { host: pageHost }),
      )
    }
  }

  #fact(label: string, text: string, empty = 'empty'): void {
    if (text === '') this.lines.push(`${label}: ${empty}`)
    else this.lines.push(`${label}:`, ...quoted(text, this.#width))
  }
}

/** The host of a web address with its port. Null for any other address. */
function hostOf(address: string | null): string | null {
  const url = address === null ? null : URL.parse(address)
  return url && /^https?:$/.test(url.protocol) ? url.host : null
}

function timeOf(expiresAt: string): string {
  return new Date(expiresAt).toLocaleTimeString('en-GB')
}

function counted(number: number): string {
  return number.toLocaleString('en-US')
}

function sizeOf(bytes: number): string {
  if (bytes < 1000) return bytes === 1 ? '1 byte' : `${bytes} bytes`
  let value = bytes / 1000
  const units = ['KB', 'MB', 'GB']
  // The next unit starts where one decimal would round up to 1000.
  while (value >= 999.95 && units.length > 1) {
    value /= 1000
    units.shift()
  }
  return `${value.toFixed(1)} ${units[0]}`
}
