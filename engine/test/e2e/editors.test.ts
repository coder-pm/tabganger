import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PageElement } from '../../src/snapshot.ts'
import type { Acting } from '../helpers/acting.ts'
import { startActing } from '../helpers/acting.ts'
import { waitFor } from '../helpers/wait.ts'
import { given } from '../site/server.ts'

const TYPED = 'first line\nsecond  line\n\nafter blank\n'
const editor = (attributes: string, content = ''): string => `<div contenteditable ${attributes} style="min-height:20px;border:1px solid">${content}</div>`
const type = (selector: string, text: string, more: object = {}): object => ({ type: 'type', selector, text, ...more })

/** The elements without their refs. */
async function elements(acting: Acting): Promise<Array<Omit<PageElement, 'ref'>>> {
  return (await acting.content()).elements.map(({ ref, ...rest }) => {
    assert.match(ref, /^(f\d+)?e\d+$/)
    return rest
  })
}

test('every editor and field says what it is, what is in it and what it is for', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open('/editors')
  const raw = await page.ariaSnapshot({ mode: 'ai' })
  const { snapshot } = await acting.content()
  const own = { role: 'textbox', editable: true, multiline: true }
  assert.deepEqual(await elements(acting), [
    { ...own, name: 'Paragraphs', value: 'One two\n\nthree' },
    { ...own, name: '', hint: { text: 'empty-editor', from: 'testid' } },
    { ...own, name: '', value: 'Some bold text\nand more', hint: { text: 'plain', from: 'id' } },
    { ...own, name: 'Inside', value: 'In the shadow' },
    { role: 'button', name: 'Post' },
    { ...own, name: 'Slate', placeholder: 'Write a reply' },
    { ...own, name: '', placeholder: 'Write something', hint: { text: 'tiptap', from: 'id' } },
    { role: 'button', name: '', hint: { text: 'post-button', from: 'testid' } },
    { role: 'textbox', name: 'Area', multiline: true, placeholder: 'At most 300', maxLength: 300, required: true },
  ])
  const text = snapshot.replace(/ \[ref=e\d+\]/g, '')
  for (const part of [
    '- textbox "Paragraphs" [editable]: "One two\\n\\nthree"\n',
    // The snapshot of the library has nothing between these two.
    '- paragraph: Before\n  - textbox [editable]:\n    - /hint: testid empty-editor\n  - paragraph: Between\n',
    '- textbox [editable]:\n    - /hint: id plain\n    - text: "Some bold text\\nand more"\n',
    '- textbox "Slate" [editable]:\n    - /placeholder: Write a reply\n',
    '- textbox [editable]:\n    - /placeholder: Write something\n    - /hint: id tiptap\n',
    '- button:\n    - /hint: testid post-button\n',
  ]) assert.ok(text.includes(part), `${part}\nin\n${text}`)
  assert.match(raw.replace(/ \[ref=e\d+\]/g, ''), /- paragraph: Before\n {2}- paragraph: Between\n/)
})

test('a text goes into every editor by its ref and comes back with its lines', async (t) => {
  const acting = await startActing(t)
  await acting.open('/editors')
  const refs = (await acting.content()).elements.filter(({ editable }) => editable).map(({ ref }) => ref)
  assert.equal(refs.length, 6)
  const { results } = await acting.act(refs.flatMap((ref) => [{ type: 'click', ref }, { type: 'type', ref, text: TYPED }]))
  assert.deepEqual(results, refs.flatMap(() => [{ type: 'click' }, { type: 'type' }]))
  assert.deepEqual((await acting.content()).elements.filter(({ editable }) => editable).map(({ ref, value }) => [ref, value]), refs.map((ref) => [ref, TYPED]))
})

test('the text of an editor has one line for each block and each br', async (t) => {
  const acting = await startActing(t)
  const cases: Array<[string, string | undefined]> = [
    ['<p>a</p><p>b</p>', 'a\nb'],
    ['<p>a</p><p><br></p><p>b<br></p>', 'a\n\nb'],
    ['a<br>b<br><br>', 'a\nb\n'],
    ['<br>', undefined],
    ['a<div>b<div>c</div>d</div>e', 'a\nb\nc\nd\ne'],
    ['\n  <p>a\n    b </p>\n  <ul><li>c</li>\n<li>d</li></ul>\n', 'a b\nc\nd'],
    ['<p>a&nbsp; b</p>', 'a  b'],
    ['<p>a&#x200b;b&#x2060;c&#xfeff;</p><p>&#xfeff;<br></p>', 'abc\n'],
    ['\u{1F468}\u200D\u{1F469} \u0645\u06CC\u200C\u062E', '\u{1F468}\u200D\u{1F469} \u0645\u06CC\u200C\u062E'],
    ['a<span style="display:none">b</span><span style="visibility:hidden">c</span><script>d</script>e', 'ae'],
    ['<span style="display:contents">a</span><p style="white-space:pre-wrap">b  c\nd\n</p>', 'a\nb  c\nd'],
    ['Hi <span contenteditable="false">@ada</span>!', 'Hi @ada!'],
    ['Hi <span contenteditable="false" style="user-select:none">x</span><span contenteditable="false" style="pointer-events:none">y</span>!', 'Hi !'],
  ]
  await acting.open(given(cases.map(([html]) => editor('', html)).join('')))
  assert.deepEqual((await elements(acting)).map(({ value }) => value), cases.map(([, text]) => text))
})

