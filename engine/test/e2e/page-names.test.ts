import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startActing } from '../helpers/acting.ts'
import { given } from '../site/server.ts'

/** What a script may want of a form. A field with such a name takes its place. */
const OF_FORM = [
  'elements', 'action', 'method', 'enctype', 'target', 'id', 'name', 'type', 'value', 'labels', 'form', 'length', 'noValidate', 'autocomplete',
  'querySelector', 'querySelectorAll', 'matches', 'closest', 'getAttribute', 'hasAttribute', 'requestSubmit', 'submit', 'contains',
  'parentNode', 'parentElement', 'getRootNode', 'ownerDocument', 'isConnected', 'nodeType', 'nodeName', 'localName', 'namespaceURI', 'tagName',
  'childNodes', 'children', 'firstChild', 'textContent', 'innerText', 'isContentEditable', 'shadowRoot', 'assignedSlot', 'editContext',
  'getBoundingClientRect', 'getClientRects', 'checkVisibility', 'addEventListener', 'removeEventListener', 'validity', 'files', 'options',
]
/** The library reads these by their names. It leaves the form out of the snapshot then or fails, which shows and sends nothing. */
const NOT_IN_SNAPSHOT = ['getAttribute', 'hasAttribute', 'parentElement', 'ownerDocument', 'nodeType', 'firstChild', 'shadowRoot', 'assignedSlot', 'getBoundingClientRect']
const NOT_TO_CLICK = ['getAttribute', 'hasAttribute', 'parentElement', 'parentNode']
/** The same for images with a name and the document. */
const OF_DOCUMENT = [
  'querySelector', 'querySelectorAll', 'getElementById', 'createTreeWalker', 'createElement', 'elementFromPoint', 'activeElement', 'body', 'title',
  'documentElement', 'forms', 'scripts', 'defaultView', 'location', 'nodeType', 'getRootNode', 'addEventListener', 'removeEventListener', 'contains', 'childNodes',
]

test('fields and images with the names of built-in functions change nothing', async (t) => {
  const acting = await startActing(t)
  // The library asks the page for this one by its name, before the engine sees anything of it.
  const images = OF_DOCUMENT.filter((name) => name !== 'documentElement').map((name) => `<img name="${name}" alt="">`)
  const without = (left: string[]): string[] => OF_FORM.filter((name) => !left.includes(name))
  const open = (names: string[]): Promise<unknown> =>
    acting.open(
      given(`${images.join('')}<form method="post" action="/posted"><label>Password <input id="pw" type="password" name="pass" value="hunter2secret"></label>
        <label>Text <input id="text" name="text" value="words"></label>${names.map((name) => `<input type="hidden" name="${name}" value="of ${name}">`).join('')}
        <button id="send">Send</button></form><p>Copy: hunter2secret</p>
        <button id="go" type="button" onclick="HTMLFormElement.prototype.requestSubmit.call(this.parentNode.querySelector('form'))">Go</button>`),
    )
  await open(without(NOT_IN_SNAPSHOT))
  const { snapshot, text, title } = await acting.content()
  assert.ok(!JSON.stringify([snapshot, text, title]).includes('hunter2secret'))
  assert.match(snapshot, /textbox "Text".*: words/)
  assert.match(text, /Copy:/)

  const enter = [{ type: 'click', selector: '#text' }, { type: 'press', key: 'Enter' }]
  const send = [{ type: 'click', selector: '#send' }]
  const held = [{ type: 'click', selector: '#go' }]
  for (const [n, [names, actions]] of ([[without(NOT_TO_CLICK), enter], [without(NOT_TO_CLICK), send], [OF_FORM, held]] as Array<[string[], object[]]>).entries()) {
    await open(names)
    const denied = acting.fails(403, 'approval_denied', actions)
    const question = await acting.question(n)
    await acting.answer(question, false)
    await denied
    const { summary } = question
    assert.deepEqual([summary.target, summary.method], [`${acting.site.url}/posted`, 'POST'])
    const fields = summary.fields as Array<{ name: string; value: string | null; masked: boolean }>
    assert.deepEqual(fields.slice(0, 2).map(({ name, masked }) => [name, masked]), [['pass', true], ['text', false]])
    assert.deepEqual(fields.slice(2).map(({ name, value }) => [name, value]), names.map((name) => [name, `of ${name}`]))
    assert.ok(!JSON.stringify(summary).includes('hunter2secret'))
  }
  assert.equal(acting.site.posts.length, 0)

  await open(without(NOT_TO_CLICK))
  const sent = acting.act([{ type: 'type', selector: '#text', text: 'other', clear: true }, ...send])
  await acting.answer(await acting.question(3), true)
  assert.equal((await sent).results.at(-1)?.submitted, true)
  const [post] = acting.site.posts
  assert.match(String(post?.body), /^pass=hunter2secret&text=other&elements=of\+elements/)
})

test('a form with such names in an editable element changes nothing', async (t) => {
  const acting = await startActing(t)
  const names = OF_FORM.filter((name) => !NOT_IN_SNAPSHOT.includes(name) && !NOT_TO_CLICK.includes(name))
  const inputs = names.map((name) => `<input type="hidden" name="${name}">`).join('')
  for (const [what, html] of [
    ['around the form', `<div id="e" contenteditable aria-label="Password"><p>first line</p><form>${inputs}hunter2secret</form></div>`],
    ['the form itself', `<form id="e" contenteditable aria-label="Password"><p>first line</p>${inputs}hunter2secret</form>`],
  ] as const) {
    await t.test(what, async () => {
      const asked = acting.questions.length
      await acting.open(given(`${html}<p>Copy: hunter2secret</p>`))
      const { snapshot, text } = await acting.content()
      assert.match(text, /Copy:/)
      assert.ok(!JSON.stringify([snapshot, text]).includes('hunter2secret'), snapshot)
      const denied = acting.fails(403, 'approval_denied', [{ type: 'click', selector: '#e p' }, { type: 'press', key: 'Enter' }])
      const { summary } = await acting.question(asked)
      await acting.answer(await acting.question(asked), false)
      await denied
      const [field] = summary.fields as Array<{ label: string; type: string; masked: boolean }>
      assert.deepEqual([field?.label, field?.type, field?.masked], ['Password', 'editable', true])
      assert.ok(!JSON.stringify(summary).includes('hunter2secret'))
    })
  }
})
