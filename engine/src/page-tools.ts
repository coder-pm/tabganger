import type { CountOptions } from './page-presses.ts'
import { PAGE_PRESSES, WHEEL_TYPES } from './page-presses.ts'
import type { Field } from './secrets.ts'
import { MAX_SECRETS } from './hide.ts'
import { SECRET_RULE, VALUE_ROLES } from './secrets.ts'
import type { PageDetail } from './snapshot.ts'
import { INTERACTIVE_ROLES } from './snapshot.ts'

/** One field as the page has it. Texts are cut a little after what is shown of them. */
export interface FieldFacts {
  name: string
  /** The names that tell a secret field. For an editable element also its `aria-label`. */
  names: string
  id: string
  label: string
  type: string
  autocomplete: string
  wasPassword: boolean
  isDotted: boolean
  /** Null when the page keeps the value of its own kind of field to itself. */
  value: string | null
  /** The length before the cut. */
  length: number
  /** For a list with several choices, the value of each one. */
  values?: string[]
  hidden: boolean
  disabled: boolean
  /** For check boxes and radio buttons. */
  checked?: boolean
  /** For file inputs. */
  files?: Array<{ name: string; size: number }>
  /** The engine wrote into it. */
  byAgent?: true
  /** It is not on the page any more. The value is what it held. */
  gone?: true
  /** The page took the text or a part of it. The value is what the field holds now. */
  taken?: true
  /** The address of its frame, when that is another one than the frame of the question. */
  frame?: string
}

/** What a submit would send. */
export interface SubmitFacts {
  /** Null when there is no form. */
  target: string | null
  method: string | null
  button: { label: string; name: string; value: string } | null
  fields: FieldFacts[]
  /** Fields that are not in the list, because it is too long. */
  more: number
  /** The different values of all secret fields, also of those that are not in the list. Ends a little after the most that are looked for. */
  secrets: string[]
  /** It is a press that sends no form by itself. */
  post?: true
  /** What is pressed then. */
  pressed?: { role: string; label: string }
  /** The name of the dialog around it or the heading before the first field that counts. */
  near?: string
}

/** What the user is asked. The number goes to every function that is about the answer. */
export interface PageQuestion {
  id: number
  facts: SubmitFacts
  /** For all that the question is about. */
  hash: number
}

/** The fields of a frame with a text that a press could send. */
export interface CountedFields {
  fields: FieldFacts[]
  /** Fields that are not in the list, because it is too long. */
  more: number
  hash: number
  /** One number for the letters and digits of each text. For a text without any, for all of it except its spaces. */
  letters: number[]
}

/** What a file input held when the browser told the page about a new file in it. */
export interface WatchedFile {
  connected: boolean
  count: number
  name: string
}

/** What a click or a key is about to hit. */
export interface Found {
  /**
   * `frame`: the search goes on in the frame that `inner` returns. `press`: it can send a text without a
   * form, if there is one.
   */
  kind: 'submit' | 'press' | 'file' | 'frame' | 'other'
  /** The user has allowed this submit and it has not been used. */
  allowed: boolean
  /** The browser itself sends the form. For the others a script of the page decides. */
  sends: boolean
  /** For a press: it is in a bar of controls, in an entry of a tree or a list or in the label of a check box. `isExempt` says whether that makes it harmless. */
  inPart?: true
  /** The point inside the frame. */
  point?: { x: number; y: number }
}

/** The field with the focus when the wheel can change it, or the frame to look in for it. */
export interface WheelField {
  isFrame: boolean
  left: number
  top: number
  right: number
  bottom: number
}

/** How a field does not hold what was typed. `spacing`: only line breaks or spaces differ, which only an editable element can say. */
export type Difference = 'text' | 'spacing'

/** The functions that `PAGE_TOOLS` puts into a frame. */
export interface PageTools {
  address(): string
  /** Another number in every document. */
  documentId(): number
  /** Every element that can show a value, also in open shadow roots. Remembers the password fields. */
  fields(): Field[]
  /** The values of the secret fields, up to one more than the limit. */
  secrets(): string[]
  /** The same with what the snapshot does not say about the elements that it has under these refs, and about editable ones that it left out. */
  read(refs: string[]): { fields: Field[]; details: PageDetail[] }
  /** What the browser draws, in one line and also in open shadow roots, without what is in fields and editable elements. */
  drawn(): string
  /** Remembers the password fields that are there now. */
  remember(): void
  /** Whether an upload can go into this element, which must still be in this document. */
  takesFile(node: unknown): boolean
  /** Watches for the next file that the browser puts into this input. Returns true. */
  watchFile(node: unknown): boolean
  /** Resolves when the page is told about that file and to null when `unwatchFile` was called before. */
  watchedFile(): Promise<WatchedFile | null>
  unwatchFile(): void
  /** What the input holds now. */
  fileIn(node: unknown): WatchedFile
  /** Whether the element or the editable element around it has the focus. */
  hasFocus(node: unknown): boolean
  /**
   * Remembers what is in the field. With `clear` that is nothing, because it is about to be emptied. Until
   * `afterTyping` the field counts as one whose text the page took. `press` is the last one that the user allowed.
   */
  beforeTyping(node: unknown, clear: boolean, press: number | null): void
  /** Right after the engine has selected the text to remove it. If the text is gone by then, the page took it. */
  lookAtSelected(): void
  /**
   * Whether the page took a text that the field held at an earlier look, out of the field and out of the one that it
   * has put in its place. `text` is what was typed so far. If one of them holds that, it is what later looks go by.
   */
  lookAtTyped(text: string): boolean
  /**
   * Whether the field now holds that and the text. Null when it does or when the page is another one. With
   * `isTaken` the page is known to have taken the text.
   */
  afterTyping(text: string, isTaken?: boolean): Difference | null
  at(x: number, y: number): Found
  focused(key: string): Found
  inner(): unknown
  wheelField(): WheelField | null
  /** Whether the elements belong to one form. */
  oneForm(nodes: unknown[]): boolean
  /** The button that Enter presses in the form of this element. Null when there is none or it can't be seen. */
  defaultButton(node: unknown): unknown
  /** Takes any element as the button that sends the form of the first one. */
  button(node: unknown, pressed: unknown): Found & { foreign: boolean }
  /** Watches for a submit of the form of this element that reaches the page. Stops nothing. */
  expect(node: unknown, isGuarded: boolean): void
  /** Resolves to true when it came and to false when `unexpect` was called before. */
  expected(): Promise<boolean>
  unexpect(): void
  /**
   * Remembers the field with the focus and what it holds, right before a key. Returns whether there is one or
   * whether to look in the frame of `inner`. `press` is the last one that the user allowed.
   */
  beforeKey(press: number | null): 'field' | 'frame' | 'none'
  /**
   * Marks that field after the key, wherever the focus is now. It counts when the key wrote into it or when the
   * page took a text out of it. Returns whether a mark has changed.
   */
  afterKey(key: string): boolean
  /** The fields that count. With `isPressed` for the press that was found last, which is in this frame. */
  counted(count: CountOptions, isPressed: boolean): CountedFields
  /**
   * Whether the press that was found last sends nothing because of the part of the page that it is in: a bar
   * that comes before all fields that count and before these frames, which have others, or an entry or a label
   * without such a field. With `hasMore` there are fields whose place is not known. Then it is not exempt.
   */
  isExempt(count: CountOptions, frames: unknown[], hasMore: boolean): boolean
  /**
   * What the submit or the press that was found last would send. The question before it is over then. With
   * `count` it also has the fields that count. The frames are those in this page that have others.
   */
  question(count?: CountOptions | null, frames?: unknown[]): PageQuestion | null
  /**
   * Lets the submit of this question through once. Returns false when anything differs from what the question
   * showed. `letters` are those of the fields in other frames.
   */
  allow(id: number, letters?: number[]): boolean
  /** The last look before the press with this number. Returns false when anything differs from what the question showed. */
  confirm(id: number, press: number): boolean
  /** The same for a frame that only has some of the fields. */
  confirmCounted(count: CountOptions, hash: number | null, press: number): boolean
  /** Whether this question is the open one of the document and its form is still in the page. */
  asks(id: number): boolean
  /**
   * Resolves to true when the page got what this question allowed and to false when that is over before. `out`: the
   * page changed the form after that and the guard could not keep it from going.
   */
  passed(id: number): Promise<boolean | 'out'>
  /** Whether that has happened by now. */
  hasPassed(id: number): boolean
  /**
   * Puts the guard in for the call with this number, unless that call is over. It holds forms until this
   * moment and does nothing after it. Also guards the shadow roots of the forms. Returns how many forms
   * it knows of. `since` is the moment at which the call of the API began. What was in the page before it, an answer
   * of the user or a form that was held, is dropped. A form that a kept page sends when it comes back is newer.
   */
  arm(call: number, until: number, forms?: unknown[], since?: number): number
  /**
   * Ends what this question allowed. Returns whether it was stopped, because the page had changed it. `out`: it had
   * changed it and the guard could not keep it from going.
   */
  settle(id: number): Promise<boolean | 'out'>
  /**
   * The same when the guard comes out for a while. If there is a form and it has not gone out, the page watches
   * from now on whether it does.
   */
  park(id: number): void
  /** Resolves to true when that form goes out and to false when the watch is over before. */
  parkedPassed(): Promise<boolean>
  /** Ends that watch. With `holds` a form that has not gone out is held again. */
  unpark(holds: boolean): 'sent' | 'held' | 'gone'
  /** Whether a submit is held that nobody has taken. */
  holds(): boolean
  /** Takes the next submit that was held. `lost`: its form is not in the page any more. */
  next(): 'held' | 'lost' | 'none'
  /**
   * Sends the form that was held. `refused`: the browser did not send it, for example because of an
   * empty field. `stale`: it is not what the user has allowed any more. `out`: the same, and the guard could not keep
   * it from going.
   */
  release(id: number): Promise<'sent' | 'refused' | 'stale' | 'out'>
  /** Sends the next form that was held. For a challenge that sends its own, about which nobody is asked. */
  letGo(): void
  /** How long the page has been there, in milliseconds. */
  age(): number
  /**
   * Takes the guard of this call and of those before it out. That of a later call stays. With `keepsHeld`
   * it is only for a while: the guard also stays when it holds a form. Returns false then.
   */
  disarm(call: number, keepsHeld?: boolean): boolean
  /**
   * The same for a frame of a challenge service, which must not have the guard. Each form that was held goes out right
   * after that as it is now, without a question. Returns false and does nothing when the document has another address
   * than this one, whatever comes after `#`. It answers the same when the guard is one of a later call.
   */
  disarmService(call: number, address: string): boolean
}