test('an editor in a shadow root shows what is in its slot and in a shadow root in it', async (t) => {
  const acting = await startActing(t)
  await acting.open(
    given(`<x-editor><p>slotted</p></x-editor><script>
      document.querySelector('x-editor').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(editor('', '<slot></slot><div id="deep"></div>'))}
      document.querySelector('x-editor').shadowRoot.getElementById('deep').attachShadow({ mode: 'open' }).innerHTML = '<p>deep</p>'</script>`),
  )
  assert.deepEqual((await elements(acting)).map(({ value }) => value), ['slotted\ndeep'])
})

test('an editor that the library leaves out gets its place in the order of the page, also in a frame', async (t) => {
  const acting = await startActing(t)
  const around = (id: string): string => `<p>One</p>text before${editor(`id="${id}-a"`)}${editor(`id="${id}-b"`, '<p>inside</p>')}<button>Two</button>${editor(`id="${id}-c"`)}`
  await acting.open(given(`${around('page')}<iframe srcdoc="${editor("id='only'").replaceAll('"', "'")}"></iframe><iframe srcdoc="${around('frame').replaceAll('"', "'")}"></iframe>`))
  const expected = (id: string, depth: string): string =>
    ['- paragraph: One', '- text: text before', `- textbox:\n  - /hint: id ${id}-a`, `- textbox:\n  - /hint: id ${id}-b\n  - text: inside`, '- button "Two"', `- textbox:\n  - /hint: id ${id}-c`].join('\n').replace(/^/gm, depth)
  const read = async (): Promise<string> => (await acting.content()).snapshot.replace(/ \[(ref=\w+|editable|active)\]/g, '')
  const snapshot = await waitFor('the frames', async () => {
    const text = await read()
    return text.includes('frame-c') && text.includes('id only') ? text : null
  })
  assert.ok(snapshot.includes(expected('page', '  ')), snapshot)
  assert.ok(snapshot.includes(expected('frame', '      ')), snapshot)
  const { ref } = (await acting.content()).elements.find(({ hint }) => hint?.text === 'only') ?? {}
  await acting.act([{ type: 'type', ref, text: 'in the frame' }])
  assert.equal((await acting.content()).elements.find((one) => one.ref === ref)?.value, 'in the frame')
})

test('the controls in an editor stay and so does an editor in a fixed part of one', async (t) => {
  const acting = await startActing(t)
  await acting.open(
    given(editor('aria-label="Outer"', `<p>See <a href="/a">a link</a></p><div contenteditable="false"><button>Remove</button>${editor('aria-label="Inner"', 'caption')}</div>`) +
      '<h2 contenteditable>Title</h2>'),
  )
  assert.deepEqual((await elements(acting)).map(({ role, name, value }) => [role, name, value]), [
    ['textbox', 'Outer', 'See a link\nRemove\ncaption'],
    ['link', 'a link', undefined],
    ['button', 'Remove', undefined],
    ['textbox', 'Inner', 'caption'],
    ['textbox', 'Title', 'Title'],
  ])
})

test('an editor without a ref that works is not listed', async (t) => {
  const acting = await startActing(t)
  const page = await acting.open(given('<p>Say <span id="s" contenteditable style="padding:9px"></span></p>' + editor('id="off"')))
  const [first, ...others] = (await acting.content()).elements
  assert.deepEqual([first, ...others].map((one) => one?.hint?.text), ['s', 'off'])
  // It keeps the ref that it had.
  await page.evaluate(`document.getElementById('off').style.pointerEvents = 'none'`)
  await acting.act([{ type: 'type', ref: first?.ref, text: 'hello' }])
  // The library now takes it for a part of the text around it and has no ref for it.
  const { elements, snapshot } = await acting.content()
  assert.deepEqual(elements, [])
  assert.match(snapshot, /Say hello/)
  await acting.fails(404, 'element_not_found', [{ type: 'click', ref: first?.ref }])
  assert.equal(await page.textContent('#s'), 'hello')
})

