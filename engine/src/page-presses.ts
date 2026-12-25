/** What decides whether a field still counts. The same for a question and for the check after it. */
export interface CountOptions {
  /** The number of the last press that the user allowed. Null when there was none. */
  press: number | null
  /** The path or the query of the page changed after that press. */
  hasMoved: boolean
  /** The page made a request after it that can have sent a text, see `countsAsSent`. */
  hasSent: boolean
}

/** The controls that a press is judged by. Every other role says what a part of the page is and not what it does. */
const CONTROL_ROLES = [
  'button',
  'link',
  'menuitem',
  'option',
  'menuitemcheckbox',
  'menuitemradio',
  'checkbox',
  'radio',
  'switch',
  'gridcell',
  'treeitem',
  'tab',
  'combobox',
  'listbox',
  'textbox',
  'searchbox',
  'slider',
  'spinbutton',
]
/** Those that choose or write something and send nothing. */
const HARMLESS_ROLES = CONTROL_ROLES.slice(3)

/** The inputs whose value the wheel changes when they have the focus. */
export const WHEEL_TYPES = ['number', 'range', 'date', 'datetime-local', 'month', 'time', 'week']

/** The inputs that hold no text. */
const NO_TEXT_INPUTS = ['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']

/**
 * A part of `PAGE_TOOLS`, which has the functions that it uses. Finds the fields with a text that a press
 * could send and tells the presses that can send one from the others. It looks at the structure of the
 * page and never at the words on a control.
 */