/** The page can't see or change this. It is a symbol because a page can give any other name to an element. */
export const TOOLS_KEY = 'tabganger'
/** The same for what `FIRST_LISTENER` makes. */
export const FIRST_KEY = 'tabganger.first'

/**
 * Listeners of a window run in the order in which they were added, so the one for the reading of a form has to be there
 * before the scripts of the page. It does nothing until a call sets `look`. An expression, like `PAGE_TOOLS`.
 *
 * A page can move a form into another window while it is sent. `more` has the looks of submits that can have begun in
 * another window. All windows that reach the same highest one use the set of that one. The way up ends at a window
 * that this one can't read, which is one with another scheme, host or port. So two frames share a set only when they
 * and every window between them have all three in common. The window around two frames is between them.
 */
export const FIRST_LISTENER = `(() => {
  const key = Symbol.for('${FIRST_KEY}')
  if (globalThis[key]) return
  const first = {
    look: null,
    more: new Set(),
    highest: () => {
      let [one, found] = [window, first]
      try {
        while (one.parent !== one && one.parent[key]) {
          one = one.parent
          found = one[key]
        }
      } catch {
        // A window that this one can't read, or this one is gone.
      }
      return found
    },
    listener: (event) => {
      first.look?.(event)
      for (const look of first.highest().more) look(event)
    },
  }
  globalThis[key] = first
  EventTarget.prototype.addEventListener.call(window, 'formdata', first.listener, true)
})()`

/**
 * Texts go out longer than they are shown. The values of secret fields are taken out of them before the
 * final cut, so that no half of one is left at the end.
 */
const SENT_TEXT = 20_000
const SENT_VALUES = 10_000
const SHOWN_FIELDS = 500
/** How many dates go out for one element. Those of its children without a ref are among them. */
const SENT_DATES = 5

/**
 * Finds out what an action is about to send and holds what nobody has allowed. An expression that puts
 * the functions into the world apart from the scripts of the page. Nothing in the page changes.
 *
 * A form gives its own fields as properties: with a field called "action", `form.action` is that field.
 * Everything about an element that can be a form is therefore read through the prototypes. In the world
 * of the page the names of images do the same to `document`. The browser does not show them in this one,
 * but the document is read in the same way, so that nothing depends on it.
 */
