import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startActing } from '../helpers/acting.ts'
import { bodies, brief, click, page, run, type } from '../helpers/presses.ts'

const TOOK = 'The page took the text at a line break and may have sent it. The rest was not typed. Read the content of the page before you do anything else.'
const TOOK_LATER = 'The page took a part of the text after it was typed and may have sent it. All of it was typed. Read the content of the page before you do anything else.'
const EVENTS = `const events = []; for (const kind of ['keydown', 'keypress', 'keyup']) addEventListener(kind, (event) => { events.push(kind + ' ' + event.key); by('events').textContent = events.join(', ') }, true)`
const AREA = '<textarea id="text"></textarea><p id="events"></p><button id="post">Post</button>'
const EDITOR = '<div id="text" contenteditable style="min-height:20px"></div><button id="post">Post</button>'
const POST = '<button id="post">Post</button>'

test('a page that sends at every Enter sees no key for a line break in a text area', async (t) => {
  const acting = await startActing(t)
  const tab = await acting.open(page(AREA, `${EVENTS}; by('text').onkeydown = ({ key }) => { if (key === 'Enter') { post(by('text').value); by('text').value = '' } }`))
  await run(acting, [type('#text', 'one\ntwo\n')])
  assert.equal(await tab.inputValue('#text'), 'one\ntwo\n')
  const events = await tab.textContent('#events')
  assert.match(events ?? '', /keydown e, keypress e, keyup e, keydown t/)
  assert.ok(!events?.includes('Enter'), events ?? '')
  // The same for a call that fills a form.
  await acting.form({ fields: [{ selector: '#text', value: 'three\nfour' }] })
  assert.equal(await tab.inputValue('#text'), 'three\nfour')
  assert.deepEqual(acting.site.posts, [])
})

test('typing stops when the page takes the text at a line break', async (t) => {
  const acting = await startActing(t)
  const empties = `if (by('text').value.endsWith('\\n')) { post(by('text').value); by('text').value = '' }`
  for (const [what, path, sent] of [
    ['an editor that sends at every Enter', page(EDITOR, `by('text').onkeydown = (event) => { if (event.key !== 'Enter') return; event.preventDefault(); post(by('text').innerText); by('text').textContent = '' }`), 'one'],
    ['a text area whose script looks for a new line', page(AREA, `by('text').oninput = () => { ${empties} }`), 'one\n'],
    ['a text area that the script takes away', page(`<div id="box"><textarea id="text"></textarea></div>${POST}`, `by('text').oninput = () => { if (by('text').value.endsWith('\\n')) { post(by('text').value); by('text').remove() } }`), 'one\n'],
  ] as const) {
    await t.test(what, async () => {
      const posts = acting.site.posts.length
      const tab = await acting.openNext(path)
      const { message, mayHaveSent, index, tabId } = await acting.fails(409, 'page_changed', [type('#text', 'one\ntwo')])
      assert.deepEqual([message, mayHaveSent, index, tabId], [TOOK, true, 0, acting.tabId])
      assert.ok(!(await tab.content()).includes('two'))
      assert.deepEqual(bodies(acting).slice(posts), [sent])
      const [question] = await run(acting, [click('#post')], [false], 403)
      const [field] = question?.fields ?? []
      assert.deepEqual([field?.byAgent, field?.taken], [true, true])
    })
  }
  await t.test('a call that fills a form', async () => {
    await acting.openNext(page(AREA, `by('text').oninput = () => { ${empties} }`))
    const { message, mayHaveSent, index } = await acting.formFails(409, 'page_changed', { fields: [{ selector: '#text', value: 'one\ntwo' }] })
    assert.deepEqual([message, mayHaveSent, index], [TOOK, true, 0])
  })
  await t.test('and the question shows no value for a field that is empty', async () => {
    await acting.openNext(page(AREA, `by('text').oninput = () => { ${empties} }`))
    await acting.fails(409, 'page_changed', [type('#text', 'one\ntwo')])
    const [question] = await run(acting, [click('#post')], [false], 403)
    assert.deepEqual(question?.fields.map(brief), [{ value: undefined, byAgent: true, taken: true }])
  })
})