test('an editor that the page marks as required says so', async (t) => {
  const acting = await startActing(t)
  await acting.open(given(editor('aria-required="true"') + editor('aria-required="false"')))
  assert.deepEqual((await elements(acting)).map(({ required }) => required), [true, undefined])
  assert.match((await acting.content()).snapshot, /- textbox \[required\] \[editable\] \[ref=/)
})

test('a control without a name has a hint', async (t) => {
  const acting = await startActing(t)
  const button = (attributes: string, content = ''): string => `<button ${attributes} style="width:20px;height:20px">${content}</button>`
  await acting.open(
    given(
      [
        button('data-test-id="a" name="b" id="c"'),
        button('data-qa="q"'),
        button('name="b" id="c"'),
        button('id="c"', '<i class="fa fa-star"></i>'),
        button('', '<svg><use href="/sprite.svg#send"></use></svg>'),
        button('', '<svg><use xlink:href="#reply"></use></svg>'),
        button('', '<i class="fa-solid fa-paper-plane"></i>'),
        button('', '<span class="big icon icon-close"></span>'),
        button('class="btn bi-trash"'),
        button('class="btn"', '<svg class="mdi-pencil"></svg>'),
        button('class="btn"'),
        button('id="named" aria-label="Named"'),
        button(`id="${'x'.repeat(200)}"`),
        '<input name="q" placeholder="Search">',
        '<input name="field" aria-placeholder="Yours">',
      ].join(''),
    ),
  )
  const found = await elements(acting)
  assert.deepEqual(found.map(({ hint }) => hint && `${hint.from} ${hint.text}`), [
    'testid a', 'testid q', 'name b', 'id c', 'icon send', 'icon reply', 'icon fa-paper-plane', 'icon icon-close', 'icon bi-trash', 'icon mdi-pencil', undefined, undefined, `id ${'x'.repeat(80)}`, undefined, 'name field',
  ])
  // Without a label its placeholder is the name. The snapshot does not say it twice.
  assert.deepEqual(found.slice(-2), [{ role: 'textbox', name: 'Search', placeholder: 'Search' }, { role: 'textbox', name: '', placeholder: 'Yours', hint: { text: 'field', from: 'name' } }])
  assert.equal((await acting.content()).snapshot.match(/Search/g)?.length, 1)
})

test('a list of threads has addresses and dates', async (t) => {
  const acting = await startActing(t)
  await acting.open('/threads')
  assert.deepEqual(await elements(acting), [
    { role: 'link', name: 'First', url: '/threads/1?page=2#last' },
    { role: 'link', name: 'Second', url: '/threads/2' },
    { role: 'link', name: 'Third', url: '/threads/3' },
    { role: 'link', name: 'Fourth', url: '/threads/4', time: '24 grudnia 2026 15:15' },
  ])
  const snapshot = (await acting.content()).snapshot.replace(/ \[ref=e\d+\]/g, '')
  assert.match(snapshot, /- time:\n +- \/time: 2026-12-24T14:15:00\.000Z\n +- text: now\n/)
  assert.match(snapshot, /- cell "3d":\n +- \/time: 2026-12-21T15:15:00\.000Z\n/)
  assert.match(snapshot, /- cell "old":\n +- \/time: 2023-11-14T22:13:20\.000Z\n/)
  assert.equal(snapshot.match(/\/time/g)?.length, 4)
})

test('a child of an element with a date as its title has the date and one that is not drawn has none', async (t) => {
  const acting = await startActing(t)
  await acting.open(given('<div title="2026-12-24"><a href="/a">3d</a></div><p><time datetime="2026-01-01" style="display:none">x</time><a href="/b">b</a></p>'))
  assert.deepEqual((await elements(acting)).map(({ time }) => time), ['2026-12-24', undefined])
  assert.ok(!(await acting.content()).snapshot.includes('2026-01-01'))
})

test('an editor that holds another text or other spaces is reported', async (t) => {
  const acting = await startActing(t)
  await acting.open(
    given(`${editor('id="same"')}${editor('id="word"')}${editor('id="spaces"')}${editor('id="more"', '<p>One</p>')}${editor('id="blank"')}<input id="input"><script>
      const by = (id) => document.getElementById(id)
      by('word').oninput = () => { if (by('word').textContent.endsWith('teh')) by('word').textContent = 'the' }
      by('spaces').oninput = () => { by('spaces').innerHTML = by('spaces').textContent.length === 3 ? '<p>a</p><p>b</p>' : by('spaces').innerHTML }
      by('input').oninput = () => { if (by('input').value === 'a b') by('input').value = 'a  b' }
    </script>`),
  )
  const { results } = await acting.act([
    type('#same', 'a\u00a0b\u200bc'),
    type('#word', 'teh'),
    type('#spaces', 'a b'),
    type('#more', ' two\nthree', { clear: false }),
    type('#more p', 'new'),
    type('#blank', ''),
    type('#input', 'a b'),
  ])
  assert.deepEqual(results.map(({ differs }) => differs), [undefined, 'text', 'spacing', undefined, undefined, undefined, 'text'])
})

test('an editor that differs does not stop a form', async (t) => {
  const acting = await startActing(t)
  const html = `<form method="post" action="/posted"><input name="a" id="a"><input id="short" maxlength="1">${editor('id="e"')}${editor('id="f"')}<button>Send</button></form>
    <script>document.getElementById('e').oninput = (event) => { event.target.textContent = 'other' }</script>`
  const fields = [{ selector: '#a', value: 'x' }, { selector: '#e', value: 'word' }, { selector: '#f', value: TYPED }]
  await acting.open(given(html))
  const sent = acting.form({ fields, submit: true })
  await acting.answer(await acting.question(), true)
  assert.deepEqual(await sent, { submitted: true, differsInEditors: [{ index: 1, differs: 'text' }], url: `${acting.site.url}/posted`, title: 'Posted' })
  // An input still does.
  const page = await acting.open(given(html))
  const kept = await acting.form({ fields: [...fields, { selector: '#short', value: 'xy' }], submit: true })
  assert.deepEqual(kept, { submitted: false, differs: [3], differsInEditors: [{ index: 1, differs: 'text' }], url: page.url(), title: 'Given' })
  assert.equal(acting.site.posts.length, 1)
})

test('an input in an editable element stops the form as every input does', async (t) => {
  const acting = await startActing(t)
  await acting.open(given(`<form>${editor('', '<input id="short" maxlength="1">')}</form>`))
  assert.deepEqual((await acting.form({ fields: [{ selector: '#short', value: 'xy' }] })).differs, [0])
})

test('a secret is in none of the new parts of the content', async (t) => {
  const acting = await startActing(t)
  const button = (attributes: string, content = ''): string => `<button ${attributes} style="width:20px;height:20px">${content}</button>`
  for (const secret of ['Hunter2-marker', 'Dec 21, 2026', '2023']) {
    const page = await acting.open(
      given(`<input id="pw" type="password">
        <input aria-label="Field" placeholder="Not ${secret}">${editor('', `<p data-placeholder="Not ${secret}"><br></p>`)}
        ${button(`data-testid="${secret}"`)}${button(`id="${secret}"`)}${button(`name="is ${secret}"`)}${button('', `<svg><use href="#${secret}"></use></svg>`)}
        <a href="/x?q=${secret}">Link</a><p title="${secret}">3d</p><p><time datetime="${secret}">4d</time></p><p data-time="1700000000">5d</p>
        ${editor('aria-label="Holds"', `<p>It is ${secret} here</p>`)}${editor('aria-label="Split"', secret.replace(' ', '<br>'))}${editor('aria-label="Open"', 'open text')}
        ${editor('aria-label="Slate"', `<span contenteditable="false" style="user-select:none">Say ${secret}</span>`)}`),
    )
    await page.fill('#pw', secret)
    const content = await acting.content()
    const answer = JSON.stringify([content.snapshot, content.elements])
    assert.ok(!answer.includes(secret) && !answer.includes(secret.replace(' ', '\\n')), answer)
    // Not in another form either.
    assert.ok(!answer.includes('2026-12-21'), answer)
    const value = (name: string): string | undefined => content.elements.find((one) => one.name === name)?.value
    assert.deepEqual([value('Holds'), value('Split'), value('Open')], [undefined, undefined, 'open text'])
    assert.equal(content.elements.find(({ name }) => name === 'Slate')?.placeholder, 'Say')
    assert.equal(answer.includes('2023-11-14'), secret !== '2023', answer)
  }
})

test('a secret editor shows nothing of its text, also when the library leaves it out', async (t) => {
  const acting = await startActing(t)
  await acting.open(given(`${editor('id="api-key"', '<p>key-marker</p>')}${editor('id="token"')}<input aria-label="Plain" value="plain-value"><p>Copy key-marker</p>`))
  const { snapshot } = await acting.content()
  assert.ok(!snapshot.includes('key-marker'), snapshot)
  const found = await elements(acting)
  const own = { role: 'textbox', name: '', editable: true, multiline: true }
  assert.deepEqual(found, [{ ...own, hint: { text: 'api-key', from: 'id' } }, { ...own, hint: { text: 'token', from: 'id' } }, { role: 'textbox', name: 'Plain', value: 'plain-value' }])
})
