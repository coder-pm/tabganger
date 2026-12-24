import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PageElement } from '../../src/snapshot.ts'
import type { SummaryField } from '../../src/submit-summary.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const TYPED = 'first line\nsecond  line\n\nafter blank'
const framed = (html: string): string => `<iframe width="400" height="80" srcdoc="${`<!doctype html>${html}`.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`

/** The content without addresses of frames, once it has this many editable elements. */
async function read(acting: Acting, count: number): Promise<{ snapshot: string; elements: PageElement[]; editors: PageElement[] }> {
  return waitFor('the editors', async () => {
    const { snapshot, elements } = await acting.content()
    const editors = elements.filter(({ editable }) => editable)
    return editors.length === count ? { snapshot: snapshot.replace(/\n *- \/baseURI: .*/g, ''), elements, editors } : null
  })
}

test('a frame whose body is an editor shows it under its line with its text', async (t) => {
  const acting = await startActing(t)
  await acting.open('/frame-editors')
  const { snapshot, elements } = await read(acting, 6)
  const own = { role: 'textbox', editable: true, multiline: true }
  const listed = elements.map(({ ref, ...rest }) => {
    assert.match(ref, /^f\d+e\d+$/)
    return rest
  })
  assert.deepEqual(listed, [
    { ...own, name: 'Paragraphs', value: 'One two\n\nthree link' },
    { role: 'link', name: 'link', url: '/x' },
    { ...own, name: '', hint: { text: 'empty', from: 'id' } },
    { ...own, name: '', value: 'Only text', placeholder: 'Say something' },
    { ...own, name: '', value: 'Designed', hint: { text: 'design', from: 'id' } },
    { ...own, name: '', value: 'Whole', hint: { text: 'whole', from: 'id' } },
    { ...own, name: '', value: 'Elsewhere', hint: { text: 'other', from: 'id' } },
  ])
  assert.equal(
    snapshot.replace(/ \[(ref=\w+|active)\]/g, ''),
    `- generic:
  - heading "Frame editors" [level=1]
  - paragraph: Before
  - iframe:
    - textbox "Paragraphs" [editable]:
      - text: "One two\\n\\nthree link"
      - link "link":
        - /url: /x
  - paragraph: Between
  - iframe:
    - textbox [editable]:
      - /hint: id empty
  - iframe:
    - textbox [editable]:
      - /placeholder: Say something
      - text: Only text
  - iframe:
    - textbox [editable]:
      - /hint: id design
      - text: Designed
  - iframe:
    - textbox [editable]:
      - /hint: id whole
      - text: Whole
  - iframe:
    - textbox [editable]:
      - /hint: id other
      - text: Elsewhere
  - paragraph: After`,
  )
})

test('a text goes into the body of a frame by its ref and comes back with its lines', async (t) => {
  const acting = await startActing(t)
  await acting.open('/frame-editors')
  const refs = (await read(acting, 6)).editors.map(({ ref }) => ref)
  const { results } = await acting.act(refs.map((ref) => ({ type: 'type', ref, text: TYPED })))
  assert.deepEqual(results, refs.map(() => ({ type: 'type' })))
  assert.deepEqual((await read(acting, 6)).editors.map(({ ref, value }) => [ref, value]), refs.map((ref) => [ref, TYPED]))
  // Without `clear` it goes to the end. A click and a key reach the body too.
  for (const ref of refs) {
    assert.deepEqual((await acting.act([{ type: 'type', ref, text: ' more', clear: false }])).results, [{ type: 'type' }])
    await acting.act([{ type: 'click', ref }, { type: 'press', key: 'Control+A' }, { type: 'press', key: 'x' }])
  }
  assert.deepEqual((await read(acting, 6)).editors.map(({ value }) => value), refs.map(() => 'x'))
})

test('a body of a frame that holds another text or other spaces is reported', async (t) => {
  const acting = await startActing(t)
  const script = `<script>
    document.addEventListener('input', () => {
      const { body } = document
      if (body.innerText.trim() === 'teh') body.innerHTML = '<p>the</p>'
      if (body.innerText.trim() === 'a b') body.innerHTML = '<p>a</p><p>b</p>'
    })</script>`
  await acting.open(given([`<head>${script}</head><body contenteditable>`, `<head>${script}<script>document.designMode = 'on'; document.documentElement.append('Beside the body')</script></head><body>`].map(framed).join('')))
  const refs = (await read(acting, 2)).editors.map(({ ref }) => ref)
  const { results } = await acting.act(refs.flatMap((ref) => ['teh', 'a b', 'same'].map((text) => ({ type: 'type', ref, text }))))
  assert.deepEqual(results.map(({ differs }) => differs), ['text', 'spacing', undefined, 'text', 'spacing', undefined])
})

