import type { SnapshotNode } from './snapshot.ts'

/** What the page says about one of its elements that can show a value. */
export interface Field {
  /** Its ref in the snapshot, or null when it has none. */
  ref: string | null
  /** The `type` of an input. Empty for an element that is no input and no textarea. */
  type: string
  autocomplete: string
  name: string
  id: string
  value: string
}

const SECRET_NAME = /pass|pwd|secret|token|otp|cvv|cvc/i
const SECRET_AUTOCOMPLETE = /^(current-password|new-password|one-time-code|cc-.+)$/i

/** These show no typed value. A hidden input is never in a snapshot. */
const NO_TEXT = new Set(['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'])

/** Roles whose value the snapshot shows. */
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox', 'slider'])

/** Shorter values are only looked for as whole words. A "1" is part of too many texts. */
const SHORT_VALUE = 4

export function isSecret({ type, autocomplete, name, id }: Omit<Field, 'ref' | 'value'>): boolean {
  if (type === 'password') return true
  if (NO_TEXT.has(type)) return false
  return autocomplete.split(/\s+/).some((word) => SECRET_AUTOCOMPLETE.test(word)) || SECRET_NAME.test(name) || SECRET_NAME.test(id)
}

/**
 * The snapshot without the values of secret fields. `fields` is what the page had right after the
 * snapshot and `before` what it had right before. A value stays only when its field was seen and is
 * not secret. If a secret field has no ref in the snapshot, no value stays.
 */
export function hideSecrets(nodes: SnapshotNode[], fields: Field[], before: Field[] = []): SnapshotNode[] {
  const refs = refsIn(nodes)
  const secrets = fields.filter(isSecret)
  const unmatched = secrets.some(({ ref }) => ref === null || !refs.has(ref))
  const open = new Set(unmatched ? [] : fields.filter((field) => !isSecret(field)).map(({ ref }) => ref))
  // The name of a check box, a button or a row can have the value of a field inside of it.
  const values = [...before.filter(isSecret), ...secrets].map(({ value }) => oneLine(value)).filter((value) => value !== '')
  const hide = hideValues([...new Set(values)].sort((a, b) => b.length - a.length))
  const inputs = new Set(fields.filter(({ type }) => type !== '').map(({ ref }) => ref))

  const visit = (node: SnapshotNode): SnapshotNode => {
    const { text, children, name, ...rest } = node
    const ref = node.ref ?? null
    const showsValue = VALUE_ROLES.has(node.role) || (ref !== null && inputs.has(ref))
    return {
      ...rest,
      ...(name === undefined ? {} : { name: hide(name) }),
      ...(text === undefined || (showsValue && !open.has(ref)) ? {} : { text: showsValue ? text : hide(text) }),
      ...(children === undefined ? {} : { children: children.map((child) => (typeof child === 'string' ? hide(child) : visit(child))) }),
    }
  }
  return nodes.map(visit)
}

function refsIn(nodes: Array<SnapshotNode | string>, refs = new Set<string>()): Set<string> {
  for (const node of nodes) {
    if (typeof node === 'string') continue
    if (node.ref !== undefined) refs.add(node.ref)
    refsIn(node.children ?? [], refs)
  }
  return refs
}

function hideValues(values: string[]): (text: string) => string {
  if (values.length === 0) return (text) => text
  const parts = values.map((value) => {
    const exact = value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    return value.length < SHORT_VALUE ? `(?<!\\S)${exact}(?!\\S)` : exact
  })
  const pattern = new RegExp(parts.join('|'), 'g')
  return (text) => {
    const left = text.replace(pattern, '')
    return left === text ? text : oneLine(left)
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}
