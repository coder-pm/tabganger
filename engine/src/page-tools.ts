import type { Field } from './secrets.ts'
import { VALUE_ROLES } from './secrets.ts'

/** One field as the page has it. Texts are cut a little after what is shown of them. */
export interface FieldFacts {
  name: string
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
}

/** What a file input held when the browser told the page about a new file in it. */
export interface WatchedFile {
  connected: boolean
  count: number
  name: string
}

/** What a click or a key is about to hit. */
export interface Found {
  /** `frame`: the search goes on in the frame that `inner` returns. */
  kind: 'submit' | 'file' | 'frame' | 'other'
  /** The user has allowed this submit and it has not been used. */
  allowed: boolean
  /** The browser itself sends the form. For the others a script of the page decides. */
  sends: boolean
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

/** The functions that `PAGE_TOOLS` puts into a frame. */
export interface PageTools {
  address(): string
  /** Every element that can show a value, also in open shadow roots. Remembers the password fields. */
  fields(): Field[]
  /** Remembers the password fields that are there now. */
  remember(): void
  /** Whether an upload can go into this element, which must still be in this document. */
  takesFile(node: unknown): boolean
  /** Watches for the next file that the browser puts into this input. Returns true. */
  watchFile(node: unknown): boolean
  /** Resolves when the page is told about that file and to null when `unwatchFile` was called before. */
  watchedFile(): Promise<WatchedFile | null>
  unwatchFile(): void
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
  /** What the submit that was found last would send. Remembers it for `allow`. */
  question(): SubmitFacts | null
  /** Lets the submit through once. Returns false when anything differs from what the question showed. */
  allow(): boolean
  /** Resolves to true when the page got what was allowed last and to false when that is over before. */
  passed(): Promise<boolean>
  /**
   * Puts the guard in for the call with this number, unless that call is over. Also guards the shadow
   * roots of the forms. Returns how many forms it knows of.
   */
  arm(call: number, forms?: unknown[]): number
  /** Ends what the user has allowed. Returns whether it was stopped, because the page had changed it. */
  settle(): boolean
  /** Takes the next submit that was held, if there is one. */
  next(): boolean
  /**
   * Sends the form that was held. `refused`: the browser did not send it, for example because of an
   * empty field. `stale`: it is not what the user has allowed any more.
   */
  release(): 'sent' | 'refused' | 'stale'
  /** Takes the guard of this call and of those before it out. */
  disarm(call: number): void
}

/** The page can't see or change this. It is a symbol because a page can give any other name to an element. */
export const TOOLS_KEY = 'tabganger'

/**
 * Texts go out longer than they are shown. The values of secret fields are taken out of them before the
 * final cut, so that no half of one is left at the end.
 */
const SENT_TEXT = 20_000
const SENT_VALUES = 10_000
const SHOWN_FIELDS = 500
/** How long the guard still holds after the page began to leave and nobody could reach it any more. */
const LEAVING_MS = 10_000
/** The inputs whose value the wheel changes when they have the focus. */
const WHEEL_TYPES = ['number', 'range', 'date', 'datetime-local', 'month', 'time', 'week']

/**
 * Finds out what an action is about to send and holds what nobody has allowed. An expression that puts
 * the functions into the world apart from the scripts of the page. Nothing in the page changes.
 *
 * A form gives its own fields as properties: with a field called "action", `form.action` is that field.
 * Element ids do the same to `document` and to some functions of the window. Everything about those is
 * therefore read through the prototypes.
 */
export const PAGE_TOOLS = String.raw`(() => {
  const key = Symbol.for('${TOOLS_KEY}')
  if (globalThis[key]) return

  const reader = (type, name) => {
    const { get } = Object.getOwnPropertyDescriptor(type.prototype, name)
    return (node) => get.call(node)
  }
  const elementsIn = reader(HTMLFormElement, 'elements')
  const actionOf = reader(HTMLFormElement, 'action')
  const formMethodOf = reader(HTMLFormElement, 'method')
  const novalidateOf = reader(HTMLFormElement, 'noValidate')
  const nodeTypeOf = reader(Node, 'nodeType')
  const nameOf = reader(Element, 'localName')
  const namespaceOf = reader(Element, 'namespaceURI')
  const documentOf = reader(Node, 'ownerDocument')
  const parentOf = reader(Node, 'parentNode')
  const isConnected = reader(Node, 'isConnected')
  const slotOf = reader(Element, 'assignedSlot')
  const shadowOf = reader(Element, 'shadowRoot')
  const activeOf = reader(Document, 'activeElement')
  const isEditable = reader(HTMLElement, 'isContentEditable')
  const all = (tree, selector) => (tree === document ? Document : DocumentFragment).prototype.querySelectorAll.call(tree, selector)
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
  const isTyped = (node) => isA(node, 'textarea') || (isHtml(node) && (isEditable(node) || Boolean(node.editContext)))
  const isForm = (node) => isA(node, 'form')
  const formOf = (node) => {
    if (isForm(node)) return node
    if (isForm(node.form)) return node.form
    for (let one = above(node); one; one = above(one)) if (isForm(one)) return one
    return null
  }
  /** The first in the order of the page, also when it is disabled. Enter then does nothing. */
  const firstSubmit = (form) => [...rootOf(form).querySelectorAll('button, input')].find((one) => isSubmit(one) && one.form === form) ?? null

  // Secret fields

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
  const isEditableRoot = (node) => isHtml(node) && isEditable(node) && !(isHtml(parentOf(node)) && isEditable(parentOf(node)))
  const textsIn = (node) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    const texts = []
    while (walker.nextNode()) texts.push(walker.currentNode.data)
    return texts
  }
  /** Null for an element that shows no value. */
  const fieldOf = (node) => {
    // The browser library keeps the ref of an element on the element, in this world. If that ever
    // changes, no field has a ref and no value is shown.
    const { ref = null, role } = node._ariaRef ?? {}
    const about = () => ({
      ref,
      autocomplete: attribute(node, 'autocomplete'),
      name: attribute(node, 'name'),
      id: attribute(node, 'id'),
      rendered: node.getClientRects().length > 0,
      wasPassword: wasPassword(node),
      isDotted: isDotted(node),
    })
    if (isA(node, 'input', 'textarea')) return { ...about(), type: node.type, value: node.value }
    if (isA(node, 'select')) {
      const value = [...node.selectedOptions].map((option) => option.label).join(' ')
      return { ...about(), type: node.type, value, parts: [...node.options].map((option) => option.label) }
    }
    if (!isEditableRoot(node) && !${JSON.stringify(VALUE_ROLES)}.includes(role)) return null
    const names = attribute(node, 'name') + ' ' + attribute(node, 'aria-label')
    return { ...about(), type: '', name: names, value: node.innerText ?? '', parts: textsIn(node) }
  }

  // What is sent

  const sets = (button, name) => isSubmit(button) && button.hasAttribute(name)
  const targetOf = (form, button) => (sets(button, 'formaction') ? button.formAction : actionOf(form))
  const methodOf = (form, button) => (sets(button, 'formmethod') ? button.formMethod : formMethodOf(form)).toUpperCase()

  const oneLine = (text) => text.replace(/\s+/g, ' ').trim()
  const attribute = (node, name) => node.getAttribute(name) ?? ''
  /** Without what is in the fields inside of the label. */
  const textOf = (label) => {
    const texts = []
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (nodeTypeOf(child) === 3) texts.push(child.data)
        else if (isHtml(child) && !child.matches('select, textarea, script, style, [contenteditable]')) visit(child)
      }
    }
    visit(label)
    return oneLine(texts.join(''))
  }
  const labelOf = (field) =>
    [...(field.labels ?? [])].map(textOf).filter((text) => text !== '').join(', ') || oneLine(attribute(field, 'aria-label') || attribute(field, 'placeholder'))
  const visibleText = (button) => {
    if (isA(button, 'input')) return ''
    const slotted = [...button.querySelectorAll('slot')].flatMap((slot) => slot.assignedNodes())
    return oneLine([button.innerText ?? '', ...slotted.map((node) => node.textContent)].join(' '))
  }
  const buttonLabel = (button) =>
    visibleText(button) ||
    oneLine(String(button.value ?? '')) ||
    oneLine(attribute(button, 'aria-label') || attribute(button, 'alt') || attribute(button, 'title'))

  /** What a field sends or would send. */
  const dataOf = (field) => {
    const name = attribute(field, 'name')
    const disabled = field.matches(':disabled')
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
    if (isTyped(field)) return { name, type: 'editable', value: field.innerText, disabled }
    // An element that the page has made itself. Only the page knows its value.
    return { name, type: field.localName, value: null, disabled }
  }
  const isField = (node) => {
    if (isA(node, 'input')) return !['submit', 'button', 'reset', 'image'].includes(node.type)
    return isA(node, 'select', 'textarea') || node.localName.includes('-')
  }
  /** The fields of the form and the one that has the focus, which can be outside of any form. */
  const fieldsOf = ({ form, field }) => {
    const fields = form ? [...elementsIn(form)].filter(isField) : []
    return field && !fields.includes(field) ? [field, ...fields] : fields
  }
  const describe = (field) => ({
    ...dataOf(field),
    id: field.id,
    autocomplete: attribute(field, 'autocomplete'),
    wasPassword: wasPassword(field),
    isDotted: isDotted(field),
    label: labelOf(field),
    hidden: field.type === 'hidden' || field.getClientRects().length === 0 || !field.checkVisibility({ visibilityProperty: true }),
  })
  const describeButton = (button) => button && { label: buttonLabel(button), name: attribute(button, 'name'), value: String(button.value ?? '') }
  const describeAll = (one) => ({
    target: one.form && targetOf(one.form, one.button),
    method: one.form && methodOf(one.form, one.button),
    button: describeButton(one.button),
    fields: fieldsOf(one).map(describe),
  })
  /** The browser leaves a disabled button out and does not send with one of another type. */
  const stateOf = (button) => button && [button.matches(':disabled'), button.type]
  const everything = (one) => JSON.stringify([location.href, describeAll(one), stateOf(one.button)])
  /** Only what reaches the site. A page may change the label of a button while it is pressed. */
  const sentBy = ({ form, submitter, field }) => {
    const name = submitter && attribute(submitter, 'name')
    return JSON.stringify([
      form && targetOf(form, submitter),
      form && methodOf(form, submitter),
      name && !submitter.matches(':disabled') ? [name, submitter.value] : null,
      fieldsOf({ form, field: form ? null : field }).map(dataOf),
    ])
  }

  // The guard

  /**
   * A submit is { form, button, submitter, field, sends }. The button is the one that is shown and the
   * submitter the one that the event of the browser will name. The field has the focus. One that was
   * held also has the state of its button at that moment.
   */
  const same = (a, b) => a.form === b.form && a.button === b.button && a.submitter === b.submitter && a.field === b.field
  /** The number of the last call that is over. */
  let ended = 0
  let lapses = Infinity
  let found = null
  let frame = null
  let shown = null
  let allowed = null
  let pass = null
  let changed = false
  let expecting = null
  let held = []
  const roots = new Set()
  const seen = new WeakSet()
  /** Takes the listeners on the way of the last submit away. */
  let clearWay = () => {}

  const stop = (event) => {
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const hold = (form, submitter) => {
    const one = { form, button: submitter, submitter, field: null, sends: true, state: JSON.stringify(stateOf(submitter)) }
    if (!held.some((other) => same(one, other))) held.push(one)
  }
  const reached = (form) => {
    if (expecting?.form === form) expecting.resolve(true)
  }

  const onSubmit = (event) => {
    // An event that a script has made can pass both the window and a shadow root.
    if (seen.has(event) || Date.now() > lapses) return
    seen.add(event)
    const way = event.composedPath()
    const [form] = way
    if (!isForm(form)) {
      // The browser sends this event only to forms, so this is one that was not recognized.
      if (event.isTrusted) stop(event)
      return
    }
    const submitter = event.submitter ?? null
    const closes = () => methodOf(form, submitter) === 'DIALOG'
    const isDialog = closes()
    const { sent } = allowed ?? {}
    if (!isDialog) {
      if (!allowed || allowed.form !== form || allowed.submitter !== submitter || sent !== sentBy({ form, submitter })) {
        stop(event)
        hold(form, submitter)
        return
      }
      allowed = null
      pass.resolve(true)
    }
    reached(form)
    // The browser sends what is in the form after the handlers of the page have run, so it is checked
    // again where the way of the event ends. That is its last station or the one with a handler that
    // lets the event go no further.
    const after = (now) => {
      if (now !== event || event.defaultPrevented) return
      const isEnd = event.cancelBubble || (event.currentTarget === way.at(-1) && event.eventPhase !== Event.CAPTURING_PHASE)
      if (!isEnd) {
        // To stay behind a handler that the page has just added.
        clearWay()
        each(listen)
        return
      }
      if (isDialog ? closes() : sent === sentBy({ form, submitter })) return
      stop(event)
      if (isDialog) hold(form, submitter)
      else changed = true
    }
    const each = (work) => way.forEach((node) => [true, false].forEach((capture) => work(node, 'submit', after, capture)))
    clearWay()
    each(listen)
    clearWay = () => each(ignore)
  }
  /** For a call that asks nobody. */
  const onSeen = (event) => reached(event.composedPath()[0])
  const onLeave = () => {
    if (lapses === Infinity) lapses = Date.now() + ${LEAVING_MS}
  }
  /** Repeated all the time, because frames are written anew and shadow roots come and go. */
  const arm = (forms) => {
    lapses = Infinity
    listen(window, 'submit', onSubmit)
    // A page that the browser keeps for the way back would come back with the guard in it.
    listen(window, 'pagehide', takeOut)
    listen(window, 'beforeunload', onLeave)
    // The event of a form in a shadow root does not come out of it.
    const trees = new Set([document, ...roots, ...forms.map(rootOf).filter(hostOf)])
    let known = 0
    // Also goes on to those that are added on the way.
    for (const tree of trees) {
      if (tree !== document) {
        if (!isConnected(tree)) {
          ignore(tree, 'submit', onSubmit)
          roots.delete(tree)
          continue
        }
        listen(tree, 'submit', onSubmit)
        roots.add(tree)
      }
      known += all(tree, 'form').length
      for (const element of all(tree, '*')) {
        const root = shadowOf(element)
        if (root) trees.add(root)
      }
    }
    return known
  }
  const takeOut = () => {
    ignore(window, 'submit', onSubmit)
    ignore(window, 'pagehide', takeOut)
    ignore(window, 'beforeunload', onLeave)
    for (const root of roots) ignore(root, 'submit', onSubmit)
    roots.clear()
    clearWay()
    held = []
    found = shown = allowed = null
    changed = false
    pass?.resolve(false)
    unexpect()
  }
  const unexpect = () => {
    if (!expecting) return
    for (const target of [window, rootOf(expecting.form)]) ignore(target, 'submit', onSeen)
    expecting.resolve(false)
  }

  // Uploads

  let watching = null
  /** Reads the input at once: a page can empty it or take it away as soon as it has the file. */
  const onFile = (event) => {
    const { node, resolve } = watching
    // The browser itself sends this one. A script can send another at any time.
    if (!event.isTrusted || event.composedPath()[0] !== node) return
    resolve({ connected: isConnected(node), count: node.files?.length ?? 0, name: node.files?.[0]?.name ?? '' })
    unwatchFile()
  }
  const unwatchFile = () => {
    ignore(window, 'input', onFile)
    watching?.resolve(null)
  }

  /** In the page itself: a script can take a node out or put it into another frame. */
  const isHere = (node) => node === null || (isConnected(node) && documentOf(node) === document)
  const isAsHeld = ({ state, submitter }) => state === undefined || state === JSON.stringify(stateOf(submitter))
  const answer = (one) => {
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
    const { left, top } = node.getBoundingClientRect()
    const { paddingLeft, paddingTop } = getComputedStyle(node)
    return { left: left + node.clientLeft + parseFloat(paddingLeft), top: top + node.clientTop + parseFloat(paddingTop) }
  }

  globalThis[key] = {
    address: () => location.href,
    fields() {
      remember()
      return allTrees().flatMap((tree) => [...all(tree, '*')].map(fieldOf).filter(Boolean))
    },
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
      return answer(isSubmit(control) && !control.matches(':disabled') ? pressing(control) : null)
    },
    focused(name) {
      const node = focusedNode()
      if (!node) return answer(null)
      if (isFrame(node)) {
        frame = node
        return { kind: 'frame', allowed: false, sends: false }
      }
      if (isSubmit(node)) return answer(node.matches(':disabled') ? null : pressing(node))
      if (name !== 'Enter') return answer(null)
      if (isTyped(node)) return answer({ form: formOf(node), button: null, submitter: null, field: node, sends: false })
      const isInput = isA(node, 'input') && !['button', 'reset', 'submit', 'image', 'file'].includes(node.type)
      if (!isInput && !isA(node, 'select')) return answer(null)
      const { form } = node
      const first = form && firstSubmit(form)
      const button = first && !first.matches(':disabled') ? first : null
      return answer({ form, button, submitter: button, field: node, sends: isInput && form !== null && button === first })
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
      const { left, top, right, bottom } = node.getBoundingClientRect()
      return { isFrame: false, left, top, right, bottom }
    },
    oneForm(nodes) {
      const [form, ...others] = nodes.map(formOf)
      return form !== null && others.every((other) => other === form)
    },
    defaultButton(node) {
      const button = firstSubmit(formOf(node))
      return button && button.getClientRects().length > 0 && button.checkVisibility({ visibilityProperty: true }) ? button : null
    },
    button(node, pressed) {
      const form = formOf(node)
      const control = controlOf(pressed)
      const foreign = formOf(control ?? pressed) !== form
      if (isSubmit(control)) return { ...answer(pressing(control)), foreign }
      return { ...answer({ form, button: control ?? pressed, submitter: null, field: null, sends: false }), foreign }
    },
    expect(node, isGuarded) {
      expecting = { form: formOf(node), ...Promise.withResolvers() }
      // The guard itself tells what it lets through.
      if (!isGuarded) for (const target of [window, rootOf(expecting.form)]) listen(target, 'submit', onSeen)
    },
    expected: () => expecting.promise,
    unexpect,
    question() {
      if (!found) return null
      remember()
      // The form can be in a closed shadow root.
      fieldsOf(found).forEach(wasPassword)
      shown = everything(found)
      const { fields, ...rest } = describeAll(found)
      const start = (text, limit) => text.slice(0, limit)
      const cut = ({ name, value, values, label, files, ...field }) => ({
        ...field,
        name: start(name, ${SENT_TEXT}),
        label: start(label, ${SENT_TEXT}),
        value: value === null ? null : start(value, ${SENT_TEXT}),
        length: value === null ? 0 : value.length,
        ...(values ? { values: values.slice(0, ${SENT_VALUES}).map((one) => start(one, ${SENT_TEXT})) } : {}),
        ...(files ? { files: files.map(({ name, size }) => ({ name, size })) } : {}),
      })
      return { ...rest, fields: fields.slice(0, ${SHOWN_FIELDS}).map(cut), more: Math.max(0, fields.length - ${SHOWN_FIELDS}) }
    },
    allow() {
      const isThere = found && [found.form, found.button, found.field].every(isHere)
      if (!isThere || shown !== everything(found) || !isAsHeld(found)) return false
      pass = Promise.withResolvers()
      allowed = { ...found, sent: sentBy(found) }
      return true
    },
    passed: () => pass.promise,
    arm: (call, forms = []) => (call > ended ? arm(forms) : 0),
    settle() {
      const was = changed
      allowed = null
      changed = false
      clearWay()
      pass?.resolve(false)
      return was
    },
    next() {
      while (held.length > 0) {
        found = held.shift()
        if (isHere(found.form)) return true
      }
      return false
    },
    release() {
      try {
        if (!isAsHeld(found)) return 'stale'
        HTMLFormElement.prototype.requestSubmit.call(found.form, found.submitter)
        return changed ? 'stale' : allowed ? 'refused' : 'sent'
      } catch {
        // The button does not send this form any more.
        return 'stale'
      } finally {
        this.settle()
      }
    },
    disarm(call) {
      ended = Math.max(ended, call)
      takeOut()
    },
  }
})()`