test('a text goes into the body of a frame that does not take the focus from a click', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given(`<input id="input">${framed(`<body contenteditable><script>addEventListener('mousedown', (event) => event.preventDefault())</script>`)}`))
  const [editor] = (await read(acting, 1)).editors
  await acting.act([{ type: 'click', selector: '#input' }, { type: 'type', ref: editor?.ref, text: 'hello' }])
  assert.equal((await read(acting, 1)).editors[0]?.value, 'hello')
  assert.equal(await page.inputValue('#input'), '')
})

test('an editor in a fixed part of the body of a frame stays in it', async (t) => {
  const acting = await startActing(t)
  await acting.open(given('<p>Before</p>' + framed('<body contenteditable><p>Out</p><div contenteditable="false"><button>Remove</button><div contenteditable style="min-height:20px"></div></div>')))
  const { snapshot } = await read(acting, 2)
  assert.ok(
    snapshot.replace(/ \[ref=\w+\]/g, '').includes('- iframe:\n    - textbox [editable]:\n      - text: "Out\\nRemove\\n"\n      - button "Remove"\n      - textbox [editable]'),
    snapshot,
  )
})

test('the body of the page itself and one without a height are not listed', async (t) => {
  const acting = await startActing(t)
  for (const body of ['<body contenteditable><p>Page</p>', `<p>Page</p><script>document.designMode = 'on'</script>`, framed('<body contenteditable style="height:0"><p style="position:absolute">Page</p>')]) {
    await acting.open(given(body))
    const { snapshot, elements } = await waitFor('the text', async () => {
      const content = await acting.content()
      return content.snapshot.includes('Page') ? content : null
    })
    assert.deepEqual(elements, [])
    assert.match(snapshot, /- paragraph.*: Page/)
    assert.ok(!snapshot.includes('[editable]'), snapshot)
  }
})

test('the body of a frame is not listed any more once it has no height', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given(framed('<body contenteditable>')))
  const [editor] = (await read(acting, 1)).editors
  assert.ok(editor)
  // It keeps the ref that it had.
  await page.frames()[1]?.evaluate(`document.body.style.height = '0'`)
  assert.deepEqual((await acting.content()).elements, [])
})

test('the body of a frame is masked as every editable element', async (t) => {
  const acting = await startActing(t)
  const kinds: Array<(attributes: string, html: string) => string> = [
    (attributes, html) => `<body contenteditable ${attributes}>${html}`,
    (attributes, html) => `<html contenteditable><body ${attributes}>${html}`,
    (attributes, html) => `<body ${attributes}>${html}<script>document.designMode = 'on'</script>`,
  ]
  for (const kind of kinds) {
    const bodies = [kind('aria-label="Holds"', '<p>It is Hunter2-marker here</p>'), kind('aria-label="Password"', '<p>key-marker</p>'), kind('aria-label="Open"', '<p>open text</p>')]
    const page = await acting.open(given(`<input type="password" id="pw"><p>Copy key-marker</p>${bodies.map(framed).join('')}`))
    await page.fill('#pw', 'Hunter2-marker')
    const { snapshot, editors } = await read(acting, 3)
    assert.deepEqual(editors.map(({ name, value }) => [name, value]), [['Holds', undefined], ['Password', undefined], ['Open', 'open text']])
    assert.ok(!/Hunter2|here|key-marker/.test(snapshot), snapshot)
  }
})

test('a form that takes the text of a frame when it is submitted is asked about once with that text', async (t) => {
  const acting = await startActing(t)
  await acting.open('/frame-editors/form')
  const [editor] = (await read(acting, 1)).editors
  await acting.act([{ type: 'type', ref: editor?.ref, text: 'Hello\nthere' }])
  const press = { type: 'click', ref: await acting.ref('button', 'Post reply') }
  const call = acting.act([press])
  const question = await acting.question()
  const fields = question.summary.fields as SummaryField[]
  assert.deepEqual(fields.map(({ name, value, byAgent }) => [name, value, byAgent]), [['message', '', undefined], ['', 'Hello\nthere', true]])
  await acting.answer(question, true)
  assert.equal((await call).results[0]?.submitted, true)
  assert.deepEqual(acting.site.posts.map(({ body }) => new URLSearchParams(body).get('message')?.replaceAll('\r', '')), ['Hello\nthere'])
  assert.equal(acting.questions.length, 1)
})
