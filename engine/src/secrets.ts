import { cut } from './cut.ts'
import type { DateText } from './dates.ts'
import { readDate } from './dates.ts'
import { Hiding, MAX_SECRETS, oneLine } from './hide.ts'
import { Slices } from './slices.ts'
import type { SnapshotNode } from './snapshot.ts'

/** What the page says about one of its elements that can show a value. */
export interface Field {
  /** Its ref in the snapshot, or null when it has none. */
  ref: string | null
  /** The `type` of an input or a select. Empty for an element that is none of them and no textarea. */
  type: string
  autocomplete: string
  /** For an editable element also its `aria-label`. */
  name: string
  id: string
  /** For a select the text of the chosen option and for an editable element its text, one line for each block. */
  value: string
  /** For a select the texts of all options. For an editable element its text as the browser gives it and the pieces of it. */
  parts?: string[]
  /** It has a box on the page. */
  rendered: boolean
  /** It is a password field or was one since the page was loaded. */
  wasPassword: boolean
  /** The page draws dots in place of the text. */
  isDotted: boolean
}

const SECRET_NAME =
  /pass|pwd|secret|token|otp|cvv|cvc|csc|card.?num|cc.?num|security.?code|2fa|mfa|iban|ssn|api.?key|kennwort|contrase|senha|has[lł]o/i
const SECRET_AUTOCOMPLETE = /^(current-password|new-password|one-time-code|cc-.+)$/i

/** These show no typed value. A hidden input is never in a snapshot. */
const NO_TEXT = new Set(['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'])

const TOO_MANY = `This page has more than ${MAX_SECRETS} different secret values, so the names, texts and addresses of its elements are left out.`

const MAX_HINT = 80

/** What the snapshot has of an element without any text of the page. All other keys are masked one by one or left out. */
const WITHOUT_TEXT = [
  'role',
  'ref',
  'checked',
  'disabled',
  'expanded',
  'active',
  'invalid',
  'level',
  'pressed',
  'required',
  'selected',
  'ariaHidden',
  'cursor',
  'editable',
  'multiline',
  'maxLength',
] as const satisfies Array<keyof SnapshotNode>

/** Roles whose value the snapshot shows. */
export const VALUE_ROLES = ['textbox', 'searchbox', 'spinbutton', 'combobox', 'slider']

export function isSecret(field: Omit<Field, 'ref' | 'value' | 'parts' | 'rendered'>): boolean {
  if (field.type === 'password' || field.wasPassword) return true
  return !NO_TEXT.has(field.type) && (field.isDotted || hasSecretName(field))
}

export function hasSecretName({ autocomplete, name, id }: Pick<Field, 'autocomplete' | 'name' | 'id'>): boolean {
  return autocomplete.split(/\s+/).some((word) => SECRET_AUTOCOMPLETE.test(word)) || [name, id].some((text) => SECRET_NAME.test(text) || hasPin(text))
}

/** "pin" only as a word of its own, as in "card-pin" and "userPin". It is a part of too many others. */
function hasPin(name: string): boolean {
  const words = name
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .split(/[^\p{L}]+/u)
  return words.some((word) => word.toLowerCase() === 'pin')
}

/** The same for a field in the question about a submit. Nobody sees what is in a hidden field, so there the name alone decides. */
export function isSecretInForm(field: Parameters<typeof isSecret>[0]): boolean {
  return isSecret(field) || (field.type === 'hidden' && hasSecretName(field))
}

/** An expression that gives `isSecretInForm` in a page, so that there is only one rule. */
export const SECRET_RULE = `(() => {
  const SECRET_NAME = ${String(SECRET_NAME)}
  const SECRET_AUTOCOMPLETE = ${String(SECRET_AUTOCOMPLETE)}
  const NO_TEXT = new Set(${JSON.stringify([...NO_TEXT])})
  ${[hasPin, hasSecretName, isSecret, isSecretInForm].map(String).join('\n  ')}
  return isSecretInForm
})()`

/** The values that must not be shown. For a select it is the chosen one. */
export function secretValues(fields: Field[]): string[] {
  return fields.filter(isSecret).flatMap(({ type, value, parts = [] }) => (type === '' ? [value, ...parts] : [value]))
}

/**
 * The same for the text of the page, which has all options of a select in it. One that is missing would
 * tell which is chosen, so all of them count.
 */
export function secretTexts(fields: Field[]): string[] {
  return fields.filter(isSecret).flatMap(({ value, parts = [] }) => [value, ...parts])
}

/**
 * The snapshot without the values of secret fields. `fields` is what the page had right after the
 * snapshot and `before` what it had right before. A value stays only when its field was seen and was
 * not secret either time. If a secret field that is rendered has no ref in the snapshot, no value stays.
 * One that is not rendered is not in the snapshot.
 */