export const PAGE_TOOLS = String.raw`(() => {
  const key = Symbol.for('${TOOLS_KEY}')
  if (globalThis[key]) return

  const reader = (type, name) => {
    const { get } = Object.getOwnPropertyDescriptor(type.prototype, name)
    return (node) => get.call(node)
  }
  const caller = (type, name) => {
    const { [name]: method } = type.prototype
    return (node, ...args) => method.call(node, ...args)
  }
  const elementsIn = reader(HTMLFormElement, 'elements')
  const actionOf = reader(HTMLFormElement, 'action')
  const formMethodOf = reader(HTMLFormElement, 'method')
  const formEnctypeOf = reader(HTMLFormElement, 'enctype')
  const formTargetOf = reader(HTMLFormElement, 'target')
  const nodeTypeOf = reader(Node, 'nodeType')
  const nameOf = reader(Element, 'localName')
  const namespaceOf = reader(Element, 'namespaceURI')
  const documentOf = reader(Node, 'ownerDocument')
  const parentOf = reader(Node, 'parentNode')
  const nextOf = reader(Node, 'nextSibling')
  const putBefore = caller(Node, 'insertBefore')
  const shelfIn = caller(Document, 'createDocumentFragment')
  const Changes = MutationObserver
  const watchChanges = caller(MutationObserver, 'observe')
  const changesOf = caller(MutationObserver, 'takeRecords')
  const endWatch = caller(MutationObserver, 'disconnect')
  const childrenOf = reader(Node, 'childNodes')
  const contentOf = reader(Node, 'textContent')
  const isConnected = reader(Node, 'isConnected')
  const slotOf = reader(Element, 'assignedSlot')
  const shadowOf = reader(Element, 'shadowRoot')
  const activeOf = reader(Document, 'activeElement')
  const bodyOf = reader(Document, 'body')
  const isEditable = reader(HTMLElement, 'isContentEditable')
  const innerTextOf = reader(HTMLElement, 'innerText')
  const attributeOf = caller(Element, 'getAttribute')
  const setAttribute = caller(Element, 'setAttribute')
  const matches = caller(Element, 'matches')
  const boxOf = caller(Element, 'getBoundingClientRect')
  const boxesOf = caller(Element, 'getClientRects')
  const isVisible = caller(Element, 'checkVisibility')
  const contains = caller(Node, 'contains')
  const comesBefore = caller(Node, 'compareDocumentPosition')
  /** A property that only fields and buttons have. A form gives its own field with that name. */
  const own = (node, name) => (isForm(node) ? undefined : node[name])
  const TREES = { 1: Element, 9: Document, 11: DocumentFragment }
  /** The tree can also be a form that is in no document. */
  const all = (tree, selector) => TREES[nodeTypeOf(tree)].prototype.querySelectorAll.call(tree, selector)
  const rootOf = (node) => Node.prototype.getRootNode.call(node)
  const listen = (target, type, listener, capture = true) => EventTarget.prototype.addEventListener.call(target, type, listener, capture)
  const ignore = (target, type, listener, capture = true) => EventTarget.prototype.removeEventListener.call(target, type, listener, capture)

  // Elements. Their kind is told by the name: one that has moved here from another frame keeps the
  // classes of that frame, so instanceof says no.

  const isElement = (node) => {
    try {
      return nodeTypeOf(node) === 1
    } catch {
      return false
    }
  }
  const isHtml = (node) => isElement(node) && namespaceOf(node) === 'http://www.w3.org/1999/xhtml'
  const isA = (node, ...names) => isHtml(node) && names.includes(nameOf(node))
  const getHost = reader(ShadowRoot, 'host')
  /** The element that a shadow root belongs to. Null for every other node. */
  const hostOf = (node) => {
    try {
      return getHost(node)
    } catch {
      return null
    }
  }
  /** The next element on the way of an event, also out of a slot and out of a shadow root. */
  const above = (node) => {
    const parent = slotOf(node) ?? parentOf(node)
    return isElement(parent) ? parent : hostOf(parent)
  }
  /** The control that a click on the node presses. */
  const controlOf = (node) => {
    for (let one = node; one; one = above(one)) {
      if (isA(one, 'button', 'input')) return one
      if (isA(one, 'label') && one.control) return one.control
    }
    return null
  }
  const isFrame = (node) => isA(node, 'iframe', 'frame', 'object', 'embed')
  // The properties and not the attributes: an unknown type of a button means submit.
  const isSubmit = (node) => isA(node, 'button', 'input') && ['submit', 'image'].includes(node.type) && node.form !== null
  const isTyped = (node) => isA(node, 'textarea') || (isHtml(node) && (isEditable(node) || Boolean(own(node, 'editContext'))))
  const isForm = (node) => isA(node, 'form')
  const formOf = (node) => {
    if (isForm(node)) return node
    if (isForm(node.form)) return node.form
    for (let one = above(node); one; one = above(one)) if (isForm(one)) return one
    return null
  }
  /** The first in the order of the page, also when it is disabled. Enter then does nothing. */
  const firstSubmit = (form) => [...all(rootOf(form), 'button, input')].find((one) => isSubmit(one) && one.form === form) ?? null

  // Secret fields

  const isSecretInForm = ${SECRET_RULE}
  /** What was a password field once stays one, also after a button of the page has made its text visible. */
  const passwords = new WeakSet()
  /** Their names and ids. A page can also put a new field in the place of the old one. */
  const passwordNames = new Set()
  const wasPassword = (node) => {
    const names = [attribute(node, 'name'), attribute(node, 'id')].filter((name) => name !== '')
    if (isA(node, 'input') && node.type === 'password') passwords.add(node)
    if (!passwords.has(node)) return names.some((name) => passwordNames.has(name))
    for (const name of names) passwordNames.add(name)
    return true
  }
  /** The page draws dots in place of the text. */
  const isDotted = (node) => (getComputedStyle(node).webkitTextSecurity || 'none') !== 'none'
  /** The document and every open shadow root in it. */
  const allTrees = () => {
    const trees = [document]
    for (const tree of trees) for (const element of all(tree, '*')) if (shadowOf(element)) trees.push(shadowOf(element))
    return trees
  }
  /** Before the fields are described: one can have the name of a password field that comes after it. */
  const remember = () => {
    for (const tree of allTrees()) for (const input of all(tree, 'input')) wasPassword(input)
  }
  const isEditableHtml = (node) => isHtml(node) && isEditable(node)
  /** The body of a frame inside a page when the user edits it. Null in every other document. */
  const frameEditor = () => {
    const body = bodyOf(document)
    return globalThis !== top && isA(body, 'body') && isEditable(body) ? body : null
  }
  /** The body also when all of the document is editable. It has the ref and html has none. */
  const isEditableRoot = (node) => {
    if (!isEditableHtml(node)) return false
    const body = isA(node, 'html', 'body') ? frameEditor() : null
    return body ? node === body : !isEditableHtml(above(node))
  }
  const textsIn = (node) => {
    const walker = Document.prototype.createTreeWalker.call(document, node, NodeFilter.SHOW_TEXT)
    const texts = []
    while (walker.nextNode()) texts.push(walker.currentNode.data)
    return texts
  }
  /** What the browser draws in the node: also in its open shadow root and in what a slot takes. */
  const drawnIn = (node) => {
    if (!isElement(node)) return [...childrenOf(node)]
    const taken = isA(node, 'slot') ? node.assignedNodes() : []
    return taken.length > 0 ? taken : [...childrenOf(shadowOf(node) ?? node)]
  }
  const HIDDEN_CHARACTERS = /[\u200b\u2060\ufeff]/g
  const plainText = (text) => text.replace(/\u00a0/g, ' ').replace(HIDDEN_CHARACTERS, '')
  /**
   * The text of an editable element: one line for each block and one break for each br. A br at the end of
   * a block only keeps its last line open. Also returns the parts that stand there in place of a text.
   */
  const readEditor = (editor) => {
    const lines = []
    const placeholders = []
    /** The line that is not at its end yet. The browser draws no space at the end of one unless the style keeps it. */
    let line = null
    let endsInSpace = false
    const endLine = () => {
      lines.push(endsInSpace ? line.slice(0, -1) : (line ?? ''))
      line = null
      endsInSpace = false
    }
    const endBlock = () => line !== null && endLine()
    const add = (text, keepsSpaces) => {
      let drawn = keepsSpaces ? text : text.replace(/[ \t\n\r\f]+/g, ' ')
      if (!keepsSpaces && (!line || endsInSpace)) drawn = drawn.replace(/^ /, '')
      if (drawn === '') return
      line = (line ?? '') + drawn
      endsInSpace = !keepsSpaces && drawn.endsWith(' ')
    }
    const addText = (text, { visibility, whiteSpaceCollapse }) => {
      if (visibility !== 'visible') return
      const keepsSpaces = ['preserve', 'break-spaces'].includes(whiteSpaceCollapse)
      const parts = keepsSpaces || whiteSpaceCollapse === 'preserve-breaks' ? text.split('\n') : [text]
      parts.forEach((part, n) => {
        if (n > 0) endLine()
        add(part, keepsSpaces)
      })
    }
    const visit = (node) => {
      if (!isHtml(node) || isA(node, 'input', 'textarea', 'select')) return
      const style = getComputedStyle(node)
      const isContents = style.display === 'contents'
      if (!isContents && !isVisible(node)) return
      const isFixed = node !== editor && attribute(node, 'contenteditable').toLowerCase() === 'false'
      if (isFixed && (style.userSelect === 'none' || style.pointerEvents === 'none')) {
        placeholders.push(node)
        return
      }
      if (isA(node, 'br')) return endLine()
      const isBlock = !isContents && !/^(inline|ruby)/.test(style.display)
      if (isBlock) endBlock()
      const before = lines.length
      for (const child of drawnIn(node)) {
        if (nodeTypeOf(child) === 3) addText(child.data, style)
        else visit(child)
      }
      if (!isBlock) return
      endBlock()
      if (lines.length === before && node !== editor && boxOf(node).height > 0) endLine()
    }
    visit(editor)
    endBlock()
    return { text: plainText(lines.join('\n')), placeholders }
  }
  /** The names by which a field is known as a secret one, for the content and for a question alike. */
  const namesOf = (node) => {
    const name = attribute(node, 'name')
    return isA(node, 'input', 'textarea', 'select') ? name : name + ' ' + attribute(node, 'aria-label')
  }
  /** Null when the element is not the outermost one that is editable. */
  const editorIn = (node) => (!isA(node, 'input', 'textarea', 'select') && isEditableRoot(node) ? readEditor(node) : null)
  /** Null for an element that shows no value. */
  const fieldOf = (node, editor = editorIn(node)) => {
    // The browser library keeps the ref of an element on the element, in this world. If that ever
    // changes, no field has a ref and no value is shown.
    const { ref = null, role } = node._ariaRef ?? {}
    const about = () => ({
      ref,
      autocomplete: attribute(node, 'autocomplete'),
      name: namesOf(node),
      id: attribute(node, 'id'),
      rendered: boxesOf(node).length > 0,
      wasPassword: wasPassword(node),
      isDotted: isDotted(node),
    })
    if (isA(node, 'input', 'textarea')) return { ...about(), type: node.type, value: node.value }
    if (isA(node, 'select')) {
      const value = [...node.selectedOptions].map((option) => option.label).join(' ')
      return { ...about(), type: node.type, value, parts: [...node.options].map((option) => option.label) }
    }
    if (!editor && !${JSON.stringify(VALUE_ROLES)}.includes(role)) return null
    const inner = isHtml(node) ? innerTextOf(node) : ''
    return { ...about(), type: '', value: editor ? editor.text : inner, parts: editor ? [inner, ...textsIn(node)] : textsIn(node) }
  }

  // What the snapshot does not say. All of it is read in one go.

  const start = (text, limit) => text.slice(0, limit)
  const firstOf = (node, names) => names.map((name) => attribute(node, name)).find((text) => text.trim() !== '')
  const placeholderOn = (node) => firstOf(node, ['placeholder', 'aria-placeholder', 'data-placeholder'])
  const placeholderOf = (node, editor) => {
    const own = placeholderOn(node)
    if (own !== undefined || !editor) return own
    const block = drawnIn(node).find((child) => isHtml(child) && !/^(inline|none|contents)/.test(getComputedStyle(child).display))
    return (block && placeholderOn(block)) ?? editor.placeholders.map((part) => readEditor(part).text).find((text) => text.trim() !== '')
  }
  /** These say how an icon is drawn and not which one it is. */
  const ICON_STYLE = /^(icons?|fa-(solid|regular|light|thin|brands|duotone|sharp|fw|lg|xs|sm|[0-9]*x[ls]?))$/i
  const iconOf = (node) => {
    for (const use of all(node, 'use')) {
      const [, name] = (attribute(use, 'href') || attribute(use, 'xlink:href')).split('#')
      if (name) return name
    }
    const names = [node, ...all(node, 'i, span, svg')].flatMap((one) => attribute(one, 'class').split(/\s+/)).filter((name) => /icon|^(fa|bi|mdi)-/i.test(name))
    return names.find((name) => !ICON_STYLE.test(name)) ?? names[0]
  }
  const hintOf = (node, editor) => {
    const found = [
      ['testid', firstOf(node, ['data-testid', 'data-test-id', 'data-test', 'data-qa'])],
      ['name', firstOf(node, ['name'])],
      ['id', firstOf(node, ['id'])],
    ].find(([, text]) => text !== undefined)
    // The icons in an editable element are a part of its text.
    const [from, text] = found ?? ['icon', editor ? undefined : iconOf(node)]
    return text === undefined ? undefined : { text: start(text, ${SENT_TEXT}), from }
  }
  /** Whether the library has given the element a ref in its last snapshot. It does not take one away again. */
  const hasLiveRef = (node) => {
    if (!node._ariaRef) return false
    const { display, visibility, pointerEvents } = getComputedStyle(node)
    const { width, height } = boxOf(node)
    if (width === 0 || height === 0 || visibility !== 'visible' || pointerEvents === 'none') return false
    const [first, ...others] = childrenOf(node)
    return node._ariaRef.role !== 'generic' || display !== 'inline' || !first || nodeTypeOf(first) !== 3 || others.length > 0
  }
  /** Where the editable elements belong that the snapshot left out, in the order of the page. */
  const placesOf = (nodes, known) => {
    const places = new Map()
    const visit = (node, around) => {
      for (const child of drawnIn(node)) {
        if (nodeTypeOf(child) === 3 && child.data.trim() !== '') around.hasText = true
        if (!isElement(child) || isA(child, 'script', 'style', 'template')) continue
        const ref = child._ariaRef?.ref
        if (!nodes.has(child) && !known.has(ref)) {
          visit(child, around)
          continue
        }
        const inside = []
        if (nodes.has(child)) places.set(child, { parent: around.ref, after: around.after, hasTextBefore: around.hasText, inside })
        around.inside.push(ref)
        visit(child, { ref, after: null, hasText: false, inside })
        around.after = ref
        around.hasText = false
      }
    }
    visit(document, { ref: null, after: null, hasText: false, inside: [] })
    return places
  }
  /** Gives each date to its element, or to the nearest one around it that the snapshot has. */
  const datesIn = (trees, known) => {
    const dates = new Map()
    const add = (node, from, text) => {
      if (!isHtml(node) || isEditable(node) || boxesOf(node).length === 0) return
      for (let one = node; one; one = above(one)) {
        const ref = one._ariaRef?.ref
        if (!known.has(ref)) continue
        const own = dates.get(ref) ?? []
        if (own.length < ${SENT_DATES}) dates.set(ref, [...own, { from, text: start(text, ${SENT_TEXT}) }])
        return
      }
    }
    // Most titles are no dates. One with a year in it may be.
    const addTitle = (node, title) => title.length <= 200 && /\d{4}/.test(title) && add(node, 'title', title)
    const dated = trees.flatMap((tree) => [...all(tree, 'time[datetime], [title], [data-time], [data-timestamp], [data-ts]')])
    for (const node of dated) {
      if (isA(node, 'time') && attribute(node, 'datetime').trim() !== '') add(node, 'datetime', attribute(node, 'datetime'))
      for (const name of ['data-time', 'data-timestamp', 'data-ts']) {
        const number = attribute(node, name).trim()
        if (/^\d+(\.\d+)?$/.test(number)) add(node, 'number', number)
      }
      addTitle(node, attribute(node, 'title'))
    }
    for (const node of dated) for (const child of drawnIn(node)) addTitle(child, attribute(node, 'title'))
    return dates
  }
  /** Null when there is nothing to say. */
  const detailOf = (node, editor) => {
    const { role, name } = node._ariaRef
    const isField = isA(node, 'input', 'textarea', 'select')
    const detail = {}
    if (isField || editor || ${JSON.stringify(VALUE_ROLES)}.includes(role)) {
      const placeholder = placeholderOf(node, editor)
      if (placeholder !== undefined) detail.placeholder = start(placeholder, ${SENT_TEXT})
      if ((isField && node.required) || attribute(node, 'aria-required').toLowerCase() === 'true') detail.required = true
    }
    if (isA(node, 'input', 'textarea') && attribute(node, 'maxlength') !== '' && node.maxLength >= 0) detail.maxLength = node.maxLength
    if (editor || isA(node, 'textarea')) detail.multiline = true
    const hint = name === '' && (editor || ${JSON.stringify(INTERACTIVE_ROLES)}.includes(role)) ? hintOf(node, editor) : undefined
    if (hint) detail.hint = hint
    return Object.keys(detail).length > 0 ? detail : null
  }
  const read = (refs) => {
    remember()
    const known = new Set(refs)
    const trees = allTrees()
    const fields = []
    const found = []
    const leftOut = new Set()
    const body = frameEditor()
    for (const tree of trees) {
      for (const node of all(tree, '*')) {
        const editor = editorIn(node)
        const field = fieldOf(node, editor)
        if (field) fields.push(field)
        // The body of the page itself stays the page that it is.
        const isEditor = editor !== null && (node === body || !isA(node, 'body', 'html'))
        const isKnown = known.has(node._ariaRef?.ref)
        if (!isKnown && !(isEditor && hasLiveRef(node))) continue
        const detail = detailOf(node, isEditor ? editor : null)
        if (!isKnown) leftOut.add(node)
        if (detail) found.push({ node, detail, value: isEditor ? editor.text : null })
      }
    }
    const places = leftOut.size > 0 ? placesOf(leftOut, known) : new Map()
    for (const node of leftOut) known.add(node._ariaRef.ref)
    const details = new Map()
    const put = ({ node, detail, value }) => {
      const { ref, role, name } = node._ariaRef
      const place = places.get(node)
      details.set(ref, { ref, ...detail, ...(value === null ? {} : { editor: { role, name, value, ...(place ? { place } : {}) } }) })
    }
    // Those with a place first and in the order of the page, because one can be in or after another one.
    const byNode = new Map(found.map((one) => [one.node, one]))
    for (const node of places.keys()) put(byNode.get(node))
    for (const one of found) if (!leftOut.has(one.node)) put(one)
    for (const [ref, dates] of datesIn(trees, known)) details.set(ref, { ref, ...details.get(ref), dates })
    return { fields, details: [...details.values()] }
  }

  /**
   * The browser itself gives the text of an element, but with the lists and editable elements in it and
   * without its open shadow roots and what their slots take. So the elements around these are read piece
   * by piece.
   */
  const drawn = () => {
    const leftOut = new Set()
    const opened = new Set()
    for (const tree of allTrees()) {
      for (const node of all(tree, '*')) {
        const isLeftOut = isA(node, 'input', 'textarea', 'select') || isEditableRoot(node)
        if (isLeftOut) leftOut.add(node)
        else if (!shadowOf(node) && !isA(node, 'slot')) continue
        for (let one = node; one && !opened.has(one); one = above(one)) opened.add(one)
      }
    }
    const texts = []
    const range = Document.prototype.createRange.call(document)
    const visitText = (node, parent, { visibility }) => {
      if (visibility !== 'visible' || (isA(parent, 'details') && !parent.open)) return
      range.selectNodeContents(node)
      if (range.getClientRects().length > 0) texts.push(node.data)
    }
    const visit = (node) => {
      const style = getComputedStyle(node)
      const isContents = style.display === 'contents'
      if (!isContents && !isVisible(node)) return
      const end = isContents || /^(inline|ruby)/.test(style.display) ? '' : ' '
      texts.push(end)
      // What is left out ends the text before it, so that nothing reads across it.
      if (leftOut.has(node)) texts.push(' ')
      else if (isHtml(node) && !opened.has(node)) texts.push(isA(node, 'br') ? ' ' : innerTextOf(node))
      else {
        for (const child of drawnIn(node)) {
          if (nodeTypeOf(child) === 3) visitText(child, node, style)
          else if (isElement(child)) visit(child)
        }
      }
      texts.push(end)
    }
    const body = bodyOf(document)
    // All of the page can be editable.
    if (body && !leftOut.has(above(body))) visit(body)
    return oneLine(texts.join(''))
  }

  // Typing

  /** The field that is typed into, what was in it and the mark of a text that the page took before. The text stays here, because it can be a secret. */
  let typed = null
  const outermostEditable = (node) => {
    let found = node
    // What the page puts beside its body is no part of the text.
    for (let one = node; isEditableHtml(one) && !isA(one, 'html'); one = above(one)) found = one
    return found
  }
  const typedIn = (field) => (isA(field, 'input', 'textarea') ? field.value : readEditor(field).text)

  // What is sent

  const sets = (button, name) => isSubmit(button) && button.hasAttribute(name)
  const targetOf = (form, button) => (sets(button, 'formaction') ? button.formAction : actionOf(form))
  const methodOf = (form, button) => (sets(button, 'formmethod') ? button.formMethod : formMethodOf(form)).toUpperCase()

  /** The default of the page for forms without a target. The browser takes only its own element, also when the page has one of the same name in an image. */
  const baseTarget = (page) => {
    const base = [...all(page, 'base[target]')].find((node) => isA(node, 'base'))
    return base ? attribute(base, 'target') : ''
  }
  /** The window that the form goes to. For the browser an empty target of the form or of the button is none. */
  const windowOf = (form, button, page = document) => {
    const target = (sets(button, 'formtarget') ? button.formTarget : formTargetOf(form)) || baseTarget(page) || '_self'
    // The browser opens a new tab for a name that has a line break or a tab and "<" in it.
    if (/[\t\n\r]/.test(target) && target.includes('<')) return '_blank'
    return /^_(self|blank|parent|top)$/i.test(target) ? target.toLowerCase() : target
  }
  /** Also a part of what is sent, but not of the question. */
  const wayOf = (form, button) => form && [sets(button, 'formenctype') ? button.formEnctype : formEnctypeOf(form), windowOf(form, button)]

  const oneLine = (text) => text.replace(/\s+/g, ' ').trim()
  const attribute = (node, name) => attributeOf(node, name) ?? ''
  /** Without what is in the fields inside of the label. */
  const textOf = (label) => {
    const texts = []
    const visit = (node) => {
      for (const child of childrenOf(node)) {
        if (nodeTypeOf(child) === 3) texts.push(child.data)
        else if (isHtml(child) && !matches(child, 'select, textarea, script, style, [contenteditable]')) visit(child)
      }
    }
    visit(label)
    return oneLine(texts.join(''))
  }
  const labelOf = (field) =>
    [...(own(field, 'labels') ?? [])].map(textOf).filter((text) => text !== '').join(', ') || oneLine(attribute(field, 'aria-label') || attribute(field, 'placeholder'))
  const visibleText = (button) => {
    if (isA(button, 'input')) return ''
    const slotted = [...all(button, 'slot')].flatMap((slot) => slot.assignedNodes())
    return oneLine([isHtml(button) ? innerTextOf(button) : '', ...slotted.map(contentOf)].join(' '))
  }
  const buttonLabel = (button) =>
    visibleText(button) ||
    oneLine(String(own(button, 'value') ?? '')) ||
    oneLine(attribute(button, 'aria-label') || attribute(button, 'alt') || attribute(button, 'title'))

  /** What a field sends or would send. */
  const dataOf = (field) => {
    const name = attribute(field, 'name')
    const disabled = matches(field, ':disabled')
    if (isA(field, 'input')) {
      const { type, value } = field
      if (type === 'checkbox' || type === 'radio') return { name, type, value, disabled, checked: field.checked }
      if (type !== 'file') return { name, type, value, disabled }
      const files = [...field.files].map(({ name, size, lastModified }) => ({ name, size, lastModified }))
      return { name, type, value: files.map((file) => file.name).join(', '), disabled, files }
    }
    if (isA(field, 'textarea')) return { name, type: 'textarea', value: field.value, disabled }
    if (isA(field, 'select')) {
      const chosen = [...field.selectedOptions].filter((option) => !option.matches(':disabled')).map((option) => option.value)
      return { name, type: field.type, value: chosen.join(', '), ...(field.multiple ? { values: chosen } : {}), disabled }
    }
    if (isTyped(field)) return { name, type: 'editable', value: innerTextOf(field), disabled }
    // An element that the page has made itself. Only the page knows its value.
    return { name, type: nameOf(field), value: null, disabled }
  }
  const isField = (node) => {
    if (isA(node, 'input')) return !['submit', 'button', 'reset', 'image'].includes(node.type)
    return isA(node, 'select', 'textarea') || nameOf(node).includes('-')
  }
  /** The fields of the form and the one that has the focus, which can be outside of any form. */
  const fieldsOf = ({ form, field }) => {
    const fields = form ? [...elementsIn(form)].filter(isField) : []
    return field && !fields.includes(field) ? [field, ...fields] : fields
  }
  const isShown = (node) => boxesOf(node).length > 0 && isVisible(node, { visibilityProperty: true })
  const describe = (field, data = dataOf(field)) => ({
    ...data,
    names: namesOf(field),
    id: attribute(field, 'id'),
    autocomplete: attribute(field, 'autocomplete'),
    wasPassword: wasPassword(field),
    isDotted: isDotted(field),
    label: labelOf(field),
    hidden: own(field, 'type') === 'hidden' || !isShown(field),
  })
  const describeButton = (button) => button && { label: buttonLabel(button), name: attribute(button, 'name'), value: String(own(button, 'value') ?? '') }
  const describeAll = (one, list = listOf(one)) => ({
    target: one.form && targetOf(one.form, one.button),
    method: one.form && methodOf(one.form, one.button),
    // The browser leaves a disabled button out.
    button: describeButton(one.button && matches(one.button, ':disabled') ? null : one.button),
    fields: list.map(describeListed),
    ...(one.post ? { post: true, pressed: describePressed(one.pressed) } : {}),
  })
  /** The browser leaves a disabled button out and does not send with one of another type. */
  const stateOf = (button) => button && [matches(button, ':disabled'), own(button, 'type')]
  const everything = (one, facts = describeAll(one)) => JSON.stringify([location.href, facts, wayOf(one.form, one.button), stateOf(one.button), one.post ? numberOf(one.pressed) : null])
  /** Only what reaches the site. A page may change the label of a button while it is pressed. */
  const sentBy = ({ form, submitter, field, post, pressed }) => {
    const name = submitter && attribute(submitter, 'name')
    return {
      way: JSON.stringify([
        form && targetOf(form, submitter),
        form && methodOf(form, submitter),
        wayOf(form, submitter),
        // After a press that sends no form by itself a script chooses the button. The question only showed the pressed one.
        name && !(post && submitter === pressed) && !submitter.matches(':disabled') ? [name, submitter.value] : null,
      ]),
      fields: fieldsOf({ form, field: form ? null : field }).map(dataOf),
    }
  }
  /** Editors in classic pages write their text into a field of the form while it is sent. That is no other text. */
  const isSame = (before, now, letters) =>
    before.way === now.way &&
    before.fields.length === now.fields.length &&
    before.fields.every((field, n) => JSON.stringify(field) === JSON.stringify(now.fields[n]) || isCopy(field, now.fields[n], letters))
${PAGE_PRESSES}
  // The guard

  /**
   * A submit is { form, button, submitter, field, sends }. The button is the one that is shown and the
   * submitter the one that the event of the browser will name. The field has the focus. One that was
   * held also has the state of its button at that moment. A press that is no submit has post: true and what
   * is pressed. Its form is only known once the question is built, which adds count and frames.
   */
  const same = (a, b) => {
    // The button of a form that a script sends is found as a press when the mouse comes to it.
    if (a.post) return Boolean(b.pressed) && (b.post ? a.pressed === b.pressed : isInside(b.pressed, a.pressed))
    return !b.post && a.form === b.form && a.button === b.button && a.submitter === b.submitter && a.field === b.field
  }
  /** The number of the last call that is over and of the one that the guard is there for. */
  let ended = 0
  let owner = 0
  /** The guard does nothing after this moment. The engine moves it on while the call goes on. */
  let until = 0
  let found = null
  let frame = null
  /** A new page begins at another number, so that a question about the one before means nothing here. */
  let questions = Math.floor(Math.random() * 2 ** 50)
  /** The question that counts: { id, at, one, shown, promise, resolve, went, changed }. */
  let current = null
  /** The submit that may pass once. */
  let allowed = null
  let expecting = null
  let held = []
  /** The form that the page can send while the guard is out: { one, went, promise, resolve }. */
  let parked = null
  const roots = new Set()
  const seen = new WeakSet()
  /** The submit events that are on their way, each with what takes its listeners off. A handler of one form can send another one. */
  const ways = new Map()
  /** Takes the listeners of all of them off. */
  const clearWay = () => {
    for (const clear of ways.values()) clear()
    ways.clear()
  }

  const stop = (event) => {
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const hold = (form, submitter) => {
    const one = { form, button: submitter, submitter, field: null, sends: true, state: JSON.stringify(stateOf(submitter)), at: Date.now() }
    const known = held.find((other) => same(one, other))
    // The page has sent it again, so what counts is the form as it is now.
    if (known) Object.assign(known, one)
    else held.push(one)
  }
  const questionOf = (id) => (current?.id === id ? current : null)
  /** Ends the question and what it allowed. */
  const closeQuestion = () => {
    allowed = null
    endElsewhere()
    clearWay()
    current?.resolve(current.went && !current.changed)
    current = null
  }
  /**
   * When the browser has hidden the page for the last time, on the clock of the page. The browser notes it
   * without an event, so a page that keeps the event pagehide from the guard can't keep this from it. The list of the
   * browser ends after some entries, an observer gets them all.
   */
  let hiddenAt = -Infinity
  /** When the user said yes, on the same clock. */
  let allowedAt = 0
  /**
   * How often the browser has put the data of a form together, and the event of the last time. It does that for a
   * submit of its own and when a script asks for it, which is also what form.submit() does.
   */
  let reads = 0
  let lastRead = null
  /** That number when the user said yes. */
  let readsThen = 0
  const onRead = (event) => {
    if (!event.isTrusted) return
    reads++
    lastRead = event
  }
  /**
   * The readings of forms in other windows since the user said yes: { count, counted, end }. A script can send a form in
   * another window before the submit event of the allowed one.
   */
  let elsewhere = null
  const endElsewhere = () => {
    elsewhere?.end()
    elsewhere = null
  }
  const watchElsewhere = () => {
    endElsewhere()
    // The highest window can be another one later, so the look is taken out of the set that it was added to.
    const { more } = globalThis[Symbol.for('${FIRST_KEY}')].highest()
    // A page can keep the event pagehide from the guard of a frame, which then leaves its look here when it goes.
    // Without an event a look does nothing else than take itself out in that case.
    for (const other of more) other()
    // Later the window can show another document, also one of another site that this look can't read.
    const page = document
    const watch = { count: 0, counted: new WeakSet(), end: () => more.delete(look) }
    const look = (event) => {
      // The document has no window any more, so nobody ends the question.
      if (!page.defaultView) return void more.delete(look)
      // A reading in this window is in the count above, which comes first.
      if (!event?.isTrusted || event === lastRead || watch.counted.has(event)) return
      watch.counted.add(event)
      watch.count++
    }
    more.add(look)
    elsewhere = watch
  }
  /** The looks of the submits under way at the reading of their forms. */
  const looks = new Set()
  /** The listener that comes before those of the page calls this. The count comes first, because the looks use it. */
  const onFirst = (event) => {
    onRead(event)
    for (const look of looks) look(event)
  }
  const noteHidden = (entries) => {
    for (const { name, startTime } of entries) if (name === 'hidden') hiddenAt = Math.max(hiddenAt, startTime)
  }
  const hidings = PerformanceObserver.supportedEntryTypes.includes('visibility-state') ? new PerformanceObserver((list) => noteHidden(list.getEntries())) : null
  hidings?.observe({ type: 'visibility-state', buffered: true })
  /** A yes is over once the page has been away, also when the guard did not get the event pagehide. */
  const endIfLeft = () => {
    // The observer is told later than a listener of the page runs.
    if (hidings) noteHidden(hidings.takeRecords())
    if (allowed && allowedAt <= hiddenAt) closeQuestion()
  }
  /** Runs right after what goes on now. A page that is about to leave still gets to it. */
  const soon = (work) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      port1.close()
      work()
    }
    port2.postMessage(null)
  }
  const reached = (form) => {
    if (expecting?.form === form) expecting.resolve(true)
  }
  /**
   * Takes a form out of its document until the task that follows. The browser does not send a form that is in no
   * document once it has read its data. What this returns puts the form back and says whether the page has moved it in
   * between. Then the form can have gone out.
   */
  const lift = (form) => {
    const parent = parentOf(form)
    // The page has it out of its document and can put it back before the browser looks.
    if (!parent) return () => true
    const next = nextOf(form)
    const root = rootOf(form)
    // The parser gives a form in a table fields that are not inside of it. They lose the form when it goes. A button
    // with an image is not in the list of the form.
    const fields = [...elementsIn(form), ...[...all(root, 'input[type=image]')].filter((button) => button.form === form)]
    const loose = fields.filter((field) => !contains(form, field) && !attributeOf(field, 'form'))
    const id = attribute(form, 'id')
    // Only the id gives them the form back, and it leads to the first element that has it. A form that is not that
    // one stays where it is.
    if (loose.length > 0 && id && [...all(root, '[id]')].find((one) => attribute(one, 'id') === id) !== form) return () => true
    const shelf = shelfIn(documentOf(form))
    putBefore(shelf, form, null)
    let wasMoved = false
    const watch = new Changes(() => {
      wasMoved = true
    })
    watchChanges(watch, shelf, { childList: true })
    return () => {
      wasMoved ||= changesOf(watch).length > 0 || parentOf(form) !== shelf
      endWatch(watch)
      if (!wasMoved) {
        try {
          putBefore(parent, form, next && parentOf(next) === parent ? next : null)
        } catch {
          // The page has put the old place of the form into the form. It can't go back there.
          wasMoved = true
        }
      }
      if (loose.length > 0) {
        if (!attribute(form, 'id')) setAttribute(form, 'id', 'form-' + Math.random().toString(36).slice(2))
        for (const field of loose) setAttribute(field, 'form', attribute(form, 'id'))
      }
      return wasMoved
    }
  }
  /**
   * The window that a form goes to and whether the guard can end its way there. It can't in a new tab, in another tab
   * and in a window of another site. A window with a name can be anywhere in the tab.
   */
  const goalOf = (form, submitter) => {
    const page = documentOf(form)
    const view = page.defaultView
    // A form of a document without a window is not sent from there, but the page can have it somewhere else in between.
    if (!view) return { view: null, isReached: false }
    const name = windowOf(form, submitter, page)
    if (name === '_blank') return { view: null, isReached: false }
    const goals = new Map([['_self', view], ['_parent', view.parent], ['_top', view.top]])
    const hasName = (one) => {
      try {
        return one.name === name || [...Array(one.length).keys()].some((n) => hasName(one[n]))
      } catch {
        return false
      }
    }
    const goal = goals.get(name) ?? view.top
    try {
      // A window of another site does not let the guard read this.
      return { view: goal, isReached: Boolean(goal.document) && (goals.has(name) || hasName(view.top)) }
    } catch {
      return { view: null, isReached: false }
    }
  }
  /**
   * Ends the way of a form to its answer before the browser begins it. The ways of the frames inside of that window
   * end with it, and so does what the window still loads. Returns false when the guard can't reach that window.
   */
  const endMove = ({ view, isReached }) => {
    try {
      view?.stop()
      // The browser library waits for the new page that the press had announced for the tab. This ends its wait.
      if (view && view === view.top) view.history.replaceState(view.history.state, '')
      return isReached
    } catch {
      return false
    }
  }

  const onSubmit = (event) => {
    // An event that a script has made can pass both the window and a shadow root.
    if (seen.has(event) || Date.now() > until) return
    seen.add(event)
    endIfLeft()
    const way = event.composedPath()
    const [form] = way
    if (!isForm(form)) {
      // The browser sends this event only to forms, so this is one that was not recognized.
      if (event.isTrusted) stop(event)
      return
    }
    const submitter = event.submitter ?? null
    const wasTrusted = event.isTrusted
    const closes = () => methodOf(form, submitter) === 'DIALOG'
    const isDialog = closes()
    const { sent, letters, post, pressed } = allowed ?? {}
    const question = current
    // A new question in the meantime has its own.
    const others = elsewhere
    /** Whether the second look below has run. */
    let looked = true
    const isAsAllowed = () => isSame(sent, sentBy({ form, submitter, post, pressed }), letters)
    if (!isDialog) {
      const isItsButton = post ? submitter === null || (isSubmit(submitter) && submitter.form === form) : allowed?.submitter === submitter
      if (!allowed || allowed.form !== form || !isItsButton || !isAsAllowed() || allowed.beside !== besideForm(allowed)) {
        stop(event)
        hold(form, submitter)
        return
      }
      const listed = countedFor(allowed)
      allowed = null
      question.went = true
      looked = false
      // The browser puts together what it sends right after the event. What the page does later is not in it. A
      // script of the page can ask for this event too, so only the first one after the event counts.
      let wasAsAllowed = null
      /** Where the answer was to go when the browser read the form. */
      let goalThen = null
      /** Puts the form back when the guard has taken it out of the page. */
      let back = null
      /** The browser's own reading for this submit, and whether it is in the count above. */
      let own = null
      let isCounted = false
      /** Whether a script has asked for the data of a form in another window meanwhile. The count above has only this one. */
      let wasReadElsewhere = false
      const { more } = globalThis[Symbol.for('${FIRST_KEY}')].highest()
      // As for the look since the yes.
      const page = document
      const onData = (now) => {
        // The window has gone with the task below, which would put the form back.
        if (!page.defaultView) return void more.delete(onData)
        // More than one of the three below can call this for the same reading.
        if (!now?.isTrusted || now === own) return
        const [read] = now.composedPath()
        if (own || event.eventPhase !== Event.NONE || event.defaultPrevented || read !== form) {
          // A form that is in no document does not go.
          if (now !== lastRead && isConnected(read)) wasReadElsewhere = true
          return
        }
        own = now
        isCounted = lastRead === now
        if (looked) return
        wasAsAllowed = isAsAllowed()
        if (wasAsAllowed) return
        // The browser is about to send a form that is not the one of the question. It does not go when it is out of the
        // page, wherever its answer was to go. Only the browser knows that for sure, because a listener of the page
        // can change the goal before and after this look.
        goalThen = goalOf(form, submitter)
        back = lift(form)
      }
      looks.add(onData)
      // For a form that a handler moves into another window.
      more.add(onData)
      // The event of a form in a shadow root does not get to the window.
      listen(form, 'formdata', onData)
      soon(() => {
        looks.delete(onData)
        more.delete(onData)
        ignore(form, 'formdata', onData)
        // Without that look: the page kept the event from the second look below, or wrote itself anew, and did not
        // stop the submit. A page that was written anew has lost the listener, so the form is looked at as it is now.
        const isChanged = wasAsAllowed === false || (wasAsAllowed === null && !looked && !event.defaultPrevented && !isAsAllowed())
        // The stop also ends what else the handlers have planned for that window, and it keeps the page for the answer.
        // A listener of the page can have set another goal since the reading, and only the browser knows which one
        // counts. So both ways end and both have to be in reach. This comes before the form is back, so that it does
        // not end what the form loads when it is in the page again.
        const goals = isChanged ? [goalThen, goalOf(form, submitter)].filter(Boolean) : []
        const isReached = goals.map(endMove).every(Boolean)
        const wasMoved = back?.() ?? false
        if (isChanged) {
          question.changed = true
          // A script has asked for the data of a form since the user said yes. It can have sent that form by itself.
          // The browser's own reading is among those in other windows when a handler has moved the form there.
          const wasRead = wasReadElsewhere || others.count > (others.counted.has(own) ? 1 : 0) || reads - readsThen > (isCounted ? 1 : 0)
          // A form that was out of the page all the time did not go, wherever its answer was to go.
          const isHeld = back !== null && !wasMoved && !wasRead
          // A form that the page has put back went to the goal that the browser had taken, which can be another one
          // than the two that were stopped.
          // A form that the guard did not take out at the reading went where the browser sent it. A listener of the
          // page can have set another goal for the moment of the reading only, so the goals above say nothing then.
          // That is also so when a listener of the page has moved the form in the middle of the taking out, which
          // ends the look above with an error.
          question.isOut = !isHeld && (!isReached || wasMoved || back === null)
        }
        if (!question.changed) endCount(listed)
        question.resolve(question.isOut ? 'out' : !question.changed)
      })
    }
    reached(form)
    // The browser sends what is in the form after the handlers of the page have run, so it is checked
    // again where the way of the event ends. That is its last station or the one with a handler that
    // lets the event go no further.
    const after = (now) => {
      // A script of the page can fire the browser's event once more when its way is over. That says nothing about the
      // form that the browser reads.
      if (now !== event || (wasTrusted && !event.isTrusted) || event.defaultPrevented) return
      const isEnd = event.cancelBubble || (event.currentTarget === way.at(-1) && event.eventPhase !== Event.CAPTURING_PHASE)
      if (!isEnd) {
        // To stay behind a handler that the page has just added.
        each(ignore)
        each(listen)
        return
      }
      // A page can send the same event once more, which says nothing about the form that went.
      each(ignore)
      ways.delete(event)
      looked = true
      if (isDialog ? closes() : isAsAllowed()) return
      stop(event)
      if (isDialog) hold(form, submitter)
      else question.changed = true
    }
    const each = (work) => way.forEach((node) => [true, false].forEach((capture) => work(node, 'submit', after, capture)))
    // What is left of an event whose way is over.
    for (const [past, clear] of ways) {
      if (past.eventPhase !== Event.NONE) continue
      clear()
      ways.delete(past)
    }
    each(listen)
    ways.set(event, () => each(ignore))
  }
  /** For a call that asks nobody. */
  const onSeen = (event) => reached(event.composedPath()[0])
  /**
   * The page goes, for good or into the store of the browser. The guard stays in, see takeOut. What it held and what
   * the user allowed end here, as they do at the end of a call that can still reach its page.
   */
  const onHide = (event) => {
    // A script of the page can make this event.
    if (!event.isTrusted) return
    // A frame goes in the middle of a submit only when a handler of that submit takes it away. The second look goes
    // with the frame, so the form does not go out.
    for (const going of ways.keys()) {
      if (going.eventPhase === Event.NONE) continue
      going.preventDefault()
      // The browser does not let a passive listener do that. The form can be in another window by now, and the guard
      // of that one ends its way.
      if (going.defaultPrevented) continue
      const [form] = going.composedPath()
      // The handler can also move the form after this, into a window around this frame.
      const views = new Set([documentOf(form).defaultView])
      for (let one = window; one !== one.parent; one = one.parent) views.add(one.parent)
      for (const view of views) {
        try {
          view?.[key]?.endSoon(form, going.submitter)
        } catch {
          // A window of another site. The form can't get there.
        }
      }
    }
    held = []
    closeQuestion()
  }
  /** Repeated all the time, because frames are written anew and shadow roots come and go. */
  const arm = (forms) => {
    // The first document of a frame is empty. The one that takes its place can keep the window with its listeners. In a
    // document to which no capture listener was added the browser runs no capture phase. A listener that is there
    // already does not count, so this adds a new one.
    const wake = () => {}
    listen(window, 'submit', wake)
    ignore(window, 'submit', wake)
    listen(window, 'submit', onSubmit)
    // For the time before that: the browser runs the bubble phase in every document.
    listen(window, 'submit', onSubmit, false)
    listen(window, 'pagehide', onHide)
    // It is not there in a document that is older than the script for new ones.
    ;${FIRST_LISTENER}
    const first = globalThis[Symbol.for('${FIRST_KEY}')]
    // A page that was written anew has lost it. Where it still is, this changes nothing.
    listen(window, 'formdata', first.listener)
    first.look = onFirst
    // The event of a form in a shadow root does not come out of it.
    const trees = new Set([document, ...roots, ...forms.map(rootOf).filter(hostOf)])
    let known = 0
    // Also goes on to those that are added on the way.
    for (const tree of trees) {
      if (tree !== document) {
        if (!isConnected(tree)) {
          ignore(tree, 'submit', onSubmit)
          ignore(tree, 'submit', onSubmit, false)
          ignore(tree, 'formdata', onRead)
          roots.delete(tree)
          continue
        }
        listen(tree, 'submit', onSubmit)
        listen(tree, 'submit', onSubmit, false)
        // This event does not come out of a shadow root either.
        listen(tree, 'formdata', onRead)
        roots.add(tree)
      }
      known += all(tree, 'form').length
      for (const element of all(tree, '*')) {
        const root = shadowOf(element)
        if (root) trees.add(root)
      }
    }
    // Behind the guard, so that it does not see what the guard stops.
    if (parked) watchParked()
    return known
  }
  const onParked = (event) => {
    if (event.composedPath()[0] !== parked.one.form) return
    parked.went = true
    parked.resolve(true)
    reached(parked.one.form)
  }
  const watchParked = () => {
    for (const target of [window, rootOf(parked.one.form)]) {
      ignore(target, 'submit', onParked)
      listen(target, 'submit', onParked)
    }
  }
  const unwatchParked = () => {
    if (!parked) return
    for (const target of [window, rootOf(parked.one.form)]) ignore(target, 'submit', onParked)
    parked.resolve(false)
    parked = null
  }
  /**
   * Not at the event pagehide: a page that goes can still send a form after it, into another frame or window, and one that
   * the browser keeps can send when it comes back. The engine takes the guard out of a page that comes back later.
   *
   * The watch over the form of a call stays when the guard comes back later.
   */
  const takeOut = (comesBack) => {
    ignore(window, 'submit', onSubmit)
    ignore(window, 'submit', onSubmit, false)
    ignore(window, 'pagehide', onHide)
    // The listener stays, because one that is added later would come after those of the page.
    const first = globalThis[Symbol.for('${FIRST_KEY}')]
    if (first) first.look = null
    for (const root of roots) {
      ignore(root, 'submit', onSubmit)
      ignore(root, 'submit', onSubmit, false)
      ignore(root, 'formdata', onRead)
    }
    roots.clear()
    held = []
    found = null
    closeQuestion()
    if (comesBack === true) return
    unexpect()
    unwatchParked()
  }
  const unexpect = () => {
    if (!expecting) return
    for (const target of [window, rootOf(expecting.form)]) ignore(target, 'submit', onSeen)
    expecting.resolve(false)
  }

  // Uploads

  let watching = null
  const fileIn = (node) => ({ connected: isHere(node), count: node.files?.length ?? 0, name: node.files?.[0]?.name ?? '' })
  /** Reads the input at once: a page can empty it or take it away as soon as it has the file. */
  const onFile = (event) => {
    const { node, resolve } = watching
    // The browser itself sends this one. A script can send another at any time.
    if (!event.isTrusted || event.composedPath()[0] !== node) return
    resolve(fileIn(node))
    unwatchFile()
  }
  const unwatchFile = () => {
    ignore(window, 'input', onFile)
    watching?.resolve(null)
  }

  /** In the page itself: a script can take a node out or put it into another frame. */
  const isHere = (node) => node === null || (isConnected(node) && documentOf(node) === document)
  const isThere = ({ form, button, field, pressed = null }) => [form, button, field, pressed].every(isHere)
  const isAsShown = ({ one, shown }) => isThere(one) && shown === everything(one)
  const isAsHeld = ({ state, submitter }) => state === undefined || state === JSON.stringify(stateOf(submitter))
  const answer = (one) => {
    endIfLeft()
    // A form with the method "dialog" closes its dialog and sends nothing.
    found = one?.form && one.sends && methodOf(one.form, one.submitter) === 'DIALOG' ? null : one
    return { kind: found ? 'submit' : 'other', allowed: Boolean(found && allowed && same(found, allowed)), sends: Boolean(found?.sends) }
  }
  const pressing = (control) => ({ form: control.form, button: control, submitter: control, field: null, sends: true })

  const focusedNode = () => {
    let node = activeOf(document)
    for (let inside = node && shadowOf(node)?.activeElement; inside; inside = shadowOf(node)?.activeElement) node = inside
    return node
  }
  /** Where the page inside of a frame begins. */
  const originOf = (node) => {
    const { left, top } = boxOf(node)
    const { paddingLeft, paddingTop } = getComputedStyle(node)
    return { left: left + node.clientLeft + parseFloat(paddingLeft), top: top + node.clientTop + parseFloat(paddingTop) }
  }

  /** Of the texts of the page only as much as is needed. */
  const cutField = ({ name, names, value, values, label, files, ...field }) => ({
    ...field,
    name: start(name, ${SENT_TEXT}),
    names: start(names, ${SENT_TEXT}),
    label: start(label, ${SENT_TEXT}),
    value: value === null ? null : start(value, ${SENT_TEXT}),
    length: value === null ? 0 : value.length,
    ...(values ? { values: values.slice(0, ${SENT_VALUES}).map((one) => start(one, ${SENT_TEXT})) } : {}),
    ...(files ? { files: files.map(({ name, size }) => ({ name, size })) } : {}),
  })
  /** The places in a list of those that are shown. A field that counts is never left out for another one. */
  const shownOf = (list) => {
    const [first, others] = [true, false].map((counts) => [...list.keys()].filter((n) => Boolean(list[n].entry) === counts))
    return [...first, ...others].slice(0, ${SHOWN_FIELDS}).sort((a, b) => a - b)
  }

  const documentId = Math.random()

  globalThis[key] = {
    address: () => location.href,
    documentId: () => documentId,
    fields() {
      remember()
      return allTrees().flatMap((tree) => [...all(tree, '*')].map((node) => fieldOf(node)).filter(Boolean))
    },
    secrets() {
      remember()
      const secrets = new Set()
      for (const tree of allTrees()) {
        for (const node of all(tree, '*')) {
          if (secrets.size > ${MAX_SECRETS}) return [...secrets]
          const field = fieldOf(node)
          // The name of a hidden field counts only in its own form.
          if (!field || (field.type === 'hidden' && !field.wasPassword) || !isSecretInForm(field)) continue
          const parts = field.type === '' ? (field.parts ?? []) : []
          for (const text of [field.value, ...parts]) if (text.trim() !== '' && secrets.size <= ${MAX_SECRETS}) secrets.add(start(text, ${SENT_TEXT}))
        }
      }
      return [...secrets]
    },
    read,
    drawn,
    remember,
    takesFile: (node) => isHere(node) && isA(node, 'input') && node.type === 'file' && !node.matches(':disabled') && !node.webkitdirectory,
    watchFile(node) {
      unwatchFile()
      watching = { node, ...Promise.withResolvers() }
      listen(window, 'input', onFile)
      return true
    },
    watchedFile: () => watching?.promise ?? null,
    unwatchFile,
    fileIn,
    hasFocus(node) {
      const root = rootOf(node)
      const active = root === document ? activeOf(document) : root.activeElement
      // The body is the active element also when the focus is outside of its frame.
      if (node === frameEditor() && !Document.prototype.hasFocus.call(document)) return false
      if (!active || active === node) return active === node
      return isHtml(node) && isEditable(node) && isHtml(active) && isEditable(active) && contains(active, node)
    },
    beforeTyping(node, clear, press) {
      const field = isA(node, 'input', 'textarea') ? node : outermostEditable(node)
      settleMark(field, press)
      const mark = marks.get(field)
      const taken = mark?.taken ?? null
      // What the page may take at a key, see settleKey.
      const isFree = mark ? mark.mayBeEmpty : !isForLongTexts(field)
      typed = { field, before: clear ? '' : typedIn(field), taken, press, held: isFree ? '' : heldIn(field), seen: '', at: 0 }
      markField(field, { taken: taken ?? newTaken() })
    },
    lookAtSelected() {
      if (typed && isShorter(heldIn(typed.field), typed.held)) typed.taken ??= newTaken()
    },
    lookAtTyped(text) {
      if (!typed) return false
      const { seen, at } = typed
      const texts = [typed.field, focusedField()].filter((one) => one !== null && isHere(one)).map(heldIn)
      const letters = lettersOf(seen)
      // The engine types at the end.
      const placeIn = (held) => lettersLike(held, text).lastIndexOf(lettersOf(text))
      const hasKept = (held) => {
        // With the whole text in it nothing is missing. That does not tell whether a first line without letters is there.
        if (wordsOf(seen) !== '' && placeIn(held) >= at) return true
        const now = lettersLike(held, seen)
        // A later line can begin with the same letters. Then the field has nothing but what was typed since.
        return now.startsWith(letters, at) && !lettersLike(text, seen).slice(letters.length).endsWith(now.slice(at))
      }
      if (letters !== '' && !texts.some(hasKept)) return true
      const holder = texts.find((held) => placeIn(held) >= 0)
      if (holder !== undefined) Object.assign(typed, { seen: text, at: placeIn(holder) })
      return false
    },
    afterTyping(text, isTaken = false) {
      if (!typed) return null
      const { field, before, taken, press } = typed
      typed = null
      const now = typedIn(field)
      const focus = focusedField()
      if (focus && focus !== field) {
        settleMark(focus, press)
        markField(focus)
      }
      const whole = before + text
      // One that takes only so many characters has not lost the others.
      const isFull = isA(field, 'input', 'textarea') && field.value.length === field.maxLength && whole.startsWith(field.value)
      const isLess = isShorter(heldIn(field), whole) && !isFull
      markField(field, { taken: taken ?? (isTaken || isLess ? newTaken() : null), mayBeEmpty: lettersOf(whole) === '' })
      // The page has put the one with the focus in its place, which has the text now.
      if (!isHere(field) && !taken && focus && focus !== field && !isEmptyField(focus) && holdsOnly(focus, whole)) marks.delete(field)
      if (isA(field, 'input', 'textarea')) return now === before + text ? null : 'text'
      const wanted = before + plainText(text)
      if (now === wanted) return null
      return oneLine(now) === oneLine(wanted) ? 'spacing' : 'text'
    },
    at(x, y) {
      let node = Document.prototype.elementFromPoint.call(document, x, y)
      for (let root = node && shadowOf(node); root; root = shadowOf(node)) {
        const inside = root.elementFromPoint(x, y)
        if (!inside || inside === node) break
        node = inside
      }
      if (node && isFrame(node)) {
        frame = node
        const { left, top } = originOf(node)
        return { kind: 'frame', allowed: false, sends: false, point: { x: x - left, y: y - top } }
      }
      const control = controlOf(node)
      if (control?.type === 'file' && !control.matches(':disabled')) return { kind: 'file', allowed: false, sends: false }
      if (isSubmit(control) && !control.matches(':disabled')) {
        const submit = answer(pressing(control))
        if (found) return submit
      }
      return node ? pressOn(node) : answer(null)
    },
    focused(name) {
      const node = focusedNode()
      if (!node) return answer(null)
      if (isFrame(node)) {
        frame = node
        return { kind: 'frame', allowed: false, sends: false }
      }
      if (name !== 'Enter' && name !== 'Space') return answer(null)
      if (isSubmit(node)) {
        const submit = answer(node.matches(':disabled') ? null : pressing(node))
        return found ? submit : pressOn(node)
      }
      if (name !== 'Enter') return pressOn(node)
      if (isTyped(node)) return answer({ form: formOf(node), button: null, submitter: null, field: node, sends: false })
      const isInput = isA(node, 'input') && !['button', 'reset', 'submit', 'image', 'file'].includes(node.type)
      if (!isInput && !isA(node, 'select')) return pressOn(node)
      const { form } = node
      const first = form && firstSubmit(form)
      const button = first && !first.matches(':disabled') ? first : null
      const submit = answer({ form, button, submitter: button, field: node, sends: isInput && form !== null && button === first })
      // The form only closes its dialog. What the page does with the text then is not known.
      return found ? submit : pressOn(node, true)
    },
    beforeKey(press) {
      keyed = null
      const node = focusedNode()
      if (node && isFrame(node)) {
        frame = node
        return 'frame'
      }
      const field = focusedField()
      if (!field) return 'none'
      settleMark(field, press)
      keyed = { field, before: heldIn(field), wasEmpty: isEmptyField(field), parts: partsOf(field) }
      return 'field'
    },
    afterKey: settleKey,
    counted(count, isPressed) {
      remember()
      const entries = countedFields(count, isPressed && found ? pressedIn(found) : null)
      const facts = entries.map(describeCounted)
      return { fields: facts.slice(0, ${SHOWN_FIELDS}).map(cutField), more: Math.max(0, facts.length - ${SHOWN_FIELDS}), hash: hashOf(JSON.stringify(facts)), letters: lettersIn(entries) }
    },
    isExempt(count, frames, hasMore) {
      if (!found?.post) return false
      const { part, bar, pressed } = found
      const counted = countedFields(count, pressed)
      const places = placesOfFields({ frames }, counted)
      // Nobody knows where a field was that is gone.
      if (hasMore || places.length === 0 || counted.some(({ isGone }) => isGone)) return false
      if (part && !places.some((place) => isInside(part, place))) return true
      return bar !== null && places.every((place) => isBefore(bar, place))
    },
    inner: () => frame,
    wheelField() {
      const node = focusedNode()
      if (node && isFrame(node)) {
        frame = node
        return { isFrame: true, ...originOf(node), right: 0, bottom: 0 }
      }
      const isTurned = isA(node, 'select') || (isA(node, 'input') && ${JSON.stringify(WHEEL_TYPES)}.includes(node.type))
      if (!isTurned) return null
      const { left, top, right, bottom } = boxOf(node)
      return { isFrame: false, left, top, right, bottom }
    },
    oneForm(nodes) {
      const [form, ...others] = nodes.map(formOf)
      return form !== null && others.every((other) => other === form)
    },
    defaultButton(node) {
      const button = firstSubmit(formOf(node))
      return button && isShown(button) ? button : null
    },
    button(node, pressed) {
      const form = formOf(node)
      const control = controlOf(pressed)
      const foreign = formOf(control ?? pressed) !== form
      if (isSubmit(control)) return { ...answer(pressing(control)), foreign }
      return { ...answer({ form, button: control ?? pressed, submitter: null, field: null, sends: false, pressed }), foreign }
    },
    expect(node, isGuarded) {
      expecting = { form: formOf(node), ...Promise.withResolvers() }
      // The guard itself tells what it lets through.
      if (!isGuarded) for (const target of [window, rootOf(expecting.form)]) listen(target, 'submit', onSeen)
    },
    expected: () => expecting.promise,
    unexpect,
    question(count = null, frames = []) {
      closeQuestion()
      if (!found || !isThere(found)) return null
      remember()
      const one = { ...found, count, frames }
      const counted = countedFor(one)
      if (one.post) one.form = formBehind(one.pressed, counted)
      // The form can be in a closed shadow root.
      fieldsOf(one).forEach(wasPassword)
      const list = listOf(one)
      const facts = describeAll(one, list)
      const shown = everything(one, facts)
      current = { id: ++questions, at: Date.now(), one, shown, ...Promise.withResolvers(), went: false, changed: false }
      const secrets = new Set()
      for (const [n, field] of facts.fields.entries()) {
        if (secrets.size > ${MAX_SECRETS}) break
        if (field.value === null || !isSecretInForm({ ...field, name: field.names })) continue
        const parts = field.type === 'editable' ? textsIn(list[n].node) : (field.values ?? [])
        for (const text of [field.value, ...parts]) if (text.trim() !== '' && secrets.size <= ${MAX_SECRETS}) secrets.add(start(text, ${SENT_TEXT}))
      }
      const { fields, pressed, ...rest } = facts
      const places = shownOf(list)
      const near = one.post ? nearOf(one, counted) : ''
      return {
        id: current.id,
        hash: hashOf(shown),
        facts: {
          ...rest,
          ...(pressed ? { pressed: { role: start(pressed.role, ${SENT_TEXT}), label: start(pressed.label, ${SENT_TEXT}) } } : {}),
          ...(near ? { near: start(near, ${SENT_TEXT}) } : {}),
          fields: places.map((n) => cutField(fields[n])),
          more: fields.length - places.length,
          secrets: [...secrets],
        },
      }
    },
    allow(id, letters = []) {
      const question = questionOf(id)
      if (!question || !isAsShown(question) || !isAsHeld(question.one)) return false
      const { one } = question
      allowed = { ...one, sent: sentBy(one), letters: new Set([...letters, ...lettersIn(countedFor(one))]), beside: besideForm(one) }
      allowedAt = performance.now()
      readsThen = reads
      watchElsewhere()
      return true
    },
    confirm(id, press) {
      const question = questionOf(id)
      if (!question || !isAsShown(question)) return false
      noteListed(countedFor(question.one), press)
      return true
    },
    confirmCounted(count, hash, press) {
      const entries = countedFields(count, null)
      if (hash === null || hash !== hashOf(JSON.stringify(entries.map(describeCounted)))) return entries.length === 0 && hash === null
      noteListed(entries, press)
      return true
    },
    asks(id) {
      const question = questionOf(id)
      return question !== null && isHere(question.one.form)
    },
    passed: (id) => questionOf(id)?.promise ?? false,
    /** For the guard of a frame that goes while a submit of its form is under way. */
    endSoon(form, submitter) {
      let back = null
      const onData = (now) => {
        // Nobody can look at the form any more, so it does not go where the stop below can't reach, changed or not.
        // The guard of another window can have taken it out already.
        if (now.isTrusted && now.composedPath()[0] === form && isConnected(form) && !goalOf(form, submitter).isReached) back ??= lift(form)
      }
      for (const node of [window, form]) listen(node, 'formdata', onData)
      soon(() => {
        for (const node of [window, form]) ignore(node, 'formdata', onData)
        endMove(goalOf(form, submitter))
        back?.()
      })
    },
    hasPassed(id) {
      const { went, changed } = questionOf(id) ?? {}
      return Boolean(went && !changed)
    },
    arm(call, time, forms = [], since = 0) {
      if (call <= ended || call < owner) return 0
      // A page that the browser kept can come back with what an earlier call has left in it.
      held = held.filter((one) => one.at >= since)
      if (current && current.at < since) closeQuestion()
      endIfLeft()
      owner = call
      until = time
      return arm(forms)
    },
    async settle(id) {
      const question = questionOf(id)
      if (!question) return false
      // The look in the task after the event can still find another form.
      if (question.went) await question.promise
      if (questionOf(id)) closeQuestion()
      return question.isOut ? 'out' : question.changed
    },
    park(id) {
      const question = questionOf(id)
      if (!question) return
      const { one, went, changed } = question
      closeQuestion()
      unwatchParked()
      if (!one.form || (went && !changed)) return
      parked = { one, went: false, ...Promise.withResolvers() }
      watchParked()
    },
    parkedPassed: () => parked?.promise ?? false,
    unpark(holds) {
      if (!parked) return 'gone'
      const { one, went } = parked
      unwatchParked()
      if (went) return 'sent'
      if (!holds || !isHere(one.form)) return 'gone'
      if (!held.some((other) => same(one, other))) held.unshift({ ...one, at: Date.now() })
      return 'held'
    },
    holds: () => held.length > 0,
    letGo() {
      const { id } = (this.next() === 'held' && this.question()) || {}
      if (id !== undefined && this.allow(id)) this.release(id)
    },
    age: () => performance.now(),
    next() {
      const one = held.shift()
      if (!one) return 'none'
      if (!isHere(one.form)) return 'lost'
      found = one
      return 'held'
    },
    async release(id) {
      const question = questionOf(id)
      if (!question) return 'stale'
      try {
        // The page can have sent it by itself since the answer.
        if (!question.went) {
          if (!allowed || !isAsHeld(question.one)) return 'stale'
          HTMLFormElement.prototype.requestSubmit.call(question.one.form, question.one.submitter)
        }
        // The look in the task after the event can still find another form.
        if (question.went) await question.promise
        return question.isOut ? 'out' : question.changed ? 'stale' : question.went ? 'sent' : 'refused'
      } catch {
        // The button does not send this form any more.
        return 'stale'
      } finally {
        this.settle(id)
      }
    },
    disarm(call, keepsHeld = false) {
      if (keepsHeld && owner <= call && held.length > 0) return false
      ended = Math.max(ended, call)
      if (owner <= call) takeOut(keepsHeld)
      return true
    },
    disarmService(call, address) {
      // The frame can have another document by now. Only here nothing can come between this look and the sending.
      if (owner > call || location.href.split('#', 1)[0] !== address.split('#', 1)[0]) return false
      const left = held
      // Before the sending, so that nothing that goes out now is held again.
      this.disarm(call)
      for (const { form, submitter } of left) {
        // The browser does not send one that is not in the page any more. It is not put back: the handlers and
        // observers of the page would see a form that the service took away.
        try {
          try {
            HTMLFormElement.prototype.requestSubmit.call(form, submitter)
          } catch {
            // The button does not send this form any more.
            HTMLFormElement.prototype.requestSubmit.call(form)
          }
        } catch {
          // The next one goes out all the same.
        }
      }
      return true
    },
  }
})()`
