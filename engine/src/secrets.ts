import { hiding } from './hide.ts'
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
  /** For a select the text of the chosen option. */
  value: string
  /** For a select the texts of all options and for an editable element the pieces of its text. */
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
export function hideSecrets(nodes: SnapshotNode[], fields: Field[], before: Field[] = []): SnapshotNode[] {
  const refs = refsIn(nodes)
  const secrets = fields.filter(isSecret)
  const unmatched = secrets.some(({ ref, rendered }) => rendered && (ref === null || !refs.has(ref)))
  const all = [...before, ...fields]
  const secretRefs = new Set(all.filter(isSecret).map(({ ref }) => ref))
  const open = new Set(unmatched ? [] : fields.map(({ ref }) => ref).filter((ref) => !secretRefs.has(ref)))
  // The name of a check box, a button or a row can have the value of a field inside of it.
  const { hide, hideInUrl } = hiding(secretValues(all))
  const inputs = new Set(all.filter(({ type }) => type !== '').map(({ ref }) => ref))

  const visit = (node: SnapshotNode, isChoice = false): SnapshotNode => {
    const { text, children, name, url, baseURI, placeholder, ...rest } = node
    const ref = node.ref ?? null
    const isSecretNode = ref !== null && secretRefs.has(ref)
    // All options of a secret select stay. A missing one would tell which it is.
    const isSecretList = isChoice || isSecretNode
    if (isChoice) delete rest.selected
    const showsValue = VALUE_ROLES.includes(node.role) || (ref !== null && inputs.has(ref))
    // What is in an editable element is its value.
    const isEmptied = isSecretNode && !inputs.has(ref)
    const shown: SnapshotNode = { ...rest }
    if (name !== undefined) shown.name = isChoice ? name : hide(name)
    if (url !== undefined) shown.url = hideInUrl(url)
    if (baseURI !== undefined) shown.baseURI = hideInUrl(baseURI)
    if (placeholder !== undefined) shown.placeholder = hide(placeholder)
    if (isEmptied) return shown
    // The value of another field stays whole or goes.
    if (text !== undefined && (!showsValue || (open.has(ref) && hide(text) === text))) shown.text = hide(text)
    if (children !== undefined) shown.children = children.map((child) => (typeof child === 'string' ? hide(child) : visit(child, isSecretList)))
    return shown
  }
  return nodes.map((node) => visit(node))
}

function refsIn(nodes: Array<SnapshotNode | string>, refs = new Set<string>()): Set<string> {
  for (const node of nodes) {
    if (typeof node === 'string') continue
    if (node.ref !== undefined) refs.add(node.ref)
    refsIn(node.children ?? [], refs)
  }
  return refs
}
