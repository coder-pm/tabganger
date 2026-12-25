import type { DateText } from './dates.ts'
import { Slices } from './slices.ts'

/** What a control without a name can be known by. */
export interface Hint {
  text: string
  from: 'testid' | 'name' | 'id' | 'icon'
}

/** An element in the accessibility snapshot of Patchright, with what `addDetails` puts into it. */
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
  /** The user edits its content. `text` is then what is in it and `children` the controls in it. */
  editable?: boolean
  multiline?: boolean
  maxLength?: number
  hint?: Hint
  /** What the page has for `time`. The first that is a date counts. */
  dates?: DateText[]
  time?: string
}

/** What the page says about an element besides its snapshot. */
export interface PageDetail extends Pick<SnapshotNode, 'multiline' | 'placeholder' | 'maxLength' | 'required' | 'hint' | 'dates'> {
  ref: string
  editor?: {
    role: string
    name: string
    value: string
    /** Only when the snapshot does not have it. */
    place?: Place
  }
}

/** Where an element belongs in the snapshot. */
export interface Place {
  /** The nearest element around it. Null when there is none in its frame. */
  parent: string | null
  /** The one in the same parent that comes before it. */
  after: string | null
  /** There is a text between the two. */
  hasTextBefore: boolean
  /** The outermost ones in it. */
  inside: string[]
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
  editable?: boolean
  multiline?: boolean
  placeholder?: string
  maxLength?: number
  required?: boolean
  url?: string
  hint?: Hint
  time?: string
}

/** The roles of the elements that an agent can use. */
export const INTERACTIVE_ROLES = [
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
]
const INTERACTIVE = new Set(INTERACTIVE_ROLES)
const WITH_VALUE = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox', 'slider'])
const MAX_NAME = 900
const LEFT_OUT = 'A frame did not answer in time and was left out.'
/** The longest address that a link gets. The base of a page has no limit. */
const MAX_FULL_LINK = 2_048
/** How many characters full addresses may add to a content. */
const MAX_ADDED = 1_000_000
const TOO_LONG = 'The full addresses of the links have more than 1,000,000 characters. The rest of the links have the address that the page has.'

/** The interactive elements in the order of the page. */
export function elementsOf(nodes: Array<SnapshotNode | string>): PageElement[] {
  return nodes.flatMap((node) => {
    if (typeof node === 'string') return []
    const inner = elementsOf(node.children ?? [])
    const { ref, role, name = '', checked, disabled, expanded, selected, editable, multiline, placeholder, maxLength, required, url, hint, time } = node
    if (ref === undefined || !INTERACTIVE.has(role)) return inner
    const value = WITH_VALUE.has(role) ? valueOf(node) : undefined
    const state = { checked, disabled, expanded, selected, value, editable, multiline, placeholder, maxLength, required, url, hint, time }
    const known = Object.fromEntries(Object.entries(state).filter(([, one]) => one !== undefined))
    return [{ ref, role, name, ...known }, ...inner]
  })
}

/**
 * The snapshot with a note in place of every frame whose ref is not in `seen`. Of those in `closed` the line
 * stays and nothing of what is in them.
 */
export function leaveOutFrames(nodes: SnapshotNode[], seen: Set<string>, closed = new Set<string>()): SnapshotNode[] {
  const visit = (node: SnapshotNode): SnapshotNode => {
    if (node.role === 'iframe' && closed.has(node.ref ?? '')) return { ...node, children: [] }
    if (node.role === 'iframe' && !seen.has(node.ref ?? '')) return { role: 'note', text: LEFT_OUT }
    if (!node.children) return node
    return { ...node, children: node.children.map((child) => (typeof child === 'string' ? child : visit(child))) }
  }
  return nodes.map(visit)
}

/**
 * The snapshot with full addresses of the links. The library writes them relative to the base of their document
 * where it can. An address that is full already, that can't be resolved or that would get too long stays as it
 * is. So does every address once too much was added. A note says so then.
 */
export async function withFullLinks(nodes: SnapshotNode[], base: string, slices = new Slices()): Promise<SnapshotNode[]> {
  let left = MAX_ADDED
  const fullOf = (url: string, base: string): string => {
    if (left < 0 || URL.canParse(url)) return url
    const full = URL.parse(url, base)?.href
    if (full === undefined || full.length > MAX_FULL_LINK) return url
    // An address is in the snapshot and in the elements.
    left -= 2 * (full.length - url.length)
    return left < 0 ? url : full
  }
  const visit = async (node: SnapshotNode, base: string): Promise<SnapshotNode> => {
    if (slices.isOver) await slices.next()
    const { url, children, baseURI: inner = base } = node
    const shown = { ...node }
    if (url !== undefined) shown.url = fullOf(url, base)
    if (children) {
      shown.children = []
      for (const child of children) shown.children.push(typeof child === 'string' ? child : await visit(child, inner))
    }
    return shown
  }
  const shown: SnapshotNode[] = []
  for (const node of nodes) shown.push(await visit(node, base))
  return left < 0 ? [{ role: 'note', text: TOO_LONG }, ...shown] : shown
}

/**
 * Puts the details of the frames into the snapshot. An editable element that is not in it gets its place.
 * What is in one is its value, so of its content only the controls stay. `ref` is the one of the element
 * that the frame is in, null for the main frame. An element comes before those in it.
 */