export async function hideSecrets(nodes: SnapshotNode[], fields: Field[], before: Field[] = [], slices = new Slices()): Promise<SnapshotNode[]> {
  const refs = refsIn(nodes)
  const secrets = fields.filter(isSecret)
  const unmatched = secrets.some(({ ref, rendered }) => rendered && (ref === null || !refs.has(ref)))
  const all = [...before, ...fields]
  const secretRefs = new Set(all.filter(isSecret).map(({ ref }) => ref))
  const open = new Set(unmatched ? [] : fields.map(({ ref }) => ref).filter((ref) => !secretRefs.has(ref)))
  // The name of a check box, a button or a row can have the value of a field inside of it.
  const hiding = new Hiding(secretValues(all), slices, MAX_SECRETS)
  if (hiding.isTooMuch) return [{ role: 'note', text: TOO_MANY }, ...nodes.map(statesOnly)]
  const inputs = new Set(all.filter(({ type }) => type !== '').map(({ ref }) => ref))

  const visit = async (node: SnapshotNode, isChoice = false): Promise<SnapshotNode> => {
    if (slices.isOver) await slices.next()
    const { text, children, name, url, baseURI, placeholder, hint, dates } = node
    const ref = node.ref ?? null
    const isSecretNode = ref !== null && secretRefs.has(ref)
    // All options of a secret select stay. A missing one would tell which it is.
    const isSecretList = isChoice || isSecretNode
    const showsValue = VALUE_ROLES.includes(node.role) || (ref !== null && inputs.has(ref))
    // What is in an editable element is its value.
    const isEmptied = isSecretNode && !inputs.has(ref)
    const shown = withoutTexts(node)
    if (isChoice) delete shown.selected
    if (name !== undefined) shown.name = isChoice ? name : await hiding.hide(name)
    if (url !== undefined) shown.url = await hiding.hideInUrl(url)
    if (baseURI !== undefined) shown.baseURI = await hiding.hideInUrl(baseURI)
    if (placeholder !== undefined) {
      const left = await hiding.hide(placeholder)
      if (left !== '') shown.placeholder = left
    }
    if (hint !== undefined) {
      const left = cut(await hiding.hide(hint.text), MAX_HINT)
      if (left !== '') shown.hint = { text: left, from: hint.from }
    }
    if (dates !== undefined) {
      const time = await timeOf(dates, hiding)
      if (time !== undefined) shown.time = time
    }
    if (isEmptied) return shown
    // The value of another field stays whole or goes.
    if (text !== undefined) {
      const left = await hiding.hide(text)
      if (!showsValue || (open.has(ref) && left === text && (await isClean(oneLine(text), hiding)))) shown.text = left
    }
    if (children !== undefined) {
      shown.children = []
      for (const child of children) shown.children.push(typeof child === 'string' ? await hiding.hide(child) : await visit(child, isSecretList))
    }
    return shown
  }
  const shownNodes: SnapshotNode[] = []
  for (const node of nodes) shownNodes.push(await visit(node))
  return shownNodes
}

/** A date with a secret in it goes as a whole. In another form nothing would find the rest of it. */
async function timeOf(dates: DateText[], hiding: Hiding): Promise<string | undefined> {
  const found = dates.flatMap((date) => {
    const read = readDate(date)
    return read ? [{ ...read, text: date.text }] : []
  })
  const date = found.find(({ isRead }) => isRead) ?? found[0]
  return date && (await isClean(date.text, hiding)) && (await isClean(date.shown, hiding)) ? date.shown : undefined
}

async function isClean(text: string, hiding: Hiding): Promise<boolean> {
  return (await hiding.hide(text)) === text
}

function withoutTexts(node: SnapshotNode): SnapshotNode {
  const left: Partial<Record<keyof SnapshotNode, unknown>> = {}
  for (const key of WITHOUT_TEXT) if (node[key] !== undefined) left[key] = node[key]
  return left as SnapshotNode
}

/** The same with the elements in it. */
function statesOnly(node: SnapshotNode): SnapshotNode {
  const left = withoutTexts(node)
  // The place of the chosen option tells the value of a secret list.
  if (node.role === 'option') delete left.selected
  if (node.children) left.children = node.children.filter((child) => typeof child !== 'string').map(statesOnly)
  return left
}

export function refsIn(nodes: Array<SnapshotNode | string>, refs = new Set<string>()): Set<string> {
  for (const node of nodes) {
    if (typeof node === 'string') continue
    if (node.ref !== undefined) refs.add(node.ref)
    refsIn(node.children ?? [], refs)
  }
  return refs
}