test('a page that only writes a line break in its own way does not stop the typing', async (t) => {
  const acting = await startActing(t)
  for (const [what, path, text] of [
    ['an editor that doubles it', page(EDITOR, `by('text').onkeydown = (event) => { if (event.key === 'Enter') { event.preventDefault(); document.execCommand('insertParagraph'); document.execCommand('insertParagraph') } }`), 'one\ntwo\nthree'],
    ['an editor that keeps spaces with other characters', page(EDITOR, `by('text').onkeydown = (event) => { if (event.key === ' ') { event.preventDefault(); document.execCommand('insertText', false, '\\u00a0') } }`), 'one more\ntwo'],
    ['a text that begins with one', page(EDITOR), '\n\none\ntwo'],
    ['a text without a letter', page(EDITOR), '\u{1F44D}\ntwo'],
    ['a small field that makes room for a larger one', page(`<div id="box"><textarea id="text"></textarea></div>`, `
      by('text').oninput = () => { const text = by('text').value; by('box').innerHTML = '<textarea id="large"></textarea>'; by('large').value = text; by('large').focus(); by('large').setSelectionRange(9, 9) }`), 'one\ntwo'],
  ] as const) {
    await t.test(what, async () => {
      const tab = await acting.openNext(path)
      await run(acting, [type('#text', text)])
      const held = await tab.evaluate<string>(`{ const node = document.getElementById('large') ?? document.getElementById('text'); node.value ?? node.innerText }`)
      assert.match(held, /two/)
    })
  }
})

test('a line break does not stop the typing in a field that did not hold the text before it', async (t) => {
  const acting = await startActing(t)
  const text = 'teh one\ntwo\nthree'
  await t.test('an editor that takes each key out of a hidden field', async () => {
    const tab = await acting.openNext(page('<textarea id="text" style="opacity:0"></textarea><pre id="shown"></pre>', `by('text').oninput = () => { by('shown').textContent += by('text').value; by('text').value = '' }`))
    const { results } = await acting.act([type('#text', text)])
    assert.deepEqual(results, [{ type: 'type', differs: 'text' }])
    assert.equal(await tab.textContent('#shown'), text)
  })
  await t.test('a page that corrects a word', async () => {
    const tab = await acting.openNext(page(AREA, `by('text').oninput = () => { by('text').value = by('text').value.replace('teh ', 'the ') }`))
    const { results } = await acting.act([type('#text', text)])
    assert.deepEqual(results, [{ type: 'type', differs: 'text' }])
    assert.equal(await tab.inputValue('#text'), text.replace('teh', 'the'))
  })
  assert.deepEqual(acting.site.posts, [])
})

test('a line break is added at the end of a text area that has a text', async (t) => {
  const acting = await startActing(t)
  const tab = await acting.open(page('<textarea id="text">zero</textarea>'))
  await acting.act([{ ...type('#text', '\none\n'), clear: false }])
  assert.equal(await tab.inputValue('#text'), 'zero\none\n')
})

test('typing stops at the next line break when the page takes the text a moment after one', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  const editor = (ms: number): string =>
    page(EDITOR, `by('text').onkeydown = async (event) => { if (event.key !== 'Enter') return; event.preventDefault(); await post(by('text').innerText); setTimeout(() => { by('text').textContent = '' }, ${ms}) }`)
  for (const ms of [50, 250]) {
    await t.test(`${ms} ms`, async () => {
      const posts = acting.site.posts.length
      await acting.openNext(editor(ms))
      const { message, mayHaveSent } = await acting.fails(409, 'page_changed', [type('#text', 'first line\nsecond line\nthird line')])
      assert.deepEqual([message, mayHaveSent], [TOOK, true])
      assert.deepEqual(bodies(acting).slice(posts), ['first line'])
    })
  }
  await t.test('also after the last character', async () => {
    // This page takes the text at the first key after the break. So the look right after the break still finds
    // it, however slow the computer is, and only the look after the last character can miss it.
    const atNextKey = page(
      EDITOR,
      `let isSent = false
      by('text').onkeydown = (event) => {
        if (event.key === 'Enter') { event.preventDefault(); post(by('text').innerText); isSent = true }
        else if (isSent) { isSent = false; by('text').textContent = '' }
      }`,
    )
    await acting.openNext(atNextKey)
    const { message, mayHaveSent } = await acting.fails(409, 'page_changed', [type('#text', 'first line\nsecond line')])
    assert.deepEqual([message, mayHaveSent], [TOOK_LATER, true])
    const [question] = await run(acting, [click('#post')], [false], 403)
    assert.deepEqual([question?.fields[0]?.byAgent, question?.fields[0]?.taken], [true, true])
  })
  await t.test('and not when the page corrects a word after one', async () => {
    const tab = await acting.openNext(page(AREA, `by('text').oninput = () => { by('text').value = by('text').value.replace('teh ', 'the ') }`))
    await run(acting, [type('#text', 'first line\nteh second\nthird')])
    assert.equal(await tab.inputValue('#text'), 'first line\nthe second\nthird')
  })
})