export const PAGE_PRESSES = String.raw`
  const roleOf = (node) => attribute(node, 'role').trim().toLowerCase().split(/\s+/)[0]
  const isButton = (node) => isA(node, 'button') || (isA(node, 'input') && ['submit', 'image', 'button', 'reset'].includes(node.type))
  const isWritten = (node) => isA(node, 'textarea') || (isA(node, 'input') && !${JSON.stringify(NO_TEXT_INPUTS)}.includes(node.type)) || isEditableHtml(node)
  /** The node and what is around it, from the inside out, as the browser draws it. */
  const chainOf = (node) => {
    const chain = []
    for (let one = node; one; one = above(one)) chain.push(one)
    return chain
  }
  const isInside = (part, node) => chainOf(node).includes(part)
  /** Whether a comes before b in the order in which the browser draws them. No when one is in the other. */
  const isBefore = (a, b) => {
    const [one, other] = [chainOf(a).reverse(), chainOf(b).reverse()]
    const at = one.findIndex((node, n) => node !== other[n])
    if (at < 1 || at >= other.length) return false
    const children = drawnIn(one[at - 1])
    return children.indexOf(one[at]) < children.indexOf(other[at])
  }

  // Fields with a text. A mark says that the engine wrote into the field or that the page took its text.

  /**
   * By field: { byAgent, taken, press, gonePress, mayBeEmpty, mayBeGone, isEmptied, text }. The press is the last
   * one whose question listed the field and gonePress the last one whose question showed it as gone. Taken is null
   * or { press }: the page took the text of the field or a part of it. It has a press of its own, because the next
   * text in the field does not bring back the one that was taken. An empty field with mayBeEmpty does not count: the
   * engine emptied it or the user has allowed a press that listed it. One that is gone does not count with
   * mayBeGone. No text is kept, except for a field that went away before its last text was in it.
   */
  const marks = new Map()
  /** An empty field alone does not say who emptied it. Without mayBeEmpty that is what was known before. */
  const markField = (node, { byAgent = true, taken = marks.get(node)?.taken ?? null, press = null, text = null, mayBeEmpty = marks.get(node)?.mayBeEmpty ?? true } = {}) => {
    marks.set(node, { byAgent, taken, press, gonePress: null, mayBeEmpty: false, mayBeGone: false, isEmptied: false, text })
    marks.get(node).mayBeEmpty = mayBeEmpty && isEmptyField(node)
  }
  const newTaken = () => ({ press: null })
  /** Brings the mark up to date with what the page has done since the last look. The press is the last one that the user allowed. */
  const settleMark = (node, press) => {
    const mark = marks.get(node)
    if (!mark) return
    if (press !== null && mark.press === press) mark.mayBeEmpty = true
    if (press !== null && mark.gonePress === press) mark.mayBeGone = true
    if (press !== null && mark.taken?.press === press) mark.taken = null
    if (!mark.mayBeEmpty && !mark.taken && isEmptyField(node)) mark.taken = newTaken()
  }
  /** The user has allowed what these fields held and the page has sent it. */
  const endCount = (counted) => {
    for (const { node } of counted) if (marks.has(node)) Object.assign(marks.get(node), { taken: null, mayBeEmpty: true })
  }
  /** The field with the focus in this document. Null when that is something else. */
  const focusedField = () => {
    const node = focusedNode()
    if (!node || !isWritten(node)) return null
    return isA(node, 'input', 'textarea') ? node : outermostEditable(node)
  }
  const BLOCKS = ['p', 'div', 'li', 'blockquote', 'pre', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']
  /** The browser draws nothing of what is hidden or out of the page, so its lines are told by the kinds of its elements. */
  const undrawnText = (editor) => {
    const texts = []
    const visit = (node) => {
      for (const child of childrenOf(node)) {
        if (nodeTypeOf(child) === 3) texts.push(child.data)
        else if (isA(child, 'br')) texts.push('\n')
        else if (isElement(child)) {
          visit(child)
          if (isA(child, ...BLOCKS)) texts.push('\n')
        }
      }
    }
    visit(editor)
    return plainText(texts.join('')).trim()
  }
  const heldIn = (field) => {
    const text = marks.get(field)?.text ?? null
    if (text !== null && !isHere(field)) return text
    if (isA(field, 'input', 'textarea')) return field.value
    return isHere(field) && isShown(field) ? readEditor(field).text : undrawnText(field)
  }
  /** The browser itself shows a number or a date that is not complete and gives no value for it. */
  const isIncomplete = (field) => isA(field, 'input') && field.validity.badInput
  const isEmptyField = (field) => {
    if (heldIn(field).trim() !== '') return false
    if (isA(field, 'input', 'textarea')) return !isIncomplete(field)
    const isDrawn = isHere(field) && isShown(field)
    const placeholders = isDrawn ? readEditor(field).placeholders : []
    return ![...all(field, 'img, picture, video, audio, canvas, svg, object, embed, iframe, [contenteditable="false" i]')].some(
      (part) => (!isDrawn || isShown(part)) && !placeholders.some((one) => contains(one, part)),
    )
  }
  /** These count whoever wrote the text. An input only counts when the engine wrote into it. */
  const isForLongTexts = (node) => isA(node, 'textarea') || (!isA(node, 'input') && isEditableRoot(node))
  const searchAround = (node) => chainOf(node).find((one) => isA(one, 'search') || roleOf(one) === 'search') ?? null
  const isSearch = (field) => (isA(field, 'input') && field.type === 'search') || roleOf(field) === 'searchbox' || searchAround(field) !== null
  /** A search is only sent from its field and by the buttons of its form or its part. */
  const searchesWith = (field, pressed) => {
    if (!pressed) return false
    if (field === pressed) return true
    const [form, part] = [formOf(field), searchAround(field)]
    return (form !== null && formOf(pressed) === form) || (part !== null && isInside(part, pressed))
  }
  /** The fields that count, in the order of the page. Those that are gone come last. */
  const countedFields = ({ press, hasMoved, hasSent }, pressed) => {
    const trees = allTrees()
    const isListed = (mark) => press !== null && mark.press === press
    for (const [node, mark] of marks) if (isListed(mark) && (hasMoved || (hasSent && !isHere(node)))) marks.delete(node)
    const nodes = new Set([...all(document, 'html, body'), ...trees.flatMap((tree) => [...all(tree, 'input, textarea, [contenteditable]')]), ...marks.keys()])
    const counted = []
    for (const node of nodes) {
      const mark = marks.get(node)
      if (!mark && !(isForLongTexts(node) && isShown(node))) continue
      settleMark(node, press)
      const isEmpty = isEmptyField(node)
      const isGone = !isHere(node)
      const isTaken = Boolean(mark?.taken)
      if (mark && !isGone) mark.isEmptied = isEmpty && !isTaken
      // One that was empty on the page before it went away held nothing.
      if ((isEmpty && !isTaken) || (isGone && (mark.isEmptied || mark.mayBeGone))) continue
      if (isSearch(node) && !searchesWith(node, pressed)) continue
      counted.push({ node, byAgent: Boolean(mark?.byAgent), isGone, isTaken })
    }
    return [...counted.filter(({ isGone }) => !isGone), ...counted.filter(({ isGone }) => isGone)]
  }
  const pressedIn = (one) => one.pressed ?? one.button ?? one.field
  /** Those that a question lists. None without its count. */
  const countedFor = (one) => (one.count ? countedFields(one.count, pressedIn(one)) : [])
  const noteListed = (counted, press) => {
    for (const { node, isGone } of counted) {
      const mark = marks.get(node)
      if (!mark) continue
      mark.press = press
      if (mark.taken) mark.taken.press = press
      if (isGone) mark.gonePress = press
    }
  }
  const describeCounted = ({ node, byAgent, isGone, isTaken }) => {
    const facts = isA(node, 'input', 'textarea')
      ? describe(node, { ...dataOf(node), value: heldIn(node) })
      : describe(node, { name: attribute(node, 'name'), type: 'editable', value: heldIn(node), disabled: matches(node, ':disabled') })
    return { ...facts, ...(byAgent ? { byAgent } : {}), ...(isGone ? { gone: true } : {}), ...(isTaken ? { taken: true } : {}) }
  }

  // Keys

  /** What the field with the focus held before a key: { field, before, wasEmpty, parts }. The text stays here, because it can be a secret. */
  let keyed = null
  const segmenter = new Intl.Segmenter()
  /** The characters as the user sees them, such as an emoji that is joined from several. */
  const charactersOf = (text) => [...segmenter.segment(text)].map(({ segment }) => segment)
  /** What is before the cursor or the selection of the field, what is selected and what comes after it. */
  const partsOf = (field) => {
    if (isA(field, 'input', 'textarea')) {
      const { value, selectionStart: from, selectionEnd: to } = field
      // An input for a number or an email address does not say where its cursor is.
      if (from === null) return { left: value, selected: String(getSelection()), right: value, isExact: false }
      return { left: value.slice(0, from), selected: value.slice(from, to), right: value.slice(to), isExact: true }
    }
    const root = rootOf(field)
    const selection = root === document ? getSelection() : root.getSelection()
    if (selection.rangeCount === 0) return { left: '', selected: '', right: '', isExact: true }
    const { startContainer, startOffset, endContainer, endOffset } = selection.getRangeAt(0)
    const [left, right] = [new Range(), new Range()]
    for (const side of [left, right]) side.selectNodeContents(field)
    left.setEnd(startContainer, startOffset)
    right.setStart(endContainer, endOffset)
    return { left: plainText(String(left)), selected: plainText(String(selection)), right: plainText(String(right)), isExact: true }
  }
  /** What the field should hold after the key. Backspace and Delete remove the selection or one character. */
  const textAfter = (key, character, before, { left, selected, right, isExact }) => {
    const removes = key === 'Backspace' || key === 'Delete'
    let removed = removes || character !== '' || key === 'Enter' ? selected : ''
    if (removes && selected === '') {
      const beside = charactersOf(key === 'Backspace' ? left.slice(-100) : right.slice(0, 100))
      if (key === 'Backspace') beside.reverse()
      removed = (isExact ? null : beside.find((one) => wordsOf(one) !== '')) ?? beside[0] ?? ''
      if (key === 'Backspace') left = left.slice(0, left.length - removed.length)
    }
    const at = before.startsWith(left + removed) ? left.length : before.lastIndexOf(removed)
    // The lines of an editor are not in its parts.
    if (at < 0) return isExact ? left + character + right : character
    return before.slice(0, at) + character + before.slice(at + removed.length)
  }
  /**
   * With the text that the key should have left. A number or a date changes as a whole at each key and an arrow key
   * can put another text into any field, so there only an empty one was taken.
   */
  const isTakenAtKey = (key, field, now, whole) => {
    const isOther = (isA(field, 'input') && ${JSON.stringify(WHEEL_TYPES)}.includes(field.type)) || (isHere(field) && ['ArrowUp', 'ArrowDown'].includes(key))
    return isOther ? isEmptyField(field) && lettersOf(whole) !== '' : isShorter(now, whole)
  }
  /**
   * Compares the field that had the focus before the key with what it held then. Returns whether the key or the
   * page has changed what counts.
   */
  const settleKey = (key) => {
    const { field, before, wasEmpty, parts } = keyed ?? { field: null }
    keyed = null
    const character = key === 'Space' ? ' ' : [...key].length === 1 ? key : ''
    const removes = key === 'Backspace' || key === 'Delete'
    const writes = character !== '' || removes || ['Enter', 'ArrowUp', 'ArrowDown'].includes(key)
    const focus = character === '' ? null : focusedField()
    // The page can have put the key into another field.
    const other = focus !== field && focus && !isEmptyField(focus) ? focus : null
    if (other) markField(other)
    if (!field) return other !== null
    // What the engine takes away itself is not missing.
    const whole = textAfter(key, character, before, parts)
    const [now, isGone, mark] = [heldIn(field), !isHere(field), marks.get(field)]
    const isLess = isTakenAtKey(key, field, now, whole)
    // A field can refuse a character and keep the others. What an allowed press listed may go at any key that writes nothing.
    const isTaken = isLess && !isGone && (now !== before || now.trim() === '') && (character !== '' || !mark?.mayBeEmpty)
    // The last sign of a number that is not complete leaves the value as it was.
    const isCleared = removes && !wasEmpty && isEmptyField(field)
    const hasChanged = character !== '' || isTaken || isCleared || (writes && now !== before) || (isGone && (!mark || isLess))
    const hasText = !isEmptyField(field) || isTaken || (isGone && lettersOf(whole) !== '')
    // Without a key that writes, a text counts where it did before.
    const isCounted = mark || (writes ? hasText : isForLongTexts(field) && lettersOf(before) !== '')
    if (!hasChanged || !isCounted) return other !== null
    const taken = mark?.taken ?? (isTaken ? newTaken() : null)
    const press = writes ? null : (mark?.press ?? null)
    const mayBeEmpty = lettersOf(whole) === '' || Boolean(mark?.mayBeEmpty)
    markField(field, { byAgent: writes || Boolean(mark?.byAgent), taken, press, text: isGone && isLess ? whole : null, mayBeEmpty })
    // The page has put the other one in its place, which has the text now.
    if (isGone && !taken && other && holdsOnly(other, whole)) marks.delete(field)
    return true
  }

  // Presses

  const isLabel = (node) => isA(node, 'label') && Boolean(node.control)
  /** The nearest control around the node. A label counts as the one that it is for. */
  const controlAround = (node) => {
    for (let one = node; one; one = above(one)) {
      if (isLabel(one)) return one.control
      if (isButton(one) || ${JSON.stringify(CONTROL_ROLES)}.includes(roleOf(one))) return one
      // Also a link in an editable element: a click only puts the cursor there.
      if (isTyped(one)) return isEditableHtml(one) ? outermostEditable(one) : one
      if (isA(one, 'a', 'area', 'input', 'textarea', 'select', 'summary')) return one
    }
    return null
  }
  const has = (node, name, ...values) => values.includes(attribute(node, name).trim().toLowerCase())
  const opensSomething = (node) =>
    has(node, 'aria-haspopup', 'true', 'menu', 'listbox', 'tree', 'grid', 'dialog') || has(node, 'aria-expanded', 'true', 'false') || attributeOf(node, 'popovertarget') !== null
  const leadsAway = (node) => {
    if (!isA(node, 'a', 'area') || attributeOf(node, 'href') === null || roleOf(node) === 'button') return false
    const url = URL.parse(node.href)
    return url !== null && /^https?:$/.test(url.protocol) && [url.origin, url.pathname, url.search].join() !== [location.origin, location.pathname, location.search].join()
  }
  /** Whether a press of this control sends nothing, whatever is on the page. */
  const isHarmless = (control) =>
    (isA(control, 'input', 'textarea', 'select') && !isButton(control)) ||
    (isTyped(control) && !isButton(control) && roleOf(control) !== 'button') ||
    ${JSON.stringify(HARMLESS_ROLES)}.includes(roleOf(control)) ||
    isA(control, 'summary') ||
    opensSomething(control) ||
    leadsAway(control)
  const barAround = (node) => chainOf(node).find((one) => ['toolbar', 'menubar', 'tablist'].includes(roleOf(one))) ?? null
  /** With isSent the key goes into a field, where it can always send. */
  const pressOn = (node, isSent = false) => {
    const control = controlAround(node)
    const isInControl = control !== null && isInside(control, node)
    // A label can have the text field in it and also what sends it.
    const isLabelOfText = control !== null && !isInControl && isWritten(control)
    const harmless = control !== null && !isLabelOfText && isHarmless(control)
    // The same goes for the label of a check box and for the entry of a tree or a list around something that is
    // no control.
    const around = isInControl ? control : (chainOf(node).find(isLabel) ?? null)
    const part = harmless && around !== node && !(isInControl && isTyped(control)) ? around : null
    const bar = barAround(node)
    found = { form: null, button: null, submitter: null, field: null, sends: false, post: true, pressed: part || isLabelOfText ? node : (control ?? node), part, bar }
    const isAllowed = Boolean(allowed && same(found, allowed))
    const isToggle = control !== null && has(control, 'aria-pressed', 'true', 'false', 'mixed')
    if (!isAllowed && !isSent && ((harmless && !part) || (bar && isToggle))) found = null
    return { kind: found ? 'press' : 'other', allowed: isAllowed, sends: false, ...(found && (bar || part) && !isSent ? { inPart: true } : {}) }
  }

  // The question about a press

  /** So that two buttons with the same name are not taken for one. */
  const numbers = new WeakMap()
  let lastNumber = 0
  const numberOf = (node) => {
    if (!numbers.has(node)) numbers.set(node, ++lastNumber)
    return numbers.get(node)
  }
  const labelledBy = (node) =>
    oneLine(
      attribute(node, 'aria-labelledby')
        .split(/\s+/)
        .flatMap((id) => (id ? [...all(rootOf(node), '#' + CSS.escape(id))].slice(0, 1) : []))
        .map(textOf)
        .join(' '),
    )
  const describePressed = (node) => {
    const isField = isWritten(node) || isA(node, 'select')
    const isControl = controlAround(node) === node
    const name = isA(node, 'html', 'body') ? '' : isField ? labelOf(node) : isControl ? buttonLabel(node) : textOf(node)
    const role = roleOf(node) || (isButton(node) ? 'button' : isField ? 'textbox' : isA(node, 'a', 'area') ? 'link' : '')
    return { role, label: name || labelledBy(node) || hintOf(node)?.text || '' }
  }
  const dialogAround = (node) => chainOf(node).find((one) => isA(one, 'dialog') || ['dialog', 'alertdialog'].includes(roleOf(one))) ?? null
  /** The places where the fields that count are: themselves or the frames that they are in. */
  const placesOfFields = ({ frames }, counted) => [...counted.filter(({ isGone }) => !isGone).map(({ node }) => node), ...frames.filter(isHere)]
  const nearOf = (one, counted) => {
    const dialog = dialogAround(one.pressed)
    const name = dialog && (labelledBy(dialog) || oneLine(attribute(dialog, 'aria-label')))
    if (name) return name
    const [place = one.pressed] = placesOfFields(one, counted)
    for (let node = place; node; node = hostOf(rootOf(node))) {
      const headings = [...all(rootOf(node), 'h1, h2, h3, h4, h5, h6, [role="heading" i]')]
      const nearest = headings.findLast((heading) => (comesBefore(heading, node) & 4) !== 0 && isShown(heading) && textOf(heading) !== '')
      if (nearest) return textOf(nearest)
    }
    return ''
  }
  const isFilled = (node) => {
    if (isA(node, 'input') && ['checkbox', 'radio'].includes(node.type)) return node.checked
    if (isA(node, 'input', 'select')) return node.value !== ''
    return !isEmptyField(node)
  }
  /** The other fields with something in them in the same dialog, form or nearest part as the pressed control. */
  const fieldsBeside = (one, counted) => {
    const around = new Set(placesOfFields(one, counted).flatMap(chainOf))
    const part = dialogAround(one.pressed) ?? formOf(one.pressed) ?? chainOf(one.pressed).find((node) => around.has(node))
    if (!part) return []
    const nodes = allTrees().flatMap((tree) => [...all(tree, 'input, textarea, select, [contenteditable]')])
    return nodes.filter((node) => (isA(node, 'input', 'textarea', 'select') ? isField(node) : isEditableRoot(node)) && isInside(part, node) && isFilled(node))
  }
  /** The form of the pressed control or of a field that counts. One that only closes its dialog sends nothing. */
  const formBehind = (pressed, counted) => {
    const forms = [pressed, ...counted.filter(({ isGone }) => !isGone).map(({ node }) => node)].map(formOf)
    return forms.find((form) => form && isHere(form) && formMethodOf(form).toUpperCase() !== 'DIALOG') ?? null
  }
  /** What a question lists: { node, entry }. The entry is there for a field that counts. */
  const listOf = (one) => {
    const counted = countedFor(one)
    const entries = new Map(counted.map((entry) => [entry.node, entry]))
    const own = fieldsOf(one)
    const beside = one.post ? fieldsBeside(one, counted) : []
    return [...new Set([...own, ...entries.keys(), ...beside])].map((node) => ({ node, entry: entries.get(node) }))
  }
  const describeListed = ({ node, entry }) => (entry ? describeCounted(entry) : describe(node))
  /** The fields that count and are not sent with the form. */
  const besideForm = (one) => {
    const own = new Set(fieldsOf(one))
    return JSON.stringify(countedFor(one).filter(({ node }) => !own.has(node)).map((entry) => [entry.isGone, entry.isTaken, heldIn(entry.node)]))
  }

  /** A number for a text, so that nothing has to keep the text. */
  const hashOf = (text) => {
    let [a, b] = [0xdeadbeef, 0x41c6ce57]
    for (let n = 0; n < text.length; n++) {
      const code = text.charCodeAt(n)
      a = Math.imul(a ^ code, 2654435761)
      b = Math.imul(b ^ code, 1597334677)
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
    return 4294967296 * (2097151 & b) + (a >>> 0)
  }
  /** The letters and digits with their accents and vowel signs. The signs that only say how a character is drawn are left out. */
  const wordsOf = (text) => {
    const words = text.normalize('NFC').replace(/[\ufe00-\ufe0f\u20e3\u{e0100}-\u{e01ef}]/gu, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, '')
    return /[\p{L}\p{N}]/u.test(words) ? words : ''
  }
  /** What two texts are compared by. One without letters and digits, such as an emoji, counts whole except for its spaces. */
  const signsOf = (text) => text.normalize('NFC').replace(/[\s\u200b\u2060]+/g, '')
  const lettersOf = (text) => wordsOf(text) || signsOf(text)
  /** The same of a text that is compared with the model. Its other signs count only when the model has no letters. */
  const lettersLike = (text, model) => (wordsOf(model) === '' ? signsOf : wordsOf)(text)
  const holdsOnly = (field, text) => lettersLike(heldIn(field), text) === lettersOf(text)
  const isShorter = (text, whole) => lettersLike(text, whole).length < lettersOf(whole).length
  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
  /** The character of a number or of a name that editors write. Another one gives nothing. */
  const entityOf = (name) => {
    if (!name.startsWith('#')) return ENTITIES[name.toLowerCase()] ?? ''
    const code = Number(name.slice(1).replace(/^x/i, '0x'))
    return code <= 0x10ffff ? String.fromCodePoint(code) : ''
  }
  /** Without the secret fields: the question did not show what they hold. */
  const lettersIn = (counted) => {
    const isSecret = (facts) => isSecretInForm({ ...facts, name: facts.names })
    const shown = counted.filter((entry) => !isSecret(describeCounted(entry)))
    return shown.map(({ node }) => lettersOf(heldIn(node))).filter((letters) => letters !== '').map(hashOf)
  }
  /** Whether a field of the form has only taken the text of a field that the question showed, with tags or without. */
  const isCopy = (before, now, letters) => {
    if (typeof now.value !== 'string' || JSON.stringify({ ...before, value: '' }) !== JSON.stringify({ ...now, value: '' })) return false
    const bare = now.value.replace(/<[^<>]*>/g, '').replace(/&(#\d+|#x[\da-f]+|\w+);/gi, (_entity, name) => entityOf(name))
    return [now.value, bare, bare.replace(/\[[^[\]]*\]/g, '')].some((text) => letters.has(hashOf(lettersOf(text))))
  }
`