export function addDetails(nodes: SnapshotNode[], frames: Array<{ ref: string | null; details: PageDetail[] }>): SnapshotNode[] {
  const top: SnapshotNode = { role: 'fragment', children: nodes }
  const known = new Map<string | null, SnapshotNode>([[null, top]])
  const learn = (node: SnapshotNode | string): void => {
    if (typeof node === 'string') return
    if (node.ref !== undefined) known.set(node.ref, node)
    node.children?.forEach(learn)
  }
  learn(top)
  const editors: Array<{ node: SnapshotNode; value: string }> = []
  for (const { ref: frame, details } of frames) {
    for (const { ref, editor, ...facts } of details) {
      let node = known.get(ref)
      if (!node) {
        const parent = editor?.place && known.get(editor.place.parent ?? frame)
        if (!editor?.place || !parent) continue
        node = { role: editor.role, ...(editor.name === '' ? {} : { name: editor.name }), ref }
        insert(parent, node, editor.place, known)
        known.set(ref, node)
      }
      Object.assign(node, facts)
      if (!editor) continue
      node.editable = true
      if (!WITH_VALUE.has(node.role)) node.role = 'textbox'
      editors.push({ node, value: editor.value })
    }
  }
  for (const { node, value } of editors) {
    const controls = controlsIn(node.children ?? [])
    delete node.text
    delete node.children
    if (value !== '') node.text = value
    if (controls.length > 0) node.children = controls
  }
  return top.children as SnapshotNode[]
}

function insert(parent: SnapshotNode, node: SnapshotNode, { after, hasTextBefore, inside }: Place, known: Map<string | null, SnapshotNode>): void {
  const children = parent.children ?? (parent.text === undefined ? [] : [parent.text])
  delete parent.text
  const held = new Set<SnapshotNode | string | undefined>(inside.map((ref) => known.get(ref)))
  const first = children.findIndex((child) => held.has(child))
  if (first >= 0) {
    node.children = children.filter((child) => held.has(child))
    parent.children = [...children.slice(0, first), node, ...children.slice(first).filter((child) => !held.has(child))]
    return
  }
  const before = after === null ? undefined : known.get(after)
  let at = before ? children.indexOf(before) + 1 : 0
  const next = children[at]
  if (hasTextBefore && (typeof next === 'string' || next?.role === 'text')) at++
  parent.children = children.toSpliced(at, 0, node)
}

function controlsIn(children: Array<SnapshotNode | string>): SnapshotNode[] {
  return children.flatMap((child) => {
    if (typeof child === 'string') return []
    const isControl = child.ref !== undefined && (INTERACTIVE.has(child.role) || child.role === 'iframe' || child.editable)
    return isControl ? [child] : controlsIn(child.children ?? [])
  })
}

function valueOf({ text, children = [] }: SnapshotNode): string | undefined {
  if (text !== undefined) return text
  const chosen = children.find((child) => typeof child !== 'string' && child.role === 'option' && child.selected)
  return typeof chosen === 'object' ? chosen.name : undefined
}

/** The snapshot as text, in the form that Patchright's own `ariaSnapshot` has, with the mark `editable` and the lines for hint and time added. */
export function snapshotText(nodes: SnapshotNode[]): string {
  const lines: string[] = []
  const add = (depth: number, text: string): void => void lines.push(`${'  '.repeat(depth)}- ${text}`)
  const visit = (node: SnapshotNode | string, depth: number): void => {
    if (typeof node === 'string') return add(depth, `text: ${quoted(node)}`)
    const { role, text, children = [] } = node
    if (role === 'text') return add(depth, `text: ${quoted(text ?? '')}`)
    const key = keyOf(node)
    const lost = lostName(node)
    const properties = [
      ['url', node.url],
      ['baseURI', node.baseURI],
      // The name of a field without a label is its placeholder.
      ['placeholder', node.placeholder === node.name ? undefined : node.placeholder],
      ['hint', node.hint && `${node.hint.from} ${node.hint.text}`],
      ['time', node.time],
    ].filter((entry): entry is [string, string] => entry[1] !== undefined)
    if (properties.length === 0 && children.length === 0 && text !== undefined && lost === undefined) return add(depth, `${key}: ${quoted(text)}`)
    const inner = [lost, text, ...children].filter((child) => child !== undefined)
    if (properties.length === 0 && inner.length === 0) return add(depth, key)
    add(depth, `${key}:`)
    for (const [name, value] of properties) add(depth + 1, `/${name}: ${quoted(value)}`)
    for (const child of inner) visit(child, depth + 1)
  }
  for (const node of nodes) visit(node, 0)
  return lines.join('\n')
}

/**
 * A name that is too long for the line of its element, unless its text is in the element anyway. The library
 * leaves out a text that is the same as the name, so nothing else would show it.
 */
function lostName({ name = '', text, children }: SnapshotNode): string | undefined {
  if (name.length <= MAX_NAME) return undefined
  const inside = textIn({ text, children })
  return withoutSpaces(inside).includes(withoutSpaces(name)) ? undefined : name
}

/** The names and texts of an element and of all in it. */
function textIn({ name = '', text = '', children = [] }: Pick<SnapshotNode, 'name' | 'text' | 'children'>): string {
  return [name, text, ...children.map((child) => (typeof child === 'string' ? child : textIn(child)))].join('')
}

function withoutSpaces(text: string): string {
  return text.replace(/\s+/g, '')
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
    ['editable', node.editable],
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