test('typing stops when the page takes a line without a letter', async (t) => {
  const acting = await startActing(t)
  await acting.open(page(EDITOR, `by('text').onkeydown = (event) => { if (event.key !== 'Enter') return; event.preventDefault(); post(by('text').innerText); by('text').textContent = '' }`))
  await acting.fails(409, 'page_changed', [type('#text', '\u{1F44D}\n!!\ntwo')])
  assert.deepEqual(bodies(acting), ['\u{1F44D}'])
})

test('typing stops when a later line has the letters of the line that the page took', async (t) => {
  const acting = await startActing(t, { pace: 1 })
  // The page takes the text at the first character after the break, so the pauses between the keys decide nothing.
  const chat = (kind: 'beforeinput' | 'input', after: string): string =>
    page(
      EDITOR,
      `let sent = null
      by('text').onkeydown = (event) => { if (event.key !== 'Enter') return; event.preventDefault(); sent = by('text').innerText; post(sent) }
      by('text').addEventListener('${kind}', () => { if (sent === null) return; ${after}; sent = null })`,
    )
  const empties = chat('beforeinput', `by('text').textContent = ''`)
  const takesOut = chat('input', `by('text').textContent = by('text').innerText.slice(sent.length); getSelection().selectAllChildren(by('text')); getSelection().collapseToEnd()`)
  for (const [what, path] of [['an editor that empties itself', empties], ['an editor that takes out what it sent', takesOut]] as const) {
    for (const lines of [
      ['hi', 'this is a test', 'which thing is this', 'while I wait'],
      ['ha', 'ha', 'ha', 'ha'],
      ['a', 'banana', 'a', 'can'],
      ['\u{1F44B}', 'how are you', 'see you soon'],
      ['\u{1F44B}', '\u{1F44B}', '\u{1F44B}'],
    ]) {
      await t.test(`${what}, ${lines.slice(0, 2).join(' and ')}`, async () => {
        const posts = acting.site.posts.length
        await acting.openNext(path)
        const { message, mayHaveSent } = await acting.fails(409, 'page_changed', [type('#text', lines.join('\n'))])
        assert.deepEqual([message, mayHaveSent], [TOOK, true])
        assert.deepEqual(bodies(acting).slice(posts), lines.slice(0, 1))
      })
    }
  }  await t.test('an editor that puts a name with the letters into the empty field', async () => {
    const posts = acting.site.posts.length
    await acting.openNext(chat('beforeinput', `by('text').textContent = '@chip '; getSelection().selectAllChildren(by('text')); getSelection().collapseToEnd()`))
    await acting.fails(409, 'page_changed', [type('#text', 'hi\none more\ntwo more')])
    assert.deepEqual(bodies(acting).slice(posts), ['hi'])
  })
})

test('typing goes on when nothing of the text has left the field', async (t) => {
  const acting = await startActing(t)
  for (const [what, path, text, held] of [
    ['lines that repeat', AREA, 'ha\nha\nha', 'ha\nha\nha'],
    ['a draft that ends like the text', '<textarea id="text">ha</textarea>', 'ha\nha\nha', 'haha\nha\nha'],
    ['a text that the page puts in front', page(AREA, `by('text').oninput = () => { if (by('text').value === 'one\\n') by('text').value = 'Dear all\\none\\n' }`), 'one\ntwo\nthree', 'Dear all\none\ntwo\nthree'],
    ['a field that takes only a few characters', '<textarea id="text" maxlength="5"></textarea>', 'hello\nworld\nagain', 'hello'],
  ] as const) {
    await t.test(what, async () => {
      const tab = await acting.openNext(path.startsWith('<') ? page(path) : path)
      await acting.act([{ ...type('#text', text), clear: false }])
      assert.equal(await tab.inputValue('#text'), held)
    })
  }
})
