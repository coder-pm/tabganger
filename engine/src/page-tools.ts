/** One field as the page has it. Texts are cut a little after what is shown of them. */
export interface FieldFacts {
  name: string
  id: string
  label: string
  type: string
  autocomplete: string
  /** Null when the page keeps the value of its own kind of field to itself. */
  value: string | null
  /** The length before the cut. */
  length: number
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

/** The functions that `PAGE_TOOLS` puts into a frame. */
export interface PageTools {
  at(x: number, y: number): Found
  focused(key: string): Found
  inner(): unknown
  /** Whether the elements belong to one form. */
  oneForm(nodes: unknown[]): boolean
  /** The button that Enter presses in the form of this element. Null when there is none or it can't be seen. */
  defaultButton(node: unknown): unknown
  /** Takes any element as the button that sends the form of the first one. */
  button(node: unknown, pressed: unknown): Found & { foreign: boolean }
  /** Whether the browser would refuse to send the form of this element, because a field is not valid. */
  isInvalid(node: unknown, pressed: unknown): boolean
  /** What the submit that was found last would send. Remembers it for `allow`. */
  question(): SubmitFacts | null
  /** Lets the submit through once. Returns false when anything differs from what the question showed. */
  allow(): boolean
  arm(): void
  /** Also guards the shadow roots of these forms. */
  watch(forms: unknown[]): void
  /** Ends what the user has allowed. Returns whether it was used. */
  settle(): boolean
  /** Takes the next submit that was held, if there is one. */
  next(): boolean
  /** Sends the form that was held. Returns false when the browser refused, for example an empty field. */
  release(): boolean
  disarm(): void
}

/** The page can't see or change this. It is a symbol because a page can give any other name to an element. */
export const TOOLS_KEY = 'tabganger'

const SHOWN_VALUE = 10_000
const SHOWN_LABEL = 200
const SHOWN_FIELDS = 500
/** How long the guard still holds after the page began to leave and nobody could reach it any more. */
const LEAVING_MS = 10_000

/**
 * Finds out what an action is about to send and holds what nobody has allowed. An expression for the
 * world apart from the scripts of the page. Nothing in the page changes.
 *
 * A form gives its own fields as properties: with a field called "action", `form.action` is that field.
 * Element ids do the same to `document` and to some functions of the window. Everything about those is
 * therefore read through the prototypes.
 */
export const PAGE_TOOLS = String.raw`(() => {
  const key = Symbol.for('${TOOLS_KEY}')
  if (globalThis[key]) return globalThis[key]

  const reader = (type, name) => {
    const { get } = Object.getOwnPropertyDescriptor(type.prototype, name)
    return (node) => get.call(node)
  }
  const elementsIn = reader(HTMLFormElement, 'elements')
  const actionOf = reader(HTMLFormElement, 'action')
  const formMethodOf = reader(HTMLFormElement, 'method')
  const novalidateOf = reader(HTMLFormElement, 'noValidate')
  const parentOf = reader(Node, 'parentNode')
  const isConnected = reader(Node, 'isConnected')
  const slotOf = reader(Element, 'assignedSlot')
  const shadowOf = reader(Element, 'shadowRoot')
  const activeOf = reader(Document, 'activeElement')
  const isEditable = reader(HTMLElement, 'isContentEditable')
  const all = (selector) => Document.prototype.querySelectorAll.call(document, selector)
  const rootOf = (node) => Node.prototype.getRootNode.call(node)
  const listen = (target, type, listener) => EventTarget.prototype.addEventListener.call(target, type, listener, true)
  const ignore = (target, type, listener) => EventTarget.prototype.removeEventListener.call(target, type, listener, true)

  // Elements

  /** The next element on the way of an event, also out of a slot and out of a shadow root. */
  const above = (node) => {
    const parent = slotOf(node) ?? parentOf(node)
    if (parent instanceof ShadowRoot) return parent.host
    return parent instanceof Element ? parent : null
  }
  /** The control that a click on the node presses. */
  const controlOf = (node) => {
    for (let one = node; one; one = above(one)) {
      if (one instanceof HTMLButtonElement || one instanceof HTMLInputElement) return one
      if (one instanceof HTMLLabelElement && one.control) return one.control
    }
    return null
  }
  const isFrame = (node) => [HTMLIFrameElement, HTMLFrameElement, HTMLObjectElement, HTMLEmbedElement].some((type) => node instanceof type)
  // The properties and not the attributes: an unknown type of a button means submit.
  const isSubmit = (node) =>
    (node instanceof HTMLButtonElement || node instanceof HTMLInputElement) && ['submit', 'image'].includes(node.type) && node.form !== null
  const isTyped = (node) => node instanceof HTMLTextAreaElement || (node instanceof HTMLElement && (isEditable(node) || Boolean(node.editContext)))
  const formOf = (node) => {
    if (node instanceof HTMLFormElement) return node
    if (node.form instanceof HTMLFormElement) return node.form
    for (let one = above(node); one; one = above(one)) if (one instanceof HTMLFormElement) return one
    return null
  }
  /** The first in the order of the page, also when it is disabled. Enter then does nothing. */
  const firstSubmit = (form) => [...rootOf(form).querySelectorAll('button, input')].find((one) => isSubmit(one) && one.form === form) ?? null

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
        if (child instanceof Text) texts.push(child.data)
        else if (child instanceof HTMLElement && !child.matches('select, textarea, script, style, [contenteditable]')) visit(child)
      }
    }
    visit(label)
    return oneLine(texts.join(''))
  }
  const labelOf = (field) =>
    [...(field.labels ?? [])].map(textOf).filter((text) => text !== '').join(', ') || oneLine(attribute(field, 'aria-label') || attribute(field, 'placeholder'))
  const visibleText = (button) => {
    if (button instanceof HTMLInputElement) return ''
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
    if (field instanceof HTMLInputElement) {
      const { type, value } = field
      if (type === 'checkbox' || type === 'radio') return { name, type, value, disabled, checked: field.checked }
      if (type !== 'file') return { name, type, value, disabled }
      const files = [...field.files].map(({ name, size, lastModified }) => ({ name, size, lastModified }))
      return { name, type, value: files.map((file) => file.name).join(', '), disabled, files }
    }
    if (field instanceof HTMLTextAreaElement) return { name, type: 'textarea', value: field.value, disabled }
    if (field instanceof HTMLSelectElement) {
      const chosen = [...field.selectedOptions].filter((option) => !option.matches(':disabled')).map((option) => option.value)
      return { name, type: field.type, value: chosen.join(', '), disabled }
    }
    if (isTyped(field)) return { name, type: 'editable', value: field.innerText, disabled }
    // An element that the page has made itself. Only the page knows its value.
    return { name, type: field.localName, value: null, disabled }
  }
  const isField = (node) => {
    if (node instanceof HTMLInputElement) return !['submit', 'button', 'reset', 'image'].includes(node.type)
    return node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement || node.localName.includes('-')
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
  const everything = (one) => JSON.stringify([location.href, describeAll(one)])
  /** Only what reaches the site. A page may change the label of a button while it is pressed. */
  const sentBy = ({ form, submitter, field }) =>
    JSON.stringify([
      form && targetOf(form, submitter),
      form && methodOf(form, submitter),
      submitter && [attribute(submitter, 'name'), submitter.value],
      fieldsOf({ form, field: form ? null : field }).map(dataOf),
    ])

  // The guard

  /**
   * A submit is { form, button, submitter, field, sends }. The button is the one that is shown and the
   * submitter the one that the event of the browser will name. The field has the focus.
   */
  const same = (a, b) => a.form === b.form && a.button === b.button && a.submitter === b.submitter && a.field === b.field
  let armed = false
  let lapses = Infinity
  let found = null
  let frame = null
  let shown = null
  let allowed = null
  let used = false
  let held = []
  let roots = new Set()
  const seen = new WeakSet()

  const onSubmit = (event) => {
    // An event that a script has made can pass both the window and a shadow root.
    if (seen.has(event) || Date.now() > lapses) return
    seen.add(event)
    const [form] = event.composedPath()
    if (!(form instanceof HTMLFormElement)) return
    const submitter = event.submitter ?? null
    if (methodOf(form, submitter) === 'DIALOG') return
    if (allowed && allowed.form === form && allowed.submitter === submitter && allowed.sent === sentBy({ form, submitter })) {
      allowed = null
      used = true
      return
    }
    event.preventDefault()
    event.stopImmediatePropagation()
    const one = { form, button: submitter, submitter, field: null, sends: true }
    if (!held.some((other) => same(one, other))) held.push(one)
  }
  const onLeave = () => {
    if (lapses === Infinity) lapses = Date.now() + ${LEAVING_MS}
  }
  const addRoot = (root) => {
    listen(root, 'submit', onSubmit)
    roots.add(root)
  }
  /** The event of a form in a shadow root does not come out of it. */
  const addRoots = (tree) => {
    for (const element of tree === document ? all('*') : tree.querySelectorAll('*')) {
      const root = shadowOf(element)
      if (!root) continue
      addRoot(root)
      addRoots(root)
    }
  }
  const disarm = () => {
    armed = false
    ignore(window, 'submit', onSubmit)
    ignore(window, 'pagehide', disarm)
    ignore(window, 'beforeunload', onLeave)
    for (const root of roots) ignore(root, 'submit', onSubmit)
    roots = new Set()
    held = []
    found = shown = allowed = null
    used = false
  }

  const answer = (one) => {
    // A form with the method "dialog" closes its dialog and sends nothing.
    found = one?.form && one.sends && methodOf(one.form, one.submitter) === 'DIALOG' ? null : one
    return { kind: found ? 'submit' : 'other', allowed: Boolean(found && allowed && same(found, allowed)), sends: Boolean(found?.sends) }
  }
  const pressing = (control) => ({ form: control.form, button: control, submitter: control, field: null, sends: true })

  return (globalThis[key] = {
    at(x, y) {
      let node = Document.prototype.elementFromPoint.call(document, x, y)
      for (let root = node && shadowOf(node); root; root = shadowOf(node)) {
        const inside = root.elementFromPoint(x, y)
        if (!inside || inside === node) break
        node = inside
      }
      if (node && isFrame(node)) {
        frame = node
        const { left, top } = node.getBoundingClientRect()
        const { paddingLeft, paddingTop } = getComputedStyle(node)
        const point = { x: x - left - node.clientLeft - parseFloat(paddingLeft), y: y - top - node.clientTop - parseFloat(paddingTop) }
        return { kind: 'frame', allowed: false, sends: false, point }
      }
      const control = controlOf(node)
      if (control?.type === 'file' && !control.matches(':disabled')) return { kind: 'file', allowed: false, sends: false }
      return answer(isSubmit(control) && !control.matches(':disabled') ? pressing(control) : null)
    },
    focused(name) {
      let node = activeOf(document)
      for (let inside = node && shadowOf(node)?.activeElement; inside; inside = shadowOf(node)?.activeElement) node = inside
      if (!node) return answer(null)
      if (isFrame(node)) {
        frame = node
        return { kind: 'frame', allowed: false, sends: false }
      }
      if (isSubmit(node)) return answer(node.matches(':disabled') ? null : pressing(node))
      if (name !== 'Enter') return answer(null)
      if (isTyped(node)) return answer({ form: formOf(node), button: null, submitter: null, field: node, sends: false })
      const isInput = node instanceof HTMLInputElement && !['button', 'reset', 'submit', 'image', 'file'].includes(node.type)
      if (!isInput && !(node instanceof HTMLSelectElement)) return answer(null)
      const { form } = node
      const first = form && firstSubmit(form)
      const button = first && !first.matches(':disabled') ? first : null
      return answer({ form, button, submitter: button, field: node, sends: isInput && form !== null && button === first })
    },
    inner: () => frame,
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
      if (isSubmit(control)) return { ...answer(pressing(control)), foreign: control.form !== form }
      return { ...answer({ form, button: control ?? pressed, submitter: null, field: null, sends: false }), foreign: false }
    },
    isInvalid(node, pressed) {
      const form = formOf(node)
      const button = pressed && controlOf(pressed)
      return !novalidateOf(form) && !button?.formNoValidate && HTMLFormElement.prototype.matches.call(form, ':invalid')
    },
    question() {
      if (!found) return null
      shown = everything(found)
      const { fields, ...rest } = describeAll(found)
      const start = (text, limit) => text.slice(0, limit + 1)
      const cut = ({ name, value, label, files, ...field }) => ({
        ...field,
        name: start(name, ${SHOWN_LABEL}),
        label: start(label, ${SHOWN_LABEL}),
        value: value === null ? null : start(value, ${SHOWN_VALUE}),
        length: value === null ? 0 : value.length,
        ...(files ? { files: files.map(({ name, size }) => ({ name, size })) } : {}),
      })
      return { ...rest, fields: fields.slice(0, ${SHOWN_FIELDS}).map(cut), more: Math.max(0, fields.length - ${SHOWN_FIELDS}) }
    },
    allow() {
      const isThere = found && [found.form, found.button, found.field].every((node) => node === null || isConnected(node))
      if (!isThere || shown !== everything(found)) return false
      allowed = { ...found, sent: sentBy(found) }
      return true
    },
    arm() {
      armed = true
      lapses = Infinity
      listen(window, 'submit', onSubmit)
      // A page that the browser keeps for the way back would come back with the guard in it.
      listen(window, 'pagehide', disarm)
      listen(window, 'beforeunload', onLeave)
      addRoots(document)
    },
    watch(forms) {
      if (!armed) return
      for (const form of forms) if (rootOf(form) instanceof ShadowRoot) addRoot(rootOf(form))
    },
    settle() {
      const was = used
      allowed = null
      used = false
      return was
    },
    next() {
      while (held.length > 0) {
        found = held.shift()
        if (isConnected(found.form)) return true
      }
      return false
    },
    release() {
      used = false
      HTMLFormElement.prototype.requestSubmit.call(found.form, found.submitter)
      const was = used
      allowed = null
      used = false
      return was
    },
    disarm,
  })
})()`
