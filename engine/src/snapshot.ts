/** An element in the accessibility snapshot of Patchright. */
export interface SnapshotNode {
  role: string
  name?: string
  ref?: string
  /** The one text in it. For an input its value. */
  text?: string
  children?: Array<SnapshotNode | string>
  checked?: boolean | 'mixed'
  disabled?: boolean
  expanded?: boolean
  active?: boolean
  invalid?: boolean | 'grammar' | 'spelling'
  level?: number
  pressed?: boolean | 'mixed'
  required?: boolean
  selected?: boolean
  ariaHidden?: boolean
  cursor?: string
  url?: string
  baseURI?: string
  placeholder?: string
}

/** An element an agent can use. */
export interface PageElement {
  ref: string
  role: string
  name: string
  checked?: boolean | 'mixed'
  disabled?: boolean
  expanded?: boolean
  selected?: boolean
  value?: string
}

const INTERACTIVE = new Set([
  'link',
  'button',
  'textbox',
  'searchbox',
  'spinbutton',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'option',
  'tab',
  'switch',
  'slider',
])
const WITH_VALUE = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox', 'slider'])
const MAX_NAME = 900
const LEFT_OUT = 'A frame did not answer in time and was left out.'

/** The interactive elements in the order of the page. */
export function elementsOf(nodes: Array<SnapshotNode | string>): PageElement[] {
  return nodes.flatMap((node) => {
    if (typeof node === 'string') return []
    const inner = elementsOf(node.children ?? [])
    const { ref, role, name = '', checked, disabled, expanded, selected } = node
    if (ref === undefined || !INTERACTIVE.has(role)) return inner
    const value = WITH_VALUE.has(role) ? valueOf(node) : undefined
    const state = { checked, disabled, expanded, selected, value }
    const known = Object.fromEntries(Object.entries(state).filter(([, one]) => one !== undefined))
    return [{ ref, role, name, ...known }, ...inner]
  })
}

/** The snapshot with a note in place of every frame whose ref is not in `seen`. */
export function leaveOutFrames(nodes: SnapshotNode[], seen: Set<string>): SnapshotNode[] {
  const visit = (node: SnapshotNode): SnapshotNode => {
    if (node.role === 'iframe' && !seen.has(node.ref ?? '')) return { role: 'note', text: LEFT_OUT }
    if (!node.children) return node
    return { ...node, children: node.children.map((child) => (typeof child === 'string' ? child : visit(child))) }
  }
  return nodes.map(visit)
}

function valueOf({ text, children = [] }: SnapshotNode): string | undefined {
  if (text !== undefined) return text
  const chosen = children.find((child) => typeof child !== 'string' && child.role === 'option' && child.selected)
  return typeof chosen === 'object' ? chosen.name : undefined
}

/** The snapshot as text, in the form that Patchright's own `ariaSnapshot` has. */
export function snapshotText(nodes: SnapshotNode[]): string {
  const lines: string[] = []
  const add = (depth: number, text: string): void => void lines.push(`${'  '.repeat(depth)}- ${text}`)
  const visit = (node: SnapshotNode | string, depth: number): void => {
    if (typeof node === 'string') return add(depth, `text: ${quoted(node)}`)
    const { role, text, children = [] } = node
    if (role === 'text') return add(depth, `text: ${quoted(text ?? '')}`)
    const key = keyOf(node)
    const properties = [
      ['url', node.url],
      ['baseURI', node.baseURI],
      ['placeholder', node.placeholder],
    ].filter((entry): entry is [string, string] => entry[1] !== undefined)
    if (properties.length === 0 && text !== undefined) return add(depth, `${key}: ${quoted(text)}`)
    const inner = text === undefined ? children : [text]
    if (properties.length === 0 && inner.length === 0) return add(depth, key)
    add(depth, `${key}:`)
    for (const [name, value] of properties) add(depth + 1, `/${name}: ${quoted(value)}`)
    for (const child of inner) visit(child, depth + 1)
  }
  for (const node of nodes) visit(node, 0)
  return lines.join('\n')
}

function keyOf(node: SnapshotNode): string {
  const marks: Array<[string, boolean | string | number | undefined]> = [
    ['checked', node.checked],
    ['disabled', node.disabled],
    ['expanded', node.expanded],
    ['active', node.active],
    ['invalid', node.invalid],
    ['level', node.level],
    ['pressed', node.pressed],
    ['required', node.required],
    ['selected', node.selected],
    ['aria-hidden', node.ariaHidden],
    ['ref', node.ref],
    ['cursor', node.cursor],
  ]
  const name = node.name && node.name.length <= MAX_NAME ? ` ${JSON.stringify(node.name)}` : ''
  const state = marks.map(([mark, value]) => (value ? (value === true ? ` [${mark}]` : ` [${mark}=${value}]`) : ''))
  const key = node.role + name + state.join('')
  return needsQuotes(key) ? `'${key.replaceAll("'", "''")}'` : key
}

function quoted(text: string): string {
  // JSON leaves these characters as they are and YAML does not allow them.
  return needsQuotes(text) ? JSON.stringify(text).replace(/[\u007f-\u009f]/g, (one) => `\\x${one.charCodeAt(0).toString(16)}`) : text
}

/** Whether YAML would read a plain text as something else. */
function needsQuotes(text: string): boolean {
  return (
    text === '' ||
    /^\s|\s$|[\u0000-\u0008\u000a-\u001f\u007f-\u009f]|^[-&*\],?!>|@"'#%[]|:(\s|$)|\s#|[{}`]/.test(text) ||
    !Number.isNaN(Number(text)) ||
    /^([-+]?\.(inf|nan)|y|n|yes|no|true|false|on|off|null|~)$/i.test(text)
  )
}
